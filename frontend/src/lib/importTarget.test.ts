import assert from "node:assert/strict";
import test from "node:test";
import {
  activeCategoryId,
  dragPromptLabel,
  importTargetFor,
  reportTargetName,
  resolveDropTarget,
  sameDropTarget,
} from "./importTarget.ts";

test("sameDropTarget compares drop targets by value", () => {
  assert.equal(sameDropTarget(null, null), true);
  assert.equal(sameDropTarget({ kind: "uncategorized" }, { kind: "uncategorized" }), true);
  assert.equal(sameDropTarget({ kind: "category", id: "a" }, { kind: "category", id: "a" }), true);
  assert.equal(sameDropTarget({ kind: "category", id: "a" }, { kind: "category", id: "b" }), false);
  assert.equal(sameDropTarget({ kind: "uncategorized" }, { kind: "category", id: "a" }), false);
  assert.equal(sameDropTarget({ kind: "uncategorized" }, null), false);
});

test("activeCategoryId returns category only in non-searching category views", () => {
  assert.equal(activeCategoryId({ category: "cat-1" }, ""), "cat-1");
  assert.equal(activeCategoryId({ category: "cat-1" }, "   "), "cat-1");
  assert.equal(activeCategoryId({ category: "cat-1" }, "猫"), null);
  assert.equal(activeCategoryId("all", ""), null);
  assert.equal(activeCategoryId("uncategorized", ""), null);
  assert.equal(activeCategoryId("favorites", ""), null);
  assert.equal(activeCategoryId("recent", ""), null);
  assert.equal(activeCategoryId("recentlyDeleted", ""), null);
});

test("resolveDropTarget and importTargetFor preserve explicit uncategorized distinct from default", () => {
  // 悬停侧栏分类覆盖当前视图（含搜索状态）
  assert.deepEqual(
    resolveDropTarget({ kind: "category", id: "cat-2" }, { category: "cat-1" }, ""),
    { kind: "category", id: "cat-2" },
  );
  assert.deepEqual(
    resolveDropTarget({ kind: "category", id: "cat-2" }, "all", "关键词"),
    { kind: "category", id: "cat-2" },
  );
  // 悬停侧栏「未分类」覆盖当前分类视图，并与默认导入区分
  assert.deepEqual(
    resolveDropTarget({ kind: "uncategorized" }, { category: "cat-1" }, ""),
    { kind: "uncategorized" },
  );
  assert.deepEqual(importTargetFor({ kind: "uncategorized" }), { kind: "uncategorized" });
  assert.deepEqual(importTargetFor({ kind: "category", id: "cat-2" }), { kind: "category", id: "cat-2" });
  assert.deepEqual(importTargetFor(null), { kind: "default" });
  // 未悬停侧栏项时回落到当前非搜索分类视图
  assert.deepEqual(
    resolveDropTarget(null, { category: "cat-1" }, ""),
    { kind: "category", id: "cat-1" },
  );
  assert.equal(resolveDropTarget(null, { category: "cat-1" }, "搜索词"), null);
  assert.equal(resolveDropTarget(null, "all", ""), null);
});

test("dragPromptLabel and reportTargetName format labels cleanly", () => {
  const categories = [{ id: "cat-1", name: "猫猫" }];
  assert.equal(dragPromptLabel({ kind: "category", id: "cat-1" }, categories), "松开以导入到「猫猫」");
  assert.equal(dragPromptLabel({ kind: "category", id: "missing" }, categories), "松开以导入到该分类");
  assert.equal(dragPromptLabel({ kind: "uncategorized" }, categories), "松开以导入到「未分类」");
  assert.equal(dragPromptLabel(null, categories), "松开以导入表情");
  assert.equal(reportTargetName({ kind: "uncategorized" }), "未分类");
  assert.equal(
    reportTargetName({ kind: "category", category: { id: "c1", name: "猫猫", color: "#F2B705", position: 0 } }),
    "猫猫",
  );
});
