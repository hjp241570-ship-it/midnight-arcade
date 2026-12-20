import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { projectFixture } from "./project-test-fixture.mjs";
import { createCandidatePatch } from "./project-test-client.mjs";
import { validateProject, safeDiagnostics } from "./project-validation.mjs";

test("isolated validation captures real assertion failures and accepts a corrected patch", (t) => {
  const f = projectFixture(t), patchPath = path.join(f.root, "site.patch");
  f.write(f.candidate, "src/sum.mjs", "export const sum = (a, b) => a - b;\n");
  const digest = createCandidatePatch(f.baseline, f.candidate, patchPath);
  const failed = validateProject({ cwd: f.clone(), patchPath, reportPath: path.join(f.root, "failed.json") });
  assert.equal(failed.passed, false);
  assert.equal(failed.repairable, true);
  assert.equal(failed.patch_sha, digest);
  assert.equal(failed.phase, "node_tests");
  assert.match(failed.diagnostics, /numeric sum|AssertionError/);
  f.write(f.candidate, "src/sum.mjs", "export const sum = (a, b) => Number(a) + Number(b);\n");
  createCandidatePatch(f.baseline, f.candidate, patchPath);
  const passed = validateProject({ cwd: f.clone(), patchPath, reportPath: path.join(f.root, "passed.json") });
  assert.equal(passed.passed, true);
  assert.equal(fs.readFileSync(path.join(f.baseline, "src/sum.mjs"), "utf8"), "export const sum = (a, b) => a + b;\n");
});

test("failure summaries retain early errors, bound their size, and redact recognizable credentials", () => {
  const raw = "not ok 1 - sum\n  error: assertion failed\n  ghp_abcdefghijklmnopqrstuvwxyz1234567890\n" +
    "# passing test\n".repeat(4000);
  const summary = safeDiagnostics(raw);
  assert.match(summary, /assertion failed/);
  assert.doesNotMatch(summary, /ghp_/);
  assert.ok(summary.length <= 12000);
});
