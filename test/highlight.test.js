import assert from "node:assert/strict";
import test from "node:test";

import { highlightLines, languageForExt } from "../public/highlight.js";

const typesOf = (line) => line.filter((token) => token.type !== "plain").map((token) => [token.type, token.text]);

test("languageForExt maps common source extensions", () => {
  assert.equal(languageForExt(".py"), "python");
  assert.equal(languageForExt(".tsx"), "js");
  assert.equal(languageForExt(".csproj"), "markup");
  assert.equal(languageForExt(".txt"), null);
});

test("highlightLines keeps the original text on every line", () => {
  const source = "def f(x):\n    # note\n    return 'a' + 1\n";
  const lines = highlightLines(source, ".py");
  assert.equal(lines.map((line) => line.map((token) => token.text).join("")).join("\n"), source);
});

test("python keywords, functions, strings, comments, and numbers", () => {
  const [def, comment, ret] = highlightLines("def helper(i):\n    # base case\n    return len('x') + 10", ".py");
  assert.deepEqual(typesOf(def), [["keyword", "def"], ["function", "helper"]]);
  assert.deepEqual(typesOf(comment), [["comment", "# base case"]]);
  assert.deepEqual(typesOf(ret), [["keyword", "return"], ["keyword", "len"], ["string", "'x'"], ["number", "10"]]);
});

test("block comments and template strings span lines", () => {
  const lines = highlightLines("/* a\nb */ const s = `x\ny`;", ".js");
  assert.deepEqual(typesOf(lines[0]), [["comment", "/* a"]]);
  assert.deepEqual(typesOf(lines[1]), [["comment", "b */"], ["keyword", "const"], ["string", "`x"]]);
  assert.deepEqual(typesOf(lines[2]), [["string", "y`"]]);
});

test("C++ preprocessor lines and types", () => {
  const [include, decl] = highlightLines("#include <vector>\nvector<int> Foo = nullptr;", ".cpp");
  assert.deepEqual(typesOf(include), [["meta", "#include <vector>"]]);
  assert.deepEqual(typesOf(decl), [["keyword", "int"], ["type", "Foo"], ["literal", "nullptr"]]);
});

test("SQL keywords are case-insensitive", () => {
  const [line] = highlightLines("SELECT name FROM users WHERE id = 1 -- first", ".sql");
  assert.deepEqual(typesOf(line), [
    ["keyword", "SELECT"],
    ["keyword", "FROM"],
    ["keyword", "WHERE"],
    ["number", "1"],
    ["comment", "-- first"],
  ]);
});

test("JSON keys are properties and XML tags are keywords", () => {
  assert.deepEqual(typesOf(highlightLines('{"a": "b", "n": 2}', ".json")[0]), [
    ["property", '"a"'],
    ["string", '"b"'],
    ["property", '"n"'],
    ["number", "2"],
  ]);
  assert.deepEqual(typesOf(highlightLines('<Project Sdk="x">', ".csproj")[0]), [
    ["keyword", "<Project"],
    ["property", "Sdk"],
    ["string", '"x"'],
    ["keyword", ">"],
  ]);
});

test("plain text and unknown extensions are left unhighlighted", () => {
  assert.deepEqual(highlightLines("if x", ".txt"), [[{ type: "plain", text: "if x" }]]);
});
