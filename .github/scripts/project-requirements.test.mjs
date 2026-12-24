import test from "node:test";
import assert from "node:assert/strict";
import { auditRequirements, extractExplicitRequestPaths, validateRequirementPlan, verifyAuditReceipt, validateBindings } from "./project-requirements.mjs";
const request = "For each debit clamp balance at zero before the next credit.";
const plan = (contract) => ({ contract, requirements: [{ id: "balance", quote: request, semantics: contract, traces: ["debit 2, debit 2, credit 10 => 0,0,10"] }], bindings: [], steps: [{ files: ["js/balance.mjs"] }] });
test("independent original-request review revises a drifting aggregate formula before implementation", async () => {
  const inputs = [], saved = [];
  const revised = plan("Clamp after each operation");
  const replies = [{ verdict: "revise", findings: ["Final aggregate clamp gives 6; per-operation clamp gives 10"] }, revised, { verdict: "pass", findings: [] }];
  const state = await auditRequirements({ request, candidate: plan("Clamp only the final total"), validate: () => {},
    call: async (_instructions, input) => { inputs.push(input); return replies.shift(); }, save: (s) => saved.push(structuredClone(s)) });
  assert.equal(state.candidate.contract, revised.contract);
  assert.equal(state.reviews.length, 2);
  assert.ok(inputs.every((i) => i.request === request));
  verifyAuditReceipt(state, revised, request);
  assert.throws(() => verifyAuditReceipt(state, plan("Changed"), request), /matching/);
  assert.equal(saved.at(-1).status, "approved");
});
test("repeated drift fails boundedly and never returns an approved contract", async () => {
  const replies = [{ verdict: "revise", findings: ["wrong update order"] }, plan("Still wrong"), { verdict: "revise", findings: ["still wrong"] }];
  let state;
  await assert.rejects(auditRequirements({ request, candidate: plan("Wrong"), validate: () => {}, call: async () => replies.shift(), save: (s) => { state = s; } }), (e) => e.modelFailureCode === "project_requirements_drift");
  assert.equal(state.status, "pending"); assert.equal(state.reviews.length, 2); assert.equal(replies.length, 0);
});
test("transient failure during revision resumes the pending revision without re-reviewing the rejected plan", async () => {
  let state, calls = 0;
  await assert.rejects(auditRequirements({ request, candidate: plan("Wrong"), validate: () => {}, save: (s) => { state = structuredClone(s); }, call: async () => {
    if (++calls === 1) return { verdict: "revise", findings: ["wrong"] };
    throw new Error("network");
  } }), /network/);
  assert.equal(state.revision_pending, true);
  const replies = [plan("Correct"), { verdict: "pass", findings: [] }];
  const done = await auditRequirements({ request, state, validate: () => {}, save: () => {}, call: async () => replies.shift() });
  assert.equal(done.status, "approved"); assert.equal(replies.length, 0);
});
test("review format correction includes invalid output and the exact required schema", async () => {
  let count = 0;
  await auditRequirements({ request, candidate: plan("Correct"), validate: () => {}, save: () => {}, call: async (_p, input) => {
    if (++count === 1) return { verdict: "okay" };
    assert.deepEqual(input.previous_output, { verdict: "okay" }); assert.match(input.format_feedback, /findings/);
    return { verdict: "pass", findings: [] };
  } });
});
test("requirement quotes and DOM enum schemas reject fabricated references and unsafe bindings", () => {
  validateRequirementPlan(plan("Correct"), request);
  assert.throws(() => validateRequirementPlan(plan("Correct"), "unrelated"), /exact original/);
  for (const binding of [{ page: ".github/x.html", selector: "button", attribute: "value", values: ["x"] },
    { page: "games/x.html", selector: "button", attribute: "onclick", values: ["x"] },
    { page: "games/x.html", selector: "button", attribute: "data-route", values: ["x", "x"] }]) assert.throws(() => validateBindings([binding]));
});

test("brief requests allow rubric quality expansions alongside at least one exact user quote", () => {
  const brief = "新增一款深海潜艇声呐探宝小游戏，支持触屏和键盘。";
  const expanded = {
    contract: "Core + Controller separated; 4-step deterministic sonar oxygen trace",
    requirements: [
      { id: "user-goal", origin: "user", quote: "深海潜艇声呐探宝小游戏", semantics: "Submarine sonar exploration", traces: ["ping => oxygen -1"] },
      { id: "rubric-save", origin: "rubric", quote: "精品基线：本地最高分与防滚屏快捷键", semantics: "Use window.Arcade.saveScore and preventDefault on arrows", traces: ["win => saveScore('sonar', score)"] },
    ],
    bindings: [{ page: "games/sonar.html", selector: "#start-btn", attribute: "id", values: ["start-btn"], when: "loaded" }],
    steps: [{ files: ["games/sonar.html", "js/sonar.js"] }],
  };
  assert.equal(validateRequirementPlan(expanded, brief), expanded);
  const rubricOnly = { ...expanded, requirements: [expanded.requirements[1]] };
  assert.throws(() => validateRequirementPlan(rubricOnly, brief), /exact original/);
});

test("explicit file paths in rigorous multi-section specs are enforced before code generation", () => {
  const spec = [
    "【目标与路径】新增网页小游戏 `games/crystal-forge.html`，样式 `css/crystal-forge.css`，纯规则核心 `js/crystal-forge-core.mjs`，控制器 `js/crystal-forge.js`，测试 `tests/crystal-forge.test.mjs`。保留 games/snake.html 现有玩法。",
    "【精确状态与公式】初始 temp=2, energy=5。",
  ].join("\n");
  assert.deepEqual(extractExplicitRequestPaths(spec), [
    "games/crystal-forge.html", "css/crystal-forge.css", "js/crystal-forge-core.mjs", "js/crystal-forge.js", "tests/crystal-forge.test.mjs",
  ]);
  const incompletePlan = {
    contract: "Crystal forge state contract",
    requirements: [{ id: "r1", quote: "初始 temp=2, energy=5", semantics: "Initial values", traces: ["heat => temp=4, energy=6"] }],
    bindings: [{ page: "games/crystal-forge.html", selector: "#forge-btn", attribute: "id", values: ["forge-btn"] }],
    steps: [{ files: ["games/crystal-forge.html", "js/crystal-forge.js"] }],
  };
  assert.throws(() => validateRequirementPlan(incompletePlan, spec), /omitted explicit path.*css\/crystal-forge\.css/);
  const completePlan = {
    ...incompletePlan,
    steps: [
      { files: ["js/crystal-forge-core.mjs", "tests/crystal-forge.test.mjs"] },
      { files: ["games/crystal-forge.html", "css/crystal-forge.css"] },
      { files: ["js/crystal-forge.js"], read_files: ["js/crystal-forge-core.mjs"] },
    ],
  };
  assert.equal(validateRequirementPlan(completePlan, spec), completePlan);
  // Generic non-game directories (tools/, scripts/, api/, src/) are also enforced when explicitly requested.
  assert.deepEqual(
    extractExplicitRequestPaths("新增工具页面 `tools/ledger.html`、逻辑模块 `src/ledger-core.mjs` 与脚本 `scripts/export.mjs`，不要修改 `.github/workflows/evolve.yml`。"),
    ["tools/ledger.html", "src/ledger-core.mjs", "scripts/export.mjs"],
  );
});
