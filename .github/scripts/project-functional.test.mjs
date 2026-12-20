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
  const f = engine(t, [generated, broken, evil]);
  await assert.rejects(f.run(), /cannot change tests/);
  assert.equal(f.requests.length, 3);
  assert.equal(fs.readFileSync(path.join(f.candidate, "tests/strings.test.mjs"), "utf8"), newTest);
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
