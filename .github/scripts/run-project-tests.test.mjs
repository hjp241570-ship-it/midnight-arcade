import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runProjectTests } from "./run-project-tests.mjs";

function repository(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tracked-project-tests-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "pipe" });
  return {
    dir,
    write(name, source) {
      const file = path.join(dir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, source);
    },
    stage() { execFileSync("git", ["add", "--all", "--force"], { cwd: dir, stdio: "pipe" }); },
  };
}

const pass = "const test = require('node:test');\ntest('tracked behavior', () => {});\n";

test("new staged backend and conventional tests run while untracked and generated files stay excluded", (t) => {
  const f = repository(t);
  f.write("backend/with space.test.cjs", pass);
  f.write("backend/test-feature.cjs", pass);
  f.write("tests/feature.cjs", pass);
  f.write("backend/__tests__/behavior.cjs", pass);
  f.write("backend/calculation.spec.cjs", pass);
  f.write("backend/test_edge.cjs", pass);
  f.write("-feature.test.cjs", pass);
  f.write("node_modules/dependency/failure.test.cjs", "throw new Error('must be excluded');\n");
  f.write("dist/failure.test.cjs", "throw new Error('must be excluded');\n");
  f.stage();
  f.write("untracked.test.cjs", "throw new Error('must be untracked');\n");
  const result = runProjectTests(f.dir);
  assert.deepEqual(result.testFiles, ["-feature.test.cjs", "backend/__tests__/behavior.cjs", "backend/calculation.spec.cjs",
    "backend/test-feature.cjs", "backend/test_edge.cjs", "backend/with space.test.cjs", "tests/feature.cjs"]);
  assert.deepEqual(result.installedPackages, []);
  assert.match(result.output, /# pass 7/);
});

test("failing specs, __tests__ files and underscored test names cannot be omitted from verification", (t) => {
  for (const name of ["src/feature.spec.mjs", "src/__tests__/feature.mjs", "src/test_feature.mjs"]) {
    const f = repository(t);
    f.write(name, "import test from 'node:test'; import assert from 'node:assert/strict'; test('required new test', () => assert.equal(1, 2));\n");
    f.stage();
    assert.throws(() => runProjectTests(f.dir), (error) => {
      assert.match(error.message, /required new test/);
      assert.match(error.message, /# fail 1/);
      return true;
    });
  }
});

test("a failing newly added backend test blocks the project check", (t) => {
  const f = repository(t);
  f.write("backend/new-feature.test.mjs", "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('new backend assertion', () => assert.equal(1, 2));\n");
  f.stage();
  assert.throws(() => runProjectTests(f.dir), (error) => {
    assert.match(error.message, /Tracked Node project tests failed/);
    assert.match(error.message, /new backend assertion/);
    assert.match(error.message, /# fail 1/);
    return true;
  });
});

test("dependencies need a tracked lockfile instead of an implicit install", (t) => {
  const f = repository(t);
  f.write("backend/package.json", '{"name":"fixture-backend","dependencies":{"fixture-module":"1.0.0"}}\n');
  f.stage();
  f.write("backend/package-lock.json", "{}\n");
  assert.throws(() => runProjectTests(f.dir), /backend\/package\.json require a tracked backend\/package-lock\.json/);
  assert.equal(fs.existsSync(path.join(f.dir, "backend/node_modules")), false);
});

test("locked local dependencies install with lifecycle scripts disabled and are available to new tests", (t) => {
  const f = repository(t);
  f.write("dependency/package.json", '{"name":"local-fixture","version":"1.0.0","main":"index.cjs"}\n');
  f.write("dependency/index.cjs", "module.exports = 42;\n");
  f.write("backend/package.json", JSON.stringify({
    name: "fixture-backend", version: "1.0.0", dependencies: { "local-fixture": "file:../dependency" },
    scripts: { preinstall: "node install-hook.cjs" },
  }));
  f.write("backend/install-hook.cjs", "require('node:fs').writeFileSync('lifecycle-ran', 'unexpected');\n");
  f.write("backend/package-lock.json", JSON.stringify({
    name: "fixture-backend", version: "1.0.0", lockfileVersion: 3, requires: true,
    packages: {
      "": { name: "fixture-backend", version: "1.0.0", dependencies: { "local-fixture": "file:../dependency" } },
      "../dependency": { name: "local-fixture", version: "1.0.0" },
      "node_modules/local-fixture": { resolved: "../dependency", link: true },
    },
  }));
  f.write("backend/service.test.cjs", "const test = require('node:test');\nconst assert = require('node:assert/strict');\ntest('locked dependency is installed', () => assert.equal(require('local-fixture'), 42));\n");
  f.stage();
  const result = runProjectTests(f.dir);
  assert.deepEqual(result.installedPackages, ["backend/package.json"]);
  assert.match(result.output, /# pass 1/);
  assert.equal(fs.existsSync(path.join(f.dir, "backend/lifecycle-ran")), false);
});

test("repositories without tracked tests do not run arbitrary untracked files", (t) => {
  const f = repository(t);
  f.write("package.json", '{"name":"fixture-without-dependencies"}\n');
  f.stage();
  f.write("unexpected.test.cjs", "throw new Error('must not run');\n");
  const result = runProjectTests(f.dir);
  assert.deepEqual(result.testFiles, []);
  assert.match(result.output, /No tracked Node project tests/);
});
