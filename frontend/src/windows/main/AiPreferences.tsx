import { useEffect, useState } from "react";
import { confirm } from "@tauri-apps/plugin-dialog";
import { ipc, type AiConfig, type AiFormat, type AiOptions } from "../../lib/ipc";
import { Button } from "../../components/Button";
import { Switch } from "../../components/Switch";
import { InlineError } from "./PreferencesLayout";
import { AiProgress, aiSummary } from "./AiProgress";
import { useAi } from "./useAi";

const formats: Record<AiFormat, string> = { auto: "自动", responses: "Responses", chatCompletions: "Chat Completions" };
const inputStyle = "w-full rounded-control border border-line bg-surface px-3 py-2";
const toggles = [
  ["enabled", "开启 AI 识别"], ["fillNames", "填写默认名称"],
  ["autoImport", "导入后自动识别"], ["pauseOnMetered", "按流量计费时暂停自动识别"],
] as const;

export function AiPreferences({ config, moving, onSaved, onDirty }: { config: AiConfig; moving: boolean; onSaved: () => void; onDirty: (dirty: boolean) => void }) {
  const { batches } = useAi();
  const [address, setAddress] = useState(config.address);
  const [model, setModel] = useState(config.model);
  const [key, setKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [hasKey, setHasKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => { let live = true; void ipc.aiSettings().then(s => { if (live) setHasKey(s.hasKey); })
    .catch(e => { if (live) setError(String(e)); }); return () => { live = false; }; }, []);
  const last = batches.at(-1);
  const dirty = address !== config.address || model !== config.model || !!key || clearKey;
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  const host = (() => { try { return new URL(address).host; } catch { return ""; } })();
  // 地址以接口路径结尾时，后端固定使用该格式，下拉框的选择不起作用。
  const fixed: AiFormat | null = (() => { try {
    const path = new URL(config.address).pathname.replace(/\/+$/, "");
    return path.endsWith("/chat/completions") ? "chatCompletions" : path.endsWith("/responses") ? "responses" : null;
  } catch { return null; } })();
  async function act(action: () => Promise<void>) {
    setBusy(true); setError(""); setNotice("");
    try { await action(); } catch (e) { setError(String(e)); } finally { setBusy(false); }
  }
  async function save(options: AiOptions, secret: string | null = null) {
    const result = await ipc.setAiSettings(options, secret);
    setHasKey(result.hasKey); setAddress(result.address); setModel(result.model);
    setKey(""); setClearKey(false); onSaved();
  }
  const ready = config.enabled && !!config.address && !!config.model && !dirty;
  return <fieldset disabled={moving || busy} className="flex flex-col gap-3 disabled:opacity-70">
    {toggles.map(([field, label]) => <div key={field} className="flex items-center justify-between">
      <span>{label}</span><Switch aria-label={label} checked={config[field]} disabled={dirty} onClick={() => void act(() => save({ ...config, [field]: !config[field] }))} />
    </div>)}
    <label className="flex flex-col gap-1">接口地址<input type="url" spellCheck={false} className={inputStyle} value={address} onChange={e => { setAddress(e.target.value); setClearKey(false); }} placeholder="https://…/v1" /></label>
    <p className="text-xs text-ink-secondary">{host ? `图片会发送到 ${host}。` : "请填写接收图片的接口地址。"}只发送图片，动图只发送第一帧。</p>
    <label className="flex flex-col gap-1">模型名<input className={inputStyle} spellCheck={false} value={model} onChange={e => setModel(e.target.value)} /></label>
    <label className="flex flex-col gap-1">API Key<input type="password" autoComplete="new-password" className={inputStyle} value={key}
      placeholder={clearKey ? "保存后清除" : hasKey && address === config.address ? "已保存，输入可替换" : "本机接口可留空"}
      onChange={e => { setKey(e.target.value); setClearKey(false); }} /></label>
    {hasKey && address === config.address && <button type="button" className="self-start text-xs underline" onClick={() => { setKey(""); setClearKey(!clearKey); }}>{clearKey ? "保留 API Key" : "清除 API Key"}</button>}
    {dirty && <Button className="self-start" onClick={() => void act(() => save({ ...config, address, model }, clearKey ? "" : key || null))}>保存接口配置</Button>}
    <label className="flex items-center justify-between">接口格式<select disabled={dirty || !!fixed} className="rounded-control border border-line bg-surface px-2 py-1"
      value={fixed ?? config.format} onChange={e => void act(() => save({ ...config, format: e.target.value as AiFormat }))}>
      {Object.entries(formats).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
    </select></label>
    {fixed ? <p className="text-xs text-ink-secondary">接口地址已指定 {formats[fixed]}，按地址发送</p>
      : config.probe.format && <p className="text-xs text-ink-secondary">已使用 {formats[config.probe.format]}</p>}
    <div className="flex flex-wrap gap-2">
      <Button disabled={!ready} onClick={() => void act(async () => { const format = await ipc.testAi(); setNotice(`已读出测试图片中的文字，已使用 ${formats[format]}`); })}>测试连接</Button>
      <Button disabled={!ready || batches.some(s => !s.automatic && s.running)} onClick={() => void act(async () => {
        const ids = await ipc.aiPending();
        if (!ids.length) { setNotice("没有待识别的表情"); return; }
        if (await confirm(`将向 ${host} 发送 ${ids.length} 张表情。继续识别？`, { title: "识别现有表情", okLabel: "开始识别", cancelLabel: "取消" })) await ipc.enqueueAi(ids, true);
      })}>识别现有表情…</Button>
    </div>
    {batches.filter(s => s.running).map(s => <AiProgress key={s.batch} status={s} />)}
    {last && !last.running && <p role="status" className="text-xs">{aiSummary(last)}</p>}
    {notice && <p role="status" className="text-xs">{notice}</p>}
    <InlineError message={error} />
  </fieldset>;
}
