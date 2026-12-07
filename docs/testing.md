# 测试

## 日常检查

应用代码没有自动触发的 CI，提交前在本地跑：

```bash
cargo fmt --all --check
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
pnpm --dir frontend test
pnpm --dir frontend typecheck
pnpm --dir frontend build
pnpm --dir website build
git diff --check
```

前端单元测试使用 Node 原生的 TypeScript 类型剥离功能，需要 Node 22.18 及以上版本。

## AI 识别

`cargo test -p sticker-core ai::` 使用临时 SQLite 仓库和仅监听 `127.0.0.1` 的 HTTP 服务，覆盖协议探测、请求内容、去掉 store 的重试、限流、错误分类与超时，也检查图片缩放、空值写入、竞态、同步重建后的归属、重试上限及按字段撤销，并用两个临时仓库验证识别值与撤销会同步、本机标记留在写入设备。`cargo test -p sticker-manager ai::` 检查凭据隔离和设置对外可见的字段。测试无需模型下载、外部服务或真实 API Key。

人工验收使用绝对路径的临时 `STICKER_LIBRARY_DIR` 和本机模拟接口。按以下顺序验收主窗口：

1. 配置接口并测试连接。模拟服务应能收到一张带 OK 字样的 JPEG；返回配文 OK 后，设置显示使用的格式。切换模型，再测一次探测顺序。
2. 开启导入后自动识别，导入一张透明图、一张动图和重复文件。核对请求数、首帧、白底、导入结果条和取消；手动输入配文或改名后再让模拟服务返回，原输入应保留。
3. 在详情中请求建议，分别采用或离开。右键多选时检查已跳过张数。在偏好设置确认整库待发送张数后，核对同步、进度、部分失败、取消和批次撤销。改过的字段在撤销后应保留。
4. 调试实例可加 `STICKER_FORCE_METERED=1` 模拟计费网络，验证自动批次等待、手动批次仍可运行。移动临时仓库后检查记录和凭据。用两个临时仓库验证远端同步来的表情不会自动发送。

## 网络同步的容器集成测试

WebDAV 和 S3 兼容后端有默认忽略的集成测试（`crates/core/src/sync/tests/network_integration.rs`），要连本机容器跑。地址和凭据都从环境变量读，下面的账号只是专用容器的测试值。必须串行执行（`--test-threads=1`），断线测试会停止再启动同一个容器，所以容器不能加 `--rm`。

### WebDAV

```bash
docker run -d --name sticker-sync-webdav -p 127.0.0.1:18080:8080 \
  rclone/rclone:latest serve webdav /data --addr :8080 --user sync-test --pass sync-test-only

SYNC_WEBDAV_URL=http://127.0.0.1:18080 \
SYNC_WEBDAV_USER=sync-test SYNC_WEBDAV_PASSWORD=sync-test-only \
SYNC_WEBDAV_CONTAINER=sticker-sync-webdav \
cargo test -p sticker-core sync::tests::network_integration::webdav_ \
  -- --ignored --nocapture --test-threads=1
```

### S3（MinIO）

任何 S3 兼容服务都行。用 MinIO 的话，先起一个容器并建好桶，再跑测试：

```bash
docker run -d --name sticker-sync-minio -p 127.0.0.1:19000:9000 \
  -e MINIO_ROOT_USER=sync-test -e MINIO_ROOT_PASSWORD=sync-test-only \
  <MinIO 镜像> server /data
curl -fsS --aws-sigv4 'aws:amz:us-east-1:s3' \
  --user sync-test:sync-test-only -X PUT http://127.0.0.1:19000/stickers

SYNC_S3_ENDPOINT=http://127.0.0.1:19000 SYNC_S3_REGION=us-east-1 \
SYNC_S3_BUCKET=stickers SYNC_S3_ACCESS_KEY_ID=sync-test \
SYNC_S3_SECRET_ACCESS_KEY=sync-test-only SYNC_S3_CONTAINER=sticker-sync-minio \
cargo test -p sticker-core sync::tests::network_integration::s3_ \
  -- --ignored --nocapture --test-threads=1
```

## 真实窗口测试

