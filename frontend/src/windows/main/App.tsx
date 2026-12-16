import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { isTauri } from "@tauri-apps/api/core";
import { SyncDetails } from "./SyncDetails";
import { ExportBar } from "./ExportBar";
import { useExportStore, useExportEvents } from "../../stores/export";
import { ImportBar } from "./ImportBar";
import { ImportCategoryConflictDialog } from "./ImportCategoryConflictDialog";
import { InvalidCategoryImportDialog } from "./InvalidCategoryImportDialog";
import { usePanelShortcut, usePanelShortcutEvents } from "../../lib/panelShortcut";
import { ipc, type Sticker } from "../../lib/ipc";
import { useLibraryChangedEvents, useStickerSearch, useStickers } from "../../lib/queries";
import { useUiStore } from "../../stores/ui";
import { DetailPanel } from "./DetailPanel";
import { Sidebar } from "./Sidebar";
import { StickerGrid } from "./StickerGrid";
import { filterStickers, sortStickers, useUsageSnapshot } from "./stickerList";
import { UndoBar } from "./UndoBar";
import { TitleBar } from "./TitleBar";
import { useImport } from "./useImport";
import { PreferencesDialog } from "./preferences/PreferencesDialog";
import { usePreferences } from "./preferences/usePreferences";
import { useStickerActions } from "./useStickerActions";
import { useSyncStatus } from "./useSyncStatus";
import { UpdateBar } from "./UpdateBar";
import { UpdateDialog } from "./UpdateDialog";
import { useUpdate } from "./useUpdate";

// 列表还没读到时用同一个空数组，避免每次渲染都换引用、重新绑定快捷键。
const NO_STICKERS: Sticker[] = [];

