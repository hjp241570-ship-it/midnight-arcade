import fs from "node:fs";
import path from "node:path";
import { snapshotProject } from "./project-policy.mjs";
import { projectTestController } from "./project-test-client.mjs";
import { validateNewTestRepair } from "./project-test-repair.mjs";

// This canary uses deterministic fixture code. It never calls a paid model,
// commits files, or deploys its candidate patch.
const env = { ...process.env, PROJECT_BASE_COMMIT: process.env.GITHUB_SHA };
const candidate = path.join(env.RUNNER_TEMP, "project-service-canary");
snapshotProject(env.GITHUB_WORKSPACE, candidate);
const implementation = path.join(candidate, "js/project-service-canary.mjs");
const testcase = path.join(candidate, "js/project-service-canary.spec.mjs");
fs.mkdirSync(path.dirname(testcase), { recursive: true });
fs.writeFileSync(implementation, "export const sum = (a, b) => a - b;\n");
const badTest = "import test from 'node:test';\nimport assert from 'node:assert/strict';\n" +
  "import { sum } from '../js/project-service-canary.js';\n" +
  "test('project service canary', () => assert.equal(sum(2, 3), 5));\n";
const fixedTest = badTest.replace("project-service-canary.js", "project-service-canary.mjs");
fs.writeFileSync(testcase, badTest);
fs.mkdirSync(path.join(candidate, "games"), { recursive: true });
fs.writeFileSync(path.join(candidate, "games/project-service-canary.html"),
  '<!doctype html><meta name="viewport" content="width=device-width"><button id="start">Start</button><output id="score">0</output><script type="module" src="../js/project-service-canary-ui.mjs"></script>');
fs.writeFileSync(path.join(candidate, "js/project-service-canary-ui.mjs"),
  "import {sum} from './project-service-canary.mjs';document.getElementById('start').onclick=()=>document.getElementById('score').textContent=String(sum(2,3));");
let rounds = 0;
await projectTestController(env)({ projectDir: candidate, repairCount: () => rounds, repair: async (report) => {
  if (rounds >= 2 || report.passed || !report.repairable || !["contracts", "node_tests"].includes(report.phase)) throw new Error("Unexpected canary validation result.");
  if (rounds === 0) {
    const audit = validateNewTestRepair({ name: "js/project-service-canary.spec.mjs", before: badTest, after: fixedTest,
      existingPaths: ["js/project-service-canary.mjs"], businessPaths: ["js/project-service-canary.mjs"] });
    if (audit.changes !== 1 || audit.cases !== 1 || audit.assertions !== 1) throw new Error("Canary test repair changed its contract.");
    fs.writeFileSync(testcase, fixedTest);
  } else {
    if (fs.readFileSync(testcase, "utf8") !== fixedTest) throw new Error("Canary assertions changed during repair.");
    fs.writeFileSync(implementation, "export const sum = (a, b) => a + b;\n");
  }
  rounds++;
} });
if (rounds !== 2) throw new Error("Canary did not exercise both guarded test and business repair paths.");
console.log("Remote canary passed: broken new-test import -> guarded harness repair -> real assertion failure -> business repair -> passing tests; original assertions preserved, without model calls or publication.");
