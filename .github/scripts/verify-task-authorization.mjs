import { appendFileSync } from "node:fs";
import { createHmac, timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";

const taskIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function signed(secret, payload, suppliedHex) {
  if (!/^[a-f0-9]{64}$/.test(suppliedHex ?? "")) return false;
  const expected = createHmac("sha256", secret).update(payload).digest();
  const supplied = Buffer.from(suppliedHex, "hex");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

async function claimWorkerAuthorization(env, endpoint, metadata, fetchImpl) {
  const runId = Number(env.GITHUB_RUN_ID);
  if (!/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID ?? "") || !Number.isSafeInteger(runId)) {
    throw new Error("Invalid workflow run metadata");
  }
  let workerUrl;
  try { workerUrl = new URL(endpoint, env.COMMANDER_WORKER_URL); }
  catch { throw new Error("COMMANDER_WORKER_URL must be HTTPS"); }
  if (workerUrl.protocol !== "https:" || workerUrl.username || workerUrl.password) {
    throw new Error("COMMANDER_WORKER_URL must be HTTPS");
  }
  const body = JSON.stringify({ ...metadata, run_id: runId, run_attempt: Number(env.GITHUB_RUN_ATTEMPT) });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", env.TASK_RESULT_SECRET).update(timestamp + ".").update(body).digest("hex");
  const response = await fetchImpl(workerUrl, { method: "POST", headers: {
    "Content-Type": "application/json", "X-Task-Timestamp": timestamp, "X-Task-Signature": "sha256=" + signature,
  }, body, redirect: "error", signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error("Worker refused the one-use task authorization");
  return true;
}

export async function verifyTaskAuthorization(env, fetchImpl = fetch) {
  const { TASK_RESULT_SECRET, TASK_ID, AUTOMATION_ID, AUTO_GRANT, PROJECT_GRANT, PROMPT, MODEL_ID,
    TASK_SCOPE, GITHUB_RUN_ATTEMPT, PREVIEW_BRANCH } = env;
  const previewBranch = typeof PREVIEW_BRANCH === "string" ? PREVIEW_BRANCH.trim() : "";
  if (!["site_v1", "project_add_modify_v1"].includes(TASK_SCOPE)) throw new Error("Unsupported task scope");

  if (PROJECT_GRANT) {
    if (TASK_SCOPE !== "project_add_modify_v1" || AUTOMATION_ID || AUTO_GRANT || !TASK_RESULT_SECRET ||
        !taskIdPattern.test(TASK_ID ?? "") || !PROMPT || !MODEL_ID || !/^[1-3]$/.test(GITHUB_RUN_ATTEMPT ?? "") ||
        (previewBranch && !/^preview\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(previewBranch))) {
      throw new Error("Incomplete project confirmation authorization");
    }
    const payload = previewBranch
      ? "project-confirmation-v2\n" + JSON.stringify([TASK_ID, MODEL_ID, PROMPT, "project_add_modify_v1", previewBranch])
      : "project-confirmation-v1\n" + JSON.stringify([TASK_ID, MODEL_ID, PROMPT, "project_add_modify_v1"]);
    if (!signed(TASK_RESULT_SECRET, payload, PROJECT_GRANT)) throw new Error("Project confirmation signature is invalid");
    return claimWorkerAuthorization(env, "/callbacks/project-authorize", { task_id: TASK_ID }, fetchImpl);
  }

  if (previewBranch) throw new Error("Preview branch refinement requires a project confirmation grant");

  if (!AUTOMATION_ID && !AUTO_GRANT) {
    if (TASK_SCOPE === "project_add_modify_v1") throw new Error("Project scope requires a Telegram confirmation");
    return false;
  }
  if (!TASK_RESULT_SECRET || !taskIdPattern.test(TASK_ID ?? "") || !taskIdPattern.test(AUTOMATION_ID ?? "") ||
      !PROMPT || !MODEL_ID || (TASK_SCOPE === "project_add_modify_v1" ? !/^[1-3]$/.test(GITHUB_RUN_ATTEMPT ?? "") : GITHUB_RUN_ATTEMPT !== "1")) {
    throw new Error("Incomplete automation authorization metadata");
  }
  const grantPayload = TASK_SCOPE === "project_add_modify_v1"
    ? "project-automation-v1\n" + JSON.stringify([TASK_ID, AUTOMATION_ID, MODEL_ID, PROMPT, TASK_SCOPE])
    : "site-automation-v1\n" + JSON.stringify([TASK_ID, AUTOMATION_ID, MODEL_ID, PROMPT]);
  if (!signed(TASK_RESULT_SECRET, grantPayload, AUTO_GRANT)) throw new Error("Automation authorization signature is invalid");

  if (TASK_SCOPE === "project_add_modify_v1" && GITHUB_RUN_ATTEMPT !== "1") {
    return claimWorkerAuthorization(env, "/callbacks/project-authorize", { task_id: TASK_ID }, fetchImpl);
  }
  return claimWorkerAuthorization(env, "/callbacks/automation-authorize", {
    task_id: TASK_ID, automation_id: AUTOMATION_ID,
  }, fetchImpl);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const env = process.env;
    for (const value of [env.AUTO_GRANT, env.PROJECT_GRANT]) if (value) process.stdout.write("::add-mask::" + value + "\n");
    const authorized = await verifyTaskAuthorization(env);
    appendFileSync(env.GITHUB_OUTPUT, "authorized=" + String(authorized) + "\n");
  } catch (error) {
    console.error("Task authorization failed:", error.message);
    process.exitCode = 1;
  }
}
