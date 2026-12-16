import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { compareVersions, objectFor, parseArgs, putObject, signRequest, uploadRelease } from "./r2-upload.mjs";

const script = fileURLToPath(new URL("./r2-upload.mjs", import.meta.url));
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const EMPTY_SHA256 = sha256("");
const PUBLIC = "https://dl.example.com";
const credentials = { accessKeyId: "test-key", secretAccessKey: "test-secret" };
const quiet = () => {};
/** 每次调用前进一秒的时钟，让同一请求的每次重试签出不同的 x-amz-date。 */
const tickingClock = (start = Date.parse("2026-01-02T03:04:05Z")) => {
  let calls = 0;
  return () => new Date(start + 1000 * calls++);
};

// AWS S3 文档里 SigV4 的示例（Signature Version 4 › Examples），独立校验签名算法。
test("SigV4 matches the AWS S3 documentation examples", () => {
  const aws = {
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    region: "us-east-1",
    date: new Date("2013-05-24T00:00:00Z"),
  };
  const put = signRequest({
    ...aws,
    method: "PUT",
    url: "https://examplebucket.s3.amazonaws.com/test$file.text",
    headers: { Date: "Fri, 24 May 2013 00:00:00 GMT", "x-amz-storage-class": "REDUCED_REDUNDANCY" },
    payloadHash: sha256("Welcome to Amazon S3."),
  });
  assert.equal(
    put.authorization,
    "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
      "SignedHeaders=date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class, " +
      "Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd",
  );
  assert.equal(put["x-amz-date"], "20130524T000000Z");
  assert.equal(put["x-amz-content-sha256"], "44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072");

  const get = signRequest({
    ...aws,
    method: "GET",
    url: "https://examplebucket.s3.amazonaws.com/test.txt",
    headers: { Range: "bytes=0-9" },
    payloadHash: EMPTY_SHA256,
  });
  assert.match(get.authorization, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);

  const query = signRequest({ ...aws, method: "GET", url: "https://examplebucket.s3.amazonaws.com/?lifecycle", payloadHash: EMPTY_SHA256 });
  assert.match(query.authorization, /Signature=fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543$/);
});

test("SigV4 uses the R2 region and service by default", () => {
  const signed = signRequest({ method: "PUT", url: "https://acct.r2.cloudflarestorage.com/b/k", payloadHash: EMPTY_SHA256, ...credentials, date: new Date("2026-01-02T03:04:05Z") });
  assert.match(signed.authorization, /Credential=test-key\/20260102\/auto\/s3\/aws4_request/);
  assert.equal(signed["x-amz-date"], "20260102T030405Z");
});

test("object keys and HTTP headers follow ADR 0007", () => {
  const immutable = "public, max-age=31536000, immutable";
  assert.deepEqual(objectFor("sticker-manager_1.2.3_aarch64.dmg", "1.2.3"), {
    kind: "binary",
    key: "releases/v1.2.3/sticker-manager_1.2.3_aarch64.dmg",
    headers: {
      "content-type": "application/x-apple-diskimage",
      "cache-control": immutable,
      "content-disposition": 'attachment; filename="sticker-manager_1.2.3_aarch64.dmg"',
    },
  });
  assert.deepEqual(objectFor("sticker-manager_1.2.3_aarch64.app.tar.gz", "1.2.3").headers, {
    "content-type": "application/gzip",
    "cache-control": immutable,
  });
  assert.deepEqual(objectFor("sticker-manager_1.2.3_x64-setup.exe", "1.2.3").headers, {
    "content-type": "application/vnd.microsoft.portable-executable",
    "cache-control": immutable,
    "content-disposition": 'attachment; filename="sticker-manager_1.2.3_x64-setup.exe"',
  });
  assert.deepEqual(objectFor("sticker-manager_1.2.3_windows-x64-portable.zip", "1.2.3").headers, {
    "content-type": "application/zip",
    "cache-control": immutable,
    "content-disposition": 'attachment; filename="sticker-manager_1.2.3_windows-x64-portable.zip"',
  });
  for (const name of ["latest.json", "latest-windows.json"]) {
    assert.deepEqual(objectFor(name, "1.2.3"), {
      kind: "manifest",
      key: `releases/latest/${name}`,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=60, s-maxage=60" },
    });
  }
  assert.throws(() => objectFor("sticker-manager_1.2.3_aarch64.app.tar.gz.sig", "1.2.3"), /不支持/);
  assert.throws(() => objectFor("release-notes.md", "1.2.3"), /不支持/);
  assert.throws(() => objectFor("sticker-manager_1.2.2_aarch64.dmg", "1.2.3"), /不属于版本/);
  assert.throws(() => objectFor("latest.json", "../1"), /版本号不合法/);
  assert.throws(() => objectFor("other.json", "1.2.3"), /不支持/);
});

