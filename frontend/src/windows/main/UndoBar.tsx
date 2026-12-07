import { useState } from "react";
import { ipc, type AiStatus } from "../../lib/ipc";
import { useAi } from "./useAi";
import { AiProgress, aiSummary } from "./AiProgress";
import { XIcon } from "@phosphor-icons/react";
import type { StickerActions } from "./useStickerActions";

export function UndoBar({ actions }: { actions: StickerActions }) {
  const { undo } = actions;
  const { batches } = useAi();
  const [dismissed, setDismissed] = useState<string[]>([]);
  const latest = batches.filter(s => !dismissed.includes(s.batch) && (!s.running || !s.automatic)).at(-1);
  return <>{latest && <AiResult key={latest.batch} status={latest} close={() => setDismissed(old => [...old.slice(-10), latest.batch])} />}
    {undo && <section aria-label="操作结果" className="shrink-0 border-b border-line bg-detail px-6 py-3 text-xs">
    <div className="flex items-center gap-3">
      <span role="status" className="min-w-0 flex-1">{undo.label}</span>
      {undo.kind !== "notice" && <button type="button" disabled={actions.busy} onClick={() => void actions.undoLast()} className="shrink-0 underline underline-offset-4 disabled:opacity-50">撤销</button>}
      <button type="button" aria-label="关闭" title="关闭" className="shrink-0 rounded-sm p-1" onClick={actions.dismissUndo}><XIcon size={16} /></button>
    </div>
  </section>}</>;
}

function AiResult({ status: s, close }: { status: AiStatus; close: () => void }) {
  const [notice, setNotice] = useState("");
  const [undone, setUndone] = useState(false);
  const [busy, setBusy] = useState(false);
  return <section aria-label="识别结果" className="shrink-0 border-b border-line bg-detail px-6 py-3 text-xs">
    {s.running ? <AiProgress status={s} /> : <div className="flex items-center gap-3">
      <span role="status" className="min-w-0 flex-1">{notice || aiSummary(s)}</span>
      {!undone && (s.captions > 0 || s.names > 0) && <button type="button" disabled={busy} className="underline underline-offset-4"
        onClick={() => { setBusy(true); void ipc.undoAi(s.batch).then(n => { setUndone(true); setNotice(n ? `已撤销 ${n} 处填写` : "这些字段已修改，无需撤销"); })
          .catch(e => setNotice(String(e))).finally(() => setBusy(false)); }}>撤销</button>}
      <button type="button" aria-label="关闭识别结果" onClick={close}><XIcon size={16} /></button>
    </div>}
  </section>;
}
