# 用 Cloudflare R2 作为主分发通道，GitHub Releases 双写兜底

GitHub Releases 在中国大陆访问慢且不稳定，影响首次下载与应用内更新。我们引入 Cloudflare R2（经自定义域名和 Cloudflare CDN）作为安装包和自动更新的主分发通道，利用其零出口流量费与边缘缓存提升下载体验；同时保留 GitHub Releases 双写，作为独立的更新兜底、老版本升级通道和开源归档。

## 域名、存储桶与对象布局

- 使用独立存储桶 `sticker-manager-releases`，通过单桶粒度的 R2 API Token 隔离 CI 写入权限，不与其他项目共用存储桶。
- 桶绑定托管在 Cloudflare 的自定义域名 `https://dl.wjiajian.dpdns.org`，保留根域 `wjiajian.dpdns.org` 供后续官网或其他服务使用。
- 对象键将不可变版本目录与可变更新清单分离，延续 macOS 与 Windows 清单分离的约定，两个独立构建 workflow 上传互不覆盖：

```text
releases/
  latest/
    latest.json                                     # macOS 更新清单（url 指向 R2）
    latest-windows.json                             # Windows 更新清单（url 指向 R2）
  v<版本>/
    sticker-manager_<版本>_aarch64.dmg
    sticker-manager_<版本>_aarch64.app.tar.gz
    sticker-manager_<版本>_x64-setup.exe
    sticker-manager_<版本>_windows-x64-portable.zip
```

不提供 `/latest/macos.dmg` 一类的固定短链跳转；官网在发版后自动重构建并指向具体版本号的直链。

## 双通道清单与客户端兜底

- 每次发布为同一批二进制产物生成两套更新清单：
  - 上传到 R2 的 `latest.json` / `latest-windows.json` 中，`platforms.*.url` 指向 `https://dl.wjiajian.dpdns.org/releases/v<版本>/...`；
  - 上传到 GitHub Releases 的 `latest.json` / `latest-windows.json` 中，`platforms.*.url` 保持指向 `https://github.com/wjiajian/sticker-manager/releases/download/v<版本>/...`。
- 两套清单共用同一份 minisign 签名（仍开启 `requireSignedVersion`），但下载链路完全解耦：GitHub 清单不回指 R2，确保 R2 不可用时客户端回退到 GitHub 后，连更新包本身也从 GitHub 下载。
- 客户端更新端点改为数组，R2 在前、GitHub 在后：
  - `src-tauri/tauri.conf.json`：
    1. `https://dl.wjiajian.dpdns.org/releases/latest/latest.json`
    2. `https://github.com/wjiajian/sticker-manager/releases/latest/download/latest.json`
  - `src-tauri/tauri.windows.conf.json`：
    1. `https://dl.wjiajian.dpdns.org/releases/latest/latest-windows.json`
    2. `https://github.com/wjiajian/sticker-manager/releases/latest/download/latest-windows.json`
- `src-tauri/src/updater.rs` 的清单检查超时 `CHECK_TIMEOUT` 调整为 15 秒（下载超时仍为 15 分钟），减少主端点异常时等待切换到兜底端点的时间。
- 清单读到了但更新包下载失败时也要能兜底：插件在检查阶段只从第一个可用端点取一份 `Update`，下载时只用它的地址。`updater.rs` 在下载遇到网络错误或错误状态码（`Error::Reqwest`、`Error::Network`）时，改从与下载地址不同源的其余端点重新检查，确认给出的是同一个版本号后从那里重新下载；签名校验失败、签名版本不符等错误不换通道。
- CI 构建更新包时用 `--config` 按 `R2_PUBLIC_BASE_URL` 重写 `plugins.updater.endpoints`（R2 在前、GitHub 在后），改这个变量时客户端端点、R2 清单和官网直链一起变；配置文件里的地址是默认值。
- `0.3.3` 及更早版本只内置 GitHub 端点，依赖 GitHub 双写正常升级到新版本，升级完成后自动切换至 R2 主通道。

## 上传顺序、缓存头与 Cloudflare 规则