/**
 * 本地 S3 模拟服务：记录请求、按收到的头重新计算签名。respond 返回状态码，或
 * { status, headers, body }；不传 respond 时用 store() 模拟一个空桶。
 */
async function withServer(respond, run) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const signedNames = /SignedHeaders=([^,]+)/.exec(req.headers.authorization ?? "")?.[1].split(";") ?? [];
      const headers = Object.fromEntries(
        signedNames.filter((n) => !["host", "x-amz-date", "x-amz-content-sha256"].includes(n)).map((n) => [n, req.headers[n]]),
      );
      const stamp = req.headers["x-amz-date"] ?? "";
      const date = new Date(`${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`);
      const expected = signRequest({
        method: req.method,
        url: `http://${req.headers.host}${req.url}`,
        headers,
        payloadHash: req.headers["x-amz-content-sha256"],
        ...credentials,
        date,
      }).authorization;
      const request = {
        method: req.method,
        path: decodeURIComponent(req.url),
        headers: req.headers,
        bodyHashOk: sha256(body) === req.headers["x-amz-content-sha256"],
        signatureOk: expected === req.headers.authorization,
        body,
      };
      requests.push(request);
      const reply = respond(request, requests);
      const { status, headers: replyHeaders = {}, body: replyBody } = typeof reply === "number" ? { status: reply } : reply;
      res.statusCode = status;
      for (const [name, value] of Object.entries(replyHeaders)) res.setHeader(name, value);
      res.end(req.method === "HEAD" ? undefined : replyBody ?? (status < 300 ? "" : "<Error/>"));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run({ endpoint: `http://127.0.0.1:${server.address().port}`, requests });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/**
 * 内存里的桶：PUT 记下内容和 x-amz-meta-sha256，HEAD/GET 按记录回答，ETag 是内容的 sha256。
 * PUT 遵守 If-None-Match: * 和 If-Match，条件不满足时返回 412。overrides 可以预置对象或改写某个请求。
 */
function store(objects = new Map(), override = () => undefined) {
  const etagOf = (object) => `"${sha256(object.body)}"`;
  const respond = (request, all) => {
    const custom = override(request, all);
    if (custom !== undefined) return custom;
    const object = objects.get(request.path);
    if (request.method === "PUT") {
      const ifNoneMatch = request.headers["if-none-match"];
      const ifMatch = request.headers["if-match"];
      if (ifNoneMatch === "*" && object) return 412;
      if (ifMatch !== undefined && (!object || etagOf(object) !== ifMatch)) return 412;
      const stored = { body: request.body, sha256: request.headers["x-amz-meta-sha256"] };
      objects.set(request.path, stored);
      return { status: 200, headers: { etag: etagOf(stored) } };
    }
    if (!object) return 404;
    const headers = { etag: etagOf(object), ...(object.sha256 ? { "x-amz-meta-sha256": object.sha256 } : {}) };
    return { status: 200, headers, body: object.body };
  };
  respond.objects = objects;
  return respond;
}
const DMG_KEY = "/bucket/releases/v1.2.3/sticker-manager_1.2.3_aarch64.dmg";
const ARCHIVE_KEY = "/bucket/releases/v1.2.3/sticker-manager_1.2.3_aarch64.app.tar.gz";
const MANIFEST_KEY = "/bucket/releases/latest/latest.json";
const puts = (requests) => requests.filter((r) => r.method === "PUT").map((r) => r.path);

