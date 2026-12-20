import fs from "node:fs";
import path from "node:path";
import { snapshotProject } from "./project-policy.mjs";
import { projectTestController } from "./project-test-client.mjs";

// This canary uses deterministic fixture code. It never calls a paid model,
// commits files, or deploys its candidate patch.
const env = { ...process.env, PROJECT_BASE_COMMIT: process.env.GITHUB_SHA };
const candidate = path.join(env.RUNNER_TEMP, "project-service-canary");
snapshotProject(env.GITHUB_WORKSPACE, candidate);
const implementation = path.join(candidate, "js/project-service-canary.mjs");
const testcase = path.join(candidate, "tests/project-service-canary.test.mjs");
fs.mkdirSync(path.dirname(testcase), { recursive: true });
fs.writeFileSync(implementation, "export const sum = (a, b) => a - b;\n");
fs.writeFileSync(testcase, "import test from 'node:test';\nimport assert from 'node:assert/strict';\n" +
  "import { sum } from '../js/project-service-canary.mjs';\n" +
  "test('project service canary', () => assert.equal(sum(2, 3), 5));\n");
let rounds = 0;
await projectTestController(env)({ projectDir: candidate, repairCount: () => rounds, repair: async (report) => {
  if (rounds || report.passed || !report.repairable || report.phase !== "node_tests") throw new Error("Unexpected canary validation result.");
  fs.writeFileSync(implementation, "export const sum = (a, b) => a + b;\n");
  rounds++;
} });
if (rounds !== 1) throw new Error("Canary did not exercise the failed-test repair path.");
console.log("Remote canary passed: failed tests -> deterministic repair -> passing tests, without model calls or publication.");