export function App() {
  useExportEvents();
  const exportBatch = useExportStore(s => s.status?.batch ?? 0);
  const preferences = usePreferences();
  const sync = useSyncStatus();
  const update = useUpdate();
  const [anchor, setAnchor] = useState<{ button: HTMLButtonElement; above: boolean } | null>(null);
  const anchorRef = useRef(anchor); anchorRef.current = anchor;
  const closeSync = useCallback((focus = false) => {
    if (focus) anchorRef.current?.button.focus();
    setAnchor(null);
  }, []);
  function openSync(button: HTMLButtonElement, above = false) {
    if (!sync.data?.target) { preferences.show("sync"); return; }
    setAnchor((old) => old?.button === button ? null : { button, above });
  }
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    const show = () => { const button = document.getElementById("title-sync"); if (!disposed && button instanceof HTMLButtonElement) setAnchor({ button, above: false }); };
    const listening = listen("open-sync-details", () => { show(); void ipc.takeSyncDetailsRequest(); });
    void listening.then(() => ipc.takeSyncDetailsRequest()).then((pending) => { if (pending) show(); }).catch(() => {});
    return () => { disposed = true; void listening.then((unlisten) => unlisten(), () => {}); };
  }, []);
  const [reopened, setReopened] = useState(0);
  useEffect(() => {
    if (!isTauri()) return;
    const listening = listen("main-window-reopened", () => setReopened((count) => count + 1));
    return () => { void listening.then((unlisten) => unlisten(), () => {}); };
  }, []);
  const view = useUiStore((s) => s.view);
  const setView = useUiStore((s) => s.setView);
  const searchQuery = useUiStore((s) => s.searchQuery);
  const typeFilter = useUiStore((s) => s.typeFilter);
  const sortOrder = useUiStore((s) => s.sortOrder);
  const listing = useStickers(view);
  const search = useStickerSearch(searchQuery);
  const visible = searchQuery ? search : listing;
  const source = visible.data ?? NO_STICKERS;
  const sortable = !searchQuery && view !== "recent" && view !== "recentlyDeleted";
  // 窗口重新打开、换视图、搜索、筛选或排序时才按实际使用数据重排。
  const usage = useUsageSnapshot(`${reopened}|${typeof view === "string" ? view : view.category}|${searchQuery}|${typeFilter}|${sortOrder}`);
  // 当前列表先记下使用数据，复制后它们在网格和最近使用条里都不跳位。
  source.forEach(usage);
  const stickers = useMemo(() => {
    const filtered = filterStickers(source, typeFilter);
    const sort = sortable ? sortOrder : !searchQuery && view === "recent" ? "recent" : "added";
    return sortStickers(filtered, sort, usage);
  }, [source, typeFilter, sortOrder, sortable, searchQuery, view, usage]);
  const actions = useStickerActions(stickers);
  const importing = useImport(actions.claimDragDrop);
  const { choose, busy, dragging, message } = importing;
  const eventError = useLibraryChangedEvents();
  const shortcut = usePanelShortcut();
  const shortcutEventError = usePanelShortcutEvents();
  const status = [message, eventError, preferences.error, sync.error && String(sync.error), shortcut.data?.status === "failed" && shortcut.data.error, shortcutEventError, shortcut.error && String(shortcut.error)].filter(Boolean).join("\n");

  return (
    <div className={`flex h-full flex-col ${dragging ? "outline-2 -outline-offset-2 outline-accent" : ""}`}>
      {preferences.open && <PreferencesDialog onClose={() => preferences.setOpen(false)} sync={sync.data} syncReadError={sync.error ? String(sync.error) : undefined} initialSection={preferences.initialSection}
        update={update.status} updateReadError={update.error ? String(update.error) : undefined} onShowUpdate={update.showDialog} />}
      {update.dialogOpen && <UpdateDialog status={update.status} onClose={update.closeDialog} />}
      {importing.activePrompt?.kind === "invalid" && (
        <InvalidCategoryImportDialog
          key={importing.activePrompt.id}
          prompt={importing.activePrompt}
          onClose={() => importing.dismissPrompt(importing.activePrompt!.id)}
          onSwitchToAll={view === "all" && !searchQuery ? undefined : () => {
            importing.dismissPrompt(importing.activePrompt!.id);
            setView("all");
          }}
        />
      )}
      {importing.activePrompt?.kind === "conflict" && (
        <ImportCategoryConflictDialog
          key={importing.activePrompt.id}
          prompt={importing.activePrompt}
          onClose={() => importing.dismissPrompt(importing.activePrompt!.id)}
        />
      )}
      <TitleBar busy={busy} onChoose={choose} onPaste={importing.paste} sync={sync.data} onSync={(button) => openSync(button)} />
      {/* 中栏底部的悬浮提示：撤销条和拖入提示都不占布局，避免侧栏在拖拽中移动。 */}
      <div className="pointer-events-none fixed right-66 bottom-6 left-54 z-50 flex flex-col items-center px-4">
        <UndoBar actions={actions} />
        <div role="status" aria-atomic="true" className="flex max-w-full justify-center">
          {importing.dragPrompt && <p className="mt-2 max-w-full rounded-card border border-line bg-surface px-4 py-2 text-center wrap-anywhere text-ink shadow-(--shadow-preview)">
            {importing.dragPrompt}
          </p>}
        </div>
      </div>
      {status && <div role="status" aria-atomic="true" className="max-h-24 shrink-0 overflow-y-auto whitespace-pre-line text-ink-secondary">
        <p className="px-6 py-2">{status}</p>
      </div>}
      <ImportBar key={importing.status?.batch ?? 0} status={importing.status} error={importing.error} clearError={importing.clearError} />
      <ExportBar key={exportBatch} />
      <UpdateBar status={update.status} onShow={update.showDialog} />
      {anchor && sync.data?.target && !preferences.open && <SyncDetails status={sync.data} anchor={anchor.button} above={anchor.above} onClose={closeSync} onSettings={() => { closeSync(); preferences.show("sync"); }} />}
      <div className="flex min-h-0 flex-1">
        <Sidebar onPreferences={() => preferences.show()} sync={sync.data} onSync={(button) => openSync(button, true)} />
        <StickerGrid actions={actions} listing={visible} stickers={stickers} sortable={sortable} usage={usage}
          sync={sync.data} busy={busy} onChoose={choose} onSyncSettings={() => preferences.show("sync")} shortcutLabel={shortcut.data?.status === "active" ? shortcut.data.label : null} />
        <DetailPanel actions={actions} sync={sync.data} />
      </div>
    </div>
  );
}
