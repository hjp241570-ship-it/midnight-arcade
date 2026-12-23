import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { evolveProject } from "./evolve-project.mjs";
import { snapshotProject } from "./project-policy.mjs";
import { createCandidatePatch, projectTestController } from "./project-test-client.mjs";
import { safeDiagnostics } from "./project-validation.mjs";

export const autonomousCases = JSON.parse(fs.readFileSync(new URL("../fixtures/autonomous-task-cases.json", import.meta.url), "utf8"));

export async function runAutonomousTask(env, { engine = evolveProject, controller } = {}) {
  if (!Object.hasOwn(autonomousCases, env.AUTONOMOUS_CASE ?? "") || !/^[a-f0-9]{40}$/.test(env.FROZEN_SHA ?? "") ||
      env.FROZEN_SHA !== env.GITHUB_SHA || !/^[1-9]\d*$/.test(env.GITHUB_RUN_ID ?? "")) {
    throw new Error("Autonomous verification requires a named fresh case and exact frozen workflow version.");
  }
  const output = path.join(env.RUNNER_TEMP, "autonomous-result");
  const candidate = path.join(env.RUNNER_TEMP, "autonomous-candidate");
  const checkpoint = path.join(env.RUNNER_TEMP, "project-checkpoint/checkpoint.json");
  fs.mkdirSync(output, { recursive: true });
  snapshotProject(env.GITHUB_WORKSPACE, candidate);
  const selected = autonomousCases[env.AUTONOMOUS_CASE];
  const slug = "autonomy-" + env.AUTONOMOUS_CASE + "-" + env.GITHUB_RUN_ID;
  const pageName = "games/" + slug + ".html", testName = "tests/" + slug + ".test.mjs";
  const prompt = selected.request + "规范页面为" + pageName + "，规范测试为" + testName + "。其它文件统一使用" + slug + "前缀，样式放css/、控制器与纯规则放js/，docs/写规则说明，在首页添加指向规范页面的入口。" +
    "先固定跨文件接口和规则契约，分4至6阶段实现。保留既有游戏、测试和配置，不得改已有测试、工作流、密钥或依赖。测试必须保留精确断言；不得使用任何历史任务专用补丁。";
  const record = { version: 1, case: env.AUTONOMOUS_CASE, title: selected.title, frozen_sha: env.FROZEN_SHA,
    source_run_id: env.GITHUB_RUN_ID, model: env.AUTONOMOUS_MODEL,
    task_sha256: createHash("sha256").update(prompt).digest("hex"), task: prompt,
    status: "running", human_interventions: 0, reviewed_repairs: false, max_functional_repairs: 2,
    failed_checks: [], final_report: null };
  fs.writeFileSync(path.join(output, "result.json"), JSON.stringify(record, null, 2));
  let failure;
  try {
    const remote = controller ?? projectTestController({ ...env, PROJECT_BASE_COMMIT: env.FROZEN_SHA });
    record.summary = await engine({ projectDir: candidate, prompt, modelId: env.AUTONOMOUS_MODEL, env,
      runId: env.GITHUB_RUN_ID, runAttempt: Number(env.GITHUB_RUN_ATTEMPT ?? 1), baseCommit: env.FROZEN_SHA,
      checkpointPath: checkpoint,
      testController: async (context) => {
        const report = await remote({ ...context, repair: async (report) => {
          record.failed_checks.push({ phase: report.phase, patch_sha: report.patch_sha,
            diagnostics: safeDiagnostics(report.diagnostics), browser: report.browser ?? null });
          return context.repair(report);
        } });
        if (!report?.passed || report.phase !== "complete") throw new Error("No independent passing acceptance report");
        record.final_report = report;
      } });
    for (const name of [pageName, testName, "index.html"]) if (!fs.existsSync(path.join(candidate, name))) {
      throw new Error("Required frontend product is missing: " + name);
    }
    const homepage = fs.readFileSync(path.join(candidate, "index.html"), "utf8");
    const linked = [...homepage.matchAll(/\bhref\s*=\s*["']([^"']+)["']/gi)].some((match) => {
      try { return new URL(match[1], "https://verification.invalid/").pathname === "/" + pageName; } catch { return false; }
    });
    if (!linked) throw new Error("Required homepage integration is missing");
    const digest = createCandidatePatch(env.GITHUB_WORKSPACE, candidate, path.join(output, "site.patch"));
    if (digest !== record.final_report?.patch_sha) throw new Error("Candidate changed after independent acceptance");
    record.status = "passed";
  } catch (error) {
    failure = error;
    record.status = "failed";
    record.failure = { code: error.modelFailureCode ?? error.name, message: safeDiagnostics(error.message) };
    if (error.validationReport) record.final_failed_report = { phase: error.validationReport.phase,
      diagnostics: safeDiagnostics(error.validationReport.diagnostics), patch_sha: error.validationReport.patch_sha,
      browser: error.validationReport.browser ?? null, validation_run_id: error.validationReport.validation_run_id };
    if (error.repairDiagnosis) record.terminal_diagnosis = Object.fromEntries(Object.entries(error.repairDiagnosis)
      .map(([key, value]) => [key, safeDiagnostics(value)]));
    try { createCandidatePatch(env.GITHUB_WORKSPACE, candidate, path.join(output, "site.patch")); }
    catch { record.candidate_export_failed = true; }
  } finally {
    if (fs.existsSync(checkpoint)) {
      const saved = JSON.parse(fs.readFileSync(checkpoint, "utf8"));
      fs.copyFileSync(checkpoint, path.join(output, "checkpoint.json"));
      record.completed_stages = saved.results?.length ?? 0;
      record.planned_stages = saved.plan?.steps?.length ?? 0;
      record.model_calls = saved.budget?.usage?.length ?? 0;
      record.repair_history = (saved.repairResults ?? []).map((r) => ({ summary: r.summary, diagnosis: r.diagnosis }));
      record.functional_repairs_started = saved.repairRounds ?? 0;
    }
    fs.writeFileSync(path.join(output, "result.json"), JSON.stringify(record, null, 2));
  }
  return { record, failure };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { record } = await runAutonomousTask(process.env);
    console.log("Autonomous verification: " + record.status + "; no human product edits or reviewed patches.");
    if (record.status !== "passed") process.exitCode = 1;
  } catch (error) { console.error("Autonomous setup stopped:", safeDiagnostics(error.message)); process.exitCode = 1; }
}
