// 把一次发版的安装包、更新包和 R2 用更新清单上传到 Cloudflare R2（见 docs/adr/0007-r2-release-distribution.md）。
// 零依赖：原生 fetch + node:crypto 实现 S3 SigV4 PUT，macOS 与 Windows runner 共用。
//
// 用法：VERSION=0.1.2 R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... \
//   [R2_BUCKET=sticker-manager-releases] [R2_PUBLIC_BASE_URL=https://dl.wjiajian.dpdns.org] \
//   node .github/scripts/r2-upload.mjs <安装包或更新包…> <R2 用的 latest*.json…>
//
// - 安装包和更新包上传到 releases/v<版本>/，文件名必须以 sticker-manager_<版本>_ 开头；
// - latest.json / latest-windows.json 上传到 releases/latest/，必须是 R2 用清单（url 指向
//   R2_PUBLIC_BASE_URL/releases/v<版本>/ 下本次上传的文件），防止误传 GitHub 用清单；
// - 先传完全部二进制，全部成功后才传清单；任一二进制失败就不传清单，客户端不会读到指向 404 的新清单。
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
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version ?? "")) throw new Error(`版本号不合法：${version}`);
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

/** PUT 一个对象，失败时按指数退避重试；每次重试重新签名，避免时间戳过期。 */
export async function putObject({ endpoint, bucket, key, body, headers, credentials, attempts = 4, retryDelayMs = 1000, fetchImpl = fetch, sleep = defaultSleep, log = console.log }) {
  const url = `${endpoint.replace(/\/+$/, "")}/${encodePath(bucket)}/${encodePath(key)}`;
  const payloadHash = sha256Hex(body);
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const signed = signRequest({ method: "PUT", url, headers, payloadHash, ...credentials });
      const response = await fetchImpl(url, { method: "PUT", headers: signed, body });
      if (response.ok) {
        await response.arrayBuffer().catch(() => {});
        return;
      }
      const text = (await response.text().catch(() => "")).slice(0, 500);
      lastError = new Error(`上传 ${key} 失败：HTTP ${response.status} ${text}`);
      if (!retryable(response.status)) throw Object.assign(lastError, { fatal: true });
    } catch (error) {
      if (error.fatal) throw error;
      lastError = error;
    }
    if (attempt < attempts) {
      const wait = retryDelayMs * 2 ** (attempt - 1);
      log(`上传 ${key} 第 ${attempt} 次失败（${lastError.message}），${wait} 毫秒后重试`);
      await sleep(wait);
    }
  }
  throw lastError;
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

/**
 * 按 ADR 0007 的顺序上传：先全部二进制，后清单。返回已上传的对象键，按上传顺序排列。
 * files 是本地路径列表；任何校验失败都在第一次网络请求之前抛出。
 */
export async function uploadRelease({ files, version, endpoint, bucket, publicBaseUrl, credentials, readFileImpl = readFile, ...options }) {
  assertVersion(version);
  if (files.length === 0) throw new Error("没有要上传的文件");
  const items = [];
  const keys = new Set();
  for (const path of files) {
    const name = basename(path);
    const object = objectFor(name, version);
    if (keys.has(object.key)) throw new Error(`重复的对象：${object.key}`);
    keys.add(object.key);
    items.push({ path, name, ...object, body: await readFileImpl(path) });
  }
  const binaries = items.filter((item) => item.kind === "binary");
  const manifests = items.filter((item) => item.kind === "manifest");
  if (binaries.length === 0) throw new Error("没有安装包或更新包，不能只上传清单");
  const binaryNames = new Set(binaries.map((item) => item.name));
  for (const item of manifests) assertManifest({ ...item, version, publicBaseUrl, binaryNames });

  const uploaded = [];
  for (const item of [...binaries, ...manifests]) {
    await putObject({ endpoint, bucket, key: item.key, body: item.body, headers: item.headers, credentials, ...options });
    uploaded.push(item.key);
    (options.log ?? console.log)(`已上传 ${item.key}（${item.body.length} 字节）`);
  }
  return uploaded;
}

async function main() {
  const env = process.env;
  const missing = ["VERSION", "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"].filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`缺少环境变量：${missing.join("、")}（R2 凭证见 docs/packaging.md）`);
  const files = process.argv.slice(2);
  await uploadRelease({
    files,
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
