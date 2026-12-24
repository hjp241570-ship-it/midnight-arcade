import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { evolveProject, isProjectRepairTarget } from "./evolve-project.mjs";
import { snapshotProject } from "./project-policy.mjs";
import { createCandidatePatch } from "./project-test-client.mjs";
import { validateProject } from "./project-validation.mjs";
import { projectFixture } from "./project-test-fixture.mjs";

const newTest = "import test from 'node:test'; import assert from 'node:assert/strict';\n" +
  "import { sum } from '../src/sum.mjs'; test('numeric strings', () => assert.equal(sum('2', '3'), 5));\n";
const generated = { summary: "Support strings", steps: [{ summary: "Implement", instruction: "Accept numeric strings",
  files: ["src/sum.mjs", "tests/strings.test.mjs"] }] };
const broken = { summary: "Added support", files: { "src/sum.mjs": "export const sum = (a, b) => Number(a) - Number(b);\n",
  "tests/strings.test.mjs": newTest } };
const repairPlan = { summary: "Fix addition", steps: [{ summary: "Correct sum", instruction: "Fix the assertion failures by adding inputs",
  files: ["src/sum.mjs"], read_files: ["tests/strings.test.mjs"] }] };
const fixed = { summary: "Correct addition", files: { "src/sum.mjs": "export const sum = (a, b) => Number(a) + Number(b);\n" } };

function engine(t, replies) {
  const f = projectFixture(t), requests = [];
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    requests.push(JSON.parse(init.body));
    assert.ok(replies.length, "Unexpected paid request");
    const next = replies.shift(); if (next instanceof Error) throw next;
    if (next?.steps && next.diagnosis === undefined) next.diagnosis = {
      kind: next.steps.every((s) => s.files?.every((n) => /tests?\//.test(n))) ? "test_harness" : "implementation",
      evidence: "The isolated assertion identifies an incorrect sum or import", expected_behavior: "sum returns numeric addition",
      observed_behavior: "sum subtracts or cannot import", previous_fix_analysis: "The previous fix did not correct this source boundary"
    };
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(next) } }],
      usage: { prompt_tokens: 20, completion_tokens: 30 } });
  });
  let validations = 0;
  const controller = async ({ projectDir, repairCount, repair }) => {
    for (;;) {
      const patchPath = path.join(f.root, "candidate.patch");
      createCandidatePatch(f.baseline, projectDir, patchPath);
      const report = validateProject({ cwd: f.clone(), patchPath, reportPath: path.join(f.root, "report.json") });
      validations++;
      if (report.passed) return;
      assert.equal(report.repairable, true);
      if (repairCount() >= 2) throw new Error("repair limit");
      await repair(report);
    }
  };
  const options = { projectDir: f.candidate, prompt: "Support numeric strings", modelId: "deepseek", env: { DEEPSEEK_API_KEY: "fixture-key" },
    checkpointPath: path.join(f.root, "checkpoint.json"), baseCommit: "fixture", runId: "123", testController: controller };
  return { ...f, requests, options, run: (runAttempt = 1) => evolveProject({ ...options, runAttempt }), validations: () => validations };
}

test("real failing tests feed the model, corrected business code passes, and tests remain unchanged", async (t) => {
  const f = engine(t, [generated, broken, repairPlan, fixed]);
  await f.run();
  assert.equal(f.requests.length, 4);
  assert.equal(f.validations(), 2);
  assert.equal(fs.readFileSync(path.join(f.candidate, "tests/strings.test.mjs"), "utf8"), newTest);
  assert.equal(fs.readFileSync(path.join(f.candidate, "src/sum.mjs"), "utf8"), fixed.files["src/sum.mjs"]);
  const input = JSON.parse(f.requests.at(-1).messages.at(-1).content);
  assert.match(input.test_failure, /AssertionError|numeric sum|numeric strings/);
  const saved = JSON.parse(fs.readFileSync(f.options.checkpointPath, "utf8"));
  assert.equal(saved.repairRounds, 1); assert.equal(saved.repairResults.length, 1);
});

