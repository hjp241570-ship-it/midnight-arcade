import test from "node:test";
import assert from "node:assert/strict";
import { isProjectTestFile, newTestBaseline, validateNewTestRepair } from "./project-test-repair.mjs";

const header = "import test from 'node:test'; import assert from 'node:assert/strict';\n";
const original = header + "import { sum } from '../src/sum.js';\n" +
  "test('numeric strings', () => assert.equal(sum('2', '3'), 5));\n";
const fixedImport = original.replace("../src/sum.js", "../src/sum.mjs");
const context = { name: "tests/strings.test.mjs", existingPaths: ["src/sum.mjs", "tests/strings.test.mjs"],
  businessPaths: ["src/sum.mjs"] };
const check = (before, after, extra = {}) => validateNewTestRepair({ ...context, before, after, ...extra });

test("test path discovery excludes helpers in test directories from business repair", () => {
  for (const name of ["tests/helper.mjs", "__tests__/sum.js", "test_example.py", "src/sum.spec.mjs"]) assert.equal(isProjectTestFile(name), true);
  for (const name of ["src/sum.mjs", "package.json"]) assert.equal(isProjectTestFile(name), false);
});

test("a missing local module path can be corrected without altering the imported API or assertion", () => {
  assert.deepEqual(check(original, fixedImport), { changes: 1, cases: 1, assertions: 1 });
  assert.deepEqual(check(fixedImport, fixedImport), { changes: 0, cases: 1, assertions: 1 });
  assert.throws(() => check(original, fixedImport, { existingPaths: ["src/sum.js", "src/sum.mjs"] }), /不能替换已有模块/);
  assert.throws(() => check(original, fixedImport, { businessPaths: ["src/sum.mjs", "mocks/sum.mjs"] }), /唯一/);
  assert.throws(() => check(original, fixedImport.replace("src/sum.mjs", "src/other.mjs"),
    { businessPaths: ["src/other.mjs"] }), /同名/);
  assert.throws(() => check(original, fixedImport.replace("node:assert/strict", "../src/sum.mjs")), /断言库/);
});

test("CommonJS missing-module repairs preserve all assertions and imported names", () => {
  const before = "const test = require('node:test'); const assert = require('node:assert/strict');\n" +
    "const { sum } = require('../src/sum.js'); test('sum', () => assert.equal(sum(2, 3), 5));";
  assert.equal(check(before, before.replace("sum.js", "sum.mjs"), { name: "tests/math.test.cjs" }).changes, 1);
});

test("only doubled escaping in source-scanning regular expressions can change", () => {
  const before = header + String.raw`
test('imports', () => {
  const source = "import { sum } from './sum.mjs';";
  const imports = [...source.matchAll(/\\bimport\\s+[^;]+/g)];
  assert.equal(imports.length, 1);
});`;
  const after = before.replaceAll(String.raw`\\b`, String.raw`\b`).replaceAll(String.raw`\\s`, String.raw`\s`);
  assert.equal(check(before, after).changes, 1);
  assert.throws(() => check(before, after.replace("/g)", "/gi)")), /正则/);
  assert.throws(() => check(before, after.replace(String.raw`/\bimport\s+[^;]+/g`, "/.*/g")), /正则/);
  assert.throws(() => check(before, after.replace("imports.length, 1", "imports.length >= 0, true")), /断言|控制流程/);
});

test("regex assertions themselves cannot change even when the edit resembles an escaping correction", () => {
  const before = header + String.raw`test('literal slash', () => assert.match('x', /\\s/));`;
  assert.throws(() => check(before, before.replace(String.raw`\\s`, String.raw`\s`)), /断言|正则/);
  const nested = header + String.raw`test('nested', () => assert.equal('x'.match(/\\s/), null));`;
  assert.throws(() => check(nested, nested.replace(String.raw`\\s`, String.raw`\s`)), /断言|正则/);
  const alias = header + String.raw`const check = assert; test('alias', () => check.equal('x'.match(/\\s/), null));`;
  assert.throws(() => check(alias, alias.replace(String.raw`\\s`, String.raw`\s`)), /断言|正则/);
});

test("weakening, deleting, skipping, mocking, catching or altering test fixtures is rejected", () => {
  for (const mutate of [
    (s) => s.replace(", 5)", ", 4)"),
    (s) => s.replace("assert.equal", "assert.ok"),
    (s) => s.replace("'2', '3'", "2, 3"),
    (s) => s.replace("test('numeric", "test.skip('numeric"),
    (s) => s.replace("test('numeric", "test.only('numeric"),
    (s) => s.replace("() => assert.equal(sum('2', '3'), 5)", "() => {}"),
    (s) => s.replace("() => assert.equal(sum('2', '3'), 5)", "() => { return; assert.equal(sum('2', '3'), 5); }"),
    (s) => s.replace("() => assert.equal(sum('2', '3'), 5)", "() => { try { assert.equal(sum('2', '3'), 5); } catch {} }"),
    (s) => s.replace("() => assert.equal", "{ skip: true }, () => assert.equal"),
    (s) => s + "\nprocess.exit(0);",
    (s) => s + "\nassert.equal = () => {};",
    (s) => s.replace("import { sum }", "import { fakeSum as sum }"),
    (s) => s.replace("'node:assert/strict'", "'node:assert'"),
  ]) {
    assert.throws(() => check(original, mutate(fixedImport)), (error) => {
      assert.equal(error.modelFailureCode, "project_test_repair_rejected");
      return true;
    });
  }
});

test("the frozen AST includes tagged template raw values and cannot lose tests through comments", () => {
  const before = original + String.raw`const fixture = String.raw` + "`\\8`" + ";";
  assert.throws(() => check(before, before.replace("\\8", "\\9")), /断言|控制流程/);
  assert.throws(() => check(original, fixedImport.replace("test('numeric", "// test('numeric")), /结构|控制流程/);
  assert.throws(() => check(original, fixedImport + "// extra source-scanning fixture\n"), /注释|格式/);
});

test("the first complete new-test baseline must not already skip or narrow the suite", () => {
  assert.equal(newTestBaseline(context.name, original), true);
  assert.equal(newTestBaseline("tests/helper.mjs", "export const value = 1;"), false);
  assert.equal(newTestBaseline("tests/check.py", "assert True"), false);
  assert.equal(newTestBaseline(context.name, "import { before } from 'node:test'; import assert from 'node:assert/strict'; before(() => assert.ok(true));"), false);
  assert.throws(() => newTestBaseline(context.name, original.replace("test('", "test.skip('")), /skip/);
  assert.throws(() => newTestBaseline(context.name, original.replace("() =>", "{ skip: true }, () =>")), /跳过/);
  assert.throws(() => check(original, "invalid ???"), /语法树/);
});
