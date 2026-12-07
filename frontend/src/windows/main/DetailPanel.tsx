import { Menu } from "@tauri-apps/api/menu";
import { LogicalPosition } from "@tauri-apps/api/dpi";
import { useEffect, useRef } from "react";
import { exportBusy, exportError, exportMenuItems, useExportStore } from "../../stores/export";
import { ExportIcon, ArrowCounterClockwiseIcon, CheckIcon, CopyIcon, FolderOpenIcon, StarIcon, TrashIcon } from "@phosphor-icons/react";
import { useQuery, skipToken } from "@tanstack/react-query";
import { ipc, type SyncStatus } from "../../lib/ipc";
import { SyncDevices } from "./SyncDevices";
import { Button } from "../../components/Button";
import { platform } from "../../lib/platform";
import { useSticker, useLibraryOverview } from "../../lib/queries";
import { DetailSkeleton, useDelayedLoading } from "../../components/Skeleton";
import { ReadError } from "../../components/ReadError";
import { useUiStore } from "../../stores/ui";
import { NameEditor } from "./NameEditor";
import { CaptionEditor } from "./CaptionEditor";
import { StickerCategory } from "./StickerCategory";
import { StickerImage } from "./StickerImage";
import { useDragOut } from "./useDragOut";
import { usePurgeDays } from "./usePurgeDays";
import type { StickerActions } from "./useStickerActions";
import { storageSize } from "./useSyncStatus";
import { StickersCategory } from "./StickersCategory";

