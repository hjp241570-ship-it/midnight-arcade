import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout } from "node:timers/promises";
import { readCheckpoint, hardProjectBudget, planningBudget, scoutPlanningBudget, plannedBudget } from "./project-checkpoint.mjs";
import { githubJson } from "./project-test-client.mjs";

const sourcePaths = new Set([".github/workflows/evolve.yml", ".github/workflows/test-project-recovery.yml"]);
const validBaseBranch = /^(?:main|preview\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
const transientCodes = new Set(["upstream_error", "server_error", "internal_error", "overloaded",
  "rate_limit_exceeded", "rate_limit_error", "unknown_provider_error", "stream_truncated", "stream_idle_timeout"]);
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const nonnegative = (n) => Number.isSafeInteger(n) && n >= 0;

export function eligibleRecoveryRun(run, repository) {
  return Boolean(run && run.repository?.full_name === repository && sourcePaths.has(run.path) &&
    run.head_branch === "main" && run.event === "workflow_dispatch" && run.status === "completed" &&
    run.conclusion === "failure" && positive(run.id) && [1, 2].includes(run.run_attempt));
}

export function checkpointArtifact(run, artifacts) {
  const matches = artifacts.filter((a) => a.name === "evolve-project-checkpoint-" + run.run_attempt &&
    !a.expired && positive(a.id) && positive(a.size_in_bytes) && a.size_in_bytes <= 32 * 1024 * 1024);
  return matches.length === 1 ? matches[0] : null;
}

export function recoveryDecision(run, checkpoint, mainSha) {
  const stop = (reason) => ({ resume: false, reason });
  if (checkpoint?.version !== 1 || checkpoint.attempt !== run.run_attempt ||
      checkpoint.identity?.runId !== String(run.id)) return stop("Checkpoint identity does not match this run attempt.");
  if (!/^[a-f0-9]{40}$/.test(mainSha ?? "") || checkpoint.identity.baseCommit !== mainSha) {
    return stop("main changed; refusing to resume generation against an obsolete revision.");
  }
  if (checkpoint.lastFailure?.retryable !== true || !transientCodes.has(checkpoint.lastFailure.code)) {
    return stop("The failure is not a confirmed temporary model-service error; no automatic rerun.");
  }
  const isNoopPlan = checkpoint.plan?.noop === true;
  const count = checkpoint.plan?.steps?.length ?? 0;
  if ((!count && checkpoint.plan !== null && !isNoopPlan) || (isNoopPlan && count !== 0) || !nonnegative(count) || count > 23 ||
      !Array.isArray(checkpoint.results) || checkpoint.results.length > count) return stop("Invalid saved plan or stage count.");
  const audited = checkpoint.identity.requirementsAuditVersion === 1;
  const scouted = checkpoint.identity.scoutVersion === 1;
  const baseBranch = checkpoint.identity.baseBranch ?? "main";
  if (!validBaseBranch.test(baseBranch)) return stop("Invalid checkpoint base branch.");
  const pendingCandidate = audited ? checkpoint.requirementsAudit?.candidate : null;
  const isPendingNoop = pendingCandidate?.noop === true;
  const pendingCount = pendingCandidate?.steps?.length ?? 0;
  if ((pendingCandidate && !isPendingNoop && (!positive(pendingCount) || pendingCount > 23)) ||
      (isPendingNoop && pendingCount !== 0)) return stop("Invalid pending requirement plan.");
  const budgetedSteps = count || pendingCount || (isNoopPlan || isPendingNoop ? 1 : 0);
  const ceiling = budgetedSteps ? plannedBudget(budgetedSteps, audited, scouted) : (scouted ? scoutPlanningBudget : planningBudget);
  const { limits, usage } = checkpoint.budget ?? {};
  if (!limits || !Array.isArray(usage) || !usage.length || usage.length > hardProjectBudget.calls ||
      Object.keys(hardProjectBudget).some((key) => !positive(limits[key]) || limits[key] > ceiling[key])) {
    return stop("Invalid saved task budget.");
  }
  let input = 0, output = 0;
  for (const [index, row] of usage.entries()) {
    if (row?.call_index !== index + 1 || !positive(row.attempt) || row.attempt > run.run_attempt ||
        !nonnegative(row.reserved_prompt_tokens) || row.reserved_prompt_tokens > 400_000 ||
        !nonnegative(row.reserved_completion_tokens) || row.reserved_completion_tokens > 32_768 ||
        ![row.prompt_tokens, row.completion_tokens].every((n) => n === null || nonnegative(n))) {
      return stop("Invalid saved cumulative usage ledger.");
    }
    input += row.prompt_tokens ?? row.reserved_prompt_tokens;
    output += row.completion_tokens ?? row.reserved_completion_tokens;
  }
  if (usage.length >= limits.calls || input >= limits.promptTokens || output >= limits.completionTokens) {
    return stop("The original task budget is exhausted; recovery cannot reset spending.");
  }
  return { resume: true, reason: "Temporary model failure; reuse saved stages and cumulative budget.",
    completed: checkpoint.results.length, total: count, calls: usage.length };
}

export async function resumeProjectRun({ run, checkpoint, repository, api, sleep = setTimeout, cooldownMs }) {
  if (!eligibleRecoveryRun(run, repository)) return { resume: false, reason: "This source run is not eligible for recovery." };
  const targetBranch = validBaseBranch.test(checkpoint?.identity?.baseBranch ?? "main") ? (checkpoint?.identity?.baseBranch ?? "main") : "main";
  const branchRef = await api("/git/ref/heads/" + targetBranch);
  const decision = recoveryDecision(run, checkpoint, branchRef.object?.sha);
  if (!decision.resume) return decision;
  const retryAfter = checkpoint.lastFailure?.retryAfterMs;
  if (retryAfter !== undefined && (!nonnegative(retryAfter) || retryAfter > 300_000)) {
    return { resume: false, reason: "Invalid saved rate-limit cooldown; refusing automatic recovery." };
  }
  const delay = Math.max(cooldownMs ?? run.run_attempt * 60_000, retryAfter ?? 0);
  console.log("Cooling down for " + delay / 1000 + " seconds before resuming " +
    decision.completed + "/" + decision.total + " saved stages; retaining " + decision.calls + " prior model calls.");
  await sleep(delay);
  // A manual rerun or a new branch revision during cooldown must not trigger a second paid run.
  const current = await api("/actions/runs/" + run.id);
  if (!eligibleRecoveryRun(current, repository) || current.run_attempt !== run.run_attempt || current.path !== run.path) {
    return { resume: false, reason: "The source run already advanced or changed; no duplicate rerun." };
  }
  const latest = await api("/git/ref/heads/" + targetBranch);
  if (latest.object?.sha !== checkpoint.identity.baseCommit) return { resume: false, reason: "main changed during cooldown; recovery stopped." };
  await api("/actions/runs/" + run.id + "/rerun-failed-jobs", { method: "POST" });
  return { ...decision, reason: "Requested attempt " + (run.run_attempt + 1) + " of the same run; no new task or budget." };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const env = process.env, event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
    const run = event.workflow_run, repository = env.GITHUB_REPOSITORY;
    const api = (endpoint, options) => githubJson({ ...env, PROJECT_TEST_TOKEN: env.GH_TOKEN }, endpoint, options);
    if (!eligibleRecoveryRun(run, repository)) {
      console.log("Source run is not eligible for automatic project recovery.");
    } else if (process.argv[2] === "inspect") {
      const fresh = await api("/actions/runs/" + run.id);
      if (eligibleRecoveryRun(fresh, repository) && fresh.run_attempt === run.run_attempt && fresh.path === run.path) {
        const data = await api("/actions/runs/" + run.id + "/artifacts?per_page=100");
        const artifact = checkpointArtifact(run, data.artifacts ?? []);
        if (artifact) fs.appendFileSync(env.GITHUB_OUTPUT, "artifact_id=" + artifact.id + "\n");
        else console.log("No unique, unexpired checkpoint artifact; recovery stopped without model calls.");
      }
    } else if (process.argv[2] === "resume") {
      const checkpoint = readCheckpoint(path.join(env.RUNNER_TEMP, "project-recovery", "project-checkpoint.json"));
      const result = await resumeProjectRun({ run, checkpoint, repository, api });
      console.log(result.reason);
      if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY,
        "Project recovery for [source run](https://github.com/" + repository + "/actions/runs/" + run.id + "): " + result.reason + "\n");
    } else throw new Error("Unknown project recovery operation.");
  } catch (error) {
    console.error("Project recovery stopped:", error.message);
    process.exitCode = 1;
  }
}
