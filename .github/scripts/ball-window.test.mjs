// Drive the built Windows WebView2 app through its debug-only CDP endpoint.
// All settings and WebView data belong to a fresh temporary test directory.
// --autostart keeps the main window hidden; CDP input never moves the user's mouse.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

assert.equal(process.platform, "win32", "This test requires Windows and WebView2.");
const root = await mkdtemp(join(tmpdir(), "sticker-ball-actions-"));
const library = join(root, "library");
const artifacts = resolve("target/ball-window-results");
await mkdir(artifacts, { recursive: true });
const delay = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(read, description, timeout = 30_000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try { const value = await read(); if (value) return value; } catch (error) { last = error; }
    await delay(100);
  }
  throw Error(`Timed out: ${description}`, { cause: last });
}
async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const port = server.address().port;
  await new Promise((done) => server.close(done));
  return port;
}
async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((done, reject) => {
    socket.addEventListener("open", done, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let sequence = 0;
  const requests = new Map();
  socket.addEventListener("message", ({ data }) => {
    const result = JSON.parse(data);
    const pending = requests.get(result.id);
    if (!pending) return;
    requests.delete(result.id);
    clearTimeout(pending.timer);
    if (result.error) pending.reject(Error(JSON.stringify(result.error)));
    else pending.resolve(result.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { requests.delete(id); reject(Error(`CDP timeout: ${method}`)); }, 10_000);
    requests.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
  return {
    send,
    close: () => socket.close(),
    async evaluate(expression) {
      const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    },
  };
}

let app;
let main;
let ball;
let output = "";
async function start() {
  const port = await freePort();
  app = spawn(resolve("target/debug/sticker-manager.exe"), ["--autostart"], {
    windowsHide: true,
    env: {
      ...process.env,
      STICKER_LIBRARY_DIR: library,
      WEBVIEW2_USER_DATA_FOLDER: join(root, `webview-${port}`),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --disable-background-timer-throttling`,
    },
  });
  app.stdout.on("data", (data) => { output += data; });
  app.stderr.on("data", (data) => { output += data; });
  const pages = await until(async () => {
    if (app.exitCode !== null) throw Error(`App exited ${app.exitCode}: ${output}`);
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    return targets.some((page) => page.url.includes("ball.html"))
      && targets.some((page) => /\/(?:index\.html)?$/.test(page.url)) && targets.length >= 4 && targets;
  }, "WebView2 pages", 60_000);
  const mainPage = pages.find((page) => /\/(?:index\.html)?$/.test(page.url));
  assert.ok(mainPage, JSON.stringify(pages));
  main = await connect(mainPage.webSocketDebuggerUrl);
  ball = await connect(pages.find((page) => page.url.includes("ball.html")).webSocketDebuggerUrl);
  await until(() => main.evaluate("[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '偏好设置') && !!window.__TAURI_INTERNALS__"), "main app ready");
}
async function stop() {
  main?.close();
  ball?.close();
  if (app && app.exitCode === null) {
    const exited = new Promise((done) => app.once("exit", done));
    app.kill();
    await exited;
  }
}
const invoke = (client, command, args = {}) => client.evaluate(
  `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`,
);
const slider = "dialog[open] [data-section=ball]:not([hidden]) input[type=range]";
const saved = async () => JSON.parse(await readFile(join(library, "local/settings.json"), "utf8"));
const state = () => invoke(ball, "ball_state");
const win32BallType = `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class Win32Ball {
  public delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] public static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);
  public static IntPtr Find(uint targetPid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hwnd, _) => {
      uint pid;
      GetWindowThreadProcessId(hwnd, out pid);
      if (pid != targetPid) return true;
      var sb = new StringBuilder(64);
      GetWindowText(hwnd, sb, sb.Capacity);
      if (sb.ToString() == "\\u60ac\\u6d6e\\u7403") { found = hwnd; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
'@`;
async function ballWindowStyle(stripTransparent = false) {
  const script = `${win32BallType}
$hwnd = [Win32Ball]::Find(${app.pid})
if ($hwnd -eq [IntPtr]::Zero) { throw "Ball HWND not found for pid ${app.pid}" }
$ex = [Win32Ball]::GetWindowLongPtr($hwnd, -20).ToInt64()
if ($${stripTransparent}) {
  [void][Win32Ball]::SetWindowLongPtr($hwnd, -20, [IntPtr]($ex -band (-bnot 0x20L)))
  $ex = [Win32Ball]::GetWindowLongPtr($hwnd, -20).ToInt64()
}
@{
  visible = [Win32Ball]::IsWindowVisible($hwnd)
  transparent = (($ex -band 0x20L) -ne 0)
  layered = (($ex -band 0x80000L) -ne 0)
  exStyle = $ex
} | ConvertTo-Json -Compress`;
  const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
  return JSON.parse(stdout.trim());
}
async function ensureNotHoveredOnBoot() {
  if (!(await state()).hovered) return;
  await stop();
  await mkdir(join(library, "local"), { recursive: true });
  await writeFile(join(library, "local/settings.json"), JSON.stringify({
    version: 1,
    ballVisible: true,
    ballPosition: { display: "", edge: "left", y: 0.1 },
  }));
  await start();
  assert.equal((await state()).hovered, false, "fallback position must not be under cursor");
}
async function verifyClickThrough() {
  await ensureNotHoveredOnBoot();
  const initial = await until(async () => {
    const info = await ballWindowStyle();
    return info.visible && info;
  }, "ball visible on autostart");
  assert.equal(initial.transparent, true, `autostart ball must set WS_EX_TRANSPARENT: ${JSON.stringify(initial)}`);
  assert.equal(initial.layered, true, `autostart ball must set WS_EX_LAYERED: ${JSON.stringify(initial)}`);

  await invoke(main, "set_ball_visible", { visible: false });
  await until(async () => !(await ballWindowStyle()).visible, "ball hidden");
  await invoke(main, "set_ball_visible", { visible: true });
  const reshown = await until(async () => {
    const info = await ballWindowStyle();
    return info.visible && info;
  }, "ball reshown");
  assert.equal(reshown.transparent, true, `reshown ball must preserve WS_EX_TRANSPARENT: ${JSON.stringify(reshown)}`);
  assert.equal(reshown.layered, true, `reshown ball must preserve WS_EX_LAYERED: ${JSON.stringify(reshown)}`);

  const stripped = await ballWindowStyle(true);
  assert.equal(stripped.transparent, false, "external style reset clears WS_EX_TRANSPARENT");
  await until(async () => (await ballWindowStyle()).transparent, "tick restores WS_EX_TRANSPARENT");
}
async function sizeIs(size) {
  await until(async () => (await state()).size === size, `native ball size ${size}`);
  await until(async () => (await saved()).ballSize === size, `saved size ${size}`);
  await until(() => ball.evaluate(`document.querySelector('button')?.style.width === '${size}px'`), `rendered size ${size}`);
  await until(() => main.evaluate(`!document.querySelector('dialog[open]') || document.querySelector('${slider}')?.value === '${size}'`), "size readout updated");
}
async function preferences() {
  await main.evaluate("[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '偏好设置').click()");
  await until(() => main.evaluate("!!document.querySelector('dialog[open]')"), "preferences open");
  await main.evaluate("document.querySelector('dialog[open] [data-nav=ball]').click()");
  await until(() => main.evaluate(`!!document.querySelector('${slider}:not(:disabled)')`), "size slider enabled");
}
const visibleSections = "[...document.querySelectorAll('dialog[open] [data-section]:not([hidden])')].map(s => s.dataset.section).join()";
async function search(text) {
  await main.evaluate("document.querySelector('dialog[open] input[type=search]').focus()");
  await main.send("Input.insertText", { text });
}
async function dragToMaximum() {
  const rect = await main.evaluate(`(() => { const r = document.querySelector('${slider}').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  await main.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await main.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x + rect.width - 1, y, button: "left", buttons: 1 });
  await until(async () => (await state()).size === 80, "live size preview");
  return { x: rect.x + rect.width + 50, y };
}
const release = ({ x, y }) => main.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
const key = (type, key, code) => main.send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code });

async function rapidAdjustments(cancelSecond) {
  await main.evaluate("document.querySelector('dialog[open] button[aria-label=关闭偏好设置]')?.click()");
  await until(() => main.evaluate("!document.querySelector('dialog[open]')"), "previous preferences closed");
  await invoke(main, "set_ball_size", { size: 56 });
  await sizeIs(56);
  await preferences();
  // Hold the first preview IPC request while real pointer/key events queue the
  // next gestures. The app's React handlers and native persistence remain intact.
  await main.evaluate(`(() => {
    const original = window.fetch;
    window.ballQueueTest = { calls: [], held: false, release: null, restore: () => { window.fetch = original; } };
    window.fetch = async function(input, options) {
      const command = new URL(String(input)).pathname.slice(1);
      if (command === 'preview_ball_size' || command === 'set_ball_size') {
        const args = JSON.parse(options.body);
        window.ballQueueTest.calls.push({ command, size: args.size });
        if (command === 'preview_ball_size' && args.size !== null && !window.ballQueueTest.held) {
          window.ballQueueTest.held = true;
          await new Promise(resolve => { window.ballQueueTest.release = resolve; });
        }
      }
      return original.call(this, input, options);
    };
  })()`);
  try {
    const rect = await main.evaluate(`(() => { const r = document.querySelector('${slider}').getBoundingClientRect(); return { left: r.x + 2, right: r.right - 2, y: r.y + r.height / 2 }; })()`);
    const mouse = (type, x, buttons) => main.send("Input.dispatchMouseEvent", {
      type, x, y: rect.y, button: "left", buttons, clickCount: 1,
    });
    await mouse("mousePressed", rect.right, 1);
    await until(() => main.evaluate("!!window.ballQueueTest.release"), "first preview held");
    assert.equal((await saved()).ballSize, 56);
    await mouse("mouseReleased", rect.right, 0); // First gesture commits 80.
    await mouse("mousePressed", rect.left, 1); // Second gesture previews 40.
    if (cancelSecond) {
      await key("keyDown", "Escape", 27);
      await key("keyUp", "Escape", 27);
      await until(() => main.evaluate("!document.querySelector('dialog[open]')"), "second gesture cancelled");
    }
    await mouse("mouseReleased", rect.left, 0);
    await main.evaluate("window.ballQueueTest.release()");
    await sizeIs(cancelSecond ? 80 : 40);
    const calls = await main.evaluate("window.ballQueueTest.calls");
    assert.deepEqual(
      calls.filter(({ command }) => command === "set_ball_size").map(({ size }) => size),
      cancelSecond ? [80] : [80, 40],
      "released commits must survive later previews and cancellation, in order",
    );
    await writeFile(join(artifacts, `rapid-${cancelSecond ? "cancel" : "commit"}.json`), JSON.stringify({ calls, saved: (await saved()).ballSize }, null, 2));
  } finally {
    await main.evaluate("window.ballQueueTest.release?.(); window.ballQueueTest.restore()");
  }
}

try {
  await start();
  await verifyClickThrough();
  await invoke(main, "set_ball_size", { size: 56 });
  await preferences();
  let position = await dragToMaximum();
  assert.equal((await saved()).ballSize, 56, "drag must not persist");
  await delay(3500);
  assert.equal((await state()).collapsed, false, "preview prevents auto-hide");
  assert.equal((await saved()).ballSize, 56);
  await release(position); // outside the slider
  await sizeIs(80);

  await main.evaluate(`document.querySelector('${slider}').focus()`);
  await key("keyDown", "Home", 36);
  await until(async () => (await state()).size === 40, "keyboard preview");
  assert.equal((await saved()).ballSize, 80, "held key must not persist");
  await key("keyUp", "Home", 36);
  await sizeIs(40);
  await main.evaluate("[...document.querySelectorAll('dialog[open] [data-section=ball] button')].find(b => b.textContent.trim() === '恢复默认').click()");
  await sizeIs(56);

  position = await dragToMaximum();
  await key("keyDown", "Escape", 27);
  await key("keyUp", "Escape", 27);
  await until(() => main.evaluate("!document.querySelector('dialog[open]')"), "Escape closes preferences");
  await release(position);
  await sizeIs(56);
  assert.equal((await saved()).ballSize, 56, "Escape cancels held pointer preview");
  await preferences();
  position = await dragToMaximum();
  await release(position);
  await sizeIs(80);
  const screenshot = await main.send("Page.captureScreenshot", { format: "png" });
  await writeFile(join(artifacts, "preferences-80.png"), Buffer.from(screenshot.data, "base64"));
  await stop();
  await start();
  await sizeIs(80);
  await rapidAdjustments(false);
  await rapidAdjustments(true);
  await stop();
  await start();
  await sizeIs(80);
  await preferences();
  await until(() => main.evaluate("document.querySelector('[data-nav=ball]').getAttribute('aria-current') === 'page'"), "ball page selected");
  assert.equal(await main.evaluate(visibleSections), "ball", "page mode shows only the selected section");
  assert.equal(
    await main.evaluate("document.activeElement === document.querySelector('dialog[open] [data-section=ball] > h3')"),
    true,
    "switching focuses the section heading",
  );
  assert.ok(await main.evaluate(`(() => {
    const dialog = document.querySelector('dialog[open]');
    const header = dialog.querySelector('header').getBoundingClientRect();
    return header.top >= dialog.getBoundingClientRect().top && dialog.scrollTop === 0;
  })()`), "page navigation keeps the toolbar visible");
  await main.evaluate(`window.originalSlider = document.querySelector('${slider}')`);
  await search("zzz");
  await until(() => main.evaluate("document.querySelectorAll('dialog[open] [data-section]:not([hidden])').length === 0 && [...document.querySelectorAll('dialog button')].some(b => b.textContent === '清空搜索' && b.offsetWidth)"), "empty search results");
  assert.ok(
    await main.evaluate(`(() => {
      const buttons = [...document.querySelectorAll('dialog[open] [data-nav]')];
      return buttons.length === 8 && buttons.every(b => !b.disabled && !b.hasAttribute('aria-current'));
    })()`),
    "search keeps all eight sections clickable and selects none",
  );
  await main.evaluate("document.querySelector('dialog button[aria-label=清空搜索]').click()");
  await until(() => main.evaluate(`${visibleSections} === 'ball' && document.querySelector('${slider}') === window.originalSlider`), "clearing returns to the ball page");
  await search("恢复默认");
  await until(() => main.evaluate(`${visibleSections} === 'ball,panel,library'`), "search spans sections");
  await main.evaluate("document.querySelector('dialog[open] [data-nav=appearance]').click()");
  await until(() => main.evaluate(`${visibleSections} === 'appearance' && document.querySelector('dialog[open] input[type=search]').value === ''`), "section click clears the search");
  assert.equal(await main.evaluate("document.querySelector('[data-nav=appearance]').getAttribute('aria-current')"), "page");
  await main.evaluate("document.querySelector('dialog[open] [data-nav=ball]').click()");
  await until(() => main.evaluate(`document.querySelector('${slider}') === window.originalSlider`), "slider remains mounted");
  await main.evaluate(`document.querySelector('${slider}').focus()`);
  await key("keyDown", "Home", 36);
  await until(async () => (await state()).size === 40, "held keyboard preview before close");
  await main.evaluate("document.querySelector('dialog button[aria-label=关闭偏好设置]').click()");
  await key("keyUp", "Home", 36);
  await sizeIs(40);
  await writeFile(join(artifacts, "result.json"), JSON.stringify({ passed: true, savedSize: 40, rapidCommit: true, rapidCancel: true, library }, null, 2));
  console.log("Native WebView2 preview, save, keyboard, reset, Escape, rapid gestures, and restart checks passed.");
} catch (error) {
  await writeFile(join(artifacts, "failure.txt"), String(error.stack ?? error));
  try {
    const screenshot = await main.send("Page.captureScreenshot", { format: "png" });
    await writeFile(join(artifacts, "failure.png"), Buffer.from(screenshot.data, "base64"));
  } catch { /* Startup failures may not expose a CDP target. */ }
  throw error;
} finally {
  await writeFile(join(artifacts, "app.log"), output);
  await stop();
}
