import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { parse } from "./vendor/acorn-8.15.0.mjs";
import { resumeReviewedCandidate } from "./project-live-resume.mjs";
import { projectFixture } from "./project-test-fixture.mjs";

const workspace = fileURLToPath(new URL("../../", import.meta.url));
const fixtures = fileURLToPath(new URL("../fixtures/real-task-repairs/", import.meta.url));
function assertions(source) {
  const found = [];
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.type === "CallExpression" && node.callee?.object?.name === "assert") {
      found.push(JSON.parse(JSON.stringify(node, (key, value) => ["start", "end", "raw"].includes(key) ? undefined : value)));
    }
    for (const item of Object.values(node)) if (Array.isArray(item)) item.forEach(visit); else if (item && typeof item === "object") visit(item);
  };
  visit(parse(source, { ecmaVersion: "latest", sourceType: "module" }));
  return found;
}
for (const scenario of ["memory", "harvest"]) test("resume exact " + scenario + " artifact without generation, preserving assertion strength", (t) => {
  const fixture = projectFixture(t), dir = fixture.root;
  fixture.write(fixture.baseline, "tests/helpers/dom-events.mjs", fs.readFileSync(path.join(workspace, "tests/helpers/dom-events.mjs"), "utf8"));
  fixture.git(fixture.baseline, "add", "-A");
  fixture.git(fixture.baseline, "-c", "user.name=Replay Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "shared DOM fixture baseline");
  const saved = JSON.parse(fs.readFileSync(path.join(fixtures, scenario + "-checkpoint.json")));
  fs.writeFileSync(path.join(dir, "checkpoint.json"), JSON.stringify(saved));
  t.mock.method(globalThis, "fetch", () => { throw new Error("Model/network calls forbidden during reviewed replay"); });
  const result = resumeReviewedCandidate({ workspace: fixture.baseline, artifactDir: dir, outputDir: path.join(dir, "out"), scenario });
  const name = "tests/reliability-" + scenario + ".test.mjs";
  const before = Object.assign({}, ...saved.results.map((r) => r.files))[name];
  const after = fs.readFileSync(path.join(result.candidate, name), "utf8");
  const oldAssertions = assertions(before), newAssertions = assertions(after);
  assert.equal(oldAssertions.length, newAssertions.length);
  if (scenario === "memory") assert.deepEqual(newAssertions, oldAssertions);
  else {
    const differences = oldAssertions.flatMap((old, i) => JSON.stringify(old) !== JSON.stringify(newAssertions[i]) ? [i] : []);
    assert.equal(differences.length, 2, "only the two mathematically incorrect exact oracles change");
    const old = oldAssertions[differences[0]], corrected = newAssertions[differences[0]];
    assert.equal(old.callee.property.name, "deepEqual"); assert.equal(corrected.callee.property.name, "deepEqual");
    const values = Object.fromEntries(corrected.arguments[1].properties.map((p) => [p.key.name, p.value.value]));
    assert.deepEqual(values, { status: "complete", round: 6, stamina: 3, score: 22, lastAction: "harvest" });
    assert.equal(newAssertions[differences[1]].callee.property.name, "equal");
    assert.equal(newAssertions[differences[1]].arguments[1].value, "5 / 5");
    const expected = structuredClone(oldAssertions);
    for (const prop of expected[differences[0]].arguments[1].properties) {
      if (prop.key.name === "stamina") prop.value.value = 3;
      if (prop.key.name === "score") prop.value.value = 22;
    }
    expected[differences[1]].arguments[1].value = "5 / 5";
    assert.deepEqual(newAssertions, expected, "all other assertion AST nodes remain identical");
  }
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, ["--test", name], { cwd: result.candidate, env: childEnv, encoding: "utf8", timeout: 30000 });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const expectedCases = (before.match(/^test\(/gm) ?? []).length;
  assert.ok(expectedCases > 0);
  assert.match(run.stdout, new RegExp("# tests " + expectedCases + "(?:\\r?\\n|$)"));
  assert.match(run.stdout, /# skipped 0/);
  const audit = JSON.parse(fs.readFileSync(path.join(dir, "out/repair-audit.json")));
  assert.equal(audit.regenerated_stages, 0); assert.equal(audit.model_calls_before, audit.model_calls_after);
  const resumed = JSON.parse(fs.readFileSync(path.join(dir, "out/checkpoint.json")));
  assert.deepEqual(resumed.results, saved.results); assert.deepEqual(resumed.budget, saved.budget);
});

test("unknown fixture bytes are rejected before applying any reviewed correction", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reviewed-mismatch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const saved = JSON.parse(fs.readFileSync(path.join(fixtures, "memory-checkpoint.json")));
  const file = "tests/reliability-memory.test.mjs";
  saved.results.at(-2).files[file] += "\n// altered\n";
  fs.writeFileSync(path.join(dir, "checkpoint.json"), JSON.stringify(saved));
  assert.throws(() => resumeReviewedCandidate({ workspace, artifactDir: dir, outputDir: path.join(dir, "out"), scenario: "memory" }), /hash does not match/);
  assert.equal(fs.existsSync(path.join(dir, "out/candidate")), false);
});
