import type { ImportReport } from "./ipc";

export function failureCount(report: ImportReport) {
  return report.failures.reduce((sum, failure) => sum + failure.count, 0);
}

export function formatReport(report: ImportReport) {
  const targetName = report.target ? (report.target.kind === "category" ? report.target.category.name : "未分类") : null;
  const prefix = `${report.cancelled ? "已取消：" : ""}${targetName ? `导入到「${targetName}」：` : ""}`;
  let summary = `${prefix}新增 ${report.added} 张，${report.existing} 张已存在`;
  const existingDetails: string[] = [];
  if (report.restored) existingDetails.push(`恢复 ${report.restored} 张`);
  if (report.categorizedExisting) existingDetails.push(`${report.categorizedExisting} 张已归入`);
  if (existingDetails.length) summary += `（其中${existingDetails.join("，")}）`;
  if (report.categoryConflicts.length) summary += `，${report.categoryConflicts.length} 张已在其他分类`;
  if (report.skipped) summary += `，跳过 ${report.skipped} 项`;
  const failed = failureCount(report);
  if (failed) summary += `，${failed} 项导入失败`;
  return summary;
}
