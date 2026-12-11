import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const script = fileURLToPath(new URL("./windows-updater-manifest.mjs", import.meta.url));
const installer = "sticker-manager_1.2.3_x64-setup.exe";

/** 在专用临时目录里准备 tauri build 的产物，跑完后只清除这个目录。 */
function withBuild(run) {
  const root = mkdtempSync(join(tmpdir(), "sticker-windows-manifest-"));
  try {
    const output = join(root, "target/release/bundle/release");
    const nsis = join(root, "target/release/bundle/nsis");
    mkdirSync(output, { recursive: true });
    mkdirSync(nsis, { recursive: true });
    writeFileSync(join(root, "CHANGELOG.md"), "## 未发布\nfuture\n## 1.2.3\nWindows notes\n## 1.2.2\nold\n");
    writeFileSync(join(output, "latest.json"), "macOS manifest");
    writeFileSync(join(output, installer), "installer");
    run({ root, output, nsis });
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

test("Windows manifest preserves macOS assets and selects release notes", () => {
  withBuild(({ root, output, nsis }) => {
    assert.notEqual(runScript(root).status, 0, "missing signature must fail");
    writeFileSync(join(nsis, "installer.exe.sig"), "test-signature\n");
    const result = runScript(root);
    assert.equal(result.status, 0, result.stderr);
    const manifest = readJson(join(output, "latest-windows.json"));
    assert.equal(manifest.notes, "Windows notes");
    assert.deepEqual(Object.keys(manifest.platforms), ["windows-x86_64"]);
    assert.equal(manifest.platforms["windows-x86_64"].signature, "test-signature");
    assert.equal(manifest.platforms["windows-x86_64"].url, `https://example.com/v1.2.3/${installer}`);
    assert.equal(readFileSync(join(output, "latest.json"), "utf8"), "macOS manifest");
    assert.equal(readFileSync(join(root, "target/release/bundle/release-notes.md"), "utf8"), "Windows notes\n");
    assert.equal(existsSync(join(root, "target/release/bundle/r2")), false, "no R2 manifest without R2_BASE_URL");
  });
});

test("Windows manifest also writes an R2 manifest that only differs in url", () => {
  withBuild(({ root, output, nsis }) => {
    writeFileSync(join(nsis, "installer.exe.sig"), "test-signature\n");
    const result = runScript(root, { R2_BASE_URL: "https://dl.example.com/releases/v1.2.3/" });
    assert.equal(result.status, 0, result.stderr);
    const github = readJson(join(output, "latest-windows.json"));
    const r2 = readJson(join(root, "target/release/bundle/r2/latest-windows.json"));
    assert.equal(github.platforms["windows-x86_64"].url, `https://example.com/v1.2.3/${installer}`);
    assert.equal(r2.platforms["windows-x86_64"].url, `https://dl.example.com/releases/v1.2.3/${installer}`);
    const strip = (manifest) => ({ ...manifest, platforms: { ...manifest.platforms, "windows-x86_64": { ...manifest.platforms["windows-x86_64"], url: "" } } });
    assert.deepEqual(strip(r2), strip(github), "version, notes, pub_date and signature are shared");
    assert.equal(r2.platforms["windows-x86_64"].signature, "test-signature");
  });
});

test("empty signature fails", () => {
  withBuild(({ root, nsis }) => {
    writeFileSync(join(nsis, "installer.exe.sig"), "\n");
    assert.notEqual(runScript(root).status, 0);
  });
});