test("diagnosis correction receives the previous output and missing field names before repairing", async (t) => {
  const invalid = { ...repairPlan, diagnosis: { kind: "implementation", evidence: "isolated failure" } };
  const f = engine(t, [generated, broken, invalid, repairPlan, fixed]);
  await f.run();
  const correction = JSON.parse(f.requests[3].messages.at(-1).content);
  assert.match(correction.plan_feedback, /diagnosis.expected_behavior/);
  assert.deepEqual(correction.previous_invalid_output.diagnosis, invalid.diagnosis);
  assert.match(correction.diagnostics, /numeric sum/);
  assert.equal(f.validations(), 2);
});

test("production audit runs before generation and persists an immutable approval for recovery", async (t) => {
  const audited = { ...generated, contract: "Use numeric addition", bindings: [], requirements: [{ id: "numeric", quote: "Support numeric strings", semantics: "Convert then add", traces: ["2 and 3 => 5"] }] };
  const f = engine(t, [audited, { verdict: "pass", findings: [] }, { summary: "Done", files: fixed.files }]);
  // This case only generates the existing source; locked baseline tests provide acceptance.
  audited.steps = [{ summary: "Implement", instruction: "Convert then add", files: ["src/sum.mjs"] }];
  f.options.env.PROJECT_REQUIREMENTS_AUDIT = "true";
  await f.run();
  const saved = JSON.parse(fs.readFileSync(f.options.checkpointPath, "utf8"));
  assert.equal(saved.requirementsAudit.status, "approved"); assert.equal(saved.identity.requirementsAuditVersion, 1);
  assert.equal(f.requests.length, 3);
  const generation = JSON.parse(f.requests[2].messages.at(-1).content);
  assert.deepEqual(generation.requirements, audited.requirements);
});

test("audit recovery retains the rejected plan and paid ledger and resumes revision before code generation", async (t) => {
  const audited = { summary: "Numeric sum", contract: "Convert then add", bindings: [], requirements: [{ id: "numeric", quote: "Support numeric strings", semantics: "Convert then add", traces: ["2,3 => 5"] }], steps: [{ summary: "Implement", instruction: "Add numbers", files: ["src/sum.mjs"] }] };
  const replies = [audited, { verdict: "revise", findings: ["Explicitly preserve numeric inputs too"] }, new Error("revision-network")];
  const f = engine(t, replies); f.options.env.PROJECT_REQUIREMENTS_AUDIT = "true";
  await assert.rejects(f.run(), /revision-network/);
  const pending = JSON.parse(fs.readFileSync(f.options.checkpointPath));
  assert.equal(pending.plan, null); assert.equal(pending.requirementsAudit.revision_pending, true);
  assert.equal(pending.budget.usage.length, 3);
  replies.push({ ...audited, contract: "Convert strings; add numeric inputs too" }, { verdict: "pass", findings: [] }, { summary: "Done", files: fixed.files });
  await f.run(2);
  const done = JSON.parse(fs.readFileSync(f.options.checkpointPath));
  assert.equal(done.results.length, 1); assert.equal(done.budget.usage.length, 6);
  assert.equal(done.requirementsAudit.reviews.length, 2);
});

test("a failed repair resumes its saved plan without repeating generation, planning or spending", async (t) => {
  const replies = [generated, broken, repairPlan, new TypeError("fixture-network-failure")];
  const f = engine(t, replies);
  await assert.rejects(f.run(), /fixture-network-failure/);
  const saved = JSON.parse(fs.readFileSync(f.options.checkpointPath, "utf8"));
  assert.equal(saved.repairRounds, 1);
  assert.ok(saved.repairPending.plan);
  assert.equal(saved.budget.usage.length, 4);
  fs.rmSync(f.candidate, { recursive: true, force: true });
  snapshotProject(f.baseline, f.candidate);
  replies.push(fixed);
  await f.run(2);
  assert.equal(f.requests.length, 5);
  const completed = JSON.parse(fs.readFileSync(f.options.checkpointPath, "utf8"));
  assert.equal(completed.budget.usage.length, 5);
  assert.equal(completed.repairResults.length, 1);
});

