import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import { projectWebGraph } from "./project-contracts.mjs";
import { validateFrameworkFields } from "./project-profiles.mjs";
import { validateBindings, requirementDigest } from "./project-requirements.mjs";
import { checkProjectIndex, checkProjectSyntax, isProjectPath } from "./project-policy.mjs";
import { runProjectTests, isProjectNodeTest } from "./run-project-tests.mjs";

export function patchDigest(bytes) { return createHash("sha256").update(bytes).digest("hex"); }

export function safeDiagnostics(value) {
  const text = String(value).replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|Bearer\s+\S+|https:\/\/api\.telegram\.org\/bot[^\s/]+)/gi, "[REDACTED]")
    .replace(/((?:api[_-]?key|password|secret|access[_-]?token)\s*[:=]\s*)["']?[^\s"',;}]{16,}/gi, "$1[REDACTED]");
  const lines = text.split(/\r?\n/), selected = new Set();
  // A nested validator may already have selected TAP context. Keep explicit
  // failure reports intact instead of selecting the remaining passing records
  // and discarding the assertion that caused the phase to fail.
  if (/Tracked Node project tests failed/i.test(text) &&
      !/^\s*not ok(?:\s|$)/m.test(text) && !/failureType:|AssertionError|expected:|actual:/i.test(text)) {
    return text.slice(0, 12_000);
  }
  // Reports are passed through this function repeatedly. Preserve every phase,
  // rather than allowing TAP selection to discard later browser evidence.
  if (/^\[(?:node_tests|browser|contracts|syntax|python_tests|site|policy|apply)\]$/m.test(text)) {
    const parts = text.split(/(?=^\[(?:node_tests|browser|contracts|syntax|python_tests|site|policy|apply)\]$)/m).filter((s) => s.trim());
    const limit = Math.floor(12000 / parts.length);
    return parts.map((s) => s.trimEnd().slice(0, limit - 1)).join("\n");
  }
  const tapFailures = lines.flatMap((line, index) => /^\s*not ok(?:\s|$)/.test(line) ? [index] : []);
  // Passing TAP descriptions can themselves contain "failed", "Error", etc.
  // Prefer actual failing records so they retain the diagnostic byte budget.
  for (const index of tapFailures) {
    for (let j = Math.max(0, index - 1); j < Math.min(lines.length, index + 100); j++) {
      if (j > index && /^\s*(?:# Subtest:|(?:not )?ok\s+\d+(?:\s|$))/.test(lines[j])) break;
      selected.add(j);
      if (j > index && /^\s*\.\.\.\s*$/.test(lines[j])) break;
    }
  }
  for (let i = 0; i < lines.length; i++) {
    if (tapFailures.length) break;
    if (/^\s*(?:# Subtest:|ok\s+\d+(?:\s|$))/.test(lines[i])) continue;
    if (/failureType:|error:|SyntaxError|AssertionError|Traceback|\bFAILED\b|Error:|validation failed/i.test(lines[i])) {
      for (let j = Math.max(0, i - 2); j < Math.min(lines.length, i + 22); j++) selected.add(j);
    }
  }
  const summary = selected.size ? [...selected].sort((a, b) => a - b).map((i) => lines[i]).join("\n") : lines.slice(-70).join("\n");
  return summary.slice(0, 12_000);
}

function run(cwd, binary, args, extraEnv = {}) {
  const result = spawnSync(binary, args, { cwd, env: { ...process.env, ...extraEnv }, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 180_000 });
  if (result.error || result.status !== 0) throw new Error((result.stderr ?? "") + (result.stdout ?? "") +
    (result.error ? "\n" + result.error.name : ""));
}

export function validateProject({ cwd, patchPath, reportPath, contractPath, metadata = {}, tests = runProjectTests,
  browserArtifactsDir = path.join(path.dirname(reportPath), "browser") } = {}) {
  const report = { version: 1, ...metadata, patch_sha: patchDigest(fs.readFileSync(patchPath)),
    passed: false, repairable: false, phase: "apply", diagnostics: "", test_files: [] };
  const failures = [];
  try {
    run(cwd, "git", ["apply", "--index", "--whitespace=nowarn", patchPath]);
    report.phase = "policy";
    const changed = checkProjectIndex(cwd);
    report.phase = "syntax";
    checkProjectSyntax(cwd);
    report.phase = "policy";
    let bindings = [];
    if (contractPath && fs.existsSync(contractPath)) {
      const stat = fs.lstatSync(contractPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 128 * 1024) throw new Error("Invalid acceptance contract file");
      const contract = JSON.parse(fs.readFileSync(contractPath, "utf8"));
      validateFrameworkFields(contract);
      if (contract.patch_sha !== report.patch_sha || contract.audit_digest !== requirementDigest(contract)) throw new Error("Acceptance contract does not match candidate patch or audit");
      bindings = validateBindings(contract.bindings);
      report.audit_digest = contract.audit_digest;
    }
    report.phase = "contracts";
    const graph = projectWebGraph(cwd, [...changed, ...bindings.map((b) => b.page)]);
    report.phase = "node_tests";
    report.test_files = spawnSync("git", ["ls-files", "-z"], { cwd, encoding: "utf8" }).stdout?.split("\0")
      .filter((name) => isProjectPath(name) && isProjectNodeTest(name)).slice(0, 100) ?? [];
    try { report.test_files = tests(cwd).testFiles.filter(isProjectPath); }
    catch (error) {
      failures.push({ phase: "node_tests", diagnostics: safeDiagnostics(error.message),
        repairable: /^Tracked Node project tests failed/.test(error.message) });
    }
    const python = process.platform === "win32" ? "python" : "python3";
    if (fs.existsSync(path.join(cwd, ".github/scripts/test_validate_site.py"))) {
      report.phase = "python_tests";
      run(cwd, python, ["-B", "-m", "unittest", "discover", "-s", ".github/scripts", "-p", "test_validate_site.py"]);
    }
    if (fs.existsSync(path.join(cwd, ".github/scripts/validate-site.py"))) {
      report.phase = "site";
      run(cwd, python, ["-B", ".github/scripts/validate-site.py", ".", "."]);
    }
    if (graph.pages.length) {
      report.phase = "browser";
      const input = path.join(path.dirname(reportPath), "browser-input.json");
      fs.mkdirSync(path.dirname(input), { recursive: true });
      fs.writeFileSync(input, JSON.stringify({ changed, bindings }));
      run(cwd, process.execPath, [fileURLToPath(new URL("./project-browser.mjs", import.meta.url)), input],
        { PROJECT_BROWSER_ARTIFACTS: browserArtifactsDir });
      report.browser = { passed: true, pages: graph.pages };
    }
    report.passed = failures.length === 0;
    report.phase = report.passed ? "complete" : failures[0].phase;
  } catch (error) {
    report.diagnostics = safeDiagnostics(error.message);
    if (["syntax", "contracts", "browser", "python_tests", "site"].includes(report.phase)) report.repairable = true;
    if (report.phase === "browser") report.repairable = /Browser acceptance failed:/.test(error.message);
    if (report.phase === "browser") report.browser = { passed: false };
    failures.push({ phase: report.phase, diagnostics: report.diagnostics, repairable: report.repairable });
  }
  if (failures.length) {
    report.passed = false;
    report.phase = failures[0].phase;
    report.repairable = failures.every((failure) => failure.repairable);
    const limit = Math.floor(11800 / failures.length);
    report.diagnostics = failures.map((failure) => "[" + failure.phase + "]\n" + failure.diagnostics.slice(0, limit)).join("\n").slice(0, 12000);
  }
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(report));
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const report = validateProject({ cwd: process.cwd(), patchPath: path.join(env.RUNNER_TEMP, "project-patch/site.patch"),
    reportPath: path.join(env.RUNNER_TEMP, "project-report/validation.json"), contractPath: path.join(env.RUNNER_TEMP, "project-patch/contract.json"), browserArtifactsDir: env.PROJECT_BROWSER_ARTIFACTS, metadata: {
      source_run_id: env.SOURCE_RUN_ID, source_attempt: env.SOURCE_ATTEMPT, round: Number(env.VALIDATION_ROUND),
      base_commit: env.BASE_COMMIT,
    } });
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, "passed=" + report.passed + "\n");
  console.log(JSON.stringify({ passed: report.passed, phase: report.phase, repairable: report.repairable }));
  if (!report.passed) console.error(report.diagnostics);
}
