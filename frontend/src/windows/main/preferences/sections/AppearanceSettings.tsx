import { SegmentedControl } from "../../../../components/SegmentedControl";
import type { Settings } from "../../../../lib/ipc";
import { ControlSkeleton, SettingRow } from "../PreferencesLayout";

const appearanceOptions = [
  { value: "system", label: "跟随系统" }, { value: "light", label: "浅色" }, { value: "dark", label: "深色" },
] as const;
export function appearanceLabel(appearance?: Settings["appearance"]) {
  return appearance === "system" ? "系统" : appearanceOptions.find(option => option.value === appearance)?.label;
}

export function AppearanceSettings({ prefix, settings, loading, busy, onChange }: {
  prefix: string; settings: Settings | null; loading: boolean; busy: boolean; onChange: (value: Settings["appearance"]) => void;
}) {
  return <SettingRow item="appearance-mode" label={<span id={`${prefix}-appearance`}>界面外观</span>}>
    {loading ? <ControlSkeleton shape="segmented" /> : <SegmentedControl labelledBy={`${prefix}-appearance`} options={appearanceOptions}
      value={settings?.appearance} disabled={busy || !settings} onChange={onChange} />}
  </SettingRow>;
}
