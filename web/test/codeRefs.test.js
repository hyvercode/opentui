// Code-inspect prompt context: only the picked lines + a small window.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { formatCodeRefs, codeSymbolForLine } = require("../out/codeRefs");

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("code refs render a compact snippet with the nearest class and method", () => {
  const root = tmp("opentui-coderef-");
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "card.ts"), [
    "export class Card {",
    "  render() {",
    "    const label = 'x';",
    "    return label;",
    "  }",
    "}",
    "",
    ...Array.from({ length: 20 }, (_, i) => `const filler${i} = ${i};`),
    "const unrelated = 1;",
  ].join("\n"));

  const text = formatCodeRefs([{ path: "src/card.ts", kind: "code", line: 4, endLine: 4 }], root);
  assert.match(text, /src\/card\.ts:4/);
  assert.match(text, /class `Card` › function `render`/);
  assert.match(text, /^>4: /m, "picked line is marked");
  assert.match(text, / 2:   render\(\) \{/m);
  assert.match(text, / 6: \}/m);
  assert.doesNotMatch(text, /unrelated/, "context window stays small");
});

test("code refs support a range and degrade safely for missing/traversal paths", () => {
  const root = tmp("opentui-coderef-");
  fs.writeFileSync(path.join(root, "app.css"), ".card {\n  color: red;\n}\n");
  const text = formatCodeRefs([{ path: "app.css", kind: "code", line: 2, endLine: 3 }], root);
  assert.match(text, /app\.css:2/);
  assert.match(text, /lines 2–3/);
  assert.match(text, /selector `\.card`/);

  assert.match(formatCodeRefs([{ path: "missing.ts", kind: "code", line: 1 }], root), /could not read/);
  assert.match(formatCodeRefs([{ path: "../secret.ts", kind: "code", line: 1 }], root), /could not read/);
  assert.equal(formatCodeRefs([{ path: "app.css", kind: "file" }], root), "");
  assert.equal(formatCodeRefs([], root), "");
});

test("codeSymbolForLine handles methods and selectors", () => {
  assert.equal(codeSymbolForLine(["class A {", "  run() {", "  }", "}"], 3), "class `A` › function `run`");
  assert.equal(codeSymbolForLine([".btn {", "  color: red;", "}"], 2), "selector `.btn`");
});