export function DetailPanel({ actions, sync }: { actions: StickerActions; sync?: SyncStatus }) {
  const menu = useRef<Menu | null>(null);
  const exporting = useExportStore(exportBusy);
  useEffect(() => () => { void menu.current?.close(); }, []);
  async function chooseExport(ids: string[], button: HTMLButtonElement) {
    try {
      const { left, bottom } = button.getBoundingClientRect();
      await menu.current?.close();
      menu.current = await Menu.new({ items: exportMenuItems({ stickers: ids }) });
      await menu.current.popup(new LogicalPosition(left, bottom));
    } catch (reason) { exportError(String(reason)); }
  }
  const selectedId = useUiStore((s) => s.selectedStickerId);
  const detail = useSticker(selectedId);
  const { data: sticker, error, isPending } = detail;
  const overview = useLibraryOverview();
  const loading = !!selectedId && isPending;
  const skeleton = useDelayedLoading(loading, selectedId);
  const presence = useQuery({ queryKey: ["library", "sticker-sync", selectedId, sync?.lastSyncAt, sync?.target?.address], queryFn: selectedId && sync?.target && sticker?.deletedAt === null ? () => ipc.stickerSyncInfo(selectedId) : skipToken });
  const marks = useQuery({ queryKey: ["library", "ai-marks", selectedId], queryFn: selectedId && sticker?.deletedAt === null ? () => ipc.aiMarks(selectedId) : skipToken });
  const unavailable = !sticker || sticker.deletedAt !== null;
  const drag = useDragOut((isPressed) => sticker ? actions.drag(sticker, isPressed) : Promise.resolve(), unavailable || actions.busy);
  const revealLabel = platform === "windows" ? "在资源管理器中显示" : "在访达中显示";
  const copied = actions.copiedId === sticker?.id;
  const days = usePurgeDays(sticker?.purgeAt ?? null);

  const many = actions.selectedStickers;
  if (many.length > 1) {
    const deleted = many.every((item) => item.deletedAt !== null);
    const allFavorite = many.every((item) => item.favorite);
    return (
      <aside aria-label="表情详情" data-arrow-navigation className="flex w-66 shrink-0 flex-col items-center justify-center gap-4 overflow-y-auto bg-detail p-6 text-center *:shrink-0">
        <p role="status" className="text-lg font-semibold">已选 {many.length} 张</p>
        <p className="text-xs text-ink-secondary">按 Esc 取消多选</p>
        {deleted ? <div className="flex gap-2">
          <Button variant="accent" disabled={actions.busy} onClick={() => void actions.restoreStickers(many)} className="justify-center disabled:opacity-50">
            <ArrowCounterClockwiseIcon size={16} aria-hidden />
            恢复
          </Button>
          <Button disabled={actions.busy} onClick={() => void actions.purgeStickers(many)} className="disabled:opacity-50">彻底删除</Button>
        </div> : <>
          <Button aria-haspopup="menu" disabled={actions.busy || exporting} onClick={e => void chooseExport(many.map(s => s.id), e.currentTarget)} className="justify-center disabled:opacity-50"><ExportIcon size={16} aria-hidden />导出 {many.length} 张…</Button>
          <div className="flex gap-2">
            <Button
              aria-pressed={allFavorite}
              disabled={actions.busy}
              onClick={() => void actions.setFavorites(many, !allFavorite)}
              className="justify-center disabled:opacity-50"
            >
              <StarIcon size={16} weight={allFavorite ? "fill" : "regular"} className={allFavorite ? "text-accent" : ""} aria-hidden />
              {allFavorite ? "取消收藏" : "收藏"}
            </Button>
            <Button
              disabled={actions.busy}
              onClick={() => void actions.deleteStickers(many)}
              title={`移到最近删除，30 天内可以恢复 · ${platform === "macos" ? "⌘⌫" : "Delete"}`}
              className="justify-center disabled:opacity-50"
            >
              <TrashIcon size={16} aria-hidden />
              删除 {many.length} 张
            </Button>
          </div>
          <StickersCategory key={many.map((item) => item.id).join()} stickers={many} />
        </>}
        {actions.error && <p role="alert" className="text-xs text-ink-secondary">{actions.error}</p>}
      </aside>
    );
  }

  return (
    <aside
      aria-label="表情详情"
      data-arrow-navigation
      aria-busy={loading}
      // 子项不收缩：内容超高时整栏滚动，而不是把配文框、使用记录压扁
      className={`flex w-66 shrink-0 flex-col gap-6 overflow-y-auto bg-detail p-6 *:shrink-0 ${sticker || loading ? "" : "items-center justify-center text-center text-ink-secondary"}`}
    >
      {error ? <ReadError error={error} busy={detail.isFetching} retry={() => { void detail.refetch(); }} /> : sticker ? (
        <>
          <div {...drag} className={`relative flex aspect-square min-h-0 w-full touch-none items-center justify-center rounded-card bg-tile p-4 ${unavailable ? "" : "cursor-grab active:cursor-grabbing"}`}>
            <StickerImage key={sticker.id} path={sticker.objectPath} name={sticker.name} />
            {sticker.animated && (
              <span aria-label="动图" className="absolute top-3 right-3 rounded-sm bg-surface px-1 text-xs font-semibold windows:rounded-xs">GIF</span>
            )}
          </div>
          <div className="flex flex-col gap-1">
            <NameEditor key={sticker.id} sticker={sticker} ai={marks.data?.name} />
            <p className="text-xs text-ink-secondary">
              {sticker.width} × {sticker.height} · {storageSize(sticker.byteSize)} · {new Date(sticker.addedAt).toLocaleDateString("zh-CN")} 添加
            </p>
            {days !== null && <p className="text-xs text-ink-secondary">{days > 0 ? `${days} 天后彻底删除` : "即将彻底删除"}</p>}
          </div>
          {sticker.deletedAt !== null ? <div className="flex gap-2">
            <Button variant="accent" disabled={actions.busy} onClick={() => void actions.restoreSticker(sticker)} className="flex-1 justify-center text-base disabled:opacity-50">
              <ArrowCounterClockwiseIcon size={16} aria-hidden />
              恢复
            </Button>
            <Button disabled={actions.busy} onClick={() => void actions.purgeSticker(sticker)} className="disabled:opacity-50">彻底删除</Button>
          </div> : <div className="flex gap-2">
            <Button
              variant="accent"
              aria-label={copied ? "已复制" : "复制"}
              disabled={unavailable || actions.busy}
              onClick={() => void actions.copy(sticker)}
              title={platform === "macos" ? "⌘C 复制（保留原始格式）" : "Ctrl+C 复制 · Ctrl+Shift+C 复制为文件"}
              className="flex-1 justify-center text-base disabled:opacity-50"
            >
              {copied ? <CheckIcon size={16} aria-hidden /> : <CopyIcon size={16} aria-hidden />}
              <span role="status">{copied ? "已复制" : "复制"}</span>
            </Button>
            <Button aria-label={revealLabel} title={revealLabel} disabled={actions.busy} onClick={() => void actions.reveal(sticker)} className="disabled:opacity-50">
              <FolderOpenIcon size={16} aria-hidden />
            </Button>
            <Button
              aria-label={sticker.favorite ? "取消收藏" : "收藏"}
              title={sticker.favorite ? "取消收藏" : "收藏"}
              aria-pressed={sticker.favorite}
              disabled={unavailable || actions.busy}
              onClick={() => void actions.toggleFavorite(sticker)}
              className="disabled:opacity-50"
            >
              <StarIcon size={16} weight={sticker.favorite ? "fill" : "regular"} className={sticker.favorite ? "text-accent" : ""} aria-hidden />
            </Button>
          </div>}
          <StickerCategory key={`category-${sticker.id}`} sticker={sticker} />
          <CaptionEditor key={`caption-${sticker.id}`} sticker={sticker} marks={marks.data} />
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-xs">
            <dt className="text-ink-secondary">使用次数</dt>
            <dd>{sticker.usageCount.toLocaleString("zh-CN")} 次{sticker.usageDevices > 1 ? ` · ${sticker.usageDevices} 台设备合计` : ""}</dd>
            <dt className="text-ink-secondary">上次使用</dt>
            <dd>{sticker.lastUsedAt === null ? "尚未使用" : new Date(sticker.lastUsedAt).toLocaleString("zh-CN", { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</dd>
            {sticker.deletedAt === null && <><dt className="text-ink-secondary">同步</dt><dd>{!sync?.target ? "未开启同步" : presence.data?.waitingUpload ? "等待上传" : presence.data?.deviceCount != null ? `已在 ${presence.data.deviceCount} 台设备上` : presence.isPending ? "正在读取…" : presence.error ? "无法读取同步情况" : "已同步"}</dd></>}
            {platform === "windows" && sticker.deletedAt === null && <>
              <dt className="text-ink-secondary">快捷键</dt>
              <dd>Ctrl+C 复制<br />Ctrl+Shift+C 复制为文件<br />Delete 删除</dd>
            </>}
          </dl>
          {sticker.deletedAt === null && sync?.target && <SyncDevices status={sync} />}
          {sticker.deletedAt === null && <Button
            disabled={actions.busy}
            onClick={() => void actions.deleteSticker(sticker)}
            title={`移到最近删除，30 天内可以恢复 · ${platform === "macos" ? "⌘⌫" : "Delete"}`}
            className="mt-auto justify-center disabled:opacity-50"
          >
            <TrashIcon size={16} aria-hidden />
            删除
          </Button>}
        </>
      ) : loading ? skeleton ? <DetailSkeleton /> : null : overview.data?.all ? "选中一张表情查看详情" : null}
      {actions.error && <p role="alert" className="text-xs text-ink-secondary">{actions.error}</p>}
    </aside>
  );
}
