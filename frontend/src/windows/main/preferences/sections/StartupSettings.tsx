import { Switch } from "../../../../components/Switch";
import { ControlSkeleton, InlineError, SettingRow } from "../PreferencesLayout";

export function StartupSettings({ prefix, autostart, error, busy, onToggle }: {
  prefix: string; autostart: boolean | null; error: string | null; busy: boolean; onToggle: () => void;
}) {
  return <>
    <SettingRow item="autostart" label={<span id={`${prefix}-autostart`}>开机时自动启动</span>}>
      {autostart === null && !error ? <ControlSkeleton shape="toggle" /> : <Switch aria-labelledby={`${prefix}-autostart`}
        aria-describedby={error ? `${prefix}-auto-error` : undefined} checked={autostart === true} disabled={busy || autostart === null}
        onClick={onToggle} />}
    </SettingRow>
    <InlineError id={`${prefix}-auto-error`} message={error} />
  </>;
}
