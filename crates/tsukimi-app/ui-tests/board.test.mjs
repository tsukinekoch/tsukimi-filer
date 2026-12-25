import test from "node:test";
import assert from "node:assert/strict";
import { snapRect, pushApart, settle, freeSpot, keepInside, GAP } from "../ui/board.js";

const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const noOverlap = (rects) => {
  const v = Object.values(rects);
  for (let i = 0; i < v.length; i++) for (let j = i + 1; j < v.length; j++) assert.ok(!overlap(v[i], v[j]), JSON.stringify([v[i], v[j]]));
};

test("snaps to a neighbour's edge with the gap", () => {
  const r = snapRect({ x: 307, y: 3, w: 200, h: 100 }, [{ x: 0, y: 0, w: 300, h: 100 }], { w: 1000, h: 600 });
  assert.equal(r.x, 300 + GAP);
  assert.equal(r.y, 0);
});

test("pushes the panel it runs into, and that one pushes the next", () => {
  const rects = { a: { x: 250, y: 0, w: 300, h: 200 }, b: { x: 320, y: 0, w: 300, h: 200 }, c: { x: 630, y: 0, w: 300, h: 200 } };
  const out = pushApart(rects, "a");
  assert.deepEqual(out.a, rects.a);
  noOverlap(out);
  assert.equal(rects.b.x, 320, "input unchanged");
});

test("a panel that would leave the board goes the other way or below", () => {
  const bounds = { w: 900, h: 700 };
  const out = pushApart({ a: { x: 300, y: 0, w: 300, h: 200 }, b: { x: 400, y: 0, w: 300, h: 200 } }, "a", bounds);
  noOverlap(out);
  for (const r of Object.values(out)) assert.ok(r.x >= 0 && r.x + r.w <= bounds.w);
});

test("settle removes every overlap", () => {
  const out = settle({ a: { x: 0, y: 0, w: 300, h: 200 }, b: { x: 100, y: 50, w: 300, h: 200 }, c: { x: 150, y: 80, w: 300, h: 200 } }, { w: 2000, h: 800 });
  noOverlap(out);
});

test("new panels fill a free cell; windows that shrink keep panels reachable", () => {
  const first = freeSpot({}, { w: 1000, h: 600 });
  const second = freeSpot({ a: first }, { w: 1000, h: 600 });
  assert.ok(!overlap(first, second));
  const inside = keepInside({ a: { x: 1500, y: 900, w: 400, h: 300 } }, { w: 800, h: 500 });
  assert.ok(inside.a.x < 800 && inside.a.y < 500);
});

test("resizing snaps the moved edge to a neighbour's edge and keeps the other edges", async () => {
  const { snapResize } = await import("../ui/board.js");
  const r = snapResize({ x: 0, y: 0, w: 1195, h: 300 }, "e", [{ x: 0, y: 320, w: 1208, h: 300 }], { w: 2000, h: 2000 });
  assert.deepEqual([r.x, r.y, r.w, r.h], [0, 0, 1208, 300]);
  const l = snapResize({ x: 100, y: 0, w: 400, h: 300 }, "w", [{ x: 0, y: 400, w: 500, h: 300 }], { w: 2000, h: 2000 });
  assert.equal(l.x + l.w, 500);
});

test("guides mark lined-up edges", async () => {
  const { guides } = await import("../ui/board.js");
  const g = guides({ x: 0, y: 0, w: 500, h: 300 }, [{ x: 0, y: 308, w: 500, h: 300 }], null);
  assert.ok(g.some((l) => l.axis === "x" && l.at === 500));
  assert.ok(g.some((l) => l.axis === "y" && l.at === 300));
});
