// 把 tauri build 生成的更新包改成固定的 ASCII 文件名，并生成更新检查读取的 latest.json。
// 用法：VERSION=0.1.2 BASE_URL=https://github.com/<owner>/<repo>/releases/download/v0.1.2 \
//   [R2_BASE_URL=https://dl.example.com/releases/v0.1.2] node .github/scripts/updater-manifest.mjs
// GitHub Releases 用的清单输出到 target/release/bundle/updater/；传了 R2_BASE_URL 时，
// 另把 R2 用的清单写到 target/release/bundle/r2/（同一份签名和说明，只有下载地址不同，见 ADR 0007）。
// 说明另写到 target/release/bundle/release-notes.md 供 Release 使用。
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { changelogNotes } from "./changelog-notes.mjs";

const { VERSION: version, BASE_URL: baseUrl, R2_BASE_URL: r2BaseUrl } = process.env;
if (!version || !baseUrl) throw new Error("需要 VERSION 和 BASE_URL 环境变量");

const bundle = "target/release/bundle/macos";
const archives = readdirSync(bundle).filter((name) => name.endsWith(".app.tar.gz"));
if (archives.length !== 1) throw new Error(`${bundle} 里应该正好有一个 .app.tar.gz，实际是 ${archives.length} 个`);
const archive = join(bundle, archives[0]);
const signature = readFileSync(`${archive}.sig`, "utf8").trim();
if (!signature) throw new Error("更新包签名为空");

const arch = { arm64: "aarch64", x64: "x86_64" }[process.arch];
if (!arch) throw new Error(`不支持的架构 ${process.arch}`);
const name = `sticker-manager_${version}_${arch}.app.tar.gz`;
const output = "target/release/bundle/updater";
mkdirSync(output, { recursive: true });
copyFileSync(archive, join(output, name));

const notes = changelogNotes(readFileSync("CHANGELOG.md", "utf8"), version);
const pubDate = new Date().toISOString();

/** 两个通道的清单只有 url 不同；GitHub 清单不回指 R2，R2 故障时兜底链路完全独立。 */
function writeManifest(directory, base) {
  const manifest = {
    version,
    notes,
    pub_date: pubDate,
    platforms: { [`darwin-${arch}`]: { signature, url: `${base.replace(/\/+$/, "")}/${name}` } },
  };
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "latest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

writeManifest(output, baseUrl);
const written = [join(output, name), join(output, "latest.json")];
if (r2BaseUrl) {
  const r2Output = "target/release/bundle/r2";
  writeManifest(r2Output, r2BaseUrl);
  written.push(join(r2Output, "latest.json"));
}
// Release 页面的说明与更新对话框一致；放在 updater/ 外面，不作为附件上传。
const releaseNotes = "target/release/bundle/release-notes.md";
writeFileSync(releaseNotes, `${notes}\n`);
console.log(`已生成 ${written.join("、")} 和 ${releaseNotes}（darwin-${arch}，说明 ${notes.length} 字）`);
