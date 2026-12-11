import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { objectFor, putObject, signRequest, uploadRelease } from "./r2-upload.mjs";

const script = fileURLToPath(new URL("./r2-upload.mjs", import.meta.url));
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const EMPTY_SHA256 = sha256("");
const PUBLIC = "https://dl.example.com";
const credentials = { accessKeyId: "test-key", secretAccessKey: "test-secret" };
const quiet = () => {};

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

/** 本地 S3 模拟服务：记录请求、按收到的头重新计算签名，respond 决定每个请求的状态码。 */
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
      res.statusCode = respond(request, requests);
      res.end(res.statusCode < 300 ? "" : "<Error/>");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run({ endpoint: `http://127.0.0.1:${server.address().port}`, requests });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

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
  await withServer(() => 200, async ({ endpoint, requests }) => {
    await withRelease(async ({ files }) => {
      const keys = await upload(endpoint, files);
      assert.deepEqual(keys, [
        "releases/v1.2.3/sticker-manager_1.2.3_aarch64.dmg",
        "releases/v1.2.3/sticker-manager_1.2.3_aarch64.app.tar.gz",
        "releases/latest/latest.json",
      ]);
      assert.deepEqual(requests.map((r) => `${r.method} ${r.path}`), keys.map((key) => `PUT /bucket/${key}`));
      for (const request of requests) {
        assert.ok(request.signatureOk, `signature of ${request.path}`);
        assert.ok(request.bodyHashOk, `x-amz-content-sha256 of ${request.path}`);
        assert.match(request.headers.authorization, /SignedHeaders=cache-control;(content-disposition;)?content-type;host;x-amz-content-sha256;x-amz-date,/);
      }
      const [dmg, archive, manifest] = requests;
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
  await withServer((request) => (request.path.endsWith(".app.tar.gz") ? 403 : 200), async ({ endpoint, requests }) => {
    await withRelease(async ({ files }) => {
      await assert.rejects(upload(endpoint, files), /HTTP 403/);
      assert.deepEqual(requests.map((r) => r.path), [
        "/bucket/releases/v1.2.3/sticker-manager_1.2.3_aarch64.dmg",
        "/bucket/releases/v1.2.3/sticker-manager_1.2.3_aarch64.app.tar.gz",
      ], "403 is not retried and latest.json is never sent");
    });
  });
});

test("retries 5xx and 429 with fresh signatures, then gives up", async () => {
  await withServer((request, all) => {
    const count = all.filter((r) => r.path === request.path).length;
    if (request.path.endsWith(".dmg")) return count === 1 ? 500 : count === 2 ? 429 : 200;
    if (request.path.endsWith(".app.tar.gz")) return 503;
    return 200;
  }, async ({ endpoint, requests }) => {
    await withRelease(async ({ files }) => {
      const log = [];
      await assert.rejects(upload(endpoint, files, { attempts: 3, log: (line) => log.push(line) }), /HTTP 503/);
      const paths = requests.map((r) => r.path.replace("/bucket/releases/v1.2.3/sticker-manager_1.2.3_aarch64", ""));
      assert.deepEqual(paths, [".dmg", ".dmg", ".dmg", ".app.tar.gz", ".app.tar.gz", ".app.tar.gz"]);
      assert.ok(requests.every((r) => r.signatureOk));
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
  await withServer(() => 200, async ({ endpoint, requests }) => {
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
      assert.equal(requests.length, 3);
      assert.ok(requests.every((r) => r.signatureOk && r.path.startsWith("/bucket/releases/")));
      assert.equal(requests.at(-1).path, "/bucket/releases/latest/latest.json");
    });
  });
});