- **上传顺序**：分三段，前一段全部成功才进入下一段：
  1. R2 版本目录 `releases/v<版本>/*`（`r2-upload.mjs --only=binaries`）；
  2. GitHub Release（新建或覆盖上传附件，含 GitHub 用清单；往已有 Release 上传前先用 `git ls-remote` 确认远端 tag 指向本次提交，不一致直接失败）；
  3. R2 清单 `releases/latest/latest*.json`（`r2-upload.mjs --only=manifests`）。

  R2 清单最后切换，保证客户端读到新清单时两个通道的安装包都已就位，R2 下载失败回退 GitHub 时也不会 404。两段 R2 上传都要给齐二进制和清单，清单在第一次网络请求前就完成本地校验；只传清单时还会确认版本目录里已是本次构建的文件。
- **版本目录不可变**：二进制上传时附带 `x-amz-meta-sha256`。上传前先 `HEAD`：不存在就上传；已存在且哈希相同就跳过，重跑同一次构建是安全的；哈希不同或没有哈希元数据时直接失败，除非设置 `R2_ALLOW_OVERWRITE=1`（或 `--allow-overwrite`），覆盖后必须清除 Cloudflare 边缘缓存。
- **清单不回退**：上传清单前先 `GET` R2 上的现有清单，按 SemVer 2.0 比较，本次版本更旧时直接失败，除非设置 `R2_ALLOW_ROLLBACK=1`（或 `--allow-rollback`）。
- **条件写入**：检查和写入之间用条件头防止并发覆盖：二进制带 `If-None-Match: *`；清单在远端不存在时带 `If-None-Match: *`，存在时带检查时读到的 `If-Match: <ETag>`（刚传过二进制时先重新读一次）。收到 412 时重新读远端，内容与本次相同（例如上次尝试已写入、只是响应超时）就视为成功，否则报冲突。设置了放行开关时不带条件头。
- **超时与并发**：每次请求单独限时 5 分钟，超时和网络错误、408、429、5xx 一样按指数退避重新签名重试；两个构建 workflow 的 job 限时 60 分钟，同一平台的发布运行用 `concurrency` 排队，不取消正在上传的那次。
- **对象元数据**：
  - `releases/v<版本>/*` 设为 `Cache-Control: public, max-age=31536000, immutable`；按扩展名设置 `Content-Type`（`.dmg` 为 `application/x-apple-diskimage`，`.app.tar.gz` 为 `application/gzip`，`.exe` 为 `application/vnd.microsoft.portable-executable`，`.zip` 为 `application/zip`）；面向浏览器下载的安装包（`.dmg`、`.exe`、`.zip`）附加 `Content-Disposition: attachment; filename="<文件名>"`。
  - `releases/latest/*.json` 设为 `Content-Type: application/json; charset=utf-8`、`Cache-Control: public, max-age=60, s-maxage=60`。
- **Cloudflare 侧规则**（控制台配置，同步记录到 `docs/packaging.md`）：
  - Cloudflare 默认不缓存 `.dmg`、`.exe`、`.zip`、`.gz`、`.json`，必须在 `dl.wjiajian.dpdns.org` 上配置两条 Cache Rules：`/releases/v` 前缀启用 Eligible for cache（Edge TTL 1 年，单文件小于 512 MB），`/releases/latest/` 前缀启用 Eligible for cache（Edge TTL 60 秒）。
  - WAF 仅放行 `GET` 与 `HEAD`，并配置单 IP 速率限制（例如每 10 秒 30 次），避免异常流量刷高 R2 Class B 读取费用。

## CI 上传与凭证约定

