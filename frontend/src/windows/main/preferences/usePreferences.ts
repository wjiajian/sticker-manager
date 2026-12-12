import { useEffect, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ipc } from "../../../lib/ipc";
import { platform } from "../../../lib/platform";
import type { SectionId } from "./preferencesSections";

export function usePreferences() {
  const [open, setOpen] = useState(false);
  // 打开时直接停在哪个分类；不指定时停在默认分类，焦点在搜索框。
  const [initialSection, setInitialSection] = useState<SectionId>();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    // macOS 桌面版由菜单的 entry-preferences 统一处理 ⌘,。
    const nativeShortcut = isTauri() && platform === "macos";
    function keydown(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229 || event.repeat || event.altKey || event.shiftKey) return;
      if (event.key === "," && (platform === "macos" ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) {
        if (document.querySelector("dialog[open]")) return;
        event.preventDefault(); setInitialSection(undefined); setOpen(true);
      }
    }
    if (!nativeShortcut) window.addEventListener("keydown", keydown);
    if (!isTauri()) return () => window.removeEventListener("keydown", keydown);
    let disposed = false;
    const listening = listen("open-preferences", () => {
      if (!disposed) { setInitialSection(undefined); setOpen(true); }
      void ipc.takePreferencesRequest().catch((e: unknown) => { if (!disposed) setError(String(e)); });
    });
    void listening.then(() => ipc.takePreferencesRequest()).then((pending) => {
      if (!disposed && pending) { setInitialSection(undefined); setOpen(true); }
    }).catch((e: unknown) => { if (!disposed) setError(String(e)); });
    return () => {
      disposed = true;
      window.removeEventListener("keydown", keydown);
      void listening.then((cleanup) => cleanup(), () => {});
    };
  }, []);
  return { open, setOpen, error, initialSection, show: (section?: SectionId) => { setInitialSection(section); setOpen(true); } };
}
