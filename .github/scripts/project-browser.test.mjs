import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { acceptInBrowser } from "./project-browser.mjs";
import { projectFixture } from "./project-test-fixture.mjs";
import { createCandidatePatch } from "./project-test-client.mjs";
import { validateProject } from "./project-validation.mjs";

const runtime = process.env.PROJECT_BROWSER_RUNTIME;
const options = { skip: runtime ? false : "Set PROJECT_BROWSER_RUNTIME to run real Chromium regression tests" };
function fixture(t, script, extra = "") {
  const f = projectFixture(t);
  f.write(f.baseline, "games/game.html", '<!doctype html><meta name="viewport" content="width=device-width"><body>' +
    '<button id="start">开始</button><button id="pause" disabled>暂停</button><button id="reset">重新开始</button>' + extra + '<script type="module" src="../js/game.mjs"></script>');
  f.write(f.baseline, "js/game.mjs", script);
  f.git(f.baseline, "add", "-A");
  return () => acceptInBrowser({ cwd: f.baseline, changed: ["games/game.html"], runtime,
    executablePath: process.env.PROJECT_BROWSER_EXECUTABLE });
}
test("real browser exercises lifecycle on desktop and mobile without a DOM mock", options, async (t) => {
  const run = fixture(t, "const s=document.getElementById('start'),p=document.getElementById('pause');s.onclick=()=>{s.disabled=true;p.disabled=false};p.onclick=()=>p.textContent=p.textContent==='暂停'?'继续':'暂停';document.getElementById('reset').onclick=()=>{s.disabled=false;p.disabled=true;p.textContent='暂停'};");
  const result = await run();
  assert.equal(result.checks, 2);
});
test("incident: actual controller selector returns null at initialization", options, async (t) => {
  await assert.rejects(fixture(t, "document.querySelector('#missing').querySelectorAll('button');")(), /Browser acceptance failed.*|Cannot read/);
});
test("incident: missing handler element fails only after starting", options, async (t) => {
  await assert.rejects(fixture(t, "document.getElementById('start').onclick=()=>document.getElementById('wrong-score').textContent='1';")(), /Browser acceptance failed/);
});
test("mobile layout overflow blocks publication", options, async (t) => {
  await assert.rejects(fixture(t, "", '<div style="width:1100px">too wide</div>')(), /overflows viewport 390/);
});
test("duplicate DOM IDs block ambiguous controller wiring", options, async (t) => {
  await assert.rejects(fixture(t, "", '<output id="start"></output>')(), /duplicate element IDs/);
});

test("browser failures enter the independent report and corrected business code passes", options, (t) => {
  const f = projectFixture(t), patchPath = path.join(f.root, "candidate.patch");
  f.write(f.candidate, "games/game.html", '<!doctype html><meta name="viewport" content="width=device-width"><button id="start">Start</button><output id="score">0</output><script type="module" src="../src/game.mjs"></script>');
  f.write(f.candidate, "src/game.mjs", "document.getElementById('start').onclick=()=>document.getElementById('wrong').textContent='1';");
  createCandidatePatch(f.baseline, f.candidate, patchPath);
  const failed = validateProject({ cwd: f.clone(), patchPath, reportPath: path.join(f.root, "failed.json") });
  assert.equal(failed.passed, false); assert.equal(failed.phase, "browser"); assert.equal(failed.repairable, true);
  assert.match(failed.diagnostics, /Cannot set properties of null/);
  f.write(f.candidate, "src/game.mjs", "document.getElementById('start').onclick=()=>document.getElementById('score').textContent='1';");
  createCandidatePatch(f.baseline, f.candidate, patchPath);
  const passed = validateProject({ cwd: f.clone(), patchPath, reportPath: path.join(f.root, "passed.json") });
  assert.equal(passed.passed, true);
});
