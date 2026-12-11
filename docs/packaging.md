# 打包和发布

macOS（Apple Silicon）和 Windows x64 都能从源码打包。macOS 只有临时签名（ad-hoc），没有 Apple 开发者签名和公证；Windows 安装包没有代码签名。

## macOS 本地打包

```bash
pnpm --dir frontend tauri build --bundles app
CI=true pnpm --dir frontend tauri build --bundles app,dmg
```

产物在 `target/release/bundle/macos/表情管理器.app` 和 `target/release/bundle/dmg/`。

- 只用 `--bundles dmg` 时，Tauri 会清理作为中间产物的 `.app`；两个都要就写 `app,dmg`。
- `CI=true` 跳过 DMG 的访达窗口美化，避免构建时弹出自动化权限提示。
- `tauri.conf.json` 的 `bundle.macOS.signingIdentity` 设为 `"-"`，打包时对整个 .app 做临时签名。没有这一步时只有链接器给可执行文件加的签名，Info.plist 和资源没有纳入签名，从浏览器下载后系统会直接报“已损坏”，隐私与安全性里也没有放行按钮（0.1.2 的 DMG 就是这样）。
- 本地打包默认不生成更新包，不需要更新签名私钥。
- 发布构建按体积优化（根 `Cargo.toml` 的 `[profile.release]`），图片解码、压缩和哈希相关的 crate 单独保持速度优先。

## 发布流程

每个版本开一个短期的 `release/*` 分支，只放版本号、更新记录、阻塞发布的修复和最后的验证。

1. **写更新记录**：在 [CHANGELOG.md](../CHANGELOG.md) 里写好 `## <版本号>` 小节，写法见文件开头的注释。这个小节会原样显示在应用的更新对话框里，也用作 Release 说明；找不到对应版本时退回“未发布”小节。
2. **改版本号**：`frontend/package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 三处必须一致，不一致时 workflow 直接失败。`crates/core/Cargo.toml` 的版本号习惯上一起改。
3. **提交并推送。**
4. **触发构建**：在 Actions 页面分别运行「构建 macOS 安装包」（[build-macos.yml](../.github/workflows/build-macos.yml)）和「构建 Windows 安装包」（[build-windows.yml](../.github/workflows/build-windows.yml)）。两个都只能手动触发，互相独立。

两个 workflow 都先安装依赖、做类型检查、核对版本号，再打包。Windows 的可以勾选 `validate`，额外运行 Rust 格式检查、Clippy 和测试。`release`（“发布到 Release”）决定发不发版：

- **不勾选**：只构建，产物在运行详情页的 Artifacts 里下载，保留 14 天。
- **勾选**：分三段发布，前一段失败就停下（见下文 [R2 分发](#r2-分发)）：
  1. 把安装包和更新包上传到 Cloudflare R2 的版本目录；
  2. 以 `v<版本号>` 为 tag 创建 Release，tag 指向所选分支的最新提交，说明取 CHANGELOG 里该版本的小节。Release 已存在时只覆盖上传附件，不改说明；另一个平台刚好同时创建了同一个 tag 时也改为上传附件。往已有 Release 上传前会确认远端 tag 指向本次提交，不一致时失败，不会把两个提交的产物混进同一个 Release。旧名字的附件要手动删除；
  3. 两边都成功后才切换 R2 上的更新清单。

  缺少 R2 凭证时在打包前直接失败，避免只发出半边渠道。两个平台的更新清单都上传齐全后会触发一次「部署官网」，让官网首屏显示新版本并直链到新安装包。同一平台的两次发布会排队执行，不会同时上传；job 限时 60 分钟。

| | macOS | Windows |
|---|---|---|
| 安装包 | `sticker-manager_<版本>_aarch64.dmg` | `sticker-manager_<版本>_x64-setup.exe`（NSIS） |
| 更新包 | `sticker-manager_<版本>_aarch64.app.tar.gz` | 安装包本身 |
| 更新清单 | `latest.json` | `latest-windows.json` |
| 其他 | | `sticker-manager_<版本>_windows-x64-portable.zip`（便携版） |

附件都用 ASCII 文件名，因为 GitHub 会去掉附件名里的中文。两个平台的更新清单互不覆盖。同一批文件也上传到 R2，对象布局见 [R2 分发](#r2-分发)。

## 检查更新与签名密钥

应用按顺序尝试两个更新端点（`plugins.updater.endpoints`），第一个连不上、超时（每个端点 15 秒）或返回错误状态码时换下一个。CI 构建更新包时按 `R2_PUBLIC_BASE_URL` 重写主端点，下表是默认值：

| | 主端点（R2） | 兜底端点（GitHub Releases） |
|---|---|---|
| macOS | `https://dl.wjiajian.dpdns.org/releases/latest/latest.json` | `https://github.com/wjiajian/sticker-manager/releases/latest/download/latest.json` |
| Windows | `https://dl.wjiajian.dpdns.org/releases/latest/latest-windows.json` | `https://github.com/wjiajian/sticker-manager/releases/latest/download/latest-windows.json` |

