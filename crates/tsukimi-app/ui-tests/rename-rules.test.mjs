import test from "node:test";
import assert from "node:assert/strict";
import { applyRule, migrateExt } from "../ui/rename-rules.js";

const files = (...names) => names.map((name) => ({ name, kind: "file", modified_unix_ms: Date.UTC(2026, 11, 21, 3, 4, 5), parent: "Downloads" }));

test("sequence numbers pad to the widest number", () => {
  const items = files(...Array.from({ length: 12 }, (_, i) => `img${i}.png`));
  const r = applyRule({ template: "photo_{n}.{ext}" }, items);
  assert.equal(r[0].to, "photo_01.png");
  assert.equal(r[11].to, "photo_12.png");
});

test("fixed padding, start and step", () => {
  const r = applyRule({ template: "{n:4}-{name}.{ext}", start: 10, step: 5 }, files("a.txt", "b.txt"));
  assert.deepEqual(r.map((x) => x.to), ["0010-a.txt", "0015-b.txt"]);
});

test("find and replace touches the stem only", () => {
  const r = applyRule({ find: " (1)", replace: "_2" }, files("report (1).zip"));
  assert.equal(r[0].to, "report_2.zip");
});

test("regex replace", () => {
  const r = applyRule({ find: "^rn_image_picker_lib_temp_(\\w{4}).*", replace: "pic_$1", regex: true }, files("rn_image_picker_lib_temp_0cc8b96c-3533.webp"));
  assert.equal(r[0].to, "pic_0cc8.webp");
});

test("bad regex is reported, not thrown", () => {
  const r = applyRule({ find: "(", regex: true }, files("a.txt"));
  assert.match(r[0].problem, /正規表現/);
});

test("case-insensitive collisions and existing files are flagged", () => {
  const r = applyRule({ template: "same.{ext}" }, files("a.txt", "b.TXT"));
  assert.ok(r.every((x) => x.problem === null) === false);
  const r2 = applyRule({ template: "keep.{ext}" }, files("a.txt"), ["a.txt", "KEEP.txt"]);
  assert.equal(r2[0].problem, "同じ名前のファイルがもうある");
});

test("swapping names inside the batch is allowed", () => {
  const items = files("a.txt", "b.txt");
  const r = applyRule({ template: "{name}.{ext}", find: "^(a|b)$", replace: "", regex: true }, items);
  assert.ok(r.every((x) => x.problem !== null)); // empty names
  const swap = applyRule({ template: "{orig}" }, items, ["a.txt", "b.txt"]);
  assert.ok(swap.every((x) => x.problem === null));
});

test("invalid and reserved names are flagged", () => {
  for (const t of ["a?b.{ext}", "CON.{ext}", "x.", ""]) {
    assert.ok(applyRule({ template: t }, files("a.txt"))[0].problem, t);
  }
});

test("date, parent and extension case", () => {
  const r = applyRule({ template: "{parent}_{date}.{ext}", extMode: "lower" }, files("A.JPG"));
  assert.match(r[0].to, /^Downloads_2026122\d\.jpg$/);
});

test("{ext} has no dot, and .{ext} leaves no dot when there is no extension", () => {
  const r = applyRule({ template: "{name}.{ext}" }, [{ name: ".gitignore", kind: "file" }, { name: "a.tar.gz", kind: "file" }, { name: "dir", kind: "dir" }, { name: "noext", kind: "file" }]);
  assert.deepEqual(r.map((x) => x.to), [".gitignore", "a.tar.gz", "dir", "noext"]);
  const r2 = applyRule({ template: "{name}_{ext}" }, [{ name: "a.JPG", kind: "file" }]);
  assert.equal(r2[0].to, "a_JPG");
});

test("rules saved before get a dot in front of {ext} once", () => {
  assert.equal(migrateExt("{name}{ext}"), "{name}.{ext}");
  assert.equal(migrateExt("{name}.{ext}"), "{name}.{ext}");
  assert.equal(migrateExt("{ext}-{n}"), ".{ext}-{n}");
  assert.equal(migrateExt(migrateExt("{name}{ext}")), "{name}.{ext}");
});
