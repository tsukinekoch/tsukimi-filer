import test from "node:test";
import assert from "node:assert/strict";
import { describe, timeline, relTime, namesText } from "../ui/history-model.js";

test("single changes", () => {
  assert.equal(describe({ type: "move", from: "C:\\a\\x.txt", to: "C:\\b\\x.txt" }).kind, "move");
  const r = describe({ type: "move", from: "C:\\a\\x.txt", to: "C:\\a\\y.txt" });
  assert.deepEqual([r.kind, r.from, r.names[0], r.where], ["rename", "x.txt", "y.txt", "C:\\a"]);
  assert.equal(describe({ type: "trash", path: "C:\\a\\KY.txt", trash_id: "1" }).names[0], "KY.txt");
});

test("a paste that replaced a file is named by what it brought", () => {
  const d = describe({ type: "batch", steps: [
    { type: "trash", path: "C:\\b\\x.txt", trash_id: "t" },
    { type: "copy", from: "C:\\a\\x.txt", to: "C:\\b\\x.txt" },
    { type: "copy", from: "C:\\a\\y.txt", to: "C:\\b\\y.txt" },
  ] });
  assert.deepEqual([d.kind, d.count, d.replaced, d.where], ["copy", 2, 1, "C:\\b"]);
  assert.equal(namesText(d), "x.txt ほか 1 個");
});

test("a folder from a template is one folder", () => {
  const d = describe({ type: "batch", steps: [
    { type: "mkdir", path: "C:\\w\\現場B" }, { type: "mkdir", path: "C:\\w\\現場B\\01_図面" }, { type: "mkdir", path: "C:\\w\\現場B\\02_写真" },
  ] });
  assert.deepEqual([d.kind, d.names[0], d.inner], ["mkdir", "現場B", 2]);
});

test("timeline is newest first and marks what was undone", () => {
  const t = timeline([
    { id: "1", at_unix_ms: 1, actor: { type: "human" }, op: { type: "mkdir", path: "C:\\a" } },
    { id: "2", at_unix_ms: 2, actor: { type: "agent", name: "claude" }, op: { type: "trash", path: "C:\\b", trash_id: "x" } },
    { id: "3", at_unix_ms: 3, actor: { type: "human" }, op: { type: "undo", target: "2" } },
  ]);
  assert.deepEqual(t.map((x) => [x.id, x.undone, x.agent]), [["2", true, "claude"], ["1", false, null]]);
});

test("times read naturally", () => {
  const now = new Date(2026, 11, 22, 15, 0).getTime();
  assert.equal(relTime(now - 10e3, now), "たった今");
  assert.equal(relTime(now - 5 * 60e3, now), "5分前");
  assert.equal(relTime(new Date(2026, 11, 22, 9, 5).getTime(), now), "9:05");
  assert.equal(relTime(new Date(2026, 11, 21, 18, 30).getTime(), now), "昨日 18:30");
  assert.equal(relTime(new Date(2026, 10, 3, 8, 0).getTime(), now), "11/3 8:00");
});
