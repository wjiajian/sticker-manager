import { CheckIcon, MagnifyingGlassIcon, XCircleIcon, XIcon } from "@phosphor-icons/react";
import { listen } from "@tauri-apps/api/event";
import { confirm, open } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ipc, type LibraryLocation, type MoveStatus, type Settings, type SyncStatus, type UpdateStatus } from "../../../lib/ipc";
import { usePanelShortcut } from "../../../lib/panelShortcut";
import { platform } from "../../../lib/platform";
import { useLibraryOverview } from "../../../lib/queries";
import { useStatusEvent } from "../../../lib/useStatusEvent";
import { exportBusy, exportDismissed, useExportStore } from "../../../stores/export";
import { InlineError, PreferencesViewContext, PrefSection, SettingRow } from "./PreferencesLayout";
import { failure, percentage, PreferencesNav, type NavStatus } from "./PreferencesNav";
import { createPreferencesView, DEFAULT_SECTION, focusTarget, type SectionId } from "./preferencesSections";
import { AppearanceSettings, appearanceLabel } from "./sections/AppearanceSettings";
import { BallSettings } from "./sections/BallSettings";
import { ExportSettings } from "./sections/ExportSettings";
import { LibrarySettings } from "./sections/LibrarySettings";
import { PanelSettings } from "./sections/PanelSettings";
import { StartupSettings } from "./sections/StartupSettings";
import { SyncPreferences } from "./sections/SyncPreferences";
import { UpdateSettings } from "./sections/UpdateSettings";
import { useBallSize } from "./useBallSize";
import { storageSize, syncLabel } from "../useSyncStatus";

const sectionFor = {
  appearance: "appearance", autostart: "startup", ball: "ball", "auto-hide": "ball", directory: "library", move: "library", "auto-update": "update",
} as const;

/**
 * 左侧八个分类各占一页，同一时间只显示一页；输入搜索词时临时改为跨分类显示命中的设置。
 * 所有分类在对话框打开期间都保持挂载，只用 hidden 切换显隐。
 */
