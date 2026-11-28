import assert from "node:assert/strict";
import test from "node:test";

import { buildFileTree, fileExt, isViewableResource, looksBinary, pickDefaultEntry } from "../public/file-viewer.js";

test("isViewableResource covers archives and plain text resources", () => {
  assert.equal(isViewableResource(".zip"), true);
  assert.equal(isViewableResource(".txt"), true);
  assert.equal(isViewableResource(".sql"), true);
  assert.equal(isViewableResource(".py"), true);
  assert.equal(isViewableResource(".pdf"), false);
  assert.equal(isViewableResource(".pptx"), false);
});

test("fileExt ignores dotfiles and folders", () => {
  assert.equal(fileExt("src/Main.JAVA"), ".java");
  assert.equal(fileExt("app/.eslintrc"), "");
  assert.equal(fileExt("my.folder/Makefile"), "");
});

test("looksBinary detects NUL bytes", () => {
  assert.equal(looksBinary(new TextEncoder().encode("hello\n")), false);
  assert.equal(looksBinary(new Uint8Array([77, 90, 0, 3])), true);
});

test("buildFileTree nests files under folders", () => {
  const tree = buildFileTree([{ name: "src/app/main.ts" }, { name: "src/index.ts" }, { name: "README.md" }]);
  assert.deepEqual(tree.files.map((file) => file.label), ["README.md"]);
  const src = tree.folders.get("src");
  assert.equal(src.path, "src");
  assert.deepEqual(src.files.map((file) => file.label), ["index.ts"]);
  assert.equal(src.folders.get("app").path, "src/app");
  assert.deepEqual(src.folders.get("app").files.map((file) => file.name), ["src/app/main.ts"]);
});

test("pickDefaultEntry prefers the remembered extension and skips vendored folders", () => {
  const entries = [
    { name: "main.cpp" },
    { name: "main.java" },
    { name: "main.py" },
    { name: "node_modules/lib/index.js" },
  ];
  assert.equal(pickDefaultEntry(entries, ".py").name, "main.py");
  assert.equal(pickDefaultEntry(entries, ".js").name, "main.cpp");
  assert.equal(pickDefaultEntry(entries, null).name, "main.cpp");
  assert.equal(pickDefaultEntry([{ name: "logo.png" }, { name: "app.js" }], null).name, "app.js");
  assert.equal(pickDefaultEntry([], null), null);
  assert.equal(
    pickDefaultEntry([{ name: "App/App.csproj" }, { name: "App/App.sln" }, { name: "App/Program.cs" }], null).name,
    "App/Program.cs"
  );
});
