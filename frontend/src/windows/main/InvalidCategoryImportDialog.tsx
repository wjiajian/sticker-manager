import { useEffect, useId, useRef } from "react";
import { Button } from "../../components/Button";
import type { RejectedCategoryImport } from "../../lib/ipc";

export interface InvalidCategoryImportPrompt {
  targetCategoryName: string;
  items: RejectedCategoryImport[];
}

export function InvalidCategoryImportDialog({
  prompt,
  onClose,
  onSwitchToAll,
}: {
  prompt: InvalidCategoryImportPrompt;
  onClose: () => void;
  onSwitchToAll?: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  const folderButtonOnly = prompt.items.length === 0;

  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      className="m-auto max-h-[calc(100%-48px)] w-108 max-w-[calc(100%-48px)] rounded-card border border-line bg-surface p-6 text-ink backdrop:bg-overlay"
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h2 id={titleId} className="text-lg font-semibold">
            无法导入到分类「{prompt.targetCategoryName}」
          </h2>
          <p className="text-xs text-ink-secondary">
            {folderButtonOnly
              ? "导入文件夹会自动按文件夹名创建分类，不支持在分类视图中直接导入文件夹。请切换到「全部表情」或「未分类」后再导入。"
              : "文件夹和包含子目录的压缩包会按目录名自动分类，不支持直接导入到指定分类。请切换到「全部表情」或「未分类」后再导入。"}
          </p>
        </div>

        {prompt.items.length > 0 && (
          <ul
            aria-label="无法导入到分类的项目"
            className="flex max-h-48 flex-col gap-1.5 overflow-y-auto rounded-control border border-line bg-chrome p-2 text-xs"
          >
            {prompt.items.map((item, index) => (
              <li
                key={`${item.kind}-${item.name}-${index}`}
                className="flex items-center justify-between gap-2 rounded-control bg-surface px-2.5 py-1.5"
              >
                <span className="min-w-0 flex-1 truncate" title={item.name}>{item.name}</span>
                <span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-ink-secondary">
                  {item.kind === "folder" ? "文件夹" : "含目录压缩包"}
                </span>
              </li>
            ))}
          </ul>
        )}

        <div className="flex justify-end gap-2">
          {onSwitchToAll && <Button onClick={onSwitchToAll}>切换到「全部表情」</Button>}
          <Button variant="primary" onClick={onClose}>知道了</Button>
        </div>
      </div>
    </dialog>
  );
}