test("automatic repair cannot edit tests or other control files to manufacture a pass", async (t) => {
  const evil = { summary: "skip test", steps: [{ summary: "skip", instruction: "weaken test",
    files: ["tests/strings.test.mjs"] }] };
  const weak = { summary: "weaken", files: { "tests/strings.test.mjs": newTest.replace(", 5)", ", -1)") } };
  const f = engine(t, [generated, broken, evil, weak]);
  await assert.rejects(f.run(), /新生成测试修复被拒绝/);
  assert.equal(f.requests.length, 4);
  assert.equal(fs.readFileSync(path.join(f.candidate, "tests/strings.test.mjs"), "utf8"), newTest);
});

test("a newly generated test with a broken import is repaired, retested and preserves old tests", async (t) => {
  const initial = { summary: "Add strings", files: { ...fixed.files,
    "tests/strings.test.mjs": newTest.replace("sum.mjs", "sum.js") } };
  const plan = { summary: "Fix test import", steps: [{ summary: "Correct module extension", instruction: "Fix the missing module path only",
    files: ["tests/strings.test.mjs"], read_files: ["src/sum.mjs"] }] };
  const f = engine(t, [generated, initial, plan, { summary: "Correct import", files: { "tests/strings.test.mjs": newTest } }]);
  const original = fs.readFileSync(path.join(f.baseline, "tests/sum.test.mjs"), "utf8");
  await f.run();
  assert.equal(f.validations(), 2);
  assert.equal(fs.readFileSync(path.join(f.candidate, "tests/strings.test.mjs"), "utf8"), newTest);
  assert.equal(fs.readFileSync(path.join(f.candidate, "tests/sum.test.mjs"), "utf8"), original);
  const input = JSON.parse(f.requests.at(-1).messages.at(-1).content);
  assert.deepEqual(input.new_test_targets, ["tests/strings.test.mjs"]);
  assert.match(input.test_repair_policy, /预期值/);
  // Replaying a completed checkpoint must revalidate test changes against the
  // original generated contract, rather than trusting the saved repair blindly.
  fs.rmSync(f.candidate, { recursive: true, force: true });
  snapshotProject(f.baseline, f.candidate);
  await f.run(2);
  assert.equal(f.requests.length, 4, "valid saved repairs do not need more paid calls");
  const checkpoint = JSON.parse(fs.readFileSync(f.options.checkpointPath, "utf8"));
  checkpoint.repairResults[0].files["tests/strings.test.mjs"] = newTest.replace(", 5)", ", 0)");
  fs.writeFileSync(f.options.checkpointPath, JSON.stringify(checkpoint));
  fs.rmSync(f.candidate, { recursive: true, force: true });
  snapshotProject(f.baseline, f.candidate);
  await assert.rejects(f.run(3), /新生成测试修复被拒绝/);
  assert.equal(f.requests.length, 4);
});

test("existing tests cannot be generation targets or functional repair targets", async (t) => {
  const plan = { summary: "Edit old test", steps: [{ summary: "Edit old test", instruction: "change assertion",
    files: ["tests/sum.test.mjs"] }] };
  const f = engine(t, [plan]);
  await assert.rejects(f.run(), /已有测试已锁定/);
  assert.equal(f.requests.length, 1);
});

