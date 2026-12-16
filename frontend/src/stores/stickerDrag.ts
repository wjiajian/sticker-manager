import { create } from "zustand";

export type StickerDropTarget = { kind: "category"; id: string } | { kind: "uncategorized" };
export type StickerDragMode = "internal" | "external";

interface StickerDragState {
  target: StickerDropTarget | null;
  count: number;
  mode: StickerDragMode;
  set(target: StickerDropTarget | null, count: number, mode?: StickerDragMode): void;
  clear(): void;
}

export const useStickerDragStore = create<StickerDragState>((set) => ({
  target: null,
  count: 0,
  mode: "internal",
  set: (target, count, mode = "internal") => set({ target, count, mode }),
  clear: () => set({ target: null, count: 0, mode: "internal" }),
}));
