import { Button } from "../../../../components/Button";
import { startExport, useExportStore } from "../../../../stores/export";
import { ExportStatusContent } from "../../ExportBar";
import { SettingRow } from "../PreferencesLayout";

export function ExportSettings({ disabled }: { disabled: boolean }) {
  const batch = useExportStore(s => s.status?.batch ?? 0);
  return <SettingRow item="export" stacked>
    <p className="text-xs text-ink-secondary">把全部表情按分类导出成图片文件。最近删除里的表情，以及配文、收藏和使用次数不会导出。</p>
    <div className="flex flex-wrap gap-2">{(["folder", "zip"] as const).map(format =>
      <Button key={format} disabled={disabled} onClick={() => void startExport("library", format)}>
        {format === "folder" ? "导出到文件夹…" : "导出为 .zip…"}
      </Button>)}</div>
    <ExportStatusContent key={batch} inline />
  </SettingRow>;
}
