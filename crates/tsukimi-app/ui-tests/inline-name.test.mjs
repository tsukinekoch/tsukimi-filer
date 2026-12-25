import test from "node:test";
import assert from "node:assert/strict";
import { nameProblem, freshName } from "../ui/inline-name.js";

test("names Windows cannot hold are refused, with the reason", () => {
  assert.match(nameProblem("a:b", []), /「:」/);
  assert.match(nameProblem("memo.", []), /最後/);
  assert.match(nameProblem("CON.txt", []), /Windows/);
  assert.equal(nameProblem("", []), "名前が空");
  assert.equal(nameProblem("a:b", [], null, false), null);
});

test("a name already in the folder is refused, but a change of case is not", () => {
  assert.equal(nameProblem("Memo.txt", ["memo.txt"]), "同じ名前がもうある");
  assert.equal(nameProblem("Memo.txt", [], "memo.txt"), null);
  assert.equal(nameProblem("Memo.txt", ["memo.txt"], null, false), null);
});

test("new items get the next free number, before the extension", () => {
  assert.equal(freshName("新しいフォルダ", []), "新しいフォルダ");
  assert.equal(freshName("新しいフォルダ", ["新しいフォルダ", "新しいフォルダ (2)"]), "新しいフォルダ (3)");
  assert.equal(freshName("a.txt", ["A.TXT"]), "a (2).txt");
});