两套清单共用同一份签名和更新说明，只是下载地址各自指向本通道：R2 清单里的更新包在 R2，GitHub 清单里的在 GitHub，R2 整体不可用时从清单到更新包都走 GitHub。清单从 R2 读到了、更新包却下载失败（连不上、超时或错误状态码）时，应用改从 GitHub 端点重新读清单，确认是同一个版本后从 GitHub 下载；签名校验失败不会换通道。0.3.3 及更早的版本只认 GitHub 端点，靠 GitHub 双写升级到新版本后自动改用 R2。

更新包用 Tauri 的更新签名密钥签名（minisign，与 Apple 签名和 Windows 代码签名都无关），公钥写在 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`，应用只安装签名对得上的更新包。打包时 Tauri 会把版本号写进签名，配置里开了 `requireSignedVersion`，清单声称的版本必须与签名里的一致，旧版本的更新包不能冒充新版本来降级。

- 私钥在作者本机 `~/.tauri/sticker-manager.key`，没有密码，不进仓库。**务必另外备份**：私钥丢了，已安装的应用就再也收不到更新，只能换公钥后让用户手动重装一次。
- 仓库 Settings › Secrets and variables › Actions 里需要 Secret `TAURI_SIGNING_PRIVATE_KEY`，内容是私钥文件的全文；私钥设了密码时再加 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。也可以用命令行：`gh secret set TAURI_SIGNING_PRIVATE_KEY < ~/.tauri/sticker-manager.key`。
- 有这个 Secret 时，workflow 用 `--config '{"bundle":{"createUpdaterArtifacts":true}}'` 额外生成更新包，再由 `.github/scripts/` 里的脚本改成固定文件名，并同时生成 GitHub 用和 R2 用两套更新清单（R2 用的放在 `target/release/bundle/r2/`）。没有 Secret 时只能构建，勾选发布会直接失败，避免发出没有更新清单的 Release、让已安装的应用检查更新报错。
- 本地要生成同样的更新包时，在打包命令前加 `TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.tauri/sticker-manager.key)" TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""`，并加上述 `--config` 和 `--bundles app`。
- 开发构建不自动检查更新。设置 `STICKER_UPDATE_ENDPOINT` 为一个更新清单地址（可以是本机 http）时，改从那里检查并打开自动检查；开发构建只下载和校验签名，不安装。
- Windows 便携版不走应用内更新，检查更新入口只提示手动升级。

## R2 分发

GitHub Releases 在中国大陆下载慢且不稳定，所以安装包和应用内更新以 Cloudflare R2 为主通道，GitHub Releases 双写兜底，决策见 [ADR 0007](adr/0007-r2-release-distribution.md)。

### 对象布局

存储桶 `sticker-manager-releases` 绑定自定义域名 `https://dl.wjiajian.dpdns.org`：

```text
releases/
  latest/
    latest.json                                     # macOS 更新清单，下载地址指向 R2
    latest-windows.json                             # Windows 更新清单，下载地址指向 R2
  v<版本>/
    sticker-manager_<版本>_aarch64.dmg
    sticker-manager_<版本>_aarch64.app.tar.gz
    sticker-manager_<版本>_x64-setup.exe
    sticker-manager_<版本>_windows-x64-portable.zip
```

