import test from "node:test";
import assert from "node:assert/strict";
import { freeName, rootOf, isInside } from "../ui/names.js";

test("keep both: the next free number", () => {
  const taken = new Set(["a.txt", "a (2).txt"]);
  assert.equal(freeName("a.txt", taken), "a (3).txt");
  assert.equal(freeName("a.txt", taken), "a (4).txt", "the name just given is taken too");
  assert.equal(freeName("Folder", new Set(["folder"])), "Folder (2)", "names compare without case, like Windows");
});

test("copy into the same folder: Explorer style", () => {
  const taken = new Map([["図面.dwg", true]]);
  assert.equal(freeName("図面.dwg", taken, " - コピー"), "図面 - コピー.dwg");
  assert.equal(freeName("図面.dwg", taken, " - コピー"), "図面 - コピー (2).dwg");
  assert.equal(freeName(".gitignore", new Set(), " - コピー"), ".gitignore - コピー", "a leading dot is not an extension");
});

test("drive of a path", () => {
  assert.equal(rootOf("c:\\a\\b"), "C:");
  assert.equal(rootOf("\\\\Server\\Share\\x"), "\\\\server\\share");
  assert.equal(rootOf("/home/a"), "/");
});

test("a folder cannot be put inside itself", () => {
  assert.equal(isInside("C:\\a\\b", "C:\\a"), true);
  assert.equal(isInside("C:\\a", "C:\\a"), true);
  assert.equal(isInside("C:\\ab", "C:\\a"), false, "a sibling with a longer name is not inside");
  assert.equal(isInside("c:\\A\\b", "C:\\a"), true);
});
