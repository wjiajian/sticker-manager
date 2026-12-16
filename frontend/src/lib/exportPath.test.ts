import assert from "node:assert/strict";
import test from "node:test";
import { routeDragDrop, type DragSession } from "./exportPath.ts";

const copy = "/var/tmp/export-1/cat.png";
const other = "/Downloads/cat.png";
const enter = (...paths: string[]) => ({ type: "enter", paths } as const);
const drop = (...paths: string[]) => ({ type: "drop", paths } as const);
const over = { type: "over" } as const;
const leave = { type: "leave" } as const;

function outgoing(): DragSession {
  return { path: copy, ended: false, owner: "internal" };
}

test("a queued over after release triggers neither internal nor external hover before drop", () => {
  const session = outgoing();
  assert.equal(routeDragDrop(session, enter(copy)), "internal");
  assert.equal(routeDragDrop(session, over), "internal");
  session.ended = true;
  assert.equal(routeDragDrop(session, over), "ignore");
  assert.equal(routeDragDrop(session, drop("/private" + copy)), "internal");
});

test("a drop before the native drag ends is internal", () => {
  const session = outgoing();
  assert.equal(routeDragDrop(session, enter(copy)), "internal");
  assert.equal(routeDragDrop(session, over), "internal");
  assert.equal(routeDragDrop(session, drop(copy)), "internal");
});

test("an unrelated enter immediately after release starts an external drag", () => {
  const session = outgoing();
  session.ended = true;
  assert.equal(routeDragDrop(session, enter(other)), "external");
  assert.equal(routeDragDrop(session, over), "external");
  assert.equal(routeDragDrop(session, drop(other)), "external");
});

test("an external drag can leave and re-enter while waiting for the outgoing drop", () => {
  const session = outgoing();
  session.ended = true;
  assert.equal(routeDragDrop(session, enter(other)), "external");
  assert.equal(routeDragDrop(session, leave), "external");
  assert.equal(routeDragDrop(session, enter(other)), "external");
  assert.equal(routeDragDrop(session, over), "external");
  assert.equal(routeDragDrop(session, drop(other)), "external");
});

test("without an outgoing drag all events belong to import", () => {
  for (const event of [enter(copy), over, leave, drop(copy)]) {
    assert.equal(routeDragDrop(null, event), "external");
  }
});

test("the active native drag owns every event regardless of paths", () => {
  const session = outgoing();
  for (const event of [enter(other), over, leave, drop(other)]) {
    assert.equal(routeDragDrop(session, event), "internal");
  }
});

test("queued enter and over cannot restart internal hover, even after an external leave", () => {
  const session = outgoing();
  session.ended = true;
  assert.equal(routeDragDrop(session, enter(other)), "external");
  assert.equal(routeDragDrop(session, leave), "external");
  assert.equal(routeDragDrop(session, enter(other, copy)), "ignore");
  assert.equal(routeDragDrop(session, over), "ignore");
  assert.equal(routeDragDrop(session, leave), "internal");
});

test("drop paths determine ownership even without a matching enter", () => {
  const session = outgoing();
  session.ended = true;
  assert.equal(routeDragDrop(session, over), "ignore");
  assert.equal(routeDragDrop(session, drop(other)), "external");
  assert.equal(routeDragDrop(session, drop(other, String.raw`C:\Temp\export-1\cat.png`)), "internal");
});

test("a decomposed (NFD) copy path still matches the outgoing drag", () => {
  const session = { path: "/var/tmp/export-1/\u732b\u732b-\u00e9.png", ended: true, owner: "internal" } satisfies DragSession;
  assert.equal(routeDragDrop(session, drop("/var/tmp/export-1/\u732b\u732b-e\u0301.png")), "internal");
});

test("dragging out of the window and back keeps the active drag internal", () => {
  const session = outgoing();
  for (const event of [enter(copy), over, leave, enter(copy), over, drop(copy)]) {
    assert.equal(routeDragDrop(session, event), "internal");
  }
});

test("a leave right after release stays internal so the sidebar highlight is cleared", () => {
  const session = outgoing();
  session.ended = true;
  assert.equal(routeDragDrop(session, leave), "internal");
});

test("an enter without paths after release is treated as external", () => {
  const session = outgoing();
  session.ended = true;
  assert.equal(routeDragDrop(session, enter()), "external");
  assert.equal(routeDragDrop(session, over), "external");
});