export function PreferencesDialog({ onClose, sync, syncReadError, initialSection, update, updateReadError, onShowUpdate }: {
  onClose: () => void; sync?: SyncStatus; syncReadError?: string; updateReadError?: string; initialSection?: SectionId; update?: UpdateStatus; onShowUpdate: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const title = useId();
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const clearQuery = useCallback(() => { setInput(""); setQuery(""); }, []);
  // 搜索期间不改当前分类，清空搜索后回到原来的页。
  const [activeSection, setActiveSection] = useState<SectionId>(initialSection ?? DEFAULT_SECTION);
  const view = useMemo(() => createPreferencesView(activeSection, query), [activeSection, query]);
  const focusHeading = useCallback((section: SectionId) => {
    const root = content.current;
    if (!root) return;
    // 不用 scrollIntoView：WKWebView 会连外层对话框一起滚，把顶栏藏起来。
    root.scrollTop = 0;
    root.querySelector<HTMLElement>(`[data-section="${section}"] h3`)?.focus({ preventScroll: true });
  }, []);
  // 在 DOM 提交、hidden 已解除后同步聚焦，不等 requestAnimationFrame：隐藏的窗口里它可能迟迟不触发。
  const [focusRequest, setFocusRequest] = useState<{ section: SectionId }>();
  useLayoutEffect(() => { if (focusRequest) focusHeading(focusRequest.section); }, [focusRequest, focusHeading]);
  // 搜索词一变，右侧内容整个换掉，从顶部看起。
  useLayoutEffect(() => { if (content.current) content.current.scrollTop = 0; }, [query]);
  const select = useCallback((section: SectionId) => {
    clearQuery();
    setActiveSection(section);
    setFocusRequest({ section });
  }, [clearQuery]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const settingsRef = useRef<Settings | null>(null);
  const [autostart, setAutostart] = useState<boolean | null>(null);
  const [autoError, setAutoError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sectionErrors, setSectionErrors] = useState<Partial<Record<SectionId, string>>>({});
  const setError = useCallback((id: SectionId, message: string | null) => {
    setSectionErrors(previous => ({ ...previous, [id]: message ?? undefined }));
  }, []);
  const libraryError = useCallback((message: string | null) => setError("library", message), [setError]);
  const [location, setLocation] = useState<LibraryLocation | null>(null);
  const [move, setMove] = useState<MoveStatus | null>(null);
  useStatusEvent("library-location-changed", ipc.libraryLocation, setLocation, libraryError);
  useStatusEvent("library-move-status-changed", ipc.libraryMoveStatus, setMove, libraryError);
  const overview = useLibraryOverview();
  const shortcut = usePanelShortcut();
  const shortcutRecording = useRef(false);
  const exports = useExportStore();
  const exporting = exportBusy(exports);
  const [busy, setBusy] = useState<keyof typeof sectionFor | null>(null);
  const working = useRef(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [savedFlash, setSavedFlash] = useState(false);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(false);
  function flashSaved() {
    if (!mounted.current) return;
    clearTimeout(flashTimer.current);
    setSavedFlash(true);
    flashTimer.current = setTimeout(() => setSavedFlash(false), 2000);
  }
  const ball = useBallSize(settings, settingsRef, setSettings, message => setError("ball", message));
  useLayoutEffect(() => {
    // 在布局阶段打开，后面的布局副作用（退出拦截切到仓库页）才能把焦点放进对话框。
    const element = dialog.current!;
    element.showModal();
    if (initialSection) focusHeading(initialSection);
    else search.current?.focus();
    return () => element.close();
  }, []);
  useEffect(() => {
    mounted.current = true;
    let disposed = false;
    let receivedEvent = false;
    let lastBallSize: number | undefined;
    const listening = listen<Settings>("settings-changed", ({ payload }) => {
      if (disposed) return;
      receivedEvent = true;
      if (lastBallSize !== undefined && lastBallSize !== payload.ballSize) flashSaved();
      lastBallSize = payload.ballSize;
      settingsRef.current = payload;
      setSettings(payload);
      setLoadError(null);
    });
    void listening.then(() => ipc.getSettings()).then(s => {
      if (!disposed && !receivedEvent) { lastBallSize = s.ballSize; settingsRef.current = s; setSettings(s); }
    }).catch(e => { if (!disposed && !receivedEvent) setLoadError(String(e)); });
    void ipc.getAutostart().then(value => { if (!disposed) setAutostart(value); })
      .catch(e => { if (!disposed) setAutoError(String(e)); });
    return () => {
      disposed = true;
      mounted.current = false;
      clearTimeout(flashTimer.current);
      void listening.then(cleanup => cleanup(), () => {});
      void ipc.clearLibraryMoveNotice().catch(() => {});
    };
  }, []);
  const quitRequests = move?.running ? move.quitRequests : 0;
  const handledQuit = useRef(0);
  useLayoutEffect(() => {
    if (!quitRequests) { handledQuit.current = 0; return; }
    if (handledQuit.current === quitRequests) return;
    handledQuit.current = quitRequests;
    // 搜索可能把移动进度和取消按钮筛掉，先清空搜索再切到仓库页。
    select("library");
  }, [quitRequests, select]);

  async function change(kind: keyof typeof sectionFor, operation: () => Promise<unknown>) {
    if (working.current) return;
    working.current = true;
    setBusy(kind);
    setError(sectionFor[kind], null);
    try {
      await operation();
      if (kind !== "directory" && kind !== "move" && kind !== "autostart") flashSaved();
    } catch (reason) {
      setError(sectionFor[kind], String(reason));
      try {
        const current = await ipc.getSettings();
        settingsRef.current = current;
        setSettings(current);
      } catch { /* Keep the original error. */ }
    } finally {
      working.current = false;
      setBusy(null);
    }
  }
  async function toggleAutostart() {
    setAutoError(null);
    try {
      const result = await ipc.setAutostart(!autostart);
      setAutostart(result.enabled);
      setAutoError(result.error);
      if (!result.error) flashSaved();
    } catch (reason) {
      setAutoError(String(reason));
      try { setAutostart(await ipc.getAutostart()); } catch { setAutostart(null); }
    }
  }
  function moveLibrary(restore: boolean) {
    return change("move", async () => {
      const path = restore ? location?.defaultPath : await open({ title: "选择新的仓库位置", directory: true, multiple: false, canCreateDirectories: true });
      if (!path) return;
      if (move?.report || move?.error) await ipc.clearLibraryMoveNotice();
      const target = await ipc.inspectLibraryTarget(path);
      if (await confirm(`仓库（${storageSize(target.bytes)}，${target.files} 个文件）会复制到：
${target.path}

检查无误后会切换并删除原位置的仓库文件。期间同步会暂停，导入、导出和退出应用不可用。请不要断开这个磁盘。`, {
        title: restore ? "恢复默认位置" : "移动仓库", kind: "warning", okLabel: "移动", cancelLabel: "取消",
      })) await ipc.moveLibrary(path).catch(async (reason: unknown) => {
        // 后端已记录的移动失败由进度区域显示。
        const current = await ipc.libraryMoveStatus().catch(() => null);
        if (current?.error !== String(reason)) throw reason;
      });
    });
  }

  const moving = !!move?.running || busy === "move";
  const loading = !settings && !loadError;
  const reading = loading || (autostart === null && !autoError) || (!location && !sectionErrors.library) || (!sync && !syncReadError) || (!update && !updateReadError);
  function requestClose() {
    if (moving) return;
    ball.commitDraftBeforeClose();
    onClose();
  }
  function cancelDialog() {
    if (moving || shortcutRecording.current) return;
    if (document.activeElement === search.current && input) { clearAndFocus(); return; }
    ball.cancelPreview();
    onClose();
  }
  function clearAndFocus() { clearQuery(); search.current?.focus(); }
  const state = shortcut.data;
  const statuses: Record<SectionId, NavStatus> = {
    appearance: { text: appearanceLabel(settings?.appearance) },
    startup: autoError ? failure : { text: autostart === null ? "" : autostart ? "开启" : "关闭" },
    ball: { text: settings && (settings.ballVisible ? `${ball.displayBallSize} px` : "已隐藏") },
    panel: shortcut.error ? failure : state?.status === "failed" ? { text: "失败", error: true } : { text: state?.status === "disabled" ? "已停用" : state?.label },
    sync: syncReadError ? failure : !sync ? {} : sync.phase === "error" ? { ...failure, dot: "bg-accent" } : !sync.target ? { text: "未设置" }
      : { text: sync.phase === "syncing" && sync.progress?.total ? percentage(sync.progress.completed, sync.progress.total) : syncLabel(sync),
          dot: sync.phase === "synced" ? "bg-synced" : "bg-ink-secondary" },
    library: move?.error ? failure : { text: location?.isCustom ? "自定义" : overview.data && `${overview.data.all} 张` },
    export: exports.status?.running ? { text: `${exports.status.progress.processed}/${exports.status.progress.total}` }
      : exports.error || (!exportDismissed(exports) && (exports.status?.error || exports.status?.report?.failures.length)) ? failure : {},
    update: updateReadError || checkError || update?.error ? failure : update?.available && !update.ignored ? { text: "新版本", dot: "bg-accent" } : {},
  };
  for (const id of Object.keys(sectionErrors) as SectionId[]) if (sectionErrors[id]) statuses[id] = id === "sync" ? { ...failure, dot: "bg-accent" } : failure;
  if (moving) statuses.library = { text: move?.stage === "copying" ? percentage(move.progress.copied, move.progress.total) : "移动中" };
  if (update?.phase === "installing" || update?.phase === "downloading") {
    statuses.update = { text: update.phase === "installing" ? "100%" : update.total ? percentage(update.downloaded, update.total) : "下载中" };
  }
  const page = (id: SectionId) => ({ prefix: title, id, error: id === "sync" ? undefined : sectionErrors[id] });
  return <dialog ref={dialog} aria-labelledby={title} aria-describedby={`${title}-save`}
    className="m-auto h-150 max-h-[calc(100%-48px)] w-190 max-w-[calc(100%-48px)] overflow-clip rounded-card border border-line bg-surface text-ink tabular-nums backdrop:bg-overlay"
    onKeyDown={event => {
      if (shortcutRecording.current || event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.shiftKey) return;
      const modifier = platform === "macos" ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (modifier && event.key.toLowerCase() === "f") { event.preventDefault(); search.current?.focus(); search.current?.select(); }
    }}
    onCancel={event => { event.preventDefault(); cancelDialog(); }}>
    <PreferencesViewContext.Provider value={view}>
      <div className="grid h-full grid-cols-[192px_minmax(0,1fr)] grid-rows-[64px_minmax(0,1fr)]">
        <header className="flex items-center bg-chrome px-5">
          <h2 id={title} className="text-lg font-semibold">偏好设置</h2>
        </header>
        <div className="flex items-center gap-4 px-6">
          <div className="flex min-w-0 max-w-72 flex-1 items-center gap-2 rounded-control bg-muted pr-1 pl-3 focus-within:outline-2 focus-within:outline-accent">
            <MagnifyingGlassIcon size={16} aria-hidden className="shrink-0 text-ink-secondary" />
            <input ref={search} type="search" aria-label="搜索设置" placeholder="搜索设置…" value={input}
              className="min-w-0 flex-1 appearance-none py-2 outline-none! [&::-webkit-search-cancel-button]:hidden"
              onChange={event => { setInput(event.target.value); if (!composing.current) setQuery(event.target.value); }}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={event => { composing.current = false; setQuery(event.currentTarget.value); }}
              onKeyDown={event => {
                if (event.nativeEvent.isComposing || composing.current || event.keyCode === 229) return;
                if (event.key === "Escape") {
                  // WKWebView 里原生 search 输入框即使为空也会吞掉 Escape，导致外层 dialog 收不到 cancel 事件。
                  event.preventDefault();
                  cancelDialog();
                }
                if (event.key === "Enter") {
                  // 搜索态聚焦首个命中的分类，不清空搜索；分页态聚焦当前分类。
                  event.preventDefault();
                  const target = focusTarget(view);
                  if (target) setFocusRequest({ section: target });
                }
              }} />
            {input ? <button type="button" aria-label="清空搜索" title="清空搜索" onClick={clearAndFocus} className="interactive rounded-inset p-1 hover:bg-hover active:scale-98">
              <XCircleIcon size={16} aria-hidden /></button> : <span aria-hidden className="pr-2 text-xs text-ink-secondary">{platform === "macos" ? "⌘F" : "Ctrl+F"}</span>}
          </div>
          <span className="sr-only" role="status">{view.mode === "search" && (view.empty ? "没有找到匹配的设置" : `找到 ${view.matched.items.size} 项设置`)}</span>
          <div className="ml-auto flex shrink-0 items-center gap-3">
            <p id={`${title}-save`} className={`flex items-center gap-1 whitespace-nowrap text-xs ${moving ? "text-accent" : "text-ink-secondary"}`}>
              {moving ? "正在移动仓库，完成或取消后才能关闭" : savedFlash ? <><CheckIcon size={16} aria-hidden className="text-synced" />已保存</> : "更改会自动保存"}
            </p>
            <button type="button" aria-label="关闭偏好设置" title="关闭偏好设置" disabled={moving} onClick={requestClose}
              className="interactive rounded-control p-2 hover:bg-hover active:scale-98 disabled:opacity-50"><XIcon size={16} aria-hidden /></button>
          </div>
        </div>
        <PreferencesNav prefix={title} view={view} statuses={statuses} update={update} onSelect={select} />
        {reading && <span className="sr-only" role="status">正在读取设置</span>}
        <div ref={content} aria-busy={reading} className="flex min-h-0 flex-col gap-12 overflow-y-auto px-6 pt-6 pb-12">
          <InlineError message={loadError} />
          <PrefSection {...page("appearance")}>
            <AppearanceSettings prefix={title} settings={settings} loading={loading} busy={!!busy}
              onChange={value => void change("appearance", async () => setSettings(await ipc.setAppearance(value)))} />
          </PrefSection>
          <PrefSection {...page("startup")}>
            <StartupSettings prefix={title} autostart={autostart} error={autoError} busy={!!busy} onToggle={() => void change("autostart", toggleAutostart)} />
          </PrefSection>
          <PrefSection {...page("ball")}>
            <BallSettings prefix={title} settings={settings} ball={ball} loading={loading} busy={!!busy}
              onToggleVisible={() => void change("ball", async () => setSettings(await ipc.setBallVisible(!settings!.ballVisible)))}
              onAutoHide={seconds => void change("auto-hide", async () => setSettings(await ipc.setBallAutoHide(seconds)))} />
          </PrefSection>
          <PrefSection {...page("panel")}>
            <PanelSettings active={view.isSectionVisible("panel")} onRecordingChange={value => { shortcutRecording.current = value; }} />
          </PrefSection>
          <PrefSection {...page("sync")}><SettingRow item="sync" stacked>
            <SyncPreferences status={sync} readError={syncReadError} error={sectionErrors.sync} setError={message => setError("sync", message)} />
          </SettingRow></PrefSection>
          <PrefSection {...page("library")}>
            <LibrarySettings location={location} move={move} busy={!!busy} exporting={exporting} error={sectionErrors.library} onError={libraryError}
              onMove={restore => void moveLibrary(restore)} onOpen={() => void change("directory", ipc.openLibraryDirectory)} />
          </PrefSection>
          <PrefSection {...page("export")}>
            <ExportSettings disabled={!!busy || !overview.data?.all || exporting || !!move?.running} />
          </PrefSection>
          <PrefSection {...page("update")}>
            <UpdateSettings prefix={title} update={update} settings={settings} loading={loading} busy={!!busy} checkError={checkError ?? updateReadError ?? null} updateReadFailed={!!updateReadError}
              onShow={onShowUpdate} onCheck={() => { setCheckError(null); void ipc.checkUpdate().catch(e => setCheckError(String(e))); }}
              onAuto={() => void change("auto-update", async () => setSettings(await ipc.setAutoCheckUpdates(!settings!.autoCheckUpdates)))} />
          </PrefSection>
          {view.empty && <div className="m-auto flex max-w-full flex-col items-center gap-3 text-center">
            <MagnifyingGlassIcon size={48} aria-hidden className="text-ink-secondary" /><p className="break-all text-base">没有找到和“{query}”有关的设置</p>
            <p className="text-sm text-ink-secondary">换个关键词，或<button type="button" className="rounded-inset underline underline-offset-4" onClick={clearAndFocus}>清空搜索</button></p>
          </div>}
        </div>
      </div>
    </PreferencesViewContext.Provider>
  </dialog>;
}
