import { isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview, type DragDropEvent } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DragDropPosition } from "../../lib/dragDropPosition";
import type { DragDropRoute } from "../../lib/exportPath";
import {
  activeCategoryId,
  dragPromptLabel,
  importTargetFor,
  reportTargetName,
  resolveDropTarget,
  sameDropTarget,
} from "../../lib/importTarget";
import { ipc, type ImportStatus, type ExternalDropEvent } from "../../lib/ipc";
import { isEditableTarget, isPasteShortcut } from "../../lib/pasteShortcut";
import { platform } from "../../lib/platform";
import { useCategories, useImportStickers } from "../../lib/queries";
import { useStickerDragStore, type StickerDropTarget } from "../../stores/stickerDrag";
import { useUiStore } from "../../stores/ui";
import type { CategoryConflictPrompt } from "./ImportCategoryConflictDialog";
import type { InvalidCategoryImportPrompt } from "./InvalidCategoryImportDialog";
import { scrollStickerSidebar, stickerDropTargetAt } from "./stickerDrop";

export type ImportPrompt = CategoryConflictPrompt | InvalidCategoryImportPrompt;

function hasOpenDialog() {
  return !!document.querySelector("dialog[open]");
}

export function useImport(claimDragDrop: (event: DragDropEvent) => DragDropRoute) {
  const { mutate, error, reset } = useImportStickers();
  const categories = useCategories().data;
  const view = useUiStore((s) => s.view);
  const searchQuery = useUiStore((s) => s.searchQuery);
  const [status, setStatus] = useState<ImportStatus | null>(null);
  const [prompts, setPrompts] = useState<ImportPrompt[]>([]);
  const nextPromptId = useRef(1);
  const handledBatch = useRef(0);

  const enqueuePrompt = useCallback((prompt: Omit<CategoryConflictPrompt, "id"> | Omit<InvalidCategoryImportPrompt, "id">) => {
    const id = nextPromptId.current++;
    setPrompts((current) => [...current, { ...prompt, id } as ImportPrompt]);
  }, []);

  const dismissPrompt = useCallback((id: number) => {
    setPrompts((current) => current.filter((prompt) => prompt.id !== id));
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let seenEvent = false;
    const listening = listen<ImportStatus>("import-status-changed", ({ payload }) => {
      seenEvent = true;
      if (disposed) return;
      setStatus(payload);
      if (payload.running && payload.progress.processed === 0) {
        reset();
        setNotice(null);
        setDialogError(null);
      }
      if (!payload.running && payload.report && payload.batch > handledBatch.current) {
        handledBatch.current = payload.batch;
        if (payload.report.rejectedForCategory.length > 0 && payload.report.target) {
          enqueuePrompt({
            kind: "invalid",
            targetName: reportTargetName(payload.report.target),
            isUncategorized: payload.report.target.kind === "uncategorized",
            items: payload.report.rejectedForCategory,
          });
        } else if (payload.report.categoryConflicts.length > 0 && payload.report.target) {
          enqueuePrompt({
            kind: "conflict",
            target: payload.report.target,
            conflicts: payload.report.categoryConflicts,
          });
        }
      }
    });
    void listening
      .then(() => ipc.importStatus())
      .then((value) => {
        if (!disposed && !seenEvent) {
          handledBatch.current = Math.max(handledBatch.current, value.batch);
          setStatus(value);
        }
      })
      .catch((reason: unknown) => { if (!disposed) setDialogError(String(reason)); });
    return () => { disposed = true; void listening.then((cleanup) => cleanup(), () => {}); };
  }, [reset, enqueuePrompt]);

  const [choosing, setChoosing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [hoveredTarget, setHoveredTarget] = useState<StickerDropTarget | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [receivingCount, setReceivingCount] = useState(0);
  const receiving = receivingCount > 0;
  const [pasting, setPasting] = useState(false);
  const pasteInProgress = useRef(false);
  const [dropError, setDropError] = useState<string | null>(null);

  const updateExternalHover = useCallback((position?: DragDropPosition | null) => {
    if (!position) {
      setHoveredTarget((prev) => (prev === null ? prev : null));
      if (useStickerDragStore.getState().mode === "external") useStickerDragStore.getState().clear();
      return;
    }
    scrollStickerSidebar(position);
    const hit = stickerDropTargetAt(position);
    setHoveredTarget((prev) => (sameDropTarget(prev, hit) ? prev : hit));
    useStickerDragStore.getState().set(hit, 0, "external");
  }, []);

  const clearExternalHover = useCallback(() => {
    setDragging(false);
    setHoveredTarget((prev) => (prev === null ? prev : null));
    if (useStickerDragStore.getState().mode === "external") useStickerDragStore.getState().clear();
  }, []);

  useEffect(() => () => {
    if (useStickerDragStore.getState().mode === "external") useStickerDragStore.getState().clear();
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (disposed) return;
      const route = claimDragDrop(payload);
      if (route === "ignore") {
        // 带副本路径的 enter 把会话切回内部，清掉之前外部拖入留下的提示和高亮。
        if (payload.type === "enter") clearExternalHover();
        return;
      }
      if (route === "internal" || hasOpenDialog()) {
        clearExternalHover();
        return;
      }
      if (payload.type === "enter" || payload.type === "over") {
        setDragging(true);
        updateExternalHover(payload.position);
      } else if (payload.type === "leave") {
        clearExternalHover();
      } else if (payload.type === "drop") {
        const ui = useUiStore.getState();
        const target = resolveDropTarget(stickerDropTargetAt(payload.position), ui.view, ui.searchQuery);
        clearExternalHover();
        if (payload.paths.length > 0) {
          setNotice(null);
          setDialogError(null);
          mutate({ paths: payload.paths, target: importTargetFor(target) });
        }
      }
    }).then((cleanup) => {
      if (disposed) cleanup();
      else unlisten = cleanup;
    }).catch((reason: unknown) => {
      if (!disposed) setDropError(`无法启用拖入导入：${String(reason)}`);
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [mutate, claimDragDrop, updateExternalHover, clearExternalHover]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    const listening = listen<ExternalDropEvent>("external-drop", ({ payload }) => {
      if (disposed) return;
      if (payload.type === "enter") {
        if (hasOpenDialog()) { clearExternalHover(); return; }
        setDragging(true);
        setNotice(null);
        setDialogError(null);
        updateExternalHover(payload.position);
      } else if (payload.type === "over") {
        if (hasOpenDialog()) { clearExternalHover(); return; }
        setDragging(true);
        updateExternalHover(payload.position);
      } else if (payload.type === "leave") {
        clearExternalHover();
      } else if (payload.type === "drop") {
        if (hasOpenDialog()) {
          clearExternalHover();
          void ipc.resolveExternalDrop(payload.id, null).catch(() => {});
          return;
        }
        const ui = useUiStore.getState();
        const target = resolveDropTarget(stickerDropTargetAt(payload.position), ui.view, ui.searchQuery);
        clearExternalHover();
        void ipc.resolveExternalDrop(payload.id, importTargetFor(target)).catch(() => {});
      } else if (payload.type === "receiving") {
        setReceivingCount((count) => count + 1);
        clearExternalHover();
        setNotice(null);
        setDialogError(null);
      } else if (payload.type === "receivingDone") {
        setReceivingCount((count) => Math.max(0, count - 1));
      } else if (payload.type === "rejected") {
        clearExternalHover();
        setNotice(payload.message);
      } else if (payload.type === "failed") {
        clearExternalHover();
        setDialogError(payload.message);
      }
    });
    void listening.catch((reason: unknown) => { if (!disposed) setDropError(String(reason)); });
    return () => { disposed = true; void listening.then((cleanup) => cleanup(), () => {}); };
  }, [updateExternalHover, clearExternalHover]);

  const busy = choosing || pasting || receiving || !!status?.running;
  const paste = useCallback(async () => {
    if (busy || pasteInProgress.current) return;
    pasteInProgress.current = true;
    setPasting(true);
    setNotice(null);
    setDialogError(null);
    reset();
    try {
      const ui = useUiStore.getState();
      const categoryId = activeCategoryId(ui.view, ui.searchQuery);
      const target = categoryId ? { kind: "category" as const, id: categoryId } : { kind: "default" as const };
      const result = await ipc.importClipboard(target);
      if (result.kind === "empty") setNotice(result.message);
    } catch (reason) {
      setDialogError(String(reason));
    } finally {
      pasteInProgress.current = false;
      setPasting(false);
    }
  }, [busy, reset]);

  useEffect(() => {
    if (!isTauri()) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || hasOpenDialog() || isEditableTarget(event.target) || !isPasteShortcut(event, platform)) return;
      event.preventDefault();
      if (!event.repeat) void paste();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [paste]);

  async function choose(directory: boolean) {
    const ui = useUiStore.getState();
    const categoryId = activeCategoryId(ui.view, ui.searchQuery);
    if (directory && categoryId) {
      const targetName = categories?.find((category) => category.id === categoryId)?.name ?? "当前分类";
      enqueuePrompt({ kind: "invalid", targetName, isUncategorized: false, items: [] });
      return;
    }
    setChoosing(true);
    setNotice(null);
    setDialogError(null);
    try {
      const paths = await open({
        title: directory ? "导入文件夹" : "导入表情",
        multiple: true,
        directory,
        filters: directory ? undefined : [{ name: "表情", extensions: ["png", "jpg", "jpeg", "webp", "gif", "apng", "zip"] }],
      });
      if (paths && paths.length > 0) {
        const target = categoryId ? { kind: "category" as const, id: categoryId } : { kind: "default" as const };
        mutate({ paths, target });
      }
    } catch (reason) {
      setDialogError(`无法打开选择框：${String(reason)}`);
    } finally {
      setChoosing(false);
    }
  }

  const effectiveDragTarget = dragging ? resolveDropTarget(hoveredTarget, view, searchQuery) : null;

  return {
    choose,
    paste,
    dragging,
    dragPrompt: dragging ? dragPromptLabel(effectiveDragTarget, categories) : null,
    busy,
    status,
    activePrompt: prompts[0] ?? null,
    dismissPrompt,
    error: dialogError ?? (error ? String(error) : null),
    clearError: () => { setDialogError(null); reset(); },
    message: [
      receiving ? "正在接收拖入的图片…" : "",
      pasting ? "正在读取剪贴板…" : "",
      notice,
      dropError,
    ].filter(Boolean).join("\n"),
  };
}