test("a functional repair plan cannot target a test that existed before generation", async (t) => {
  const plan = { summary: "Change old test", steps: [{ summary: "Change old assertion", instruction: "make old test pass",
    files: ["tests/sum.test.mjs"] }] };
  const f = engine(t, [generated, broken, plan]);
  const old = fs.readFileSync(path.join(f.candidate, "tests/sum.test.mjs"), "utf8");
  await assert.rejects(f.run(), /existing or unsupported tests/);
  assert.equal(f.requests.length, 3);
  assert.equal(fs.readFileSync(path.join(f.candidate, "tests/sum.test.mjs"), "utf8"), old);
});

test("a test-only task can fix a new import into an unchanged existing business module", async (t) => {
  const expected = newTest.replace("'2', '3'", "2, 3");
  const plan = { summary: "Add numeric test", steps: [{ summary: "New test", instruction: "Test existing sum",
    files: ["tests/strings.test.mjs"] }] };
  const repair = { summary: "Correct import", steps: [{ summary: "Correct path", instruction: "Use actual sum module",
    files: ["tests/strings.test.mjs"] }] };
  const f = engine(t, [plan, { summary: "New test", files: { "tests/strings.test.mjs": expected.replace("sum.mjs", "sum.js") } },
    repair, { summary: "Correct import", files: { "tests/strings.test.mjs": expected } }]);
  const original = fs.readFileSync(path.join(f.baseline, "src/sum.mjs"), "utf8");
  await f.run();
  assert.equal(f.validations(), 2);
  assert.equal(fs.readFileSync(path.join(f.candidate, "src/sum.mjs"), "utf8"), original);
});

test("a generated source-scanning regex is corrected without changing its assertions", async (t) => {
  const before = "import test from 'node:test'; import assert from 'node:assert/strict';\n" +
    "import { readFileSync } from 'node:fs';\n" + String.raw`
test('exported sum exists', () => {
  const source = readFileSync(new URL('../src/sum.mjs', import.meta.url), 'utf8');
  const matches = [...source.matchAll(/\\bexport\\s+const\\s+sum\\b/g)];
  assert.equal(matches.length, 1);
});`;
  const slash = String.fromCharCode(92);
  const after = before.replaceAll(slash + slash, slash);
  const initial = { summary: "Add export test", files: { ...fixed.files, "tests/strings.test.mjs": before } };
  const plan = { summary: "Fix test regex", steps: [{ summary: "Correct escaping", instruction: "Fix doubled escaping only",
    files: ["tests/strings.test.mjs"] }] };
  const f = engine(t, [generated, initial, plan, { summary: "Correct scanner", files: { "tests/strings.test.mjs": after } }]);
  await f.run();
  assert.equal(f.validations(), 2);
  assert.equal(fs.readFileSync(path.join(f.candidate, "tests/strings.test.mjs"), "utf8"), after);
});

test("partial generation recovery freezes the completed test, not an earlier draft", async (t) => {
  const before = newTest.replace("sum.mjs", "sum.js"), draft = before.replace("numeric strings", "draft strings");
  const plan = { summary: "Three stages", steps: [
    { summary: "Draft test", instruction: "Add test", files: ["tests/strings.test.mjs"] },
    { summary: "Implement", instruction: "Support numeric strings", files: ["src/sum.mjs"] },
    { summary: "Complete test", instruction: "Name complete test", files: ["tests/strings.test.mjs"] },
  ] };
  const repair = { summary: "Fix import", steps: [{ summary: "Fix module path", instruction: "Correct extension",
    files: ["tests/strings.test.mjs"] }] };
  const replies = [plan, { summary: "Draft", files: { "tests/strings.test.mjs": draft } }, new TypeError("fixture-interrupted-generation")];
  const f = engine(t, replies);
  await assert.rejects(f.run(), /interrupted-generation/);
  fs.rmSync(f.candidate, { recursive: true, force: true }); snapshotProject(f.baseline, f.candidate);
  replies.push(fixed, { summary: "Complete", files: { "tests/strings.test.mjs": before } }, repair,
    { summary: "Fixed import", files: { "tests/strings.test.mjs": newTest } });
  await f.run(2);
  assert.equal(fs.readFileSync(path.join(f.candidate, "tests/strings.test.mjs"), "utf8"), newTest);
  assert.equal(f.requests.length, 7);
});

