import { ResponsesProtocolError, providerFailure } from "./responses-client.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evolveProject } from "./evolve-project.mjs";
import { plannedBudget, hardProjectBudget } from "./project-checkpoint.mjs";

function harness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "project-recovery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectDir = path.join(root, "source"), checkpointPath = path.join(root, "checkpoint.json");
  fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
  const source = path.join(projectDir, "src/app.mjs");
  fs.writeFileSync(source, "export const version = 1;\n");
  const githubOutput = path.join(root, "output");
  const calls = [], logs = [];
  let replies = [];
  t.mock.method(console, "log", (line) => logs.push(line));
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    // The paid request must already be reserved on disk, even if it never returns.
    const saved = JSON.parse(fs.readFileSync(checkpointPath, "utf8"));
    assert.equal(saved.budget.usage.at(-1).completion_tokens, null);
    assert.ok(saved.budget.usage.at(-1).reserved_completion_tokens > 0);
    assert.ok(replies.length, "Recovery must not regenerate completed stages");
    const next = replies.shift();
    if (next instanceof Error) throw next;
    if (next instanceof Response) return next;
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(next) } }],
      usage: { prompt_tokens: 20, completion_tokens: 30 } });
  });
  const options = { projectDir, checkpointPath, githubOutput, prompt: "Add a route", modelId: "deepseek",
    taskId: "11111111-1111-4111-8111-111111111111", baseCommit: "baseline", runId: "123",
    env: { DEEPSEEK_API_KEY: "fixture-private-key-never-persisted" }, retrySleep: async () => {} };
  return { root, source, calls, logs, checkpointPath, githubOutput, options,
    replies: (values) => { replies = values; },
    run: (attempt = 1, overrides = {}) => evolveProject({ ...options, runAttempt: attempt, ...overrides }) };
}

const plan = { summary: "Add a route", steps: [
  { summary: "Update service", instruction: "Update version", files: ["src/app.mjs"] },
  { summary: "Add route", instruction: "Use service", files: ["src/route.mjs"], read_files: ["src/app.mjs"] },
] };
const first = { summary: "Service ready", files: { "src/app.mjs": "export const version = 2;\n" } };
const second = { summary: "Route ready", files: { "src/route.mjs": "export { version } from './app.mjs';\n" } };

test("dynamic budgets cover planning and one retry per stage within finite hard ceilings", () => {
  assert.deepEqual(plannedBudget(7), { calls: 24, promptTokens: 2_500_000, completionTokens: 325_000 });
  assert.deepEqual(plannedBudget(23), { calls: 48, promptTokens: 5_000_000, completionTokens: 800_000 });
  for (let count = 1; count <= 23; count++) {
    const limits = plannedBudget(count);
    assert.ok(limits.completionTokens >= 2 * (4096 + count * 16384));
    for (const key of Object.keys(limits)) assert.ok(limits[key] <= hardProjectBudget[key]);
  }
  assert.throws(() => plannedBudget(24));
});

test("a failed stage resumes from disk with the original source, cumulative spending and per-attempt reporting", async (t) => {
  const f = harness(t);
  f.replies([plan, first, new TypeError("fixture-disconnect")]);
  await assert.rejects(f.run(), /fixture-disconnect/);
  assert.equal(fs.readFileSync(f.source, "utf8"), "export const version = 1;\n");
  const savedText = fs.readFileSync(f.checkpointPath, "utf8");
  assert.doesNotMatch(savedText, /fixture-private-key-never-persisted/);
  const saved = JSON.parse(savedText);
  assert.equal(saved.results.length, 1);
  assert.equal(saved.budget.usage.length, 3);
  f.replies([second]);
  await f.run(2);
  assert.equal(f.calls.length, 4);
  const input = JSON.parse(f.calls[3].messages.at(-1).content);
  assert.equal(input.step, 2);
  assert.equal(input.read_only["src/app.mjs"], first.files["src/app.mjs"]);
  assert.equal(fs.readFileSync(f.source, "utf8"), first.files["src/app.mjs"]);
  const summary = f.logs.map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter((row) => row?.event === "evolve_task_usage").at(-1);
  assert.equal(summary.calls, 4);
  assert.equal(summary.reserved_unknown_completion_tokens, 16384);
  assert.equal(summary.completed_steps, 2);
  const currentReport = fs.readFileSync(f.githubOutput, "utf8").trim().split("\n").at(-1);
  const rows = JSON.parse(currentReport.slice("model_usage=".length));
  assert.equal(rows.length, 1, "previous attempts must not be charged twice in /usage");
  assert.equal(rows[0].call_index, 4);

  // A new runner checks out the same baseline, not the already generated snapshot.
  fs.writeFileSync(f.source, "export const version = 1;\n");
  fs.unlinkSync(path.join(f.options.projectDir, "src/route.mjs"));
  f.replies([]);
  await f.run(3);
  assert.equal(f.calls.length, 4, "fully prepared checkpoints need no more model calls");
});

