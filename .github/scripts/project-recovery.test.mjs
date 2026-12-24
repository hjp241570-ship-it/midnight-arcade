import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { eligibleRecoveryRun, checkpointArtifact, recoveryDecision, resumeProjectRun } from "./project-recovery.mjs";
import { plannedBudget } from "./project-checkpoint.mjs";

const repository = "owner/project", sha = "a".repeat(40);
const run = { repository: { full_name: repository }, path: ".github/workflows/evolve.yml", head_branch: "main",
  event: "workflow_dispatch", status: "completed", conclusion: "failure", id: 123, run_attempt: 1 };
function checkpoint() {
  return { version: 1, attempt: 1, identity: { runId: "123", baseCommit: sha },
    plan: { steps: [{ files: ["src/game.mjs"] }] }, results: [],
    lastFailure: { retryable: true, code: "upstream_error" }, budget: { limits: plannedBudget(1), usage: [
      { call_index: 1, attempt: 1, prompt_tokens: null, completion_tokens: null,
        reserved_prompt_tokens: 100, reserved_completion_tokens: 16384 },
    ] } };
}
test("pending requirement audits retain their authorized bounded budget across automatic recovery", () => {
  const saved = checkpoint(); saved.identity.requirementsAuditVersion = 1;
  saved.requirementsAudit = { candidate: saved.plan }; saved.plan = null;
  saved.budget.limits = plannedBudget(1, true);
  assert.equal(recoveryDecision(run, saved, sha).resume, true);
  saved.budget.limits.calls++;
  assert.equal(recoveryDecision(run, saved, sha).resume, false);
});

test("HTTP 429 cooldown survives checkpoints and invalid cooldowns cannot trigger a rerun", async (t) => {
  t.mock.method(console, "log", () => {});
  for (const delay of [120_000, 300_000, -1, 300_001]) {
    const saved = checkpoint();
    saved.lastFailure = { retryable: true, code: "rate_limit_exceeded", retryAfterMs: delay };
    const waits = []; let posts = 0;
    const result = await resumeProjectRun({ run, repository, checkpoint: saved,
      sleep: async (ms) => waits.push(ms), api: async (url, options) => {
        if (options?.method === "POST") posts++;
        return url.includes("/git/ref/") ? { object: { sha } } : run;
      } });
    assert.equal(result.resume, delay >= 0 && delay <= 300_000);
    assert.deepEqual(waits, result.resume ? [delay] : []);
    assert.equal(posts, result.resume ? 1 : 0);
  }
});

test("recovery only accepts failed main dispatches from this repository and no more than three attempts", () => {
  assert.equal(eligibleRecoveryRun(run, repository), true);
  for (const change of [{ path: ".github/workflows/untrusted.yml" }, { head_branch: "feature" },
    { repository: { full_name: "fork/project" } }, { event: "pull_request" }, { event: "push" },
    { status: "in_progress" }, { conclusion: "success" }, { run_attempt: 3 }, { run_attempt: 0 }, { id: "123" }]) {
    assert.equal(eligibleRecoveryRun({ ...run, ...change }, repository), false, JSON.stringify(change));
  }
  assert.equal(eligibleRecoveryRun({ ...run, run_attempt: 2 }, repository), true);
});

test("checkpoint selection rejects expired, excessive, ambiguous or differently named artifacts", () => {
  const artifact = { id: 42, name: "evolve-project-checkpoint-1", size_in_bytes: 2048, expired: false };
  assert.equal(checkpointArtifact(run, [artifact]), artifact);
  for (const change of [{ expired: true }, { name: "evolve-project-checkpoint-2" }, { size_in_bytes: 33 * 1024 * 1024 }, { id: 0 }]) {
    assert.equal(checkpointArtifact(run, [{ ...artifact, ...change }]), null);
  }
  assert.equal(checkpointArtifact(run, [artifact, { ...artifact, id: 43 }]), null);
});

