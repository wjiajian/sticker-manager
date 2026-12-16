import type { CategorySummary, ImportReportTarget, ImportTarget, LibraryView } from "./ipc";
import type { StickerDropTarget } from "../stores/stickerDrag";

export function sameDropTarget(a: StickerDropTarget | null, b: StickerDropTarget | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  return a.kind === "uncategorized" || (b.kind === "category" && a.id === b.id);
}

/** 搜索期间展示的是全库结果，不沿用底层视图的分类。 */
export function activeCategoryId(view: LibraryView, searchQuery: string): string | null {
  if (searchQuery.trim()) return null;
  return typeof view === "object" ? view.category : null;
}

/** 拖入目标：优先命中侧边栏条目，否则在非搜索的分类视图中归入当前分类。 */
export function resolveDropTarget(
  hovered: StickerDropTarget | null,
  view: LibraryView,
  searchQuery: string,
): StickerDropTarget | null {
  if (hovered) return hovered;
  const categoryId = activeCategoryId(view, searchQuery);
  return categoryId ? { kind: "category", id: categoryId } : null;
}

export function importTargetFor(target: StickerDropTarget | null): ImportTarget {
  if (!target) return { kind: "default" };
  return target.kind === "category" ? { kind: "category", id: target.id } : { kind: "uncategorized" };
}

export function reportTargetName(target: ImportReportTarget): string {
  return target.kind === "category" ? target.category.name : "未分类";
}

export function dragPromptLabel(
  target: StickerDropTarget | null,
  categories?: Pick<CategorySummary, "id" | "name">[],
): string {
  if (target?.kind === "category") {
    const name = categories?.find((category) => category.id === target.id)?.name;
    return name ? `松开以导入到「${name}」` : "松开以导入到该分类";
  }
  if (target?.kind === "uncategorized") return "松开以导入到「未分类」";
  return "松开以导入表情";
}