- 延续 `.github/scripts/*.mjs`（Node.js 22 ESM 与 `node:test` 单测）的做法，编写零依赖的 `.github/scripts/r2-upload.mjs`（使用原生 `fetch` 与 `node:crypto` 实现 S3 SigV4 `PUT`、校验 `x-amz-content-sha256` 并带重试），在 `macos-latest` 和 `windows-latest` 上统一调用，不额外安装 `awscli` 或 `wrangler`。
- 改造 `.github/scripts/updater-manifest.mjs` 与 `.github/scripts/windows-updater-manifest.mjs`，支持在同一构建中同时生成 GitHub 用清单和 R2 用清单（传入 `R2_BASE_URL` 时输出到独立目录）。
- 凭证与配置：
  - 仓库 Secrets：`R2_ACCOUNT_ID`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`（来自单桶 `Object Read & Write` 权限的 R2 API Token）；
  - 仓库 Variables：`R2_BUCKET`（默认 `sticker-manager-releases`）、`R2_PUBLIC_BASE_URL`（默认 `https://dl.wjiajian.dpdns.org`）。
- 勾选 `release` 发布时按上面的三段顺序上传；缺少 R2 凭证直接失败（与 `TAURI_SIGNING_PRIVATE_KEY` 策略一致），避免只发出半边渠道。未勾选 `release` 时只做本地/Artifact 构建，不访问 R2。

## 官网直链下载

- `website/src/data/release-loader.ts` 构建时分别读取 R2 的 `latest.json`（macOS）和 `latest-windows.json`（Windows），获取各平台实际已上线的版本号与发布日期。请求清单时带上时间戳查询参数，绕过 Cloudflare 60 秒的边缘缓存，发版后立即触发的构建不会写进旧版本；客户端仍走带缓存的地址，R2 读取量不受影响。
- R2 读取失败时退回 GitHub Releases API：两个平台共用一次 `releases?per_page=10` 请求，跳过草稿和预发布，各自取第一个带本平台安装包的 Release；仍找不到时退回 `src-tauri/tauri.conf.json` 的版本号。
- 按平台分别记录已上线版本，保证双平台错峰发布期间（例如 macOS 已发新版、Windows 尚未发版）触发官网构建时，两边按钮都指向各自真实存在的安装包，不会出现 404。
- 官网首页 `DownloadCta.astro` 与安装文档默认提供 R2 直链下载（macOS `.dmg`、Windows 安装版 `.exe` 及便携版 `.zip`），并保留 GitHub Releases 入口作为备用下载与历史版本页；当构建期无法确认 R2 上存在对应平台的版本时，自动退回到 GitHub Releases 页面链接。

## 考虑过的方案

- **只用 GitHub Releases（现状）**：国内下载速度慢、容易中断，且官网只能把用户导向 GitHub 发布页自行挑选文件名。
- **使用 R2 `*.r2.dev` 公开地址**：有限速、不走 Cloudflare 边缘缓存、无法配 Cache/WAF 规则，且未来迁移存储时无法保持客户端内置 URL 不变。
- **GitHub 更新清单里的安装包地址也指向 R2**：虽然老版本升级能走 R2，但 R2 故障时回退到 GitHub 清单仍会失败，失去独立灾备意义。
- **在 R2 前加 Cloudflare Worker 提供固定短链**：增加维护代码和 Workers 免费日配额风险，而官网每次发版都会重构建，当前不需要固定短链。
- **CI 中使用 `awscli` 或 `wrangler` 上传**：需要额外安装工具，且 macOS bash 与 Windows PowerShell 两套命令难以复用单测；零依赖 Node.js 脚本与仓库现有 `.github/scripts/` 体系一致，单文件体积远小于 R2 单次 `PUT` 上限（5 GiB），无需分片上传。

## 后果

- 已发布的版本目录视为不可变，上传脚本默认拒绝覆盖内容不同的文件，尽量通过递增补丁号修复问题；若确实需要重传同版本号文件，用 `R2_ALLOW_OVERWRITE=1` 放行，并手动清除 Cloudflare 对应 URL 的边缘缓存。
- 启用新发版流程前，需先在 Cloudflare 完成建桶、绑定 `dl.wjiajian.dpdns.org`、配置 Cache Rules 与 WAF、配置仓库 Secrets，并将当前最新正式版同步一份到 R2。
- `docs/packaging.md` 与 `docs/tech-stack.md` 需同步更新发版步骤、环境变量与 Cloudflare 配置说明。