test("recovery rejects changed goals, models, run IDs, source revisions and unsafe saved changes before model calls", async (t) => {
  const f = harness(t);
  f.replies([plan, first, new TypeError("fixture-disconnect")]);
  await assert.rejects(f.run());
  const original = fs.readFileSync(f.checkpointPath, "utf8");
  for (const changed of [{ prompt: "Different goal" }, { modelId: "sol", env: { JARVIS_API_KEY: "fixture-key" } },
    { baseCommit: "different" }, { runId: "456" }]) {
    await assert.rejects(f.run(2, changed), (error) => {
      assert.match(error.message, /mismatched fields:/);
      for (const field of Object.keys(changed).filter((key) => key !== "env")) assert.ok(error.message.includes(field));
      assert.doesNotMatch(error.message, /Different goal|fixture-key|fixture-private/);
      return true;
    });
  }
  fs.writeFileSync(f.source, "export const version = 3;\n");
  await assert.rejects(f.run(2), /mismatched fields: fingerprint/);
  fs.writeFileSync(f.source, "export const version = 1;\n");
  const damaged = JSON.parse(original);
  damaged.results[0].files = { ".github/workflows/evil.yml": "bad" };
  fs.writeFileSync(f.checkpointPath, JSON.stringify(damaged));
  await assert.rejects(f.run(2), /path/);
  fs.writeFileSync(f.checkpointPath, "{");
  await assert.rejects(f.run(2), /invalid JSON/);
  assert.equal(f.calls.length, 3);
});

test("missing checkpoints and exhausted cumulative budgets cannot restart paid work", async (t) => {
  const f = harness(t);
  await assert.rejects(f.run(2), /checkpoint is required/);
  f.replies([plan, first, new TypeError("fixture-disconnect")]);
  await assert.rejects(f.run(1, { budgetLimits: { calls: 3 } }));
  await assert.rejects(f.run(2, { budgetLimits: { calls: 3 } }), /model call budget/);
  assert.equal(f.calls.length, 3);
  await assert.rejects(f.run(4), /at most three/);
});

test("recoverable provider failures point to the saved stages instead of restarting the task", async (t) => {
  const f = harness(t);
  const failed = () => new ResponsesProtocolError("response_failed", providerFailure({ error: { code: "upstream_error" } }));
  f.replies([plan, first, failed(), failed()]);
  await assert.rejects(f.run(), (error) => {
    assert.match(error.message, /自动续跑/);
    assert.match(error.message, /不会从头生成/);
    assert.equal(error.modelRetryable, true);
    return true;
  });
  assert.equal(JSON.parse(fs.readFileSync(f.checkpointPath, "utf8")).results.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.checkpointPath, "utf8")).lastFailure,
    { retryable: true, code: "upstream_error" });
  f.replies([second]);
  await f.run(2);
  assert.equal(JSON.parse(fs.readFileSync(f.checkpointPath, "utf8")).lastFailure, null,
    "a previous temporary failure cannot authorize recovery after a later unrelated error");
});


test("seven prepared stages survive repeated HTTP 429 and resume only stage eight", async (t) => {
  const f=harness(t); const count=8;
  const stages=Array.from({length:count},(_,i)=>({summary:"Stage "+(i+1),instruction:"Add module",files:["src/stage"+(i+1)+".mjs"]}));
  const result=i=>({summary:"Done",files:{["src/stage"+i+".mjs"]:"export const stage = "+i+";\n"}});
  f.replies([{summary:"Eight stages",steps:stages},...Array.from({length:7},(_,i)=>result(i+1)),
    new Response("",{status:429}),new Response("",{status:429})]);
  await assert.rejects(f.run(),/rate_limit_exceeded/);
  const saved=JSON.parse(fs.readFileSync(f.checkpointPath,"utf8"));
  assert.equal(saved.results.length,7);
  assert.deepEqual(saved.lastFailure,{retryable:true,code:"rate_limit_exceeded"});
  assert.equal(saved.budget.usage.length,10);
  f.replies([result(8)]);
  await f.run(2);
  assert.equal(f.calls.length,11);
  assert.equal(JSON.parse(f.calls.at(-1).messages.at(-1).content).step,8);
  const resumed=JSON.parse(fs.readFileSync(f.checkpointPath,"utf8"));
  assert.deepEqual(resumed.results.slice(0,7),saved.results);
  assert.deepEqual(resumed.budget.usage.slice(0,10),saved.budget.usage);
});
