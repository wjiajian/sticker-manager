import { XIcon } from "@phosphor-icons/react";
import type { StickerActions } from "./useStickerActions";

export function UndoBar({ actions }: { actions: StickerActions }) {
  const { undo } = actions;
  if (!undo) return null;
  // 悬浮在中栏底部，不占布局：出现和自动消失都不会挪动侧栏，拖拽中的落点判断不受影响。
  return <section aria-label="操作结果" className="pointer-events-auto max-w-full rounded-card border border-line bg-chrome py-2 pr-2 pl-4 text-xs shadow-(--shadow-preview)">
    <div className="flex items-center gap-3">
      <span role="status" className="min-w-0 flex-1">{undo.label}</span>
      {undo.kind !== "notice" && <button type="button" disabled={actions.busy} onClick={() => void actions.undoLast()} className="shrink-0 underline underline-offset-4 disabled:opacity-50">撤销</button>}
      <button type="button" aria-label="关闭" title="关闭" className="shrink-0 rounded-sm p-1" onClick={actions.dismissUndo}><XIcon size={16} /></button>
    </div>
  </section>;
}
