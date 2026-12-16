import assert from "node:assert/strict";
import test from "node:test";
import { formatReport } from "./importReport.ts";
import type { ImportReport } from "./ipc.ts";

function baseReport(overrides: Partial<ImportReport> = {}): ImportReport {
  return {
    added: 0,
    existing: 0,
    restored: 0,
    categorizedExisting: 0,
    skipped: 0,
    failures: [],
    stickerIds: [],
    cancelled: false,
    target: null,
    categoryConflicts: [],
    rejectedForCategory: [],
    ...overrides,
  };
}

test("formatReport keeps original wording for non-category imports", () => {
  assert.equal(formatReport(baseReport({ added: 2, existing: 1, restored: 1 })), "新增 2 张，1 张已存在（其中恢复 1 张）");
  assert.equal(formatReport(baseReport({ added: 1, skipped: 2, cancelled: true })), "已取消：新增 1 张，0 张已存在，跳过 2 项");
});

test("formatReport includes target category, uncategorized target, categorized existing, and conflicts", () => {
  const report = baseReport({
    added: 2,
    existing: 3,
    restored: 1,
    categorizedExisting: 2,
    target: { kind: "category", category: { id: "c1", name: "猫猫", color: "#F2B705", position: 0 } },
    categoryConflicts: [
      {
        stickerId: "s1",
        name: "狗头",
        thumbnailPath: "/tmp/a.png",
        currentCategory: { id: "c2", name: "狗狗", color: "#3E7BFA", position: 1 },
      },
    ],
  });
  assert.equal(
    formatReport(report),
    "导入到「猫猫」：新增 2 张，3 张已存在（其中恢复 1 张，2 张已归入），1 张已在其他分类",
  );

  const uncatReport = baseReport({
    added: 1,
    target: { kind: "uncategorized" },
  });
  assert.equal(formatReport(uncatReport), "导入到「未分类」：新增 1 张，0 张已存在");
});
