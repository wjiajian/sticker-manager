// Windows 使用独立清单，不覆盖 macOS 的 latest.json 或发布流程。
// 用法：VERSION=0.1.2 BASE_URL=https://github.com/<owner>/<repo>/releases/download/v0.1.2 \
//   [R2_BASE_URL=https://dl.example.com/releases/v0.1.2] node .github/scripts/windows-updater-manifest.mjs
// GitHub Releases 用的 latest-windows.json 和安装包一起放在 target/release/bundle/release/；
// 传了 R2_BASE_URL 时，另把 R2 用的清单写到 target/release/bundle/r2/（见 ADR 0007）。
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { changelogNotes } from "./changelog-notes.mjs";

const { VERSION: version, BASE_URL: baseUrl, R2_BASE_URL: r2BaseUrl } = process.env;
if (!version || !baseUrl) throw new Error("需要 VERSION 和 BASE_URL 环境变量");
const nsis = "target/release/bundle/nsis";
const signatures = readdirSync(nsis).filter((name) => name.endsWith(".exe.sig"));
if (signatures.length !== 1) throw new Error("应该正好有一个 NSIS 更新签名");
const signature = readFileSync(join(nsis, signatures[0]), "utf8").trim();
if (!signature) throw new Error("NSIS 更新签名为空");
const output = "target/release/bundle/release";
const name = `sticker-manager_${version}_x64-setup.exe`;
// 确认上传的安装包存在；签名对应的是构建后原样复制的同一文件。
readFileSync(join(output, name));
const notes = changelogNotes(readFileSync("CHANGELOG.md", "utf8"), version);
const pubDate = new Date().toISOString();

/** 两个通道的清单只有 url 不同；GitHub 清单不回指 R2，R2 故障时兜底链路完全独立。 */
function writeManifest(directory, base) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "latest-windows.json"), `${JSON.stringify({
    version, notes, pub_date: pubDate,
    platforms: { "windows-x86_64": { signature, url: `${base.replace(/\/+$/, "")}/${name}` } },
  }, null, 2)}\n`);
}

writeManifest(output, baseUrl);
if (r2BaseUrl) writeManifest("target/release/bundle/r2", r2BaseUrl);
writeFileSync("target/release/bundle/release-notes.md", `${notes}\n`);
