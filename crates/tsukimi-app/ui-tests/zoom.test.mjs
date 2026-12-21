import test from "node:test";
import assert from "node:assert/strict";
import { clampZoom, wheelFactor, metrics, textScale, anchoredScrollTop } from "../ui/zoom.js";

test("one wheel notch changes the size by about 10%, up enlarges", () => {
  const up = wheelFactor(-100);
  const down = wheelFactor(100);
  assert.ok(up > 1.09 && up < 1.12);
  assert.ok(Math.abs(up * down - 1) < 1e-9, "up then down returns to the same size");
  assert.ok(wheelFactor(-3, 1) > 1.1, "line mode counts as lines, not pixels");
});

test("zoom stays inside each mode's limits and survives bad values", () => {
  assert.equal(clampZoom("details", 10), 2.5);
  assert.equal(clampZoom("tiles", 0.01), 0.75);
  assert.equal(clampZoom("large", NaN), 1);
  assert.equal(clampZoom("unknown-mode", 2), 1);
});

test("sizes follow the zoom; 100% is the original layout", () => {
  assert.deepEqual(metrics("details", 1), { row: 26 });
  assert.deepEqual(metrics("tiles", 1), { w: 112, h: 120 });
  assert.deepEqual(metrics("large", 2), { w: 400, h: 428 });
});

test("box labels never get unreadably small or huge", () => {
  assert.equal(textScale("tiles", 0.75), 0.85);
  assert.equal(textScale("large", 2.5), 1.6);
  assert.equal(textScale("details", 1.5), 1.5);
});

test("the item under the pointer stays under the pointer (details)", () => {
  // Row 40 sits under the pointer at y=100 when scrolled to 940 (26px rows).
  const before = { itemH: 26, perRow: 1, pad: 0 };
  const after = { itemH: 52, perRow: 1, pad: 0 };
  const top = anchoredScrollTop(40 * 26 - 100, 100, before, after);
  assert.equal(Math.floor((top + 100) / 52), 40);
});

test("the item under the pointer stays under the pointer (boxes reflow)", () => {
  // 6 per row before, 3 per row after: item 60 moves from row 10 to row 20.
  const before = { itemH: 120, perRow: 6, pad: 4 };
  const after = { itemH: 240, perRow: 3, pad: 4 };
  const y = 300;
  const top = anchoredScrollTop(10 * 120 + 4 - y + 60, y, before, after);
  assert.equal(Math.floor((top + y - 4) / 240), 20);
  assert.equal(anchoredScrollTop(0, 0, before, after), 0, "never scrolls above the top");
});

test("list view fills columns top to bottom", async () => {
  const { listShape, metrics } = await import("../ui/zoom.js");
  assert.deepEqual(metrics("list", 1), { row: 26, w: 240 });
  assert.deepEqual(listShape(260, 25, 26, 240), { perCol: 10, cols: 3, width: 720 });
  assert.equal(listShape(10, 3, 26, 240).perCol, 1, "a tiny window still shows one item per column");
  assert.equal(listShape(260, 0, 26, 240).cols, 0);
});

test("list zoom keeps the first visible item in view", async () => {
  const { anchoredScrollLeft } = await import("../ui/zoom.js");
  // 10 per column, scrolled to column 3 (item 30). Bigger rows: 5 per column -> column 6.
  assert.equal(anchoredScrollLeft(720, { perCol: 10, colW: 240 }, { perCol: 5, colW: 300 }), 1800);
  assert.equal(anchoredScrollLeft(0, { perCol: 10, colW: 240 }, { perCol: 5, colW: 300 }), 0);
});
