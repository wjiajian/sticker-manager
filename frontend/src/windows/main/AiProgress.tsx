import { useState } from "react";
import { ipc, type AiStatus } from "../../lib/ipc";
import { InlineError } from "./PreferencesLayout";

export function aiSummary(s: AiStatus) {
  return [s.cancelled && "已取消", `已为 ${s.captions} 张填写配文、${s.names} 张改名`,
    s.skipped > 0 && `已跳过 ${s.skipped} 张`, s.failed > 0 && `${s.failed} 张失败`, s.error,
  ].filter(Boolean).join(" · ");
}

export function AiProgress({ status }: { status: AiStatus }) {
  const [error, setError] = useState("");
  return <div className="flex flex-wrap items-center gap-3 text-xs">
    <span role="status">{status.message ?? `正在识别 ${status.done}/${status.total}`}</span>
    <progress aria-label="识别进度" className="h-1 min-w-12 max-w-48 flex-1 accent-accent" value={status.done} max={Math.max(1, status.total)} />
    <button type="button" disabled={status.cancelled} className="underline underline-offset-4"
      onClick={() => void ipc.cancelAi(status.batch).catch(e => setError(String(e)))}>{status.cancelled ? "正在取消…" : "取消"}</button>
    <InlineError message={error} />
  </div>;
}
