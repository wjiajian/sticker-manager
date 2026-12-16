// 把一次发版的安装包、更新包和 R2 用更新清单上传到 Cloudflare R2（见 docs/adr/0007-r2-release-distribution.md）。
// 零依赖：原生 fetch + node:crypto 实现 S3 SigV4 请求，macOS 与 Windows runner 共用。
//
// 用法：VERSION=0.1.2 R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... \
//   [R2_BUCKET=sticker-manager-releases] [R2_PUBLIC_BASE_URL=https://dl.wjiajian.dpdns.org] \
//   [R2_ALLOW_OVERWRITE=1] [R2_ALLOW_ROLLBACK=1] \
//   node .github/scripts/r2-upload.mjs [--only=binaries|manifests] [--allow-overwrite] [--allow-rollback] \
//     <安装包或更新包…> <R2 用的 latest*.json…>
//
// - 安装包和更新包上传到 releases/v<版本>/，文件名必须以 sticker-manager_<版本>_ 开头；
// - latest.json / latest-windows.json 上传到 releases/latest/，必须是 R2 用清单（url 指向
//   R2_PUBLIC_BASE_URL/releases/v<版本>/ 下本次上传的文件），防止误传 GitHub 用清单；
// - 先传完全部二进制，全部成功后才传清单；任一二进制失败就不传清单，客户端不会读到指向 404 的新清单。
//   发版 workflow 分三段：--only=binaries 传版本目录，发 GitHub Release，最后 --only=manifests 切换清单。
//   两种模式都要给齐二进制和清单，本地校验全部通过后才发第一个请求；
// - 版本目录不可变：已有同名对象且内容（x-amz-meta-sha256）不同时报错，相同时跳过，便于重跑同一次构建；
// - 清单不回退：R2 上的清单版本比本次新时报错。确有需要时用 R2_ALLOW_OVERWRITE / R2_ALLOW_ROLLBACK 放行；
// - 检查和写入之间用条件写入（If-None-Match: * / If-Match: <ETag>）防止并发覆盖：收到 412 时重新读远端，
//   内容与本次相同（例如上次尝试其实已经写入、只是响应超时）就当作成功，否则报冲突。放行开关打开时不带条件头。
import { createHash, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_BUCKET = "sticker-manager-releases";
export const DEFAULT_PUBLIC_BASE_URL = "https://dl.wjiajian.dpdns.org";
const REGION = "auto";
const SERVICE = "s3";
const MANIFEST_NAMES = new Set(["latest.json", "latest-windows.json"]);
const IMMUTABLE = "public, max-age=31536000, immutable";
/** 单次请求的超时；连接卡住时进入重试，而不是一直挂到 job 超时。 */
export const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const ONLY = new Set(["all", "binaries", "manifests"]);
const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;

/** 扩展名到对象元数据；download 表示面向浏览器下载，附加 Content-Disposition。顺序按最长后缀优先。 */
const BINARY_TYPES = [
  { suffix: ".app.tar.gz", contentType: "application/gzip", download: false },
  { suffix: ".dmg", contentType: "application/x-apple-diskimage", download: true },
  { suffix: ".exe", contentType: "application/vnd.microsoft.portable-executable", download: true },
  { suffix: ".zip", contentType: "application/zip", download: true },
];

const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();

/** 版本号只允许语义化版本，避免拼出意外的对象键。 */
export function assertVersion(version) {
  if (!SEMVER.test(version ?? "")) throw new Error(`版本号不合法：${version}`);
}

/**
 * 按 SemVer 2.0 比较两个版本号，返回负数、0 或正数。带预发布后缀的版本低于对应正式版；
 * 预发布标识逐段比较，纯数字按数值、数字低于字母数字、其余按 ASCII。
 */
export function compareVersions(a, b) {
  assertVersion(a);
  assertVersion(b);
  const split = (version) => {
    const dash = version.indexOf("-");
    return dash < 0 ? [version, null] : [version.slice(0, dash), version.slice(dash + 1)];
  };
  const [coreA, preA] = split(a);
  const [coreB, preB] = split(b);
  const x = coreA.split(".").map(BigInt);
  const y = coreB.split(".").map(BigInt);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  if (preA === preB) return 0;
  if (preA === null) return 1;
  if (preB === null) return -1;
  const p = preA.split(".");
  const q = preB.split(".");
  for (let i = 0; i < Math.min(p.length, q.length); i++) {
    if (p[i] === q[i]) continue;
    const numeric = [/^\d+$/.test(p[i]), /^\d+$/.test(q[i])];
    if (numeric[0] && numeric[1]) return BigInt(p[i]) < BigInt(q[i]) ? -1 : 1;
    if (numeric[0] !== numeric[1]) return numeric[0] ? -1 : 1;
    return p[i] < q[i] ? -1 : 1;
  }
  return p.length === q.length ? 0 : p.length < q.length ? -1 : 1;
}

/** 按文件名决定对象键与 HTTP 头；不认识的文件直接报错，不猜 Content-Type。 */
export function objectFor(name, version) {
  assertVersion(version);
  if (MANIFEST_NAMES.has(name)) {
    return {
      kind: "manifest",
      key: `releases/latest/${name}`,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "public, max-age=60, s-maxage=60",
      },
    };
  }
  const type = BINARY_TYPES.find(({ suffix }) => name.endsWith(suffix));
  if (!type) throw new Error(`不支持上传的文件类型：${name}`);
  if (!name.startsWith(`sticker-manager_${version}_`)) {
    throw new Error(`${name} 不属于版本 ${version}，文件名应以 sticker-manager_${version}_ 开头`);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`文件名只能用 ASCII 字母、数字和 ._-：${name}`);
  const headers = { "content-type": type.contentType, "cache-control": IMMUTABLE };
  if (type.download) headers["content-disposition"] = `attachment; filename="${name}"`;
  return { kind: "binary", key: `releases/v${version}/${name}`, headers };
}

