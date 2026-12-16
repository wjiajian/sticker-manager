import { create } from "zustand";
import { sameDropTarget } from "../lib/importTarget";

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
  set: (target, count, mode = "internal") =>
    set((state) => (sameDropTarget(state.target, target) && state.count === count && state.mode === mode ? state : { target, count, mode })),
  clear: () =>
    set((state) => (state.target === null && state.count === 0 && state.mode === "internal" ? state : { target: null, count: 0, mode: "internal" })),
}));