/** 在专用临时目录里放一次 macOS 发版的文件，跑完后只清除这个目录。 */
async function withRelease(run, { manifestUrl } = {}) {
  const root = mkdtempSync(join(tmpdir(), "sticker-r2-upload-"));
  try {
    const dmg = join(root, "sticker-manager_1.2.3_aarch64.dmg");
    const archive = join(root, "sticker-manager_1.2.3_aarch64.app.tar.gz");
    const manifest = join(root, "latest.json");
    writeFileSync(dmg, "dmg bytes");
    writeFileSync(archive, "archive bytes");
    const url = manifestUrl ?? `${PUBLIC}/releases/v1.2.3/sticker-manager_1.2.3_aarch64.app.tar.gz`;
    writeFileSync(manifest, JSON.stringify({ version: "1.2.3", notes: "n", platforms: { "darwin-aarch64": { signature: "sig", url } } }));
    // 故意把清单放在最前面，验证上传顺序不依赖参数顺序。
    await run({ root, files: [manifest, dmg, archive] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const upload = (endpoint, files, extra = {}) =>
  uploadRelease({ files, version: "1.2.3", endpoint, bucket: "bucket", publicBaseUrl: PUBLIC, credentials, retryDelayMs: 0, log: quiet, ...extra });

test("uploads all binaries before the manifest with signed, verified requests", async () => {
  await withServer(store(), async ({ endpoint, requests }) => {
    await withRelease(async ({ files }) => {
      const keys = await upload(endpoint, files);
      assert.deepEqual(keys, [
        "releases/v1.2.3/sticker-manager_1.2.3_aarch64.dmg",
        "releases/v1.2.3/sticker-manager_1.2.3_aarch64.app.tar.gz",
        "releases/latest/latest.json",
      ]);
      assert.deepEqual(requests.map((r) => `${r.method} ${r.path}`), [
        `GET ${MANIFEST_KEY}`,
        `HEAD ${DMG_KEY}`,
        `HEAD ${ARCHIVE_KEY}`,
        `PUT ${DMG_KEY}`,
        `PUT ${ARCHIVE_KEY}`,
        // 传完二进制后重新检查清单，拿到写入时用的最新条件。
        `GET ${MANIFEST_KEY}`,
        `PUT ${MANIFEST_KEY}`,
      ]);
      for (const request of requests) {
        assert.ok(request.signatureOk, `signature of ${request.method} ${request.path}`);
        assert.ok(request.bodyHashOk, `x-amz-content-sha256 of ${request.method} ${request.path}`);
      }
      const [dmg, archive, manifest] = requests.filter((r) => r.method === "PUT");
      for (const binary of [dmg, archive]) {
        assert.match(binary.headers.authorization, /SignedHeaders=cache-control;(content-disposition;)?content-type;host;if-none-match;x-amz-content-sha256;x-amz-date;x-amz-meta-sha256,/);
        assert.equal(binary.headers["x-amz-meta-sha256"], sha256(binary.body));
        assert.equal(binary.headers["if-none-match"], "*");
      }
      assert.match(manifest.headers.authorization, /SignedHeaders=cache-control;content-type;host;if-none-match;x-amz-content-sha256;x-amz-date,/);
      assert.equal(manifest.headers["if-none-match"], "*", "no live manifest yet, so the write requires it to stay absent");
      assert.equal(manifest.headers["x-amz-meta-sha256"], undefined);
      assert.equal(dmg.body.toString(), "dmg bytes");
      assert.equal(dmg.headers["content-type"], "application/x-apple-diskimage");
      assert.equal(dmg.headers["content-disposition"], 'attachment; filename="sticker-manager_1.2.3_aarch64.dmg"');
      assert.equal(dmg.headers["cache-control"], "public, max-age=31536000, immutable");
      assert.equal(archive.headers["content-type"], "application/gzip");
      assert.equal(archive.headers["content-disposition"], undefined);
      assert.equal(manifest.headers["content-type"], "application/json; charset=utf-8");
      assert.equal(manifest.headers["cache-control"], "public, max-age=60, s-maxage=60");
    });
  });
});

test("a failed binary upload never uploads the manifest", async () => {
  const respond = store(new Map(), (request) => (request.method === "PUT" && request.path === ARCHIVE_KEY ? 403 : undefined));
  await withServer(respond, async ({ endpoint, requests }) => {
    await withRelease(async ({ files }) => {
      await assert.rejects(upload(endpoint, files), /HTTP 403/);
      assert.deepEqual(puts(requests), [DMG_KEY, ARCHIVE_KEY], "403 is not retried and latest.json is never sent");
    });
  });
});

test("retries 5xx and 429 with fresh signatures, then gives up", async () => {
  await withServer(store(new Map(), (request, all) => {
    if (request.method !== "PUT") return undefined;
    const count = all.filter((r) => r.method === "PUT" && r.path === request.path).length;
    if (request.path.endsWith(".dmg")) return count === 1 ? 500 : count === 2 ? 429 : 200;
    if (request.path.endsWith(".app.tar.gz")) return 503;
    return 200;
  }), async ({ endpoint, requests }) => {
    await withRelease(async ({ files }) => {
      const log = [];
      await assert.rejects(upload(endpoint, files, { attempts: 3, now: tickingClock(), log: (line) => log.push(line) }), /HTTP 503/);
      const paths = puts(requests).map((path) => path.replace("/bucket/releases/v1.2.3/sticker-manager_1.2.3_aarch64", ""));
      assert.deepEqual(paths, [".dmg", ".dmg", ".dmg", ".app.tar.gz", ".app.tar.gz", ".app.tar.gz"]);
      assert.ok(requests.every((r) => r.signatureOk));
      for (const key of [DMG_KEY, ARCHIVE_KEY]) {
        const attempts = requests.filter((r) => r.method === "PUT" && r.path === key);
        assert.equal(new Set(attempts.map((r) => r.headers["x-amz-date"])).size, 3, `fresh x-amz-date per retry of ${key}`);
        assert.equal(new Set(attempts.map((r) => r.headers.authorization)).size, 3, `fresh signature per retry of ${key}`);
      }
      assert.equal(log.filter((line) => line.includes("后重试")).length, 4);
    });
  });
});

test("retries network errors with exponential backoff", async () => {
  let calls = 0;
  const delays = [];
  await putObject({
    endpoint: "https://acct.r2.cloudflarestorage.com",
    bucket: "bucket",
    key: "releases/latest/latest.json",
    body: Buffer.from("{}"),
    headers: {},
    credentials,
    attempts: 4,
    retryDelayMs: 100,
    log: quiet,
    sleep: async (ms) => delays.push(ms),
    fetchImpl: async (url, init) => {
      calls++;
      assert.equal(url, "https://acct.r2.cloudflarestorage.com/bucket/releases/latest/latest.json");
      assert.equal(init.headers["x-amz-content-sha256"], sha256("{}"));
      if (calls < 3) throw new TypeError("fetch failed");
      return new Response("", { status: 200 });
    },
  });
  assert.equal(calls, 3);
  assert.deepEqual(delays, [100, 200]);
});

function stalledRequest(init) {
  return new Promise((_, reject) => {
    // AbortSignal.timeout() 的定时器是 unref 的；真实请求靠打开的 socket 保活事件循环，
    // 这里用 ref 定时器模拟未结束的连接，避免 Windows 上事件循环在超时前提前退出。
    const keepAlive = setTimeout(() => {}, 60_000);
    init.signal.addEventListener(
      "abort",
      () => {
        clearTimeout(keepAlive);
        reject(init.signal.reason);
      },
      { once: true },
    );
  });
}

test("a stalled request times out and is retried with a fresh signature", async () => {
  const signatures = [];
  const dates = [];
  const delays = [];
  await putObject({
    endpoint: "https://acct.r2.cloudflarestorage.com",
    bucket: "bucket",
    key: "releases/v1.2.3/a.dmg",
    body: Buffer.from("x"),
    headers: {},
    credentials,
    attempts: 3,
    retryDelayMs: 10,
    timeoutMs: 20,
    log: quiet,
    now: tickingClock(),
    sleep: async (ms) => delays.push(ms),
    fetchImpl: (url, init) => {
      assert.ok(init.signal instanceof AbortSignal, "each attempt carries an abort signal");
      signatures.push(init.headers.authorization);
      dates.push(init.headers["x-amz-date"]);
      if (signatures.length === 3) return Promise.resolve(new Response("", { status: 200 }));
      return stalledRequest(init);
    },
  });
  assert.equal(signatures.length, 3);
  assert.equal(new Set(signatures).size, 3, "every retry is signed afresh");
  assert.equal(new Set(dates).size, 3);
  assert.deepEqual(delays, [10, 20]);
});

test("gives up after every attempt times out", async () => {
  const log = [];
  let calls = 0;
  await assert.rejects(
    putObject({
      endpoint: "https://acct.r2.cloudflarestorage.com",
      bucket: "bucket",
      key: "releases/v1.2.3/a.dmg",
      body: Buffer.from("x"),
      headers: {},
      credentials,
      attempts: 2,
      retryDelayMs: 0,
      timeoutMs: 10,
      log: (line) => log.push(line),
      sleep: async () => {},
      fetchImpl: (url, init) => {
        calls++;
        return stalledRequest(init);
      },
    }),
    /上传 releases\/v1.2.3\/a.dmg 超时（10 毫秒）/,
  );
  assert.equal(calls, 2);
  assert.match(log[0], /超时/);
});

test("timeoutMs 0 sends no abort signal", async () => {
  await putObject({
    endpoint: "https://acct.r2.cloudflarestorage.com",
    bucket: "bucket",
    key: "k",
    body: Buffer.from("x"),
    headers: {},
    credentials,
    timeoutMs: 0,
    log: quiet,
    fetchImpl: async (url, init) => {
      assert.equal(init.signal, undefined);
      return new Response("", { status: 200 });
    },
  });
});

test("--only=binaries uploads the version directory but not the manifest", async () => {
  await withServer(store(), async ({ endpoint, requests }) => {
    await withRelease(async ({ files }) => {
      const keys = await upload(endpoint, files, { only: "binaries" });
      assert.deepEqual(keys, ["releases/v1.2.3/sticker-manager_1.2.3_aarch64.dmg", "releases/v1.2.3/sticker-manager_1.2.3_aarch64.app.tar.gz"]);
      assert.ok(requests.some((r) => r.method === "GET" && r.path === MANIFEST_KEY), "the manifest is checked against rollback upfront");
      assert.ok(!puts(requests).includes(MANIFEST_KEY), "the manifest is not written");
    });
  });
});

test("--only=manifests promotes the manifest after the binaries are on R2", async () => {
  const respond = store();
  await withServer(respond, async ({ endpoint, requests }) => {
    await withRelease(async ({ files }) => {
      await assert.rejects(upload(endpoint, files, { only: "manifests" }), /请先用 --only=binaries/);
      assert.deepEqual(puts(requests), []);
      await upload(endpoint, files, { only: "binaries" });
      requests.length = 0;
      assert.deepEqual(await upload(endpoint, files, { only: "manifests" }), ["releases/latest/latest.json"]);
      assert.deepEqual(puts(requests), [MANIFEST_KEY]);
      // 版本目录里的内容换了（例如别的构建覆盖过），不切换清单。
      respond.objects.set(ARCHIVE_KEY, { body: Buffer.from("other"), sha256: sha256("other") });
      await assert.rejects(upload(endpoint, files, { only: "manifests" }), /与本次构建不同/);
    });
  });
});

test("staged uploads still validate every manifest before any request", async () => {
  await withServer(store(), async ({ endpoint, requests }) => {
    await withRelease(async ({ files }) => {
      await assert.rejects(upload(endpoint, files, { only: "binaries" }), /GitHub/);
      await assert.rejects(upload(endpoint, files.filter((f) => !f.endsWith(".json")), { only: "binaries" }), /也要给出 R2 用清单/);
      await assert.rejects(upload(endpoint, files, { only: "everything" }), /--only/);
      assert.equal(requests.length, 0);
    }, { manifestUrl: "https://github.com/o/r/releases/download/v1.2.3/sticker-manager_1.2.3_aarch64.app.tar.gz" });
  });
});

test("re-running the same build skips identical binaries", async () => {
  const respond = store();
  await withServer(respond, async ({ endpoint, requests }) => {
    await withRelease(async ({ files }) => {
      await upload(endpoint, files);
      requests.length = 0;
      const log = [];
      assert.deepEqual(await upload(endpoint, files, { log: (line) => log.push(line) }), ["releases/latest/latest.json"]);
      assert.deepEqual(puts(requests), [MANIFEST_KEY]);
      assert.equal(log.filter((line) => line.includes("跳过")).length, 2);
    });
  });
});

test("refuses to overwrite a binary with different bytes unless allowed", async () => {
  for (const existing of [{ body: Buffer.from("old dmg"), sha256: sha256("old dmg") }, { body: Buffer.from("legacy"), sha256: undefined }]) {
    const respond = store(new Map([[DMG_KEY, existing]]));
    await withServer(respond, async ({ endpoint, requests }) => {
      await withRelease(async ({ files }) => {
        await assert.rejects(upload(endpoint, files), /R2_ALLOW_OVERWRITE=1/);
        assert.deepEqual(puts(requests), [], "nothing is written after a conflict");
        const keys = await upload(endpoint, files, { allowOverwrite: true });
        assert.equal(keys.length, 3);
        assert.equal(respond.objects.get(DMG_KEY).body.toString(), "dmg bytes");
        assert.equal(respond.objects.get(DMG_KEY).sha256, sha256("dmg bytes"));
      });
    });
  }
});

test("refuses to roll the manifest back to an older version unless allowed", async () => {
  const newer = JSON.stringify({ version: "1.3.0" });
  const respond = store(new Map([[MANIFEST_KEY, { body: Buffer.from(newer) }]]));
  await withServer(respond, async ({ endpoint, requests }) => {
    await withRelease(async ({ files }) => {
      await assert.rejects(upload(endpoint, files), /已是 1\.3\.0.*拒绝回退.*R2_ALLOW_ROLLBACK=1/);
      await assert.rejects(upload(endpoint, files, { only: "binaries" }), /拒绝回退/);
      await assert.rejects(upload(endpoint, files, { only: "manifests" }), /拒绝回退/);
      assert.deepEqual(puts(requests), [], "the rollback check runs before any upload in every stage");
      // 只补传历史二进制（不传清单文件）不碰 releases/latest/，所以允许上传版本目录。
      assert.equal((await upload(endpoint, files.filter((f) => !f.endsWith(".json")))).length, 2);
      assert.deepEqual(await upload(endpoint, files, { only: "manifests", allowRollback: true }), ["releases/latest/latest.json"]);
      assert.equal(JSON.parse(respond.objects.get(MANIFEST_KEY).body).version, "1.2.3");
    });
  });
});

test("allows promoting the same or a newer manifest version", async () => {
  for (const live of ["1.2.3", "1.2.2", "1.2.3-beta.1", "0.9.10"]) {
    const respond = store(new Map([[MANIFEST_KEY, { body: Buffer.from(JSON.stringify({ version: live })) }]]));
    await withServer(respond, async ({ endpoint }) => {
      await withRelease(async ({ files }) => {
        assert.equal((await upload(endpoint, files)).length, 3, `live ${live}`);
      });
    });
  }
  const broken = store(new Map([[MANIFEST_KEY, { body: Buffer.from("not json") }]]));
  await withServer(broken, async ({ endpoint }) => {
    await withRelease(async ({ files }) => {
      await assert.rejects(upload(endpoint, files), /无法读出/);
      assert.equal((await upload(endpoint, files, { allowRollback: true })).length, 3);
    });
  });
});

test("HEAD and GET are retried on 5xx and fail fast on 403", async () => {
  await withServer(store(new Map(), (request, all) => {
    if (request.method === "GET") return all.filter((r) => r.method === "GET").length === 1 ? 502 : undefined;
    if (request.method === "HEAD" && request.path === DMG_KEY) return all.filter((r) => r.method === "HEAD" && r.path === DMG_KEY).length === 1 ? 502 : undefined;
    if (request.method === "HEAD" && request.path === ARCHIVE_KEY) return 403;
    return undefined;
  }), async ({ endpoint, requests }) => {
    await withRelease(async ({ files }) => {
      await assert.rejects(upload(endpoint, files), /查询 releases\/v1.2.3\/sticker-manager_1.2.3_aarch64.app.tar.gz 失败：HTTP 403/);
      assert.equal(requests.filter((r) => r.method === "GET").length, 2);
      assert.equal(requests.filter((r) => r.method === "HEAD" && r.path === DMG_KEY).length, 2, "HEAD is retried after a 502");
      assert.equal(requests.filter((r) => r.method === "HEAD" && r.path === ARCHIVE_KEY).length, 1, "HEAD fails fast on 403");
      assert.deepEqual(puts(requests), []);
    });
  });
});

test("compares versions per SemVer 2.0", () => {
  const ordered = ["0.9.10", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "1.10.0", "10.0.0"];
  for (let i = 0; i < ordered.length; i++) {
    assert.equal(compareVersions(ordered[i], ordered[i]), 0);
    for (let j = i + 1; j < ordered.length; j++) {
      assert.ok(compareVersions(ordered[i], ordered[j]) < 0, `${ordered[i]} < ${ordered[j]}`);
      assert.ok(compareVersions(ordered[j], ordered[i]) > 0, `${ordered[j]} > ${ordered[i]}`);
    }
  }
  assert.throws(() => compareVersions("1.2.3x", "1.2.3"), /版本号不合法/);
});

test("versions follow strict SemVer 2.0 syntax", () => {
  for (const version of ["0.0.0", "1.2.3", "1.2.3-0", "1.2.3-0a", "1.2.3-rc.0", "1.2.3-alpha-1.x-y", "10.20.30"]) {
    assert.equal(compareVersions(version, version), 0, version);
  }
  for (const version of ["01.2.3", "1.02.3", "1.2.03", "1.2.3-01", "1.2.3-rc.01", "1.2.3-..", "1.2.3-.1", "1.2.3-1.", "1.2.3-", "1.2.3+build", "1.2.3-a+b"]) {
    assert.throws(() => compareVersions(version, "1.2.3"), /版本号不合法/, version);
  }
});

test("a binary created by someone else between HEAD and PUT is a conflict unless identical", async () => {
  for (const [label, racer, ok] of [["different", "racing bytes", false], ["identical", "dmg bytes", true]]) {
    const objects = new Map();
    let raced = false;
    const respond = store(objects, (request) => {
      if (request.method === "PUT" && request.path === DMG_KEY && !raced) {
        raced = true;
        objects.set(DMG_KEY, { body: Buffer.from(racer), sha256: sha256(racer) });
      }
      return undefined;
    });
    await withServer(respond, async ({ endpoint, requests }) => {
      await withRelease(async ({ files }) => {
        if (ok) {
          assert.equal((await upload(endpoint, files)).length, 3, label);
          assert.ok(requests.some((r) => r.method === "HEAD" && r.path === DMG_KEY && requests.indexOf(r) > 2), "re-checked after 412");
        } else {
          await assert.rejects(upload(endpoint, files), /HTTP 412.*sha256/);
          assert.equal(objects.get(DMG_KEY).body.toString(), racer, "the concurrent object is kept");
          assert.ok(!puts(requests).includes(MANIFEST_KEY), "the manifest is not written after a conflict");
        }
        assert.equal(requests.find((r) => r.method === "PUT" && r.path === DMG_KEY).headers["if-none-match"], "*");
      });
    });
  }
});

test("a manifest changed between GET and PUT is a conflict unless identical", async () => {
  const live = Buffer.from(JSON.stringify({ version: "1.2.2" }));
  for (const [label, sameBytes] of [["different", false], ["identical", true]]) {
    const objects = new Map([[MANIFEST_KEY, { body: live }]]);
    let raced = false;
    await withServer(store(objects, (request) => {
      if (request.method === "PUT" && request.path === MANIFEST_KEY && !raced) {
        raced = true;
        const body = sameBytes ? request.body : Buffer.from(JSON.stringify({ version: "1.2.4" }));
        objects.set(MANIFEST_KEY, { body });
      }
      return undefined;
    }), async ({ endpoint, requests }) => {
      await withRelease(async ({ files }) => {
        await upload(endpoint, files, { only: "binaries" });
        requests.length = 0;
        const manifest = readFileSync(files[0]);
        if (sameBytes) {
          assert.deepEqual(await upload(endpoint, files, { only: "manifests" }), ["releases/latest/latest.json"], label);
          assert.ok(objects.get(MANIFEST_KEY).body.equals(manifest));
        } else {
          await assert.rejects(upload(endpoint, files, { only: "manifests" }), /HTTP 412.*修改了清单/);
          assert.equal(JSON.parse(objects.get(MANIFEST_KEY).body).version, "1.2.4", "the concurrent manifest is kept");
        }
        const put = requests.find((r) => r.method === "PUT");
        assert.equal(put.headers["if-match"], `"${sha256(live)}"`, "the write is conditional on the ETag that was checked");
        assert.deepEqual(requests.slice(-1).map((r) => r.method), ["GET"], "a 412 is followed by reading the live manifest");
      });
    });
  }
});

test("override switches write unconditionally", async () => {
  const oldDmg = { body: Buffer.from("old dmg"), sha256: sha256("old dmg") };
  const newer = { body: Buffer.from(JSON.stringify({ version: "1.3.0" })) };
  const respond = store(new Map([[DMG_KEY, oldDmg], [MANIFEST_KEY, newer]]));
  await withServer(respond, async ({ endpoint, requests }) => {
    await withRelease(async ({ files }) => {
      assert.equal((await upload(endpoint, files, { allowOverwrite: true, allowRollback: true })).length, 3);
      for (const put of requests.filter((r) => r.method === "PUT")) {
        assert.equal(put.headers["if-none-match"], undefined, put.path);
        assert.equal(put.headers["if-match"], undefined, put.path);
      }
      assert.ok(!requests.some((r) => r.method === "GET"), "allowRollback skips the manifest check");
      assert.equal(respond.objects.get(DMG_KEY).body.toString(), "dmg bytes");
      assert.equal(JSON.parse(respond.objects.get(MANIFEST_KEY).body).version, "1.2.3");
    });
  });
});

test("parses CLI flags and environment switches", () => {
  const parsed = (overrides) => ({ files: ["a"], only: "all", allowOverwrite: false, allowRollback: false, ...overrides });
  assert.deepEqual(parseArgs(["a.dmg", "--only=binaries", "latest.json"]), { files: ["a.dmg", "latest.json"], only: "binaries", allowOverwrite: false, allowRollback: false });
  assert.deepEqual(parseArgs(["--allow-overwrite", "--allow-rollback", "a"]), parsed({ allowOverwrite: true, allowRollback: true }));
  assert.deepEqual(parseArgs(["--allow-overwrite", "a"]), parsed({ allowOverwrite: true }));
  assert.deepEqual(parseArgs(["--allow-rollback", "a"]), parsed({ allowRollback: true }));
  assert.deepEqual(parseArgs(["a"], { R2_ALLOW_OVERWRITE: "1", R2_ALLOW_ROLLBACK: "1" }), parsed({ allowOverwrite: true, allowRollback: true }));
  assert.deepEqual(parseArgs(["a"], { R2_ALLOW_OVERWRITE: "1" }), parsed({ allowOverwrite: true }));
  assert.deepEqual(parseArgs(["a"], { R2_ALLOW_ROLLBACK: "1" }), parsed({ allowRollback: true }));
  assert.deepEqual(parseArgs(["a"], { R2_ALLOW_OVERWRITE: "0", R2_ALLOW_ROLLBACK: "true" }), parsed());
  assert.throws(() => parseArgs(["--only=latest"]), /--only/);
  assert.throws(() => parseArgs(["--force"]), /不认识的参数/);
});

test("rejects a GitHub manifest before sending anything", async () => {
  await withServer(() => 200, async ({ endpoint, requests }) => {
    await withRelease(async ({ files }) => {
      await assert.rejects(upload(endpoint, files), /GitHub/);
      assert.equal(requests.length, 0);
    }, { manifestUrl: "https://github.com/o/r/releases/download/v1.2.3/sticker-manager_1.2.3_aarch64.app.tar.gz" });
  });
});

test("rejects a manifest pointing at a file not uploaded in this run", async () => {
  await withServer(() => 200, async ({ endpoint, requests }) => {
    await withRelease(async ({ files }) => {
      await assert.rejects(upload(endpoint, files.filter((f) => !f.endsWith(".app.tar.gz"))), /没有上传这个文件/);
      await assert.rejects(upload(endpoint, files.filter((f) => f.endsWith(".json"))), /不能只上传清单/);
      assert.equal(requests.length, 0);
    });
  });
});

function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { env: { PATH: process.env.PATH, ...env } });
    let stderr = "";
    let stdout = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("CLI fails without R2 credentials", async () => {
  const result = await runCli(["latest.json"], { VERSION: "1.2.3" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /R2_ACCOUNT_ID、R2_ACCESS_KEY_ID、R2_SECRET_ACCESS_KEY/);
});

test("CLI uploads to the configured bucket", async () => {
  await withServer(store(), async ({ endpoint, requests }) => {
    await withRelease(async ({ files }) => {
      const result = await runCli(files, {
        VERSION: "1.2.3",
        R2_ACCOUNT_ID: "acct",
        R2_ACCESS_KEY_ID: credentials.accessKeyId,
        R2_SECRET_ACCESS_KEY: credentials.secretAccessKey,
        R2_BUCKET: "bucket",
        R2_PUBLIC_BASE_URL: PUBLIC,
        R2_ENDPOINT: endpoint,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(puts(requests), [DMG_KEY, ARCHIVE_KEY, MANIFEST_KEY]);
      assert.ok(requests.every((r) => r.signatureOk && r.path.startsWith("/bucket/releases/")));
    });
  });
});

test("CLI runs the staged release in two steps", async () => {
  await withServer(store(), async ({ endpoint, requests }) => {
    await withRelease(async ({ files }) => {
      const env = {
        VERSION: "1.2.3",
        R2_ACCOUNT_ID: "acct",
        R2_ACCESS_KEY_ID: credentials.accessKeyId,
        R2_SECRET_ACCESS_KEY: credentials.secretAccessKey,
        R2_BUCKET: "bucket",
        R2_PUBLIC_BASE_URL: PUBLIC,
        R2_ENDPOINT: endpoint,
      };
      const binaries = await runCli(["--only=binaries", ...files], env);
      assert.equal(binaries.status, 0, binaries.stderr);
      assert.deepEqual(puts(requests), [DMG_KEY, ARCHIVE_KEY]);
      const manifests = await runCli(["--only=manifests", ...files], env);
      assert.equal(manifests.status, 0, manifests.stderr);
      assert.deepEqual(puts(requests), [DMG_KEY, ARCHIVE_KEY, MANIFEST_KEY]);
    });
  });
});

test("GET requests identity encoding and strips weak ETag prefix before If-Match", async () => {
  const seen = [];
  const strong = '"67fe9e12f56d1a81c66fb0c6c37d96a2"';
  await withRelease(async ({ files }) => {
    const uploaded = await uploadRelease({
      files,
      version: "1.2.3",
      endpoint: "https://acct.r2.cloudflarestorage.com",
      bucket: "bucket",
      publicBaseUrl: PUBLIC,
      credentials,
      only: "manifests",
      retryDelayMs: 0,
      log: quiet,
      fetchImpl: async (url, init) => {
        const path = new URL(url).pathname;
        seen.push({ method: init.method, path, headers: init.headers });
        if (init.method === "GET" && path === MANIFEST_KEY) {
          assert.equal(init.headers["accept-encoding"], "identity");
          return new Response(JSON.stringify({ version: "1.2.2" }), {
            status: 200,
            headers: { etag: `W/${strong}` },
          });
        }
        if (init.method === "HEAD") {
          const filePath = files.find((f) => path.endsWith(f.split(/[\\/]/).pop()));
          const bytes = readFileSync(filePath);
          return new Response("", {
            status: 200,
            headers: { "x-amz-meta-sha256": sha256(bytes) },
          });
        }
        if (init.method === "PUT" && path === MANIFEST_KEY) {
          assert.equal(init.headers["if-match"], strong);
          return new Response("", { status: 200 });
        }
        throw new Error(`unexpected ${init.method} ${path}`);
      },
    });
    assert.deepEqual(uploaded, ["releases/latest/latest.json"]);
    assert.ok(seen.some((r) => r.method === "PUT" && r.path === MANIFEST_KEY));
  });
});
