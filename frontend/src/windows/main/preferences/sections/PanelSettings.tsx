import { SettingRow } from "../PreferencesLayout";
import { ShortcutRecorder } from "../ShortcutRecorder";

/** active 为 false（切离表情面板页，或搜索把它筛掉）时录制自动结束，释放全局热键。 */
export function PanelSettings({ active, onRecordingChange }: { active: boolean; onRecordingChange: (recording: boolean) => void }) {
  return <SettingRow item="panel-shortcut" stacked>
    <ShortcutRecorder active={active} onRecordingChange={onRecordingChange} />
  </SettingRow>;
}
