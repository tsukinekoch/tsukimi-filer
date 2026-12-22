import test from "node:test";
import assert from "node:assert/strict";
import { matchScore, rank, highlights, trimVisits } from "../ui/jump-score.js";

const now = 1_800_000_000_000;
const DAY = 86400000;

test("every typed word must be in the path", () => {
  assert.equal(matchScore("\\\\srv\\共有\\2026\\工事\\現場A", "現場a 2026") > 0, true);
  assert.equal(matchScore("\\\\srv\\共有\\2026\\工事\\現場A", "現場b"), -1);
});

test("a match in the folder's own name beats one in a parent", () => {
  assert.ok(matchScore("C:\\x\\現場A", "現場") > matchScore("C:\\現場A\\写真", "現場"));
});

test("often and recently visited folders come first", () => {
  const visits = {
    a: { p: "C:\\old\\現場A", n: 2, at: now - 90 * DAY },
    b: { p: "C:\\new\\現場A", n: 2, at: now - 1000 },
    c: { p: "C:\\new\\見積", n: 50, at: now - 1000 },
  };
  assert.deepEqual(rank(visits, "現場a", now).map((r) => r.path), ["C:\\new\\現場A", "C:\\old\\現場A"]);
  assert.equal(rank(visits, "", now)[0].path, "C:\\new\\見積", "with nothing typed, the most used is first");
});

test("highlight spans merge and ignore case", () => {
  assert.deepEqual(highlights("現場A_写真", "現場a 写真"), [[0, 3], [4, 6]]);
  assert.deepEqual(highlights("abcabc", "ab bc"), [[0, 3]]);
});

test("the visit list keeps the strongest entries", () => {
  const v = { a: { p: "a", n: 1, at: now - 60 * DAY }, b: { p: "b", n: 9, at: now }, c: { p: "c", n: 3, at: now } };
  assert.deepEqual(Object.keys(trimVisits(v, now, 2)).sort(), ["b", "c"]);
});
