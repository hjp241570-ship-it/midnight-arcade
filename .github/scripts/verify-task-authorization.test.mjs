import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { verifyTaskAuthorization } from "./verify-task-authorization.mjs";

const secret = "fixture-result-signature-for-auth-tests";
const taskId = "11111111-1111-4111-8111-111111111111";
const automationId = "22222222-2222-4222-8222-222222222222";
const prompt = "只新增任务查询接口和测试。";
const modelId = "astra";

function signature(payload) {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

test("a valid Worker grant authorizes only the confirmed project task", async () => {
  const env = { TASK_RESULT_SECRET: secret, TASK_ID: taskId, MODEL_ID: modelId, PROMPT: prompt,
    TASK_SCOPE: "project_add_modify_v1", GITHUB_RUN_ATTEMPT: "1",
    GITHUB_RUN_ID: "123", COMMANDER_WORKER_URL: "https://commander.example/",
    PROJECT_GRANT: signature("project-confirmation-v1\n" +
      JSON.stringify([taskId, modelId, prompt, "project_add_modify_v1"])) };
  let request;
  const fetchImpl = async (url, init) => {
    request = { url, init };
    return new Response(null, { status: 200 });
  };
  assert.equal(await verifyTaskAuthorization(env, fetchImpl), true);
  assert.equal(request.url.href, "https://commander.example/callbacks/project-authorize");
  assert.deepEqual(JSON.parse(request.init.body), { task_id: taskId, run_id: 123, run_attempt: 1 });
  assert.equal(request.init.headers["X-Task-Signature"], "sha256=" + signature(
    request.init.headers["X-Task-Timestamp"] + "." + request.init.body));
  assert.equal(request.init.redirect, "error");
  assert.ok(request.init.signal instanceof AbortSignal);
  for (const changed of [
    { PROMPT: prompt + " 删除其它文件。" },
    { MODEL_ID: "deepseek" },
    { TASK_SCOPE: "site_v1" },
    { GITHUB_RUN_ATTEMPT: "4" },
  ]) await assert.rejects(verifyTaskAuthorization({ ...env, ...changed }, () => {
    throw new Error("Invalid confirmation must not reach the Worker");
  }));
  await assert.rejects(verifyTaskAuthorization(env, async () => new Response(null, { status: 409 })), /one-use/);
});

test("manual project dispatch without a Worker-signed confirmation is denied", async () => {
  await assert.rejects(verifyTaskAuthorization({ TASK_ID: taskId, PROMPT: prompt, MODEL_ID: modelId,
    TASK_SCOPE: "project_add_modify_v1", GITHUB_RUN_ATTEMPT: "1" }), /requires a Telegram confirmation/);
  assert.equal(await verifyTaskAuthorization({ TASK_ID: taskId, PROMPT: prompt, MODEL_ID: modelId,
    TASK_SCOPE: "site_v1", GITHUB_RUN_ATTEMPT: "1" }), false);
});

test("legacy site automation keeps its byte-compatible signature and one-use Worker claim", async () => {
  const env = { TASK_RESULT_SECRET: secret, TASK_ID: taskId, AUTOMATION_ID: automationId,
    MODEL_ID: modelId, PROMPT: prompt, TASK_SCOPE: "site_v1", GITHUB_RUN_ATTEMPT: "1",
    GITHUB_RUN_ID: "456", COMMANDER_WORKER_URL: "https://commander.example/",
    AUTO_GRANT: signature("site-automation-v1\n" + JSON.stringify([taskId, automationId, modelId, prompt])) };
  let request;
  assert.equal(await verifyTaskAuthorization(env, async (url, init) => {
    request = { url, init };
    return new Response(null, { status: 200 });
  }), true);
  assert.equal(request.url.href, "https://commander.example/callbacks/automation-authorize");
  assert.deepEqual(JSON.parse(request.init.body), {
    task_id: taskId, automation_id: automationId, run_id: 456, run_attempt: 1,
  });
  assert.match(request.init.headers["X-Task-Signature"], /^sha256=[a-f0-9]{64}$/);
});

test("project automation signatures bind the expanded scope and still claim exactly once", async () => {
  const env = { TASK_RESULT_SECRET: secret, TASK_ID: taskId, AUTOMATION_ID: automationId,
    MODEL_ID: modelId, PROMPT: prompt, TASK_SCOPE: "project_add_modify_v1", GITHUB_RUN_ATTEMPT: "1",
    GITHUB_RUN_ID: "789", COMMANDER_WORKER_URL: "https://commander.example/",
    AUTO_GRANT: signature("project-automation-v1\n" +
      JSON.stringify([taskId, automationId, modelId, prompt, "project_add_modify_v1"])) };
  assert.equal(await verifyTaskAuthorization(env, async () => new Response(null, { status: 200 })), true);
  await assert.rejects(verifyTaskAuthorization({ ...env,
    AUTO_GRANT: signature("site-automation-v1\n" + JSON.stringify([taskId, automationId, modelId, prompt])) },
  async () => new Response(null, { status: 200 })), /signature is invalid/);
});

test("signed task claims require a usable run ID and an authenticated HTTPS callback", async () => {
  const env = { TASK_RESULT_SECRET: secret, TASK_ID: taskId, AUTOMATION_ID: automationId,
    MODEL_ID: modelId, PROMPT: prompt, TASK_SCOPE: "project_add_modify_v1", GITHUB_RUN_ATTEMPT: "1",
    GITHUB_RUN_ID: "789", COMMANDER_WORKER_URL: "https://commander.example/",
    AUTO_GRANT: signature("project-automation-v1\n" +
      JSON.stringify([taskId, automationId, modelId, prompt, "project_add_modify_v1"])) };
  let calls = 0;
  const fetchImpl = async () => { calls++; return new Response(null, { status: 200 }); };
  for (const changed of [
    { GITHUB_RUN_ID: undefined }, { GITHUB_RUN_ID: "NaN" }, { GITHUB_RUN_ID: "0" },
    { GITHUB_RUN_ID: "9007199254740992" }, { GITHUB_RUN_ID: "1e3" },
    { COMMANDER_WORKER_URL: "http://commander.example/" },
    { COMMANDER_WORKER_URL: "https://user:password@commander.example/" },
  ]) await assert.rejects(verifyTaskAuthorization({ ...env, ...changed }, fetchImpl));
  assert.equal(calls, 0);
  await assert.rejects(verifyTaskAuthorization(env, async () => new Response(null, { status: 503 })), /one-use/);
});

test("project recovery claims the same run and next attempt while legacy automation still rejects reruns", async () => {
  const env = { TASK_RESULT_SECRET: secret, TASK_ID: taskId, MODEL_ID: modelId, PROMPT: prompt,
    TASK_SCOPE: "project_add_modify_v1", GITHUB_RUN_ATTEMPT: "2", GITHUB_RUN_ID: "123",
    COMMANDER_WORKER_URL: "https://commander.example/", PROJECT_GRANT: signature("project-confirmation-v1\n" +
      JSON.stringify([taskId, modelId, prompt, "project_add_modify_v1"])) };
  let body, endpoint;
  const fetchImpl = async (url, init) => { endpoint = url.pathname; body = JSON.parse(init.body); return new Response(null, { status: 200 }); };
  assert.equal(await verifyTaskAuthorization(env, fetchImpl), true);
  assert.equal(endpoint, "/callbacks/project-authorize");
  assert.equal(body.run_attempt, 2);
  assert.equal(body.run_id, 123);
  const auto = { ...env, PROJECT_GRANT: "", AUTOMATION_ID: automationId,
    AUTO_GRANT: signature("project-automation-v1\n" + JSON.stringify([taskId, automationId, modelId, prompt, env.TASK_SCOPE])) };
  assert.equal(await verifyTaskAuthorization(auto, fetchImpl), true);
  assert.equal(endpoint, "/callbacks/project-authorize");
  await assert.rejects(verifyTaskAuthorization({ ...auto, TASK_SCOPE: "site_v1" }, fetchImpl), /Incomplete/);
  await assert.rejects(verifyTaskAuthorization(env, async () => new Response(null, { status: 409 })), /one-use/);
});

test("preview branch refinement binds PREVIEW_BRANCH under project-confirmation-v2 and blocks branch tampering", async () => {
  const previewBranch = "preview/11111111-1111-4111-8111-111111111111";
  const env = {
    TASK_RESULT_SECRET: secret,
    TASK_ID: taskId,
    MODEL_ID: modelId,
    PROMPT: prompt,
    TASK_SCOPE: "project_add_modify_v1",
    PREVIEW_BRANCH: previewBranch,
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_RUN_ID: "321",
    COMMANDER_WORKER_URL: "https://commander.example/",
    PROJECT_GRANT: signature("project-confirmation-v2\n" +
      JSON.stringify([taskId, modelId, prompt, "project_add_modify_v1", previewBranch])),
  };
  assert.equal(await verifyTaskAuthorization(env, async () => new Response(null, { status: 200 })), true);

  // Tampering PREVIEW_BRANCH or replaying a v1 grant with a preview branch must fail closed before calling Worker.
  for (const invalid of [
    { PREVIEW_BRANCH: "preview/99999999-9999-4999-8999-999999999999" },
    { PREVIEW_BRANCH: "main" },
    { PROJECT_GRANT: signature("project-confirmation-v1\n" + JSON.stringify([taskId, modelId, prompt, "project_add_modify_v1"])) },
  ]) {
    await assert.rejects(verifyTaskAuthorization({ ...env, ...invalid }, () => {
      throw new Error("Tampered preview branch must not reach Worker");
    }));
  }
});
