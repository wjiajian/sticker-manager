import assert from "node:assert/strict";
import test from "node:test";
import {
  activeCategoryId,
  dragPromptLabel,
  resolveDropTarget,
  targetCategoryIdFor,
} from "./importTarget.ts";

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

test("resolveDropTarget prioritizes hovered sidebar target over active view", () => {
  // 悬停侧栏分类覆盖当前视图（含搜索状态）
  assert.deepEqual(
    resolveDropTarget({ kind: "category", id: "cat-2" }, { category: "cat-1" }, ""),
    { kind: "category", id: "cat-2" },
  );
  assert.deepEqual(
    resolveDropTarget({ kind: "category", id: "cat-2" }, "all", "关键词"),
    { kind: "category", id: "cat-2" },
  );
  // 悬停侧栏「未分类」覆盖当前分类视图
  assert.deepEqual(
    resolveDropTarget({ kind: "uncategorized" }, { category: "cat-1" }, ""),
    { kind: "uncategorized" },
  );
  assert.equal(targetCategoryIdFor({ kind: "uncategorized" }), null);
  assert.equal(targetCategoryIdFor({ kind: "category", id: "cat-2" }), "cat-2");
  // 未悬停侧栏项时回落到当前非搜索分类视图
  assert.deepEqual(
    resolveDropTarget(null, { category: "cat-1" }, ""),
    { kind: "category", id: "cat-1" },
  );
  assert.equal(resolveDropTarget(null, { category: "cat-1" }, "搜索词"), null);
  assert.equal(resolveDropTarget(null, "all", ""), null);
});

test("dragPromptLabel formats category, uncategorized, and default prompts", () => {
  const categories = [{ id: "cat-1", name: "猫猫" }];
  assert.equal(dragPromptLabel({ kind: "category", id: "cat-1" }, categories), "松开以导入到「猫猫」");
  assert.equal(dragPromptLabel({ kind: "category", id: "missing" }, categories), "松开以导入到该分类");
  assert.equal(dragPromptLabel({ kind: "uncategorized" }, categories), "松开以导入到「未分类」");
  assert.equal(dragPromptLabel(null, categories), "松开以导入表情");
});
