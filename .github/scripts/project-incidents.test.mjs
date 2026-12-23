import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { projectFixture } from "./project-test-fixture.mjs";
import { createCandidatePatch } from "./project-test-client.mjs";
import { validateProject } from "./project-validation.mjs";

const incidents = [
  { name: "arcade-pitch pause/resume state contract", bad: "export const resume = paused => paused;",
    good: "export const resume = () => false;", check: "import {resume} from '../src/incident.mjs'; test('resume clears pause',()=>assert.equal(resume(true),false));", diagnostic: /true !== false|resume clears pause/ },
  { name: "drift-harbor invalid input must throw RangeError", bad: "export const advance = n => n+1;",
    good: "export const advance = n => {if(n<0)throw new RangeError('negative');return n+1};",
    check: "import {advance} from '../src/incident.mjs'; test('invalid boundary',()=>assert.throws(()=>advance(-1),RangeError));", diagnostic: /Missing expected exception|RangeError/ },
  { name: "tidal-passage count contract between core and controller", bad: "export const nextTurn = n => n+2;",
    good: "export const nextTurn = n => n+1;", check: "import {nextTurn} from '../src/incident.mjs'; test('one action advances one turn',()=>assert.equal(nextTurn(1),2));", diagnostic: /3 !== 2|one action/ },
];
for (const incident of incidents) test("incident regression: " + incident.name, (t) => {
  const f = projectFixture(t), patchPath = path.join(f.root, "incident.patch");
  const locked = "import test from 'node:test';import assert from 'node:assert/strict';" + incident.check;
  f.write(f.candidate, "src/incident.mjs", incident.bad);
  f.write(f.candidate, "tests/incident.test.mjs", locked);
  createCandidatePatch(f.baseline, f.candidate, patchPath);
  const failed = validateProject({ cwd: f.clone(), patchPath, reportPath: path.join(f.root, "failed.json") });
  assert.equal(failed.passed, false); assert.equal(failed.repairable, true);
  assert.match(failed.diagnostics, incident.diagnostic);
  f.write(f.candidate, "src/incident.mjs", incident.good);
  createCandidatePatch(f.baseline, f.candidate, patchPath);
  const passed = validateProject({ cwd: f.clone(), patchPath, reportPath: path.join(f.root, "passed.json") });
  assert.equal(passed.passed, true);
  assert.equal(f.git(f.clone(), "show", "HEAD:tests/sum.test.mjs"), f.git(f.baseline, "show", "HEAD:tests/sum.test.mjs"));
});

test("incident regression: a broken test DOM fixture retains the failing test location", (t) => {
  const f = projectFixture(t), patchPath = path.join(f.root, "fixture.patch");
  f.write(f.candidate, "tests/fixture.test.mjs", "import test from 'node:test';test('fixture construction',()=>{const document={querySelector:()=>null};document.querySelector('#controls').querySelectorAll=()=>[]});");
  createCandidatePatch(f.baseline, f.candidate, patchPath);
  const report = validateProject({ cwd: f.clone(), patchPath, reportPath: path.join(f.root, "report.json") });
  assert.equal(report.passed, false); assert.equal(report.phase, "node_tests");
  assert.match(report.diagnostics, /fixture.test.mjs/); assert.match(report.diagnostics, /Cannot set properties of null/);
});
