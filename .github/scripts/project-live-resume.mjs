import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { snapshotProject, projectTarget, validateProjectText, validateProjectSource } from "./project-policy.mjs";
import { readCheckpoint, writeCheckpoint } from "./project-checkpoint.mjs";
import { createCandidatePatch } from "./project-test-client.mjs";

const recipesDir = fileURLToPath(new URL("../fixtures/real-task-repairs/", import.meta.url));
const hash = (value) => createHash("sha256").update(value).digest("hex");

// Reviewed migrations are trusted repository code, never model-selected test permissions.
// Each migration is bound to exact original bytes. Unknown candidates fail closed.
export function resumeReviewedCandidate({ workspace, artifactDir, outputDir, scenario }) {
  if (!["memory", "harvest"].includes(scenario)) throw new Error("Unknown reviewed scenario");
  const manifest = JSON.parse(fs.readFileSync(path.join(recipesDir, "manifest.json"), "utf8"));
  const saved = readCheckpoint(path.join(artifactDir, "checkpoint.json"));
  if (saved.identity?.runId !== manifest.source_run_id || saved.results?.length !== saved.plan?.steps?.length ||
      saved.results.length !== (scenario === "memory" ? 4 : 5)) throw new Error("Reviewed source identity/stages do not match");
  const slug = "reliability-" + scenario;
  const allowed = new Set(["index.html", "games/" + slug + ".html", "css/" + slug + ".css",
    "js/" + slug + ".mjs", "js/" + slug + "-core.mjs", "tests/" + slug + ".test.mjs", "docs/" + slug + ".md"]);
  const files = new Map();
  for (const result of saved.results) for (const [name, text] of Object.entries(result.files ?? {})) {
    if (!allowed.has(name) || typeof text !== "string") throw new Error("Unexpected reviewed candidate target");
    validateProjectText(name, Buffer.from(text)); validateProjectSource(name, text);
    files.set(name, text);
  }
  if (files.size !== allowed.size) throw new Error("Incomplete saved candidate");
  const repairs = manifest.repairs.filter((repair) => repair.scenario === scenario);
  for (const repair of repairs) if (hash(files.get(repair.path) ?? "") !== repair.before_sha256) {
    throw new Error("Reviewed repair source hash does not match: " + repair.path);
  }
  const candidate = path.join(outputDir, "candidate");
  fs.mkdirSync(outputDir, { recursive: true });
  snapshotProject(workspace, candidate);
  for (const [name, text] of files) {
    const target = projectTarget(candidate, name).target;
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, text);
  }
  const audit = [];
  for (const repair of repairs) {
    const patch = path.join(recipesDir, repair.patch);
    execFileSync("git", ["-c", "core.autocrlf=false", "-c", "core.eol=lf", "apply", "--no-index", "--whitespace=nowarn", patch], { cwd: candidate, stdio: "pipe" });
    const text = fs.readFileSync(projectTarget(candidate, repair.path).target, "utf8");
    if (hash(text) !== repair.after_sha256) throw new Error("Reviewed repair output hash mismatch");
    validateProjectText(repair.path, Buffer.from(text)); validateProjectSource(repair.path, text);
    audit.push({ path: repair.path, before_sha256: repair.before_sha256, after_sha256: repair.after_sha256, reason: repair.reason });
  }
  const patchPath = path.join(outputDir, "site.patch");
  const patchSha = createCandidatePatch(workspace, candidate, patchPath);
  writeCheckpoint(path.join(outputDir, "checkpoint.json"), { ...saved, reviewedRepairs: audit });
  fs.writeFileSync(path.join(outputDir, "repair-audit.json"), JSON.stringify({ source_run_id: manifest.source_run_id,
    scenario, restored_stages: saved.results.length, model_calls_before: saved.budget.usage.length,
    model_calls_after: saved.budget.usage.length, regenerated_stages: 0, patch_sha: patchSha, repairs: audit }, null, 2));
  return { candidate, audit, saved, patchPath };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env, dir = path.join(env.RUNNER_TEMP, "live-output-" + env.LIVE_SCENARIO);
  try {
    const result = resumeReviewedCandidate({ workspace: env.GITHUB_WORKSPACE, artifactDir: dir,
      outputDir: path.join(env.RUNNER_TEMP, "live-repaired-" + env.LIVE_SCENARIO), scenario: env.LIVE_SCENARIO });
    for (const name of ["site.patch", "checkpoint.json", "repair-audit.json"]) fs.copyFileSync(path.join(path.dirname(result.patchPath), name), path.join(dir, name));
    console.log("Restored " + result.saved.results.length + " completed stages; applied " + result.audit.length + " reviewed corrections; no model calls or regeneration.");
  } catch (error) { console.error("Reviewed resume stopped:", error.message); process.exitCode = 1; }
}
