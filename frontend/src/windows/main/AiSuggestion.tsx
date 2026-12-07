import { useState } from "react";
import { ipc, type Sticker, type Suggestion } from "../../lib/ipc";
import { useLibraryMutation } from "../../lib/queries";
import { useAi } from "./useAi";
import { InlineError } from "./PreferencesLayout";

export function AiSuggestion({ sticker, defaultName, editing }: { sticker: Sticker; defaultName?: boolean; editing: boolean }) {
  const { configured } = useAi();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<(Suggestion & { previous: Sticker }) | null>(null);
  const adopt = useLibraryMutation((field: "name" | "text") => field === "text"
    ? ipc.setStickerCaption(sticker.id, result!.text) : ipc.setStickerName(sticker.id, result!.name));
  async function recognize() {
    setBusy(true); setError(""); setResult(null);
    try {
      const config = await configured();
      if (!config) return;
      if (!sticker.caption) {
        await ipc.enqueueAi([sticker.id]);
      } else {
        const suggestion = await ipc.aiSuggest(sticker.id);
        setResult({ ...suggestion, name: config.fillNames ? suggestion.name : "", previous: sticker });
      }
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  }
  return <div className="flex flex-col items-start gap-1 text-xs">
    <button type="button" className="underline underline-offset-4 disabled:opacity-50" disabled={busy || editing || defaultName === undefined}
      onClick={() => void recognize()}>{busy ? "正在识别…" : sticker.caption ? "获取识别建议" : "识别配文"}</button>
    {result && (["text", "name"] as const).map(field => {
      const current = field === "text" ? sticker.caption : sticker.name;
      const previous = field === "text" ? result.previous.caption : result.previous.name;
      if (!result[field] || result[field] === current || previous !== current) return null;
      return <p key={field} className="select-text break-all">建议{field === "text" ? "配文" : "名称"}：{result[field]}{" "}
        <button type="button" disabled={editing || adopt.isPending} className="underline" onClick={() => adopt.mutate(field)}>采用</button>
      </p>;
    })}
    {result && !result.text && <p role="status">未识别出文字</p>}
    <InlineError message={error || (adopt.error && String(adopt.error))} />
  </div>;
}