/** RFC 3986 编码，与 S3 规范 URI 的要求一致；斜杠按路径分隔保留。 */
function encodePath(path) {
  return path
    .split("/")
    .map((segment) =>
      encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
    )
    .join("/");
}

function amzDate(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/**
 * S3 SigV4 签名。headers 是要发送并签名的头（不含 host、authorization），
 * 返回补上 host 之外全部签名头和 authorization 的新头对象。host 取自 url，由 fetch 自己发送。
 */
export function signRequest({ method, url, headers = {}, payloadHash, accessKeyId, secretAccessKey, region = REGION, service = SERVICE, date = new Date() }) {
  const target = new URL(url);
  const timestamp = amzDate(date);
  const day = timestamp.slice(0, 8);
  const signed = { ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])) };
  signed["x-amz-date"] = timestamp;
  signed["x-amz-content-sha256"] = payloadHash;
  const all = { ...signed, host: target.host };
  const names = Object.keys(all).sort();
  const canonicalHeaders = names.map((name) => `${name}:${all[name].trim().replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = names.join(";");
  const query = [...target.searchParams]
    .map(([k, v]) => [encodePath(k), encodePath(v)])
    .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : x > y ? 1 : 0) : a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  // URL 已经按 WHATWG 规则编码过路径，先解码再按 RFC 3986 重新编码，保证与服务端计算一致。
  const canonicalUri = encodePath(decodeURIComponent(target.pathname));
  const canonicalRequest = [method, canonicalUri, query, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${day}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", timestamp, scope, sha256Hex(canonicalRequest)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), "aws4_request");
  const signature = createHmac("sha256", key).update(stringToSign).digest("hex");
  signed.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return signed;
}

/** 429、408 和 5xx 可以重试；其余 4xx（签名错、无权限、桶不存在）重试也没用。 */
const retryable = (status) => status === 408 || status === 429 || status >= 500;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const objectUrl = (endpoint, bucket, key) => `${endpoint.replace(/\/+$/, "")}/${encodePath(bucket)}/${encodePath(key)}`;

/**
 * 发送一个签名请求，accept 里的状态码直接返回，408、429、5xx、网络错误和超时按指数退避重试，
 * 其余状态码立即失败。每次重试重新签名，避免时间戳过期；每次尝试单独计时（timeoutMs，0 表示不限）。
 */
async function sendSigned({ method, url, key, action, body, headers = {}, credentials, accept, attempts = 4, retryDelayMs = 1000, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch, sleep = defaultSleep, now = () => new Date(), log = console.log }) {
  const payloadHash = sha256Hex(body ?? "");
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const signed = signRequest({ method, url, headers, payloadHash, ...credentials, date: now() });
      const init = { method, headers: signed };
      if (body !== undefined) init.body = body;
      if (timeoutMs > 0) init.signal = AbortSignal.timeout(timeoutMs);
      const response = await fetchImpl(url, init);
      if (accept(response.status)) {
        const data = Buffer.from(await response.arrayBuffer());
        return { status: response.status, headers: response.headers, body: data };
      }
      const text = (await response.text().catch(() => "")).slice(0, 500);
      lastError = new Error(`${action} ${key} 失败：HTTP ${response.status} ${text}`);
      if (!retryable(response.status)) throw Object.assign(lastError, { fatal: true });
    } catch (error) {
      if (error.fatal) throw error;
      // AbortSignal.timeout 触发的是 TimeoutError，和网络错误一样重试。
      lastError = error?.name === "TimeoutError" || error?.name === "AbortError"
        ? new Error(`${action} ${key} 超时（${timeoutMs} 毫秒）`, { cause: error })
        : error;
    }
    if (attempt < attempts) {
      const wait = retryDelayMs * 2 ** (attempt - 1);
      log(`${action} ${key} 第 ${attempt} 次失败（${lastError.message}），${wait} 毫秒后重试`);
      await sleep(wait);
    }
  }
  throw lastError;
}

const isConditional = (headers = {}) => Object.keys(headers).some((name) => ["if-match", "if-none-match"].includes(name.toLowerCase()));

/**
 * PUT 一个对象，失败时按指数退避重试。返回 HTTP 状态码；带 If-Match / If-None-Match 时
 * 412（条件不满足）原样返回给调用方判断，不重试。
 */
export async function putObject({ endpoint, bucket, key, body, headers, ...options }) {
  const conditional = isConditional(headers);
  const response = await sendSigned({ ...options, method: "PUT", url: objectUrl(endpoint, bucket, key), key, action: "上传", body, headers, accept: (status) => (status >= 200 && status < 300) || (conditional && status === 412) });
  return response.status;
}

/** HEAD 一个对象：不存在时返回 null，存在时返回响应头。 */
export async function headObject({ endpoint, bucket, key, ...options }) {
  const response = await sendSigned({ ...options, method: "HEAD", url: objectUrl(endpoint, bucket, key), key, action: "查询", accept: (status) => status === 200 || status === 404 });
  return response.status === 404 ? null : response.headers;
}

/** 去掉弱 ETag 的 W/ 前缀，避免经 Cloudflare 压缩后返回 W/"…" 导致条件写入 If-Match 恒返 412。 */
function strongEtag(etag) {
  if (!etag) return null;
  const trimmed = etag.trim();
  const normalized = trimmed.replace(/^W\//i, "");
  return normalized || null;
}

/** GET 一个对象：不存在时返回 null，存在时返回内容和强 ETag（服务端没给时为 null）。 */
export async function getObject({ endpoint, bucket, key, ...options }) {
  // 要求 identity 编码，避免 Cloudflare 对 JSON 开启 gzip/br 压缩并把强 ETag 降级为弱 ETag。
  const response = await sendSigned({ ...options, method: "GET", url: objectUrl(endpoint, bucket, key), key, action: "读取", headers: { "accept-encoding": "identity" }, accept: (status) => status === 200 || status === 404 });
  return response.status === 404 ? null : { body: response.body, etag: strongEtag(response.headers.get("etag")) };
}

/** 清单里的每个下载地址都必须指向本次上传到 R2 的文件。 */
export function assertManifest({ name, body, version, publicBaseUrl, binaryNames }) {
  let manifest;
  try {
    manifest = JSON.parse(body.toString("utf8"));
  } catch (error) {
    throw new Error(`${name} 不是有效的 JSON：${error.message}`);
  }
  if (manifest.version !== version) throw new Error(`${name} 的版本是 ${manifest.version}，应为 ${version}`);
  const platforms = Object.entries(manifest.platforms ?? {});
  if (platforms.length === 0) throw new Error(`${name} 里没有平台`);
  const prefix = `${publicBaseUrl.replace(/\/+$/, "")}/releases/v${version}/`;
  for (const [platform, { url, signature }] of platforms) {
    if (!signature) throw new Error(`${name} 的 ${platform} 缺少签名`);
    if (typeof url !== "string" || !url.startsWith(prefix)) {
      throw new Error(`${name} 的 ${platform} 地址 ${url} 不在 ${prefix} 下，可能误传了 GitHub 用清单`);
    }
    if (!binaryNames.has(url.slice(prefix.length))) {
      throw new Error(`${name} 的 ${platform} 指向 ${url}，但本次没有上传这个文件`);
    }
  }
}

const OVERWRITE_HINT = "版本目录视为不可变，请递增补丁号重新发版；确实要重传同一版本时设置 R2_ALLOW_OVERWRITE=1（或 --allow-overwrite），上传后按 docs/packaging.md 清除 Cloudflare 边缘缓存";

/**
 * 版本目录不可变：对象不存在时要上传；已存在且 x-amz-meta-sha256 相同时跳过（重跑同一次构建）；
 * 内容不同或是没有哈希元数据的旧对象时报错，除非 allowOverwrite。返回是否需要上传。
 */
async function binaryNeedsUpload({ item, allowOverwrite, ...options }) {
  const existing = await headObject({ ...options, key: item.key });
  if (!existing) return true;
  const remote = existing.get("x-amz-meta-sha256");
  if (remote === item.sha256) return false;
  if (allowOverwrite) return true;
  const detail = remote ? `内容不同（R2 上 sha256 为 ${remote}，本次为 ${item.sha256}）` : "没有 sha256 元数据，无法确认内容相同";
  throw new Error(`R2 上已有 ${item.key}，${detail}。${OVERWRITE_HINT}`);
}

/** 只上传清单时，版本目录里必须已经有本次构建的二进制（第一段已完成），否则清单会指向 404 或别的内容。 */
async function assertBinaryUploaded({ item, ...options }) {
  const existing = await headObject({ ...options, key: item.key });
  if (!existing) throw new Error(`R2 上还没有 ${item.key}，请先用 --only=binaries 上传版本目录`);
  const remote = existing.get("x-amz-meta-sha256");
  if (remote !== item.sha256) {
    throw new Error(`R2 上的 ${item.key} 与本次构建不同（sha256 ${remote ?? "缺失"}，本次为 ${item.sha256}），不能切换清单`);
  }
}

/**
 * 清单不回退：R2 上已有更新的版本时报错，除非 allowRollback。返回写入清单时要带的条件头：
 * 远端没有清单时 If-None-Match: *，有清单时 If-Match: <ETag>；allowRollback 时不检查也不带条件头。
 */
async function assertNoRollback({ item, version, allowRollback, ...options }) {
  if (allowRollback) return {};
  const existing = await getObject({ ...options, key: item.key });
  if (!existing) return { "if-none-match": "*" };
  let remote;
  try {
    remote = JSON.parse(existing.body.toString("utf8")).version;
    assertVersion(remote);
  } catch (error) {
    throw new Error(`无法读出 R2 上 ${item.key} 的版本号（${error.message}）；确认要覆盖时设置 R2_ALLOW_ROLLBACK=1（或 --allow-rollback）`);
  }
  if (compareVersions(version, remote) < 0) {
    throw new Error(`R2 上的 ${item.key} 已是 ${remote}，比本次的 ${version} 新，拒绝回退；确实要回退时设置 R2_ALLOW_ROLLBACK=1（或 --allow-rollback）`);
  }
  return existing.etag ? { "if-match": existing.etag } : {};
}

/**
 * 条件写入收到 412：可能是上次尝试其实已经写入（响应超时后重试），也可能是别的发布并发写了。
 * 重新读远端，内容与本次相同就当作成功，否则报冲突。
 */
async function confirmAfterConflict({ item, ...options }) {
  if (item.kind === "binary") {
    const existing = await headObject({ ...options, key: item.key });
    const remote = existing?.get("x-amz-meta-sha256");
    if (remote === item.sha256) return;
    throw new Error(`写入 ${item.key} 时条件不满足（HTTP 412）：检查之后有别的发布写入了内容不同的对象（R2 上 sha256 为 ${remote ?? "缺失"}，本次为 ${item.sha256}），拒绝覆盖。${OVERWRITE_HINT}`);
  }
  const existing = await getObject({ ...options, key: item.key });
  if (existing && existing.body.equals(item.body)) return;
  throw new Error(`写入 ${item.key} 时条件不满足（HTTP 412）：检查之后有别的发布修改了清单，拒绝覆盖；请确认 R2 上的清单后重跑`);
}

/**
 * 按 ADR 0007 的顺序上传：先全部二进制，后清单。返回实际上传的对象键，按上传顺序排列
 * （内容相同而跳过的二进制不算）。files 是本地路径列表；本地校验失败都在第一次网络请求之前抛出。
 * only 为 "binaries" 或 "manifests" 时只上传这一段，但两类文件都必须给齐并通过校验。
 */
export async function uploadRelease({ files, version, endpoint, bucket, publicBaseUrl, credentials, only = "all", allowOverwrite = false, allowRollback = false, readFileImpl = readFile, ...options }) {
  assertVersion(version);
  if (!ONLY.has(only)) throw new Error(`--only 只能是 binaries 或 manifests：${only}`);
  if (files.length === 0) throw new Error("没有要上传的文件");
  const log = options.log ?? console.log;
  const items = [];
  const keys = new Set();
  for (const path of files) {
    const name = basename(path);
    const object = objectFor(name, version);
    if (keys.has(object.key)) throw new Error(`重复的对象：${object.key}`);
    keys.add(object.key);
    const body = await readFileImpl(path);
    items.push({ path, name, ...object, body, sha256: sha256Hex(body) });
  }
  const binaries = items.filter((item) => item.kind === "binary");
  const manifests = items.filter((item) => item.kind === "manifest");
  if (binaries.length === 0) throw new Error("没有安装包或更新包，不能只上传清单");
  if (manifests.length === 0 && only !== "all") throw new Error("分段上传也要给出 R2 用清单，先在本地校验");
  const binaryNames = new Set(binaries.map((item) => item.name));
  for (const item of manifests) assertManifest({ ...item, version, publicBaseUrl, binaryNames });

  const remote = { endpoint, bucket, credentials, ...options };
  const uploadBinaries = only !== "manifests";
  const uploadManifests = only !== "binaries";
  // 先做完全部远端检查再写，冲突时一个对象都不动。只要传了清单（含第一段 --only=binaries），
  // 就先检查回退，避免旧分支误发版时先改了版本目录和 GitHub Release 到第三段才报错；
  // 只补传历史二进制时不传清单文件，不受影响。
  const conditions = new Map();
  for (const item of manifests) conditions.set(item, await assertNoRollback({ ...remote, item, version, allowRollback }));
  const pending = [];
  if (uploadBinaries) {
    for (const item of binaries) {
      if (await binaryNeedsUpload({ ...remote, item, allowOverwrite })) pending.push(item);
      else log(`R2 上已有内容相同的 ${item.key}，跳过`);
    }
  } else {
    for (const item of binaries) await assertBinaryUploaded({ ...remote, item });
  }
  if (uploadManifests) pending.push(...manifests);

  const uploaded = [];
  for (const item of pending) {
    let headers;
    if (item.kind === "binary") {
      // binaryNeedsUpload 只在对象不存在或 allowOverwrite 时放行，所以不放行覆盖时要求对象仍不存在。
      headers = { ...item.headers, "x-amz-meta-sha256": item.sha256 };
      if (!allowOverwrite) headers["if-none-match"] = "*";
    } else {
      // 刚传过二进制时可能已过去好几分钟，重新检查回退并取最新的 ETag。
      if (uploaded.length > 0) conditions.set(item, await assertNoRollback({ ...remote, item, version, allowRollback }));
      headers = { ...item.headers, ...conditions.get(item) };
    }
    const status = await putObject({ ...remote, key: item.key, body: item.body, headers });
    if (status === 412) {
      await confirmAfterConflict({ ...remote, item });
      log(`R2 上的 ${item.key} 已是本次的内容（条件写入返回 412），视为已上传`);
    } else {
      log(`已上传 ${item.key}（${item.body.length} 字节）`);
    }
    uploaded.push(item.key);
  }
  return uploaded;
}

/** 解析命令行：--only=…、--allow-overwrite、--allow-rollback，其余是文件。 */
export function parseArgs(argv, env = {}) {
  const options = {
    files: [],
    only: "all",
    allowOverwrite: env.R2_ALLOW_OVERWRITE === "1",
    allowRollback: env.R2_ALLOW_ROLLBACK === "1",
  };
  for (const arg of argv) {
    if (arg.startsWith("--only=")) options.only = arg.slice("--only=".length);
    else if (arg === "--allow-overwrite") options.allowOverwrite = true;
    else if (arg === "--allow-rollback") options.allowRollback = true;
    else if (arg.startsWith("--")) throw new Error(`不认识的参数：${arg}`);
    else options.files.push(arg);
  }
  if (!ONLY.has(options.only)) throw new Error(`--only 只能是 binaries 或 manifests：${options.only}`);
  return options;
}

async function main() {
  const env = process.env;
  const missing = ["VERSION", "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"].filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`缺少环境变量：${missing.join("、")}（R2 凭证见 docs/packaging.md）`);
  await uploadRelease({
    ...parseArgs(process.argv.slice(2), env),
    version: env.VERSION,
    // R2_ENDPOINT 只给本地联调用；CI 使用账号的标准 S3 端点。
    endpoint: env.R2_ENDPOINT || `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    bucket: env.R2_BUCKET || DEFAULT_BUCKET,
    publicBaseUrl: env.R2_PUBLIC_BASE_URL || DEFAULT_PUBLIC_BASE_URL,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`::error::${error.message}`);
    process.exit(1);
  });
}