test("test paths and configuration never enter the business repair target set", () => {
  for (const file of ["test.mjs", "test-helper.js", "tests/api.mjs", "commander-worker/test/service.mjs",
    "src/math.test.js", "src/math.spec.mjs", "package.json", ".github/scripts/tool.mjs"]) assert.equal(isProjectRepairTarget(file), false, file);
  assert.equal(isProjectRepairTarget("src/math.mjs"), true);
});

test("a functional fix with invalid syntax is repaired before another isolated test run", async (t) => {
  const badSyntax = { summary: "bad syntax", files: { "src/sum.mjs": "export const sum = ;\n" } };
  const f = engine(t, [generated, broken, repairPlan, badSyntax, fixed]);
  await f.run();
  assert.equal(f.requests.length, 5);
  assert.equal(f.validations(), 2);
  const repair = JSON.parse(f.requests.at(-1).messages.at(-1).content);
  assert.match(repair.syntax_feedback, /src\/sum.mjs:1/);
});


test("functional repair planning uses the same bounded schema correction as initial planning", async (t) => {
  const malformed={...repairPlan,steps:[{...repairPlan.steps[0],read_files:"tests/strings.test.mjs"}]};
  const f=engine(t,[generated,broken,malformed,repairPlan,fixed]);
  await f.run();
  assert.equal(f.requests.length,5);
  assert.equal(f.validations(),2);
  assert.match(JSON.parse(f.requests[3].messages.at(-1).content).plan_feedback,/read-only/);
});


test("a diagnosed contract conflict does not trigger an executor rewrite or assertion change", async (t) => {
  const conflict={...repairPlan,diagnosis:{kind:"contract_conflict",evidence:"contract and frozen assertion disagree",expected_behavior:"preserve the declared rule",observed_behavior:"assertion expects a different rule"}};
  const f=engine(t,[generated,broken,conflict]);
  await assert.rejects(f.run(),(error)=>error.modelFailureCode==="project_contract_conflict");
  assert.equal(f.requests.length,3);
  assert.equal(fs.readFileSync(path.join(f.candidate,"tests/strings.test.mjs"),"utf8"),newTest);
  const checkpoint=JSON.parse(fs.readFileSync(f.options.checkpointPath));
  assert.equal(checkpoint.lastFailure.retryable,false);
  assert.equal(checkpoint.lastFailure.diagnosis.kind,"contract_conflict");
});

test("harness diagnosis cannot rewrite correct business code to satisfy a mock", async (t) => {
  const wrong={...repairPlan,diagnosis:{kind:"test_harness",evidence:"mock has no bubbling",expected_behavior:"native events bubble",observed_behavior:"mock stops at target"}};
  const f=engine(t,[generated,broken,wrong]);
  await assert.rejects(f.run(),/cannot rewrite business logic/);
  assert.equal(f.requests.length,3);
});


test("legacy pending repair plans are re-diagnosed without replaying generation or resetting spending", async (t) => {
  const replies=[generated,broken,repairPlan,new TypeError("fixture-network-failure")];
  const f=engine(t,replies);
  await assert.rejects(f.run(),/fixture-network-failure/);
  const saved=JSON.parse(fs.readFileSync(f.options.checkpointPath));
  delete saved.repairPending.plan.diagnosis;
  fs.writeFileSync(f.options.checkpointPath,JSON.stringify(saved));
  fs.rmSync(f.candidate,{recursive:true,force:true}); snapshotProject(f.baseline,f.candidate);
  replies.push(repairPlan,fixed);
  await f.run(2);
  assert.equal(f.requests.length,6);
  const completed=JSON.parse(fs.readFileSync(f.options.checkpointPath));
  assert.equal(completed.budget.usage.length,6);
  assert.equal(completed.results.length,1);
});