上传由 [`.github/scripts/r2-upload.mjs`](../.github/scripts/r2-upload.mjs) 完成：零依赖的 S3 SigV4 请求，带 `x-amz-content-sha256` 校验，每次请求限时 5 分钟，超时、网络错误、408、429 和 5xx 按指数退避重试。

- workflow 分两次调用：`--only=binaries` 上传 `releases/v<版本>/`，GitHub Release 发好后再用 `--only=manifests` 上传 `releases/latest/` 下的清单。不带 `--only` 时按同样顺序一次传完。两种方式都要给齐安装包和清单，上传前核对清单的版本号，以及下载地址是否指向本次上传到 R2 的文件，防止误传 GitHub 用清单；只传清单时还会确认版本目录里已是本次构建的文件。
- **版本目录不可变**：安装包和更新包带 `x-amz-meta-sha256` 元数据。R2 上已有同名文件且哈希相同时跳过，重跑同一次构建没有问题；哈希不同或没有这项元数据时报错，见 [重传同一版本](#重传同一版本)。
- **清单不回退**：R2 上现有清单的版本比本次新时报错。确实要回退（例如撤回有问题的版本）时设置 `R2_ALLOW_ROLLBACK=1` 或加 `--allow-rollback`。
- **条件写入**：写入时带 `If-None-Match: *`（二进制、尚不存在的清单）或 `If-Match: <ETag>`（已有清单），检查之后有别的发布写入时 R2 返回 412。脚本会重新读远端，内容与本次相同就视为成功，否则报冲突，查明后重跑。放行开关打开时不带条件头。

对象元数据：

| 对象 | Content-Type | Cache-Control | Content-Disposition |
|---|---|---|---|
| `.dmg` | `application/x-apple-diskimage` | `public, max-age=31536000, immutable` | `attachment; filename="<文件名>"` |
| `.app.tar.gz` | `application/gzip` | 同上 | 无 |
| `.exe` | `application/vnd.microsoft.portable-executable` | 同上 | `attachment; filename="<文件名>"` |
| `.zip` | `application/zip` | 同上 | `attachment; filename="<文件名>"` |
| `latest*.json` | `application/json; charset=utf-8` | `public, max-age=60, s-maxage=60` | 无 |

不勾选 `release` 的构建不访问 R2。官网构建时读取 R2 上的两份清单，分别得到两个平台已上线的版本，下载按钮直链到对应版本的安装包；读不到或安装包不存在时退回 GitHub 发布页。

### GitHub Secrets 与 Variables

在仓库 Settings › Secrets and variables › Actions 里配置：

| 类型 | 名称 | 说明 |
|---|---|---|
| Secret | `R2_ACCOUNT_ID` | Cloudflare 账号 ID，上传端点为 `https://<账号 ID>.r2.cloudflarestorage.com` |
| Secret | `R2_ACCESS_KEY_ID` | R2 API Token 的 Access Key ID |
| Secret | `R2_SECRET_ACCESS_KEY` | R2 API Token 的 Secret Access Key |
| Variable | `R2_BUCKET` | 可选，默认 `sticker-manager-releases` |
| Variable | `R2_PUBLIC_BASE_URL` | 可选，默认 `https://dl.wjiajian.dpdns.org`；同时用于客户端内置的主更新端点、清单里的下载地址和官网直链 |

R2 API Token 只授予 `sticker-manager-releases` 这一个桶的 `Object Read & Write` 权限，不与其他项目共用。三个 Secret 缺任何一个，勾选发布的构建都会在打包前失败。

### Cloudflare 控制台配置

启用新发版流程前做一次，按顺序：

1. **建桶**：R2 › Create bucket，名称 `sticker-manager-releases`。不要开启 `*.r2.dev` 公开地址。
2. **创建 API Token**：R2 › Manage API tokens，权限选 `Object Read & Write`，范围只选这个桶。把 Access Key ID 和 Secret Access Key 填进上面的 Secret。
3. **绑定自定义域名**：桶的 Settings › Custom Domains 绑定 `dl.wjiajian.dpdns.org`（`wjiajian.dpdns.org` 需托管在 Cloudflare），等状态变为 Active。根域保留给官网或其他服务。
4. **两条 Cache Rules**：Cloudflare 默认不缓存 `.dmg`、`.exe`、`.zip`、`.gz`、`.json`，在 `wjiajian.dpdns.org` 的 Caching › Cache Rules 里新建：
   - 主机名等于 `dl.wjiajian.dpdns.org` 且 URI 路径以 `/releases/v` 开头：Eligible for cache，Edge TTL 1 年（单文件须小于 512 MB）。
   - 主机名等于 `dl.wjiajian.dpdns.org` 且 URI 路径以 `/releases/latest/` 开头：Eligible for cache，Edge TTL 60 秒。
5. **WAF 与速率限制**：在 Security › WAF 里，对 `dl.wjiajian.dpdns.org` 拦截 `GET`、`HEAD` 以外的请求方法；再加一条速率限制，按单 IP 计数，例如每 10 秒超过 30 次就拦截，避免异常流量刷高 R2 Class B 读取费用。动作用“拦截”，不要用 JS 质询或托管质询，也不要对这个域名开 Bot Fight Mode：应用内更新和命令行下载不是浏览器，过不了质询。
6. **回填当前最新正式版**：新版本发布前，官网和新客户端都需要 R2 上已有一个版本。把 GitHub 上的最新 Release 同步一份过去（下面以 0.3.3 为例，凭证用 `read -s` 输入，不要写进 shell 历史）：

   ```bash
   version=0.3.3
   dir="$(mktemp -d)"
   gh release download "v$version" --repo wjiajian/sticker-manager --dir "$dir"
   mkdir "$dir/r2"
   for name in latest.json latest-windows.json; do
     sed "s#https://github.com/wjiajian/sticker-manager/releases/download/v$version/#https://dl.wjiajian.dpdns.org/releases/v$version/#g" \
       "$dir/$name" > "$dir/r2/$name"
   done
   read -rs R2_ACCOUNT_ID; read -rs R2_ACCESS_KEY_ID; read -rs R2_SECRET_ACCESS_KEY
   export R2_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY
   VERSION=$version node .github/scripts/r2-upload.mjs \
     "$dir"/sticker-manager_"$version"_* "$dir/r2/latest.json" "$dir/r2/latest-windows.json"
   ```

   回填的对象带哈希元数据，之后重跑这条命令会跳过已有文件。更早没有元数据的对象再次上传会被拒绝，确认要覆盖时在命令前加 `R2_ALLOW_OVERWRITE=1`。

   然后连续运行两次 `curl -sS -o /dev/null -D - https://dl.wjiajian.dpdns.org/releases/latest/latest.json`（Cloudflare 对 `HEAD` 请求不入缓存，需用 `GET` 验证），确认第二次请求的响应头出现 `cf-cache-status: HIT`，再手动运行一次「部署官网」。

### 重传同一版本

`releases/v<版本>/` 视为不可变，边缘缓存 1 年。出了问题尽量递增补丁号重新发版。重跑同一次构建（文件内容相同）不受影响；内容不同时上传脚本默认报错，因为 Cloudflare 边缘仍可能返回旧文件，而新清单里的签名对应新文件，客户端会因签名不符拒绝安装。

确实要用同一个版本号重传不同的文件时，给上传步骤加环境变量 `R2_ALLOW_OVERWRITE=1`（本地调用也可以加 `--allow-overwrite`）。上传后必须到 Caching › Configuration › Purge Cache 按 URL 清除这个版本目录下重传过的文件，以及 `releases/latest/` 下对应的清单。

## 首次打开

- **macOS**：下载的 DMG 装好后首次打开会被 Gatekeeper 拦下。先打开一次，再到“系统设置 › 隐私与安全性”底部点“仍要打开”。提示“已损坏”或想跳过这一步时，在终端执行 `xattr -cr /Applications/表情管理器.app`。
- **Windows**：会被 SmartScreen 拦一下，点“仍要运行”。

## 试运行发布版

发布版忽略 `STICKER_LIBRARY_DIR`，直接启动会打开真实仓库，首次启动还会登记开机自启。试运行必须隔离。

### macOS：隔离 HOME

```bash
release_home="$(mktemp -d /tmp/sticker-release-home.XXXXXX)"
mkdir -p "$release_home/Library/LaunchAgents" "$release_home/tmp"
env HOME="$release_home" TMPDIR="$release_home/tmp" \
  target/release/bundle/macos/表情管理器.app/Contents/MacOS/sticker-manager
```

- 用二进制的完整路径启动，不要通过 Dock 或访达打开测试副本，否则会丢掉隔离环境。
- 启动后确认偏好设置里的仓库路径在 `release_home` 下。不要在测试副本里填真实的同步账号。退出测试进程后再清理隔离目录。
- 隔离能生效，是因为当前锁定的依赖都优先读 `HOME`：Tauri 用 `dirs 7` 解析数据目录，自启依赖的 `auto-launch 0.6` 用 `dirs 6`，两者共用 `dirs-sys 0.5`。升级这些依赖后要先重新验证，再运行发布版。
- 检查 DMG 用 `hdiutil attach -nobrowse -readonly <DMG 路径>`，看完立即 `hdiutil detach <挂载点>`。
- 在 DMG、App Translocation 和系统临时目录里运行的应用不会登记自启，也不消耗首次登记的机会。要验证搬到稳定位置后的登记，用 `ditto` 把应用复制到 `/Users/Shared/` 下专用目录的 `Applications/` 里，仍用隔离 HOME 启动，测完退出并删除副本。不要把验收副本装进 `/Applications`。

### Windows：用便携版

便携版的仓库在程序旁边的 `data` 目录，也不登记开机自启。把便携 ZIP 解压到一个临时目录运行，就不会碰到安装版的仓库。安装版的安装、卸载和首次运行需要单独安排验收。

## Windows 本地构建

需要 Rust MSVC 工具链、C++ Build Tools、Windows SDK、Node.js 和项目固定版本的 pnpm；运行需要 WebView2 Runtime。

```powershell
pnpm --dir frontend install --frozen-lockfile
pnpm --dir frontend tauri build --debug --no-bundle --target x86_64-pc-windows-msvc -- --locked
pnpm --dir frontend tauri build --bundles nsis --target x86_64-pc-windows-msvc -- --locked
```

带 `--target` 时，Debug 程序和安装包在 `target/x86_64-pc-windows-msvc/` 下。workflow 用 runner 的默认目标，把安装包和便携 ZIP 整理到 `target/release/bundle/release/`。Debug 程序内嵌前端，可以直接运行。

真实窗口测试用 Debug 程序，并设置绝对路径的临时仓库：

```powershell
$env:STICKER_LIBRARY_DIR = Join-Path $env:TEMP ("sticker-test-" + [guid]::NewGuid())
& .\target\x86_64-pc-windows-msvc\debug\sticker-manager.exe
```

### 便携版

便携 ZIP 里有程序、`portable.flag` 和使用说明。把整个 ZIP 解压到可写目录后运行，首次启动会在旁边创建 `data` 仓库和 `webview` 缓存。

- 便携模式由程序所在目录的 `portable.flag` 启用。
- 不迁移安装版的仓库，不登记开机自启，不走应用内更新。
- 升级时先退出应用，再替换 EXE，保留 `portable.flag`、`data` 和 `webview`。换位置时移动整个目录。

### 图标

Windows 图标复用 `src-tauri/icons/app-icon.svg`，生成时把根 `viewBox` 改为 `72 72 880 880` 以减少任务栏图标的留白，用 `pnpm --dir frontend tauri icon` 生成后，只保留 ICO 和 128 像素 PNG 到 `src-tauri/icons/windows/`。`tauri.windows.conf.json` 使用这一组资源。

Windows 的仓库位置和旧目录迁移见 [ADR 0002](adr/0002-managed-library.md)，同步文件夹的文件名限制见 [tech-stack.md](tech-stack.md#同步)。

便携版的仓库位置固定在程序旁的 `data/`，更换位置请移动整个程序目录。
