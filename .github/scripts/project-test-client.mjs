import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { setTimeout } from "node:timers/promises";
import { spawnSync } from "node:child_process";
import { stageProject, checkProjectSyntax } from "./project-policy.mjs";
import { patchDigest } from "./project-validation.mjs";

export async function githubJson(env, endpoint, { method = "GET", body } = {}) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPOSITORY ?? "")) throw new Error("Invalid project repository.");
  const response = await fetch("https://api.github.com/repos/" + env.GITHUB_REPOSITORY + endpoint, {
    method, headers: { Accept: "application/vnd.github+json", Authorization: "Bearer " + env.PROJECT_TEST_TOKEN,
      "Content-Type": "application/json", "X-GitHub-Api-Version": "2022-11-28" },
    ...(body ? { body: JSON.stringify(body) } : {}), redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error("GitHub project test service returned HTTP " + response.status + ".");
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

export function artifactClient(env) {
  const require = createRequire(path.join(env.PROJECT_ARTIFACT_SDK, "package.json"));
  const { DefaultArtifactClient } = require("@actions/artifact");
  return new DefaultArtifactClient();
}

export function createCandidatePatch(workspace, candidate, file) {
  const index = file + ".index";
  const old = process.env.GIT_INDEX_FILE;
  process.env.GIT_INDEX_FILE = index;
  try {
    stageProject(workspace, candidate);
    checkProjectSyntax(workspace);
    const result = spawnSync("git", ["diff", "--cached", "--binary", "--no-renames"], {
      cwd: workspace, maxBuffer: 32 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) throw new Error("Cannot create the candidate project patch.");
    fs.writeFileSync(file, result.stdout);
    return patchDigest(result.stdout);
  } finally {
    if (old === undefined) delete process.env.GIT_INDEX_FILE; else process.env.GIT_INDEX_FILE = old;
  }
}

export function projectTestController(env, { client, api, sleep = setTimeout, maxPolls = 150 } = {}) {
  client ??= artifactClient(env);
  api ??= (endpoint, options) => githubJson(env, endpoint, options);
  const parentId = env.GITHUB_RUN_ID, attempt = env.GITHUB_RUN_ATTEMPT;
  const baseBranch = env.PROJECT_BASE_BRANCH || "main";
  if (!/^[1-9]\d*$/.test(parentId ?? "") || !/^[1-3]$/.test(attempt ?? "") ||
      !/^[a-f0-9]{40}$/.test(env.PROJECT_BASE_COMMIT ?? "") ||
      !/^(?:main|preview\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.test(baseBranch)) throw new Error("Invalid project test identity.");
  const [owner, repository] = env.GITHUB_REPOSITORY.split("/");
  return async ({ projectDir, acceptanceContract, repairCount, repair }) => {
    let checks = 0;
    for (;;) {
      const round = checks++;
      if (round > 2) throw new Error("Project validation exceeded its three-check limit.");
      const main = await api("/git/ref/heads/" + baseBranch);
      if (main.object?.sha !== env.PROJECT_BASE_COMMIT) throw new Error("main changed; refusing paid repairs against an obsolete source revision.");
      const dir = path.join(env.RUNNER_TEMP, "project-validation-" + round);
      fs.mkdirSync(dir, { recursive: true });
      const patch = path.join(dir, "site.patch");
      const digest = createCandidatePatch(env.GITHUB_WORKSPACE, projectDir, patch);
      if (!fs.statSync(patch).size) return;
      const inputs = [patch];
      if (acceptanceContract) {
        const contractFile = path.join(dir, "contract.json");
        fs.writeFileSync(contractFile, JSON.stringify({ ...acceptanceContract, patch_sha: digest }));
        inputs.push(contractFile);
      }
      const artifact = await client.uploadArtifact("project-test-input-" + attempt + "-" + round, inputs, dir, { retentionDays: 7 });
      if (!Number.isSafeInteger(artifact.id) || artifact.id < 1) throw new Error("Candidate patch upload failed.");
      const title = "Project validation " + parentId + "/" + attempt + "/" + round;
      await api("/actions/workflows/test-project.yml/dispatches", { method: "POST", body: { ref: "main", inputs: {
        source_run_id: parentId, source_attempt: attempt, round: String(round), artifact_id: String(artifact.id),
        base_commit: env.PROJECT_BASE_COMMIT, ...(baseBranch !== "main" ? { base_branch: baseBranch } : {}),
      } } });
      let run;
      for (let poll = 0; poll < maxPolls; poll++) {
        if (run?.id) run = await api("/actions/runs/" + run.id);
        else {
          const rows = await api("/actions/workflows/test-project.yml/runs?event=workflow_dispatch&per_page=50");
          run = rows.workflow_runs?.find((row) => row.display_title === title);
        }
        if (run && run.head_sha !== env.PROJECT_BASE_COMMIT) throw new Error("main changed before project tests started.");
        if (run?.status === "completed") break;
        await sleep(8_000);
      }
      if (run?.status !== "completed") throw new Error("Independent project tests did not finish within their wait budget; checkpoint retained.");
      const listing = await api("/actions/runs/" + run.id + "/artifacts?per_page=100");
      const reportArtifact = listing.artifacts?.find((item) => item.name === "project-report-" + parentId + "-" + attempt + "-" + round && !item.expired);
      if (!reportArtifact || reportArtifact.size_in_bytes > 128 * 1024) throw new Error("Independent project tests did not produce a valid report.");
      const downloaded = await client.downloadArtifact(reportArtifact.id, { path: dir, findBy: {
        token: env.PROJECT_TEST_TOKEN, workflowRunId: run.id, repositoryOwner: owner, repositoryName: repository,
      } });
      if (downloaded.digestMismatch) throw new Error("Project test report artifact integrity check failed.");
      const reportFile = path.join(dir, "validation.json");
      if (fs.lstatSync(reportFile).isSymbolicLink() || fs.statSync(reportFile).size > 64 * 1024) throw new Error("Invalid project report file.");
      const report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
      if (report.version !== 1 || report.source_run_id !== parentId || report.source_attempt !== attempt || report.round !== round ||
          report.base_commit !== env.PROJECT_BASE_COMMIT || report.patch_sha !== digest || typeof report.passed !== "boolean" ||
          typeof report.repairable !== "boolean" || typeof report.diagnostics !== "string" || report.diagnostics.length > 12000 ||
          !["apply", "policy", "syntax", "contracts", "browser", "node_tests", "python_tests", "site", "complete"].includes(report.phase) ||
          (acceptanceContract && report.audit_digest !== acceptanceContract.audit_digest && ["complete", "node_tests", "browser", "python_tests", "site"].includes(report.phase)) ||
          (report.passed && report.phase !== "complete")) {
        throw new Error("Project test report does not match the current task, attempt or patch.");
      }
      if (report.passed) { console.log("Independent project tests passed after " + repairCount() + " repair round(s)."); return report; }
      if (!report.repairable || repairCount() >= 2) {
        const error = new Error("模型调用失败：项目检查未通过（" + String(report.phase).replace(/[^a-z_]/g, "") +
          "；已执行 " + repairCount() + " 轮功能修复）。诊断已保存到独立测试运行 " + run.id + "，本次禁止发布。");
        error.modelFailureCode = "project_tests_failed";
        error.validationReport = { ...report, validation_run_id: run.id };
        throw error;
      }
      console.warn("Project tests failed; repairing sources or strictly guarded new-test harnesses after check " + round +
        ". Existing tests and assertion contracts remain locked.");
      try { await repair(report); }
      catch (error) { error.validationReport = { ...report, validation_run_id: run.id }; throw error; }
    }
  };
}
