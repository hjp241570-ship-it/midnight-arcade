import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createCandidatePatch, githubJson, projectTestController } from "./project-test-client.mjs";
import { projectFiles, projectTarget } from "./project-policy.mjs";

export const defaultSandboxImage = "mcr.microsoft.com/playwright:v1.58.2-noble";
const validBaseBranch = /^(?:main|preview\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;

export function candidateRequiresNetworkInstall(candidateDir) {
  for (const rel of projectFiles(candidateDir).filter((name) => path.posix.basename(name) === "package.json")) {
    try {
      const manifest = JSON.parse(fs.readFileSync(projectTarget(candidateDir, rel).target, "utf8"));
      for (const key of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
        if (manifest?.[key] && typeof manifest[key] === "object" && Object.keys(manifest[key]).length > 0) {
          return true;
        }
      }
    } catch {
      return true;
    }
  }
  return false;
}

export function buildSandboxDockerArgs({ image = defaultSandboxImage, workspaceDir, browserRuntimeDir, ioDir, metadata, uid, gid }) {
  const args = [
    "run", "--rm",
    "--network", "none",
    "--ipc=host",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--tmpfs", "/tmp:rw,nosuid,size=512m",
  ];
  if (Number.isInteger(uid) && Number.isInteger(gid) && uid >= 0 && gid >= 0) {
    args.push("--user", uid + ":" + gid);
  }
  // Never pass host process.env: only explicit public task metadata enters the container.
  const safeEnv = {
    HOME: "/tmp",
    PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    SOURCE_RUN_ID: String(metadata.source_run_id),
    SOURCE_ATTEMPT: String(metadata.source_attempt),
    VALIDATION_ROUND: String(metadata.round),
    BASE_COMMIT: String(metadata.base_commit),
    RUNNER_TEMP: "/sandbox-io",
    PROJECT_BROWSER_RUNTIME: "/browser-runtime",
    PLAYWRIGHT_BROWSERS_PATH: "/ms-playwright",
    PROJECT_BROWSER_ARTIFACTS: "/sandbox-io/project-browser-report",
  };
  for (const [key, value] of Object.entries(safeEnv)) {
    args.push("-e", key + "=" + value);
  }
  args.push(
    "-v", path.resolve(workspaceDir) + ":/workspace:rw",
    "-v", path.resolve(browserRuntimeDir) + ":/browser-runtime:ro",
    "-v", path.resolve(ioDir) + ":/sandbox-io:rw",
    "-w", "/workspace",
    image,
    "node", ".github/scripts/project-validation.mjs",
  );
  return args;
}

export function dockerSandboxAvailable(env, execImpl = spawnSync) {
  if (env.PROJECT_VALIDATION_MODE === "remote") return false;
  const runtimeDir = env.PROJECT_BROWSER_RUNTIME;
  if (!runtimeDir || !fs.existsSync(path.join(runtimeDir, "package.json"))) return false;
  const image = env.PROJECT_SANDBOX_IMAGE || defaultSandboxImage;
  const probe = execImpl("docker", ["image", "inspect", image], { stdio: "ignore", timeout: 10_000 });
  return !probe.error && probe.status === 0;
}

export function localSandboxTestController(env, { api, execImpl = spawnSync, fallback } = {}) {
  api ??= (endpoint, options) => githubJson(env, endpoint, options);
  fallback ??= () => projectTestController(env, { api });
  const parentId = env.GITHUB_RUN_ID, attempt = env.GITHUB_RUN_ATTEMPT;
  const baseBranch = env.PROJECT_BASE_BRANCH || "main";
  if (!/^[1-9]\d*$/.test(parentId ?? "") || !/^[1-3]$/.test(attempt ?? "") ||
      !/^[a-f0-9]{40}$/.test(env.PROJECT_BASE_COMMIT ?? "") || !validBaseBranch.test(baseBranch)) {
    throw new Error("Invalid project test identity.");
  }
  const image = env.PROJECT_SANDBOX_IMAGE || defaultSandboxImage;
  return async ({ projectDir, acceptanceContract, repairCount, repair }) => {
    if (candidateRequiresNetworkInstall(projectDir)) {
      console.log("Candidate requires npm dependency installation; delegating to remote isolated workflow.");
      return fallback()({ projectDir, acceptanceContract, repairCount, repair });
    }
    let checks = 0;
    for (;;) {
      const round = checks++;
      if (round > 2) throw new Error("Project validation exceeded its three-check limit.");
      const branchRef = await api("/git/ref/heads/" + baseBranch);
      if (branchRef.object?.sha !== env.PROJECT_BASE_COMMIT) {
        throw new Error(baseBranch + " changed; refusing paid repairs against an obsolete source revision.");
      }
      const roundRoot = path.join(env.RUNNER_TEMP, "project-sandbox-" + attempt + "-" + round);
      const workspaceClone = path.join(roundRoot, "workspace");
      const ioDir = path.join(roundRoot, "io");
      const patchDir = path.join(ioDir, "project-patch");
      const reportDir = path.join(ioDir, "project-report");
      const browserDir = path.join(ioDir, "project-browser-report");
      fs.rmSync(roundRoot, { recursive: true, force: true });
      fs.mkdirSync(patchDir, { recursive: true });
      fs.mkdirSync(reportDir, { recursive: true });
      fs.mkdirSync(browserDir, { recursive: true });

      const patchFile = path.join(patchDir, "site.patch");
      const digest = createCandidatePatch(env.GITHUB_WORKSPACE, projectDir, patchFile);
      if (!fs.statSync(patchFile).size) return;
      if (acceptanceContract) {
        fs.writeFileSync(path.join(patchDir, "contract.json"), JSON.stringify({ ...acceptanceContract, patch_sha: digest }));
      }

      // Clone baseline repository cleanly and strip remotes so zero git credentials or URLs exist inside the sandbox.
      const cloned = execImpl("git", ["clone", "--quiet", "--no-hardlinks", env.GITHUB_WORKSPACE, workspaceClone], {
        encoding: "utf8", timeout: 60_000,
      });
      if (cloned.error || cloned.status !== 0) throw new Error("Cannot prepare isolated sandbox workspace.");
      const checkedOut = execImpl("git", ["checkout", "--quiet", "--detach", env.PROJECT_BASE_COMMIT], {
        cwd: workspaceClone, encoding: "utf8", timeout: 30_000,
      });
      if (checkedOut.error || checkedOut.status !== 0) throw new Error("Cannot checkout baseline commit in sandbox workspace.");
      execImpl("git", ["remote", "remove", "origin"], { cwd: workspaceClone, stdio: "ignore", timeout: 10_000 });

      const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
      const gid = typeof process.getgid === "function" ? process.getgid() : undefined;
      const dockerArgs = buildSandboxDockerArgs({
        image,
        workspaceDir: workspaceClone,
        browserRuntimeDir: env.PROJECT_BROWSER_RUNTIME,
        ioDir,
        metadata: { source_run_id: parentId, source_attempt: attempt, round, base_commit: env.PROJECT_BASE_COMMIT },
        uid,
        gid,
      });
      const startedAt = Date.now();
      const result = execImpl("docker", dockerArgs, {
        cwd: workspaceClone,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", DOCKER_HOST: process.env.DOCKER_HOST ?? "" },
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: 10 * 60_000,
      });
      if (result.error) throw new Error("Sandbox container execution failed: " + result.error.message);
      const reportFile = path.join(reportDir, "validation.json");
      if (!fs.existsSync(reportFile) || fs.lstatSync(reportFile).isSymbolicLink() || fs.statSync(reportFile).size > 64 * 1024) {
        throw new Error("Sandbox validation did not produce a valid report (exit " + result.status + ").");
      }
      const report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
      if (report.version !== 1 || report.source_run_id !== parentId || report.source_attempt !== attempt || report.round !== round ||
          report.base_commit !== env.PROJECT_BASE_COMMIT || report.patch_sha !== digest || typeof report.passed !== "boolean" ||
          typeof report.repairable !== "boolean" || typeof report.diagnostics !== "string" || report.diagnostics.length > 12000 ||
          !["apply", "policy", "syntax", "contracts", "browser", "node_tests", "python_tests", "site", "complete"].includes(report.phase) ||
          (acceptanceContract && report.audit_digest !== acceptanceContract.audit_digest && ["complete", "node_tests", "browser", "python_tests", "site"].includes(report.phase)) ||
          (report.passed && report.phase !== "complete")) {
        throw new Error("Project sandbox report does not match the current task, attempt or patch.");
      }
      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
      if (report.passed) {
        if (fs.existsSync(path.join(browserDir, "browser.json"))) report.browserArtifactsDir = browserDir;
        console.log("Local secretless container validation passed in " + elapsedSec + "s after " + repairCount() + " repair round(s).");
        return report;
      }
      if (!report.repairable || repairCount() >= 2) {
        const error = new Error("模型调用失败：项目检查未通过（" + String(report.phase).replace(/[^a-z_]/g, "") +
          "；已执行 " + repairCount() + " 轮功能修复）。无网沙盒诊断已完成，本次禁止发布。");
        error.modelFailureCode = "project_tests_failed";
        error.validationReport = { ...report, validation_run_id: Number(parentId) };
        throw error;
      }
      console.warn("Local sandbox check " + round + " failed in " + elapsedSec +
        "s (" + report.phase + "); repairing sources or guarded new-test harnesses.");
      try { await repair(report); }
      catch (error) { error.validationReport = { ...report, validation_run_id: Number(parentId) }; throw error; }
      if (candidateRequiresNetworkInstall(projectDir)) {
        return fallback()({ projectDir, acceptanceContract, repairCount, repair });
      }
    }
  };
}

export function createProjectTestController(env, options = {}) {
  if (dockerSandboxAvailable(env, options.execImpl)) {
    return localSandboxTestController(env, options);
  }
  return projectTestController(env, options);
}
