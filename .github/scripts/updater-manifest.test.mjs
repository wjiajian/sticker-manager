import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const script = fileURLToPath(new URL("./updater-manifest.mjs", import.meta.url));
// 脚本按运行机器的架构命名更新包；测试跟着同一套映射走。
const arch = { arm64: "aarch64", x64: "x86_64" }[process.arch];
const archive = `sticker-manager_1.2.3_${arch}.app.tar.gz`;

/** 在专用临时目录里准备 tauri build 的产物，跑完后只清除这个目录。 */
function withBuild(run) {
  const root = mkdtempSync(join(tmpdir(), "sticker-macos-manifest-"));
  try {
    const macos = join(root, "target/release/bundle/macos");
    mkdirSync(macos, { recursive: true });
    writeFileSync(join(root, "CHANGELOG.md"), "## 未发布\nfuture\n## 1.2.3\nmacOS notes\n## 1.2.2\nold\n");
    writeFileSync(join(macos, "表情管理器.app.tar.gz"), "archive");
    run({ root, macos, updater: join(root, "target/release/bundle/updater") });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runScript(root, extra = {}) {
  const env = { ...process.env, VERSION: "1.2.3", BASE_URL: "https://example.com/v1.2.3", ...extra };
  if (!("R2_BASE_URL" in extra)) delete env.R2_BASE_URL;
  return spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8", env });
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

test("macOS manifest renames the archive and points at GitHub only", { skip: !arch }, () => {
  withBuild(({ root, macos, updater }) => {
    assert.notEqual(runScript(root).status, 0, "missing signature must fail");
    writeFileSync(join(macos, "表情管理器.app.tar.gz.sig"), "test-signature\n");
    const result = runScript(root);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(updater, archive), "utf8"), "archive");
    const manifest = readJson(join(updater, "latest.json"));
    assert.equal(manifest.version, "1.2.3");
    assert.equal(manifest.notes, "macOS notes");
    assert.deepEqual(Object.keys(manifest.platforms), [`darwin-${arch}`]);
    assert.equal(manifest.platforms[`darwin-${arch}`].signature, "test-signature");
    assert.equal(manifest.platforms[`darwin-${arch}`].url, `https://example.com/v1.2.3/${archive}`);
    assert.equal(readFileSync(join(root, "target/release/bundle/release-notes.md"), "utf8"), "macOS notes\n");
    assert.equal(existsSync(join(root, "target/release/bundle/r2")), false, "no R2 manifest without R2_BASE_URL");
  });
});

test("macOS manifest also writes an R2 manifest that only differs in url", { skip: !arch }, () => {
  withBuild(({ root, macos, updater }) => {
    writeFileSync(join(macos, "表情管理器.app.tar.gz.sig"), "test-signature\n");
    const result = runScript(root, { R2_BASE_URL: "https://dl.example.com/releases/v1.2.3" });
    assert.equal(result.status, 0, result.stderr);
    const github = readJson(join(updater, "latest.json"));
    const r2 = readJson(join(root, "target/release/bundle/r2/latest.json"));
    const platform = `darwin-${arch}`;
    assert.equal(github.platforms[platform].url, `https://example.com/v1.2.3/${archive}`);
    assert.equal(r2.platforms[platform].url, `https://dl.example.com/releases/v1.2.3/${archive}`);
    const strip = (manifest) => ({ ...manifest, platforms: { [platform]: { ...manifest.platforms[platform], url: "" } } });
    assert.deepEqual(strip(r2), strip(github), "version, notes, pub_date and signature are shared");
    // R2 清单不放进 updater/，GitHub Release 不会把它当附件上传。
    assert.equal(existsSync(join(updater, "r2")), false);
  });
});

test("more than one archive fails", () => {
  withBuild(({ root, macos }) => {
    writeFileSync(join(macos, "other.app.tar.gz"), "archive");
    assert.notEqual(runScript(root).status, 0);
  });
});
