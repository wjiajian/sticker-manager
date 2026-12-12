import assert from "node:assert/strict";
import test from "node:test";
import { createPreferencesView, focusTarget, matchPreferences, SECTIONS, type SectionId } from "./preferencesSections.ts";

const allSections = SECTIONS.map(section => section.id);
const allItems = SECTIONS.flatMap(section => section.items.map(item => item.id));
const visibleSections = (view: ReturnType<typeof createPreferencesView>) => allSections.filter(view.isSectionVisible);

test("keeps the eight sections in order", () => {
  assert.deepEqual(allSections, ["appearance", "startup", "ball", "panel", "sync", "library", "export", "update"]);
});

test("an empty query matches everything", () => {
  const matched = matchPreferences("");
  assert.deepEqual([...matched.sections], allSections);
  assert.deepEqual([...matched.items], allItems);
  assert.equal(matched.empty, false);
});

test("every word must match, case and width insensitive", () => {
  assert.deepEqual([...matchPreferences("WebDAV").items], ["sync"]);
  assert.deepEqual([...matchPreferences("ＤＡＲＫ").items], ["appearance-mode"]);
  assert.deepEqual([...matchPreferences("恢复默认").sections], ["ball", "panel", "library"]);
  assert.deepEqual([...matchPreferences("恢复默认 磁盘").items], ["library-move"]);
  assert.equal(matchPreferences("zzz").empty, true);
});

test("page mode shows only the active section and all of its items", () => {
  for (const id of allSections) {
    const view = createPreferencesView(id, "");
    assert.equal(view.mode, "page");
    assert.deepEqual(visibleSections(view), [id]);
    assert.ok(allItems.every(view.isItemVisible));
    assert.equal(view.empty, false);
    assert.equal(focusTarget(view), id);
  }
});

test("whitespace-only queries stay in page mode", () => {
  for (const query of ["   ", "　", "\t"]) {
    const view = createPreferencesView("sync", query);
    assert.equal(view.mode, "page");
    assert.deepEqual(visibleSections(view), ["sync"]);
  }
});

test("search mode shows matches across sections and keeps the active section", () => {
  const view = createPreferencesView("update", "恢复默认");
  assert.equal(view.mode, "search");
  assert.equal(view.activeSection, "update");
  assert.deepEqual(visibleSections(view), ["ball", "panel", "library"]);
  assert.deepEqual(allItems.filter(view.isItemVisible), ["ball-size", "panel-shortcut", "library-move"]);
  assert.equal(focusTarget(view), "ball");
  assert.equal(view.empty, false);
});

test("a section label matches all of its items", () => {
  const view = createPreferencesView("appearance", "悬浮球");
  assert.deepEqual(visibleSections(view), ["ball"]);
  assert.deepEqual(allItems.filter(view.isItemVisible), ["ball-visible", "ball-autohide", "ball-size"]);
});

test("search without results hides every section", () => {
  const active: SectionId = "panel";
  const view = createPreferencesView(active, "zzz");
  assert.equal(view.mode, "search");
  assert.equal(view.empty, true);
  assert.deepEqual(visibleSections(view), []);
  assert.equal(allItems.some(view.isItemVisible), false);
  assert.equal(focusTarget(view), undefined);
  assert.equal(view.activeSection, active);
});