- 测试实例一律用 `STICKER_LIBRARY_DIR` 指向临时目录（绝对路径），不要动真实仓库。发布版忽略这个变量，试运行打包版的做法见[打包和发布](packaging.md#试运行发布版)。
- 移动仓库的位置记录写在 `STICKER_LIBRARY_DIR` 里，移动目标也只能选临时目录。
- 优先在后台操作目标窗口，不抢前台、不移动用户的鼠标；只有后台做不了的步骤（比如跨应用拖放）才短暂接管屏幕，并在报告里写明。
- 不修改系统设置（低数据模式、减少动态效果、外观等）。需要的话请用户自己切换；用户不切换就把这项记为跳过。

完整约定见 [AGENTS.md](../AGENTS.md)。

### Windows 悬浮球大小回归

在仓库根目录执行：

```powershell
pnpm --dir frontend tauri build --debug --no-bundle
node .github/scripts/ball-window.test.mjs
```

脚本使用临时仓库与独立 WebView2 数据目录，通过仅本机可用的调试端口在后台操作隐藏的主窗口，不移动系统鼠标；测试结束时关闭测试进程。覆盖实时预览、松手保存、键盘、恢复默认、Esc 取消、关闭按钮提交键盘草稿、单页目录定位、空搜索结果、清空后滑块保留及重启持久化，并延迟一次预览请求验证连续提交和后续取消不会覆盖已排队的保存。结果和截图写入 `target/ball-window-results/`。

### macOS 拖入与双平台剪贴板诊断

Debug 测试实例设置 `STICKER_DROP_DIAGNOSTICS=1`，使用绝对路径的临时 `STICKER_LIBRARY_DIR`。原生拖入日志仅记录类型、分流结果和 Promise 错误 domain/code；不记录路径、文件名、图片字节或错误详细描述。Release 忽略诊断开关。

自动检查：`cargo test -p sticker-manager staging::tests`、`cargo test -p sticker-manager clipboard::`、`cargo test -p sticker-manager drop_policy::tests` 和 `pnpm --dir frontend test`。单测不改写真实剪贴板。真实来源及主窗口、悬浮球的拖入、复制导入验收见 [聊天软件图片来源](chat-app-sources.md)。

升级 Tauri/Wry 必须复核 `macos_drop.rs` 的 WryWebView 类名、方法签名、注册类型、有效文件路径事件及未登记窗口行为（见 [ADR 0006](adr/0006-native-drop-and-clipboard-import.md)）。

### Windows 拖入格式诊断

Debug 构建可设置 `STICKER_DROP_DIAGNOSTICS=1`，在标准错误输出中记录 OLE 格式名称、编号、介质和 HRESULT；不记录文件名、路径或图片内容。仍须将 `STICKER_LIBRARY_DIR` 设为临时目录。Release 构建忽略这个诊断开关。

应分别测试文件路径、虚拟文件、PNG/DIB，以及聊天软件只允许内部拖动的表情。`QueryGetData` 必须返回 `S_OK` 才算支持；`S_FALSE` 不能显示“松开导入”。来源未允许复制时也不能接受拖入。

对应回归测试：`cargo test -p sticker-manager windows_drop::tests --locked`。测试涵盖格式协商、后台读取、临时文件生命周期、图片像素、动画原文件和导入去重；真实聊天来源的导出限制仍需人工验证。

### Windows 呼出快捷键回归

```powershell
pnpm --dir frontend tauri build --debug --no-bundle
node .github/scripts/panel-shortcut.test.mjs
```

脚本使用临时仓库和独立 WebView2 目录，通过本机 CDP 在后台操作隐藏的主窗口，不接管前台或鼠标。脚本通过 `[data-section=panel]` 定位录制控件，覆盖录制、原组合再次录制、非法按键、Esc 保留对话框、按钮失焦取消、保存广播早于响应的竞态、保存时取消、停用、恢复默认和重启持久化；结果写入 `target/panel-shortcut-results/`。macOS 上只能用 `node --check .github/scripts/panel-shortcut.test.mjs` 检查语法，不能替代 Windows 实机验收。

补充人工验收：从其他应用触发新组合、旧组合失效，模拟其他程序占用与释放后重试；检查非美式布局、中文输入状态、主窗口失焦、Tab 切换焦点、搜索筛掉表情面板分区、页面重载、60 秒超时、深浅色及读屏播报。Windows 核对 VK 与布局的对应，macOS 核对 Option 死键；使用临时仓库，不修改系统设置。

Rust 的 `shortcut::tests` 覆盖双平台键位表、规范化、保留组合、可访问文案、VK 映射、注册/注销/持久化失败回滚、重试刷新错误和录制会话隔离；设置测试覆盖旧字段缺失、null 停用及非法值容错保留其他设置。
