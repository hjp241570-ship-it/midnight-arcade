import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { runAutonomousTask } from "./project-autonomous.mjs";
import { createCandidatePatch } from "./project-test-client.mjs";
import { projectFixture } from "./project-test-fixture.mjs";

function environment(f) {
  const sha = f.git(f.baseline, "rev-parse", "HEAD").trim();
  return { AUTONOMOUS_CASE: "post", AUTONOMOUS_MODEL: "fangzhou62", GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "1", GITHUB_SHA: sha, FROZEN_SHA: sha, RUNNER_TEMP: f.root, GITHUB_WORKSPACE: f.baseline };
}
test("fresh verification uses the same repair callback and requires independent patch-matched acceptance", async (t) => {
  const f = projectFixture(t), env = environment(f);
  let repairs = 0;
  const engine = async (options) => {
    f.write(options.projectDir, "src/sum.mjs", "export const sum=(a,b)=>a-b;\n");
    f.write(options.projectDir, "games/autonomy-post-123.html", "<main>Generated page</main>");
    f.write(options.projectDir, "tests/autonomy-post-123.test.mjs", "import test from 'node:test';import assert from 'node:assert/strict';import {sum} from '../src/sum.mjs';test('generated numeric case',()=>assert.equal(sum(2,3),5));");
    f.write(options.projectDir, "index.html", '<a href="games/autonomy-post-123.html">Generated page</a>');
    await options.testController({ projectDir: options.projectDir, repairCount: () => repairs, repair: async () => {
      repairs++; f.write(options.projectDir, "src/sum.mjs", "export const sum=(a,b)=>a+b;\n");
    } });
    return "automatically repaired";
  };
  const controller = async (context) => {
    await context.repair({ phase: "node_tests", patch_sha: "a".repeat(64), diagnostics: "assertion failed", browser: { passed: true } });
    const digest = createCandidatePatch(f.baseline, context.projectDir, path.join(f.root, "accepted.patch"));
    return { passed: true, phase: "complete", patch_sha: digest };
  };
  const { record } = await runAutonomousTask(env, { engine, controller });
  assert.equal(record.status, "passed"); assert.equal(repairs, 1);
  assert.equal(record.human_interventions, 0); assert.equal(record.reviewed_repairs, false);
  assert.equal(record.failed_checks.length, 1); assert.equal(record.frozen_sha, env.FROZEN_SHA);
  assert.match(record.task, /autonomy-post-123/);
});
test("a failed autonomous task remains failed and is recorded without a manual product fix", async (t) => {
  const f = projectFixture(t), env = environment(f);
  const { record } = await runAutonomousTask(env, { controller: async () => {}, engine: async () => {
    throw Object.assign(new Error("bounded automatic repair failed"), { modelFailureCode: "project_contract_conflict",
      repairDiagnosis: { kind: "contract_conflict", evidence: "frozen expectation conflicts with declared rule" },
      validationReport: { phase: "node_tests", diagnostics: "exact assertion failed", validation_run_id: 500 } });
  } });
  assert.equal(record.status, "failed"); assert.equal(record.failure.code, "project_contract_conflict");
  assert.equal(record.terminal_diagnosis.kind, "contract_conflict");
  assert.equal(record.final_failed_report.diagnostics, "exact assertion failed");
  assert.equal(record.human_interventions, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, "autonomous-result/result.json"))).status, "failed");
});
test("version mismatch rejects experiment before calling the model", async (t) => {
  const f = projectFixture(t), env = environment(f);
  await assert.rejects(runAutonomousTask({ ...env, FROZEN_SHA: "b".repeat(40) }, { engine: () => assert.fail("must not generate") }), /frozen workflow/);
});
test("fresh verification has no reviewed repair, old artifact reuse, product publishing or assertion override inputs", () => {
  const source = fs.readFileSync(new URL("../workflows/verify-autonomous-project.yml", import.meta.url), "utf8");
  assert.doesNotMatch(source, /project-live-resume|reviewed_repairs|reuse_run_id|contents: write|wrangler|git push/);
  assert.match(source, /GITHUB_RUN_ATTEMPT.*== '1'/);
  const program = fs.readFileSync(new URL("./project-autonomous.mjs", import.meta.url), "utf8");
  assert.match(program, /projectTestController/); assert.doesNotMatch(program, /project-live-resume|real-task-repairs/);
});
