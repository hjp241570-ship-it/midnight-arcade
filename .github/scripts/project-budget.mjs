import fs from "node:fs";
import { hardProjectBudget, planningBudget, scoutPlanningBudget } from "./project-checkpoint.mjs";

export function safeSummary(value, fallback = "完成项目代码更新") {
  return typeof value === "string" && value.trim()
    ? value.replace(/[\r\n\x00-\x1f\x7f]+/g, " ").trim().slice(0, 120) : fallback;
}

export function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function checkLimit(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError("Invalid project " + label + " budget.");
  return value;
}

export function configureBudget(budget, defaults) {
  budget.limits = { ...defaults, ...budget.overrides };
  for (const key of Object.keys(hardProjectBudget)) {
    checkLimit(budget.limits[key], key);
    if (budget.limits[key] > hardProjectBudget[key]) throw new Error("Project budget exceeds its hard ceiling.");
  }
}

export function makeBudget(limits, taskId, githubOutput, attempt, { scouted = false } = {}) {
  const budget = { overrides: limits ?? {}, taskId, githubOutput, attempt, calls: 0, input: 0, output: 0,
    inputReserve: 0, outputReserve: 0, plannedSteps: 0, completedSteps: 0, usage: [], pitfalls: [], persist: () => {} };
  configureBudget(budget, scouted ? scoutPlanningBudget : planningBudget);
  return budget;
}

export function restoreBudget(budget, saved) {
  if (!saved || !Array.isArray(saved.usage) || saved.usage.length > 48 ||
      JSON.stringify(saved.limits) !== JSON.stringify(budget.limits)) throw new Error("Checkpoint budget does not match the authorized plan.");
  for (const [index, row] of saved.usage.entries()) {
    if (row?.call_index !== index + 1 || !Number.isSafeInteger(row.attempt) || row.attempt < 1 || row.attempt >= budget.attempt ||
        ![row.prompt_tokens, row.completion_tokens].every((n) => n === null || tokenCount(n) !== null) ||
        tokenCount(row.reserved_prompt_tokens) === null || tokenCount(row.reserved_completion_tokens) === null ||
        row.reserved_prompt_tokens > 400_000 || row.reserved_completion_tokens > 32_768) throw new Error("Invalid checkpoint usage ledger.");
    budget.calls++;
    budget.input += row.prompt_tokens ?? row.reserved_prompt_tokens;
    budget.output += row.completion_tokens ?? row.reserved_completion_tokens;
    if (row.prompt_tokens === null) budget.inputReserve += row.reserved_prompt_tokens;
    if (row.completion_tokens === null) budget.outputReserve += row.reserved_completion_tokens;
  }
  budget.usage = saved.usage;
  if (budget.calls > budget.limits.calls || budget.input > budget.limits.promptTokens || budget.output > budget.limits.completionTokens) {
    throw new Error("Saved project budget has been exhausted; a rerun cannot reset its cost ceiling.");
  }
}

export function budgetError(budget, kind) {
  const labels = { calls: "调用次数", input: "输入 token", output: "输出 token" };
  const legacy = { calls: "model call budget", input: "prompt token budget", output: "completion token budget" };
  const used = kind === "calls" ? budget.calls : budget[kind];
  const limit = budget.limits[kind === "calls" ? "calls" : kind === "input" ? "promptTokens" : "completionTokens"];
  const reserve = kind === "calls" ? 0 : budget[kind + "Reserve"];
  const message = "模型调用失败：项目" + labels[kind] + "预算不足（" + legacy[kind] +
    "；已知 " + (used - reserve) + " + 未知用量预留 " + reserve + " = " + used + "/" + limit +
    "；已完成 " + budget.completedSteps + "/" + budget.plannedSteps + " 步；调用 " + budget.calls + "/" + budget.limits.calls +
    "）。本次未发布，请缩小任务或调整项目预算后重新提交。";
  return Object.assign(new Error(message), { modelFailureCode: "project_budget_exceeded" });
}

export function reportUsage(budget, modelId) {
  const sum = (key) => {
    const known = budget.usage.map((row) => tokenCount(row[key])).filter((value) => value !== null);
    return known.length ? known.reduce((a, b) => a + b, 0) : null;
  };
  console.log(JSON.stringify({
    event: "evolve_task_usage", task_id: budget.taskId, model_id: modelId, calls: budget.calls,
    prompt_tokens: sum("prompt_tokens"), prompt_cache_hit_tokens: sum("prompt_cache_hit_tokens"),
    prompt_cache_miss_tokens: sum("prompt_cache_miss_tokens"), completion_tokens: sum("completion_tokens"),
    budget_limits: budget.limits, prompt_budget_used: budget.input, completion_budget_used: budget.output,
    reserved_unknown_prompt_tokens: budget.inputReserve, reserved_unknown_completion_tokens: budget.outputReserve,
    planned_steps: budget.plannedSteps, completed_steps: budget.completedSteps,
    usage_unknown_calls: budget.usage.filter((row) => row.prompt_tokens === null || row.completion_tokens === null).length,
    usage_calls: budget.usage, run_attempt: budget.attempt, repair_rounds: budget.repairRounds ?? 0,
    ...(Array.isArray(budget.pitfalls) && budget.pitfalls.length ? { pitfalls: budget.pitfalls } : {}),
  }));
  if (budget.githubOutput) {
    fs.appendFileSync(budget.githubOutput, "model_usage=" + JSON.stringify(budget.usage.filter((row) => row.attempt === budget.attempt)) + "\n");
    if (Array.isArray(budget.pitfalls) && budget.pitfalls.length) {
      fs.appendFileSync(budget.githubOutput, "pitfall_events=" + JSON.stringify(budget.pitfalls) + "\n");
    }
  }
}
