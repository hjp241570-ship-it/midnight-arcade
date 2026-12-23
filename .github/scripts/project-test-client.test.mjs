import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { projectFixture } from "./project-test-fixture.mjs";
import { projectTestController } from "./project-test-client.mjs";
import { patchDigest } from "./project-validation.mjs";

function remote(t, { alwaysFail = false, mismatch = false } = {}) {
  const f = projectFixture(t);
  f.write(f.candidate, "src/sum.mjs", "export const sum = (a, b) => a - b;\n");
  const sha = f.git(f.baseline, "rev-parse", "HEAD").trim();
  const env = { GITHUB_REPOSITORY: "owner/repo", GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1",
    PROJECT_BASE_COMMIT: sha, RUNNER_TEMP: f.root, GITHUB_WORKSPACE: f.baseline, PROJECT_TEST_TOKEN: "fixture-token" };
  let inputs, patch, uploads = 0;
  const client = {
    uploadArtifact: async (_name, files) => { uploads++; patch = fs.readFileSync(files[0]); return { id: uploads }; },
    downloadArtifact: async (_id, options) => {
      fs.writeFileSync(path.join(options.path, "validation.json"), JSON.stringify({ version: 1,
        source_run_id: "123", source_attempt: "1", round: Number(inputs.round), base_commit: sha,
        patch_sha: mismatch ? "wrong" : patchDigest(patch), phase: !alwaysFail && Number(inputs.round) > 0 ? "complete" : "node_tests", diagnostics: "sum assertion failed",
        passed: !alwaysFail && Number(inputs.round) > 0, repairable: true }));
      return { downloadPath: options.path };
    },
  };
  const api = async (endpoint, options) => {
    if (endpoint === "/git/ref/heads/main") return { object: { sha } };
    if (endpoint.endsWith("/dispatches")) { inputs = options.body.inputs; return null; }
    if (endpoint.includes("?event=")) return { workflow_runs: [{ id: 500, head_sha: sha, status: "completed",
      display_title: "Project validation 123/1/" + inputs.round }] };
    return { artifacts: [{ id: 900, name: "project-report-123-1-" + inputs.round, expired: false, size_in_bytes: 1000 }] };
  };
  return { ...f, env, client, api, uploads: () => uploads };
}

test("remote reports drive repair then passing revalidation with distinct artifacts", async (t) => {
  const f = remote(t);
  let count = 0;
  await projectTestController(f.env, { client: f.client, api: f.api })({ projectDir: f.candidate,
    repairCount: () => count, repair: async () => {
      count++; f.write(f.candidate, "src/sum.mjs", "export const sum = (a, b) => Number(a) + Number(b);\n");
    } });
  assert.equal(count, 1);
  assert.equal(f.uploads(), 2);
});

test("two unsuccessful repairs block publication and mismatched reports never reach the model", async (t) => {
  const f = remote(t, { alwaysFail: true });
  let count = 0;
  await assert.rejects(projectTestController(f.env, { client: f.client, api: f.api })({ projectDir: f.candidate,
    repairCount: () => count, repair: async () => { count++; } }), (error) =>
      error.modelFailureCode === "project_tests_failed" && error.validationReport.phase === "node_tests" && error.validationReport.round === 2);
  assert.equal(count, 2); assert.equal(f.uploads(), 3);
  const bad = remote(t, { mismatch: true });
  await assert.rejects(projectTestController(bad.env, { client: bad.client, api: bad.api })({ projectDir: bad.candidate,
    repairCount: () => 0, repair: async () => { assert.fail("untrusted report must not trigger repair"); } }), /does not match/);
});

test("candidate code executes only in a read-only workflow without model or deployment secrets", () => {
  const source = fs.readFileSync(new URL("../workflows/test-project.yml", import.meta.url), "utf8");
  assert.doesNotMatch(source, /secrets\.|JARVIS_API_KEY|DEEPSEEK_API_KEY|CLOUDFLARE_API_TOKEN|TASK_RESULT_SECRET|actions: write|contents: write/);
  assert.match(source, /persist-credentials: false/);
});
