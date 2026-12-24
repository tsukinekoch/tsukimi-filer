import test from "node:test";
import assert from "node:assert/strict";
import { typeName, groupOf, previewKind } from "../ui/types.js";

const f = (name, extra = {}) => ({ kind: "file", name, ...extra });

test("type names come from the extension", () => {
  assert.equal(typeName(f("a.JPG")), "JPEG 画像");
  assert.equal(typeName(f("a.xyz")), "XYZ ファイル");
  assert.equal(typeName(f("Makefile")), "ファイル");
  assert.equal(typeName({ kind: "dir", name: "x.jpg" }), "フォルダ");
});

test("preview kinds", () => {
  assert.equal(previewKind(f("v.mp4")), "video");
  assert.equal(previewKind(f("d.pdf")), "pdf");
  assert.equal(previewKind(f("main.rs")), "text");
  assert.equal(previewKind(f("app.exe")), "other");
});

test("date groups put today first and old years last", () => {
  const now = Date.now();
  const [rt, lt] = groupOf("modified", f("a", { modified_unix_ms: now }));
  const [ro, lo] = groupOf("modified", f("b", { modified_unix_ms: Date.UTC(2001, 5, 1) }));
  assert.equal(lt, "今日");
  assert.equal(lo, "2001 年");
  assert.ok(rt < ro);
});

test("size groups", () => {
  const size = (e) => e.size;
  assert.equal(groupOf("size", f("a", { size: 0 }), size)[1], "空");
  assert.equal(groupOf("size", f("a", { size: 5 << 20 }), size)[1], "中（100 MB 未満）");
  assert.equal(groupOf("size", { kind: "dir", name: "d" }, size)[1], "フォルダ");
});