test("only confirmed temporary provider failures resume, with an unchanged source and finite cumulative budget", () => {
  assert.equal(recoveryDecision(run, checkpoint(), sha).resume, true);
  // Audited conditional no-op plans (steps: []) that hit a transient error during or after audit must be recoverable.
  const noopSaved = checkpoint();
  noopSaved.identity.requirementsAuditVersion = 1;
  noopSaved.plan = { noop: true, noop_reason: "already complete", steps: [] };
  noopSaved.results = [];
  noopSaved.budget.limits = { calls: 18, promptTokens: 2_000_000, completionTokens: 175_000 };
  assert.equal(recoveryDecision(run, noopSaved, sha).resume, true);
  const pendingNoopSaved = checkpoint();
  pendingNoopSaved.identity.requirementsAuditVersion = 1;
  pendingNoopSaved.plan = null;
  pendingNoopSaved.results = [];
  pendingNoopSaved.requirementsAudit = { candidate: { noop: true, noop_reason: "already complete", steps: [] } };
  pendingNoopSaved.budget.limits = { calls: 18, promptTokens: 2_000_000, completionTokens: 175_000 };
  assert.equal(recoveryDecision(run, pendingNoopSaved, sha).resume, true);
  assert.match(recoveryDecision(run, checkpoint(), "b".repeat(40)).reason, /main changed/);
  for (const mutate of [
    (c) => { c.attempt = 2; }, (c) => { c.identity.runId = "456"; },
    (c) => { c.lastFailure = null; }, (c) => { c.lastFailure.code = "invalid_api_key"; },
    (c) => { c.lastFailure.retryable = false; }, (c) => { c.lastFailure.code = "project_tests_failed"; },
    (c) => { c.budget.limits.calls = 100; }, (c) => { c.budget.limits.calls = 1; },
    (c) => { c.budget.limits.completionTokens = 16384; },
    (c) => { c.budget.usage[0].call_index = 2; }, (c) => { c.budget.usage[0].attempt = 2; },
    (c) => { c.budget.usage[0].completion_tokens = -1; },
    (c) => { c.budget.usage[0].reserved_completion_tokens = 100000; },
    (c) => { c.plan.steps = []; }, (c) => { c.results = [{}, {}]; },
  ]) {
    const saved = checkpoint(); mutate(saved);
    assert.equal(recoveryDecision(run, saved, sha).resume, false, JSON.stringify(saved));
  }
});

test("after cooldown recovery reruns only failed jobs in the original run, without dispatching a new task", async (t) => {
  t.mock.method(console, "log", () => {});
  const calls = [], delays = [];
  const result = await resumeProjectRun({ run, repository, checkpoint: checkpoint(), sleep: async (ms) => delays.push(ms),
    api: async (url, options) => {
      calls.push([url, options]);
      return url.includes("/git/ref/") ? { object: { sha } } : run;
    } });
  assert.equal(result.resume, true);
  assert.deepEqual(delays, [60_000]);
  assert.deepEqual(calls.at(-1), ["/actions/runs/123/rerun-failed-jobs", { method: "POST" }]);
  assert.equal(calls.filter(([, options]) => options?.method === "POST").length, 1);
});

test("a manual rerun or source revision advancing during cooldown prevents a duplicate paid run", async (t) => {
  t.mock.method(console, "log", () => {});
  for (const advance of ["run", "main"]) {
    let waited = false, posts = 0;
    const result = await resumeProjectRun({ run, repository, checkpoint: checkpoint(), sleep: async () => { waited = true; },
      api: async (url, options) => {
        if (options?.method === "POST") posts++;
        if (url.includes("/git/ref/")) return { object: { sha: waited && advance === "main" ? "b".repeat(40) : sha } };
        return advance === "run" ? { ...run, run_attempt: 2 } : run;
      } });
    assert.equal(result.resume, false);
    assert.equal(posts, 0);
  }
});

test("non-temporary failures and exhausted attempts make no rerun request", async () => {
  let calls = 0;
  const saved = checkpoint(); saved.lastFailure.code = "insufficient_quota";
  for (const source of [run, { ...run, run_attempt: 3 }]) {
    const result = await resumeProjectRun({ run: source, repository, checkpoint: saved,
      sleep: async () => assert.fail("no cooldown for permanent failures"),
      api: async (_url, options) => { calls++; assert.equal(options, undefined); return { object: { sha } }; } });
    assert.equal(result.resume, false);
  }
  assert.equal(calls, 1);
});

test("the automatic recovery and its remote fixture contain no model or deployment credentials", () => {
  for (const name of ["resume-project.yml", "test-project-recovery.yml"]) {
    const text = fs.readFileSync(new URL("../workflows/" + name, import.meta.url), "utf8");
    assert.doesNotMatch(text, /secrets\.|contents: write|pull_request_target|JARVIS_API_KEY|DEEPSEEK_API_KEY/);
    assert.match(text, /persist-credentials: false/);
  }
});
