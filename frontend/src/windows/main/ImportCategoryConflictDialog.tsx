import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "../../components/Button";
import { CategoryDot } from "../../components/CategoryDot";
import { reportTargetName } from "../../lib/importTarget";
import { ipc, type ImportCategoryConflict, type ImportReportTarget } from "../../lib/ipc";
import { StickerImage } from "./StickerImage";

export interface CategoryConflictPrompt {
  id: number;
  kind: "conflict";
  target: ImportReportTarget;
  conflicts: ImportCategoryConflict[];
}

export function ImportCategoryConflictDialog({
  prompt,
  onClose,
}: {
  prompt: CategoryConflictPrompt;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const working = useRef(false);
  const targetName = reportTargetName(prompt.target);
  const targetCategoryId = prompt.target.kind === "category" ? prompt.target.category.id : null;

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  async function moveAll() {
    if (working.current) return;
    working.current = true;
    setMoving(true);
    setError(null);
    try {
      await ipc.setStickersCategory(
        prompt.conflicts.map((item) => item.stickerId),
        targetCategoryId,
      );
      await client.invalidateQueries({ queryKey: ["library"] });
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      working.current = false;
      setMoving(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        if (!working.current) onClose();
      }}
      className="m-auto max-h-[calc(100%-48px)] w-120 max-w-[calc(100%-48px)] rounded-card border border-line bg-surface p-6 text-ink backdrop:bg-overlay"
    >
      <div className="flex flex-col gap-4" aria-busy={moving}>
        <div className="flex flex-col gap-1">
          <h2 id={titleId} className="text-lg font-semibold">
            有 {prompt.conflicts.length} 张表情已在其他分类中
          </h2>
          <p className="text-xs text-ink-secondary">
            以下重复导入的表情原本已在其他分类中，暂未更改它们的分类。你可以保留原分类，或将它们移到「{targetName}」。
          </p>
        </div>

        <ul
          aria-label="存在分类冲突的表情"
          className="flex max-h-72 flex-col gap-2 overflow-y-auto rounded-control border border-line bg-chrome p-2"
        >
          {prompt.conflicts.map((item) => (
            <li
              key={item.stickerId}
              className="flex items-center gap-3 rounded-control bg-surface p-2"
            >
              <div className="flex size-12 shrink-0 items-center justify-center rounded-control bg-tile p-1">
                <StickerImage path={item.thumbnailPath} name={item.name} lazy />
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium" title={item.name}>{item.name}</p>
                <p className="mt-0.5 flex items-center gap-1.5 text-xs text-ink-secondary">
                  <CategoryDot color={item.currentCategory.color} />
                  <span className="truncate">当前分类：{item.currentCategory.name}</span>
                </p>
              </div>
            </li>
          ))}
        </ul>

        {error && <p role="alert" className="text-xs text-accent">{error}</p>}

        <div className="flex justify-end gap-2">
          <Button disabled={moving} onClick={onClose}>保留原分类</Button>
          <Button variant="primary" disabled={moving} onClick={() => { void moveAll(); }}>
            {moving ? "正在移动…" : `移到「${targetName}」`}
          </Button>
        </div>
      </div>
    </dialog>
  );
}
