import { BallFace } from "../../../../components/BallFace";
import { SegmentedControl } from "../../../../components/SegmentedControl";
import { Switch } from "../../../../components/Switch";
import type { Settings } from "../../../../lib/ipc";
import { ControlSkeleton, SettingRow } from "../PreferencesLayout";
import { BALL_SIZE, type useBallSize } from "../useBallSize";

const autoHideOptions = [
  { value: 3, label: "3 秒" }, { value: 10, label: "10 秒" }, { value: "never", label: "不收起" },
] as const;

/** 大小滑块的状态由对话框顶层的 useBallSize 持有，这里只渲染，切页和搜索都不会重建滑块节点。 */
export function BallSettings({ prefix, settings, ball, loading, busy, onToggleVisible, onAutoHide }: {
  prefix: string; settings: Settings | null; ball: ReturnType<typeof useBallSize>; loading: boolean; busy: boolean;
  onToggleVisible: () => void; onAutoHide: (seconds: Settings["ballAutoHideSeconds"]) => void;
}) {
  const visible = !!settings?.ballVisible;
  const sizeId = `${prefix}-ball-size`;
  return <>
    <SettingRow item="ball-visible" label={<span id={`${prefix}-ball`}>显示悬浮球</span>}>
      {loading ? <ControlSkeleton shape="toggle" /> : <Switch aria-labelledby={`${prefix}-ball`} checked={visible}
        disabled={busy || !settings} onClick={onToggleVisible} />}
    </SettingRow>
    <SettingRow item="ball-autohide" dim={!visible} label={<span id={`${prefix}-hide`}>静止后收到屏幕边缘</span>}>
      {loading ? <ControlSkeleton shape="segmented" /> : <SegmentedControl labelledBy={`${prefix}-hide`} options={autoHideOptions}
        value={settings?.ballAutoHideSeconds ?? "never"} disabled={busy || !visible}
        onChange={value => onAutoHide(value === "never" ? null : value)} />}
    </SettingRow>
    <SettingRow item="ball-size" stacked dim={!visible} label={<label htmlFor={sizeId}>悬浮球大小</label>}>
      <div className={`flex items-center gap-3 ${visible || loading ? "" : "opacity-50"}`}>
        {loading ? <><ControlSkeleton shape="preview" /><ControlSkeleton shape="slider" /></> : <>
          <div aria-hidden className="grid size-24 shrink-0 place-items-center rounded-card bg-muted"><BallFace size={ball.displayBallSize} /></div>
          <input type="range" id={sizeId} {...ball.inputProps} disabled={busy || !visible}
            className="tile-slider interactive min-w-0 flex-1 hover:opacity-82" />
          <span className="w-11 text-right text-xs text-ink-secondary">{ball.displayBallSize} px</span>
          {ball.displayBallSize !== BALL_SIZE.default && <button type="button" disabled={busy || !visible} onClick={ball.resetToDefault}
            className="text-xs text-ink-secondary underline underline-offset-4 hover:text-ink">恢复默认</button>}
        </>}
      </div>
    </SettingRow>
  </>;
}
