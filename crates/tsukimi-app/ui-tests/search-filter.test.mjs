import test from "node:test";
import assert from "node:assert/strict";
import { toFilter, passes, since, describe, emptyChips, chipsActive } from "../ui/search-filter.js";

const now = new Date(2026, 11, 22, 15, 30).getTime();
const chips = (o) => ({ ...emptyChips(), ...o });

test("chips become the engine's filter", () => {
  const f = toFilter(chips({ kinds: ["cad"], size: "10m", when: "week", content: true }), now);
  assert.ok(f.exts.includes("dwg") && f.exts.includes("jww"));
  assert.equal(f.min_size, 10 * 2 ** 20);
  assert.equal(f.modified_after_ms, now - 7 * 86400000);
  assert.equal(f.content, true);
  assert.deepEqual(toFilter(emptyChips(), now), { exts: [], modified_after_ms: null, min_size: null, content: false });
});

test("today starts at local midnight", () => {
  assert.equal(since("today", now), new Date(2026, 11, 22).getTime());
});

test("the folder on screen is narrowed the same way", () => {
  const dwg = { name: "平面図.DWG", kind: "file", size: 20 * 2 ** 20, modified_unix_ms: now };
  const dir = { name: "図面", kind: "dir", size: null, modified_unix_ms: now };
  const c = chips({ kinds: ["cad"] });
  assert.equal(passes(dwg, c, now), true, "extensions compare without case");
  assert.equal(passes(dir, c, now), false, "a type chip finds files only");
  assert.equal(passes(dir, chips({ when: "today" }), now), true, "a date chip keeps folders");
  assert.equal(passes({ ...dwg, modified_unix_ms: now - 40 * 86400000 }, chips({ when: "month" }), now), false);
});

test("saved searches get a short name", () => {
  assert.equal(describe("平面", chips({ when: "week", kinds: ["cad"] })), "平面・今週・図面");
  assert.equal(describe("", emptyChips()), "検索");
  assert.equal(chipsActive(emptyChips()), false);
  assert.equal(chipsActive(chips({ content: true })), true);
});
