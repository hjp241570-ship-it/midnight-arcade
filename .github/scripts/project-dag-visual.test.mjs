import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evolveProject } from "./evolve-project.mjs";
import { resolveCrossAuditorConfig } from "./project-repair-loop.mjs";
import { collectBrowserScreenshots, runVisualCritique } from "./project-visual.mjs";
import { classifyDiagnosticPitfalls, parsePitfallHints, recordPitfallEvent } from "./project-pitfalls.mjs";

const taskId = "22222222-2222-4222-8222-222222222222";
const onePixelPng = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
  "0000000d49444154789c6360f8cfc000000301010018dd8db00000000049454e44ae426082",
  "hex",
);

function chatReply(value, usage = { prompt_tokens: 30, completion_tokens: 40 }) {
  return Response.json({
    choices: [{ finish_reason: "stop", message: { content: JSON.stringify(value) } }],
    usage,
  });
}

function responsesSseReply(value, model = "gpt-6.1-sol") {
  const responseObj = {
    id: "resp_test",
    status: "completed",
    model,
    output: [{
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: JSON.stringify(value) }],
    }],
    usage: { input_tokens: 40, output_tokens: 50 },
  };
  const body = "event: response.completed\ndata: " + JSON.stringify({ type: "response.completed", response: responseObj }) + "\n\n";
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

test("depends_on DAG executes independent steps concurrently up to 3-way and auto-serializes file conflicts", async (t) => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "dag-wave-test-"));
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));

  let inFlight = 0;
  let maxConcurrent = 0;
  let waveBarrierResolve;
  const waveBarrier = new Promise((resolve) => { waveBarrierResolve = resolve; });
  const callOrder = [];

  t.mock.method(console, "log", () => {});
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const payload = JSON.parse(init.body);
    const input = JSON.parse(payload.messages.at(-1).content);
    if (!input.step) {
      return chatReply({
        summary: "并发构建探宝模块",
        contract: "①目标 ②文件 ③核心模型 ④边界 ⑤样例 ⑥步骤",
        steps: [
          { summary: "核心逻辑", instruction: "写 core", files: ["js/sonar-core.mjs"], read_files: [], depends_on: [] },
          { summary: "页面样式", instruction: "写 css", files: ["css/sonar.css"], read_files: [], depends_on: [] },
          { summary: "页面结构", instruction: "写 html", files: ["games/sonar.html"], read_files: [], depends_on: [] },
          // Even though planner mistakenly wrote depends_on:[], it reads js/sonar-core.mjs & games/sonar.html,
          // so validatePlan must auto-inject dependencies [1, 3] and wait for Wave 1!
          { summary: "控制器与单测", instruction: "写控制器与单测", files: ["js/sonar.js", "tests/sonar.test.mjs"], read_files: ["js/sonar-core.mjs", "games/sonar.html"], depends_on: [] },
        ],
      });
    }
    callOrder.push(input.step);
    if (input.step <= 3) {
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      if (inFlight === 3) waveBarrierResolve();
      await waveBarrier;
      inFlight--;
      if (input.step === 1) return chatReply({ summary: "完成核心", files: { "js/sonar-core.mjs": "export const ping = (d) => d * 2;\n" } });
      if (input.step === 2) return chatReply({ summary: "完成样式", files: { "css/sonar.css": "body { background: #07131f; color: #e8f6ff; }\n" } });
      return chatReply({ summary: "完成页面", files: { "games/sonar.html": "<!doctype html><canvas id=\"sonar\" width=\"320\" height=\"240\"></canvas>\n" } });
    }
    assert.equal(input.read_only["js/sonar-core.mjs"], "export const ping = (d) => d * 2;\n");
    assert.match(input.read_only["games/sonar.html"], /canvas id="sonar"/);
    return chatReply({
      summary: "完成控制器与测试",
      files: {
        "js/sonar.js": "import { ping } from './sonar-core.mjs';\nexport const ready = ping(2);\n",
        "tests/sonar.test.mjs": "import assert from 'node:assert/strict';\nimport { ping } from '../js/sonar-core.mjs';\nassert.equal(ping(3), 6);\n",
      },
    });
  });

  const summary = await evolveProject({
    projectDir,
    prompt: "新增深海潜艇声呐探宝游戏",
    modelId: "deepseek",
    taskId,
    env: { DEEPSEEK_API_KEY: "fixture-deepseek" },
  });
  assert.equal(summary, "并发构建探宝模块");
  assert.equal(maxConcurrent, 3, "steps 1..3 must run concurrently in one 3-way DAG wave");
  assert.equal(callOrder[3], 4, "step 4 with RAW conflict must wait until wave 1 finishes");
  assert.ok(fs.existsSync(path.join(projectDir, "js/sonar.js")));
});

test("depends_on DAG preserves fulfilled prefix checkpoint when a parallel sibling fails with 503", async (t) => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "dag-checkpoint-test-"));
  const checkpointDir = fs.mkdtempSync(path.join(os.tmpdir(), "dag-ckpt-"));
  t.after(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(checkpointDir, { recursive: true, force: true });
  });
  const checkpointPath = path.join(checkpointDir, "project-checkpoint.json");
  const baseCommit = "a".repeat(40);
  let attempt = 1;
  const executedStepsInAttempt2 = [];

  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const payload = JSON.parse(init.body);
    const input = JSON.parse(payload.messages.at(-1).content);
    if (!input.step) {
      return chatReply({
        summary: "双模块并行检查点测试",
        steps: [
          { summary: "模块A", instruction: "写A", files: ["js/mod-a.mjs"], read_files: [], depends_on: [] },
          { summary: "模块B", instruction: "写B", files: ["js/mod-b.mjs"], read_files: [], depends_on: [] },
        ],
      });
    }
    if (attempt === 1) {
      if (input.step === 1) return chatReply({ summary: "A完成", files: { "js/mod-a.mjs": "export const a = 1;\n" } });
      return new Response("upstream unavailable", { status: 503 });
    }
    executedStepsInAttempt2.push(input.step);
    return chatReply({ summary: "B完成", files: { "js/mod-b.mjs": "export const b = 2;\n" } });
  });

  await assert.rejects(evolveProject({
    projectDir, prompt: "新增两个独立模块", modelId: "deepseek", taskId,
    checkpointPath, runAttempt: 1, baseCommit, runId: "9001", retrySleep: async () => {},
    env: { DEEPSEEK_API_KEY: "fixture-deepseek" },
  }), /503|不可用|故障/);

  attempt = 2;
  const summary = await evolveProject({
    projectDir, prompt: "新增两个独立模块", modelId: "deepseek", taskId,
    checkpointPath, runAttempt: 2, baseCommit, runId: "9001", retrySleep: async () => {},
    env: { DEEPSEEK_API_KEY: "fixture-deepseek" },
  });
  assert.equal(summary, "双模块并行检查点测试");
  assert.deepEqual(executedStepsInAttempt2, [2], "attempt 2 must reuse step 1 from checkpoint and only run step 2");
  assert.equal(fs.readFileSync(path.join(projectDir, "js/mod-a.mjs"), "utf8"), "export const a = 1;\n");
  assert.equal(fs.readFileSync(path.join(projectDir, "js/mod-b.mjs"), "utf8"), "export const b = 2;\n");
});

test("resolveCrossAuditorConfig pairs distinct model families within the same provider credential and never crosses providers", () => {
  const jarvisEnv = {
    PROJECT_CROSS_MODEL_AUDIT: "true",
    JARVIS_API_KEY: "jarvis-key",
    DEEPSEEK_API_KEY: "deepseek-key",
    ARCABOX_API_KEY: "arcabox-key",
  };
  const solAuditor = resolveCrossAuditorConfig("sol", jarvisEnv);
  assert.equal(solAuditor.id, "fangzhou63");
  assert.equal(solAuditor.secretName, "ARCABOX_API_KEY");

  const astraAuditor = resolveCrossAuditorConfig("astra63", jarvisEnv);
  assert.equal(astraAuditor.id, "fangzhou63");
  assert.equal(astraAuditor.secretName, "ARCABOX_API_KEY");

  const fangzhouAuditor = resolveCrossAuditorConfig("fangzhou62", jarvisEnv);
  assert.equal(fangzhouAuditor.id, "fangzhou63");
  assert.equal(fangzhouAuditor.secretName, "ARCABOX_API_KEY");

  // DeepSeek has only one model under DEEPSEEK_API_KEY; it must NOT silently charge JARVIS_API_KEY!
  const deepseekAuditor = resolveCrossAuditorConfig("deepseek", jarvisEnv);
  assert.equal(deepseekAuditor.id, "deepseek");
  assert.equal(deepseekAuditor.secretName, "DEEPSEEK_API_KEY");

  // Even an explicit cross-provider PROJECT_AUDITOR_MODEL override is rejected if secretName differs.
  const crossProviderAttempt = resolveCrossAuditorConfig("deepseek", {
    ...jarvisEnv,
    PROJECT_AUDITOR_MODEL: "astra63",
  });
  assert.equal(crossProviderAttempt.id, "deepseek");
});

test("cross-model requirement audit + multimodal VLM screenshot critique polish CSS defects and report pitfall telemetry", async (t) => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "vlm-critique-test-"));
  const browserArtifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), "vlm-shots-"));
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "vlm-out-"));
  t.after(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(browserArtifactsDir, { recursive: true, force: true });
    fs.rmSync(outputDir, { recursive: true, force: true });
  });
  const githubOutput = path.join(outputDir, "github_output.txt");

  // Stage fake Playwright PNG screenshots + browser.json manifest.
  fs.writeFileSync(path.join(browserArtifactsDir, "games_pulse_html-1280.png"), onePixelPng);
  fs.writeFileSync(path.join(browserArtifactsDir, "games_pulse_html-390.png"), onePixelPng);
  fs.writeFileSync(path.join(browserArtifactsDir, "browser.json"), JSON.stringify({
    checked: ["games/pulse.html"],
    viewports: [1280, 390],
    screenshots: [
      { page: "games/pulse.html", viewport: 1280, file: "games_pulse_html-1280.png" },
      { page: "games/pulse.html", viewport: 390, file: "games_pulse_html-390.png" },
    ],
  }));

  const collected = collectBrowserScreenshots(browserArtifactsDir);
  assert.equal(collected.length, 2);
  assert.ok(collected[0].dataUrl.startsWith("data:image/png;base64,"));

  const seenModels = [];
  let sawVisionImageInput = false;
  let sawPitfallHintsOnPlan = false;
  let sandboxCalls = 0;

  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const payload = JSON.parse(init.body);
    seenModels.push(payload.model);
    const firstContent = payload.input?.[0]?.content;

    // 4. Multimodal VLM screenshot critique request (array content with input_image)
    if (Array.isArray(firstContent) && firstContent.some((part) => part.type === "input_image")) {
      sawVisionImageInput = true;
      return responsesSseReply({
        verdict: "revise",
        findings: ["games/pulse.html (390px): 深色背景 #111 上正文颜色 #222 对比度严重不足，HUD 状态栏遮挡主区域。"],
      }, payload.model);
    }

    const inputObj = JSON.parse(typeof firstContent === "string" ? firstContent : "{}");

    // 1. Initial planner request (gpt-6.1-sol)
    if (Array.isArray(inputObj.source_files)) {
      sawPitfallHintsOnPlan = Array.isArray(inputObj.historical_pitfalls) &&
        inputObj.historical_pitfalls.some((h) => h.includes("DOM 机器值失配"));
      return responsesSseReply({
        summary: "新增脉冲探宝页",
        contract: "①目标：脉冲探宝 ②文件：games/pulse.html, css/pulse.css ③状态：ready ④边界：无溢出 ⑤样例：init->ready ⑥单步完成",
        golden_examples: [{ input: "加载页面", expected: "data-state 为 ready" }],
        decisions: [{ topic: "配色", choice: "深海脉冲主题", why: "契合题材" }],
        requirements: [{
          id: "R1",
          origin: "user",
          quote: "新增脉冲探宝小游戏",
          semantics: "提供脉冲探宝页面与样式",
          traces: ["初始加载 -> #app[data-state='ready']"],
        }],
        bindings: [{
          page: "games/pulse.html",
          selector: "#app",
          attribute: "data-state",
          values: ["ready"],
          when: "loaded",
        }],
        steps: [{
          summary: "创建页面与样式",
          instruction: "创建 games/pulse.html 与 css/pulse.css",
          files: ["games/pulse.html", "css/pulse.css"],
          read_files: [],
        }],
      }, payload.model);
    }

    // 2. Independent cross-model requirement auditor (gpt-6.3-astra!)
    if (inputObj.candidate) {
      return responsesSseReply({ verdict: "pass", findings: [] }, payload.model);
    }

    // 3. Initial stage execution
    if (inputObj.step === 1) {
      return responsesSseReply({
        summary: "完成首版页面与样式",
        files: {
          "games/pulse.html": "<!doctype html><link rel=\"stylesheet\" href=\"../css/pulse.css\"><main id=\"app\" data-state=\"ready\">脉冲探宝</main>\n",
          "css/pulse.css": "body { background: #111; color: #222; }\n",
        },
      }, payload.model);
    }

    // 5. Visual repair planner
    if (inputObj.allowed_targets) {
      assert.match(inputObj.diagnostics, /\[visual_critique\]/);
      return responsesSseReply({
        summary: "修复深色背景文字对比度与HUD留白",
        diagnosis: {
          kind: "implementation",
          evidence: "css/pulse.css color:#222 on background:#111",
          expected_behavior: "高对比度清晰可读且不遮挡主交互区",
          observed_behavior: "390px 视口深色底配深色字难以辨认",
          previous_fix_analysis: "首次修复",
        },
        steps: [{
          summary: "提升文字对比度",
          instruction: "将正文色彩调整为高对比亮青色并增加内边距",
          files: ["css/pulse.css"],
          read_files: ["games/pulse.html"],
        }],
      }, payload.model);
    }

    // 6. Visual repair execution
    return responsesSseReply({
      summary: "已提亮文字对比度并消除遮挡",
      files: {
        "css/pulse.css": "body { background: #09131e; color: #eef8ff; padding-top: 48px; }\n",
      },
    }, payload.model);
  });

  const summary = await evolveProject({
    projectDir,
    prompt: "新增脉冲探宝小游戏",
    modelId: "sol",
    taskId,
    githubOutput,
    env: {
      JARVIS_API_KEY: "fixture-jarvis",
      ARCABOX_API_KEY: "fixture-arcabox",
      PROJECT_REQUIREMENTS_AUDIT: "true",
      PROJECT_CROSS_MODEL_AUDIT: "true",
      PROJECT_VISUAL_CRITIQUE: "true",
      PROJECT_PITFALL_HINTS: JSON.stringify(["dom_binding_mismatch", "unknown_injected_string"]),
    },
    testController: async () => {
      sandboxCalls++;
      return {
        passed: true,
        phase: "complete",
        patch_sha: "b".repeat(64),
        browserArtifactsDir,
      };
    },
  });

  assert.match(summary, /测试自动修复 1 轮/);
  assert.equal(sawPitfallHintsOnPlan, true, "allowlisted pitfall hints must be injected into planning context");
  assert.equal(seenModels[0], "gpt-6.1-sol", "planner uses primary selected model");
  assert.equal(seenModels[1], "gpt-6.3-astra", "independent requirement auditor routes to cross-family model under same key");
  assert.equal(sawVisionImageInput, true, "VLM critique must inspect PNG screenshots via Responses input_image");
  assert.equal(sandboxCalls, 2, "sandbox validation must re-run after VLM visual repair");
  assert.match(fs.readFileSync(path.join(projectDir, "css/pulse.css"), "utf8"), /#eef8ff/);

  const rawOutput = fs.readFileSync(githubOutput, "utf8");
  const pitfallLine = rawOutput.split("\n").find((line) => line.startsWith("pitfall_events="));
  assert.ok(pitfallLine, "GITHUB_OUTPUT must record allowlisted pitfall_events");
  const pitfalls = JSON.parse(pitfallLine.slice("pitfall_events=".length));
  assert.deepEqual(pitfalls, [{ deliverable: "game", category: "visual_hierarchy_overlap", repaired: true }]);
});

test("runVisualCritique degrades gracefully to skipped on non-vision models or upstream 400 image rejection", async (t) => {
  const skippedNonVision = await runVisualCritique({
    config: { api: "chat_completions", imageInput: "none", model: "deepseek-chat", apiKey: "k" },
    budget: { calls: 0, input: 0, output: 0, inputReserve: 0, outputReserve: 0, limits: { calls: 10, promptTokens: 100_000, completionTokens: 20_000 }, usage: [], persist() {} },
    prompt: "test",
    deliverable: "tool_page",
    contract: "c",
    screenshots: [{ page: "tools/a.html", viewport: 1280, dataUrl: "data:image/png;base64," + onePixelPng.toString("base64") }],
  });
  assert.equal(skippedNonVision.verdict, "skipped");

  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "log", () => {});
  t.mock.method(globalThis, "fetch", async () => new Response("image input disabled", { status: 400 }));
  const budget = {
    taskId, attempt: 1, calls: 0, input: 0, output: 0, inputReserve: 0, outputReserve: 0,
    limits: { calls: 10, promptTokens: 100_000, completionTokens: 20_000 }, usage: [], persist() {},
  };
  const skipped400 = await runVisualCritique({
    config: { api: "responses", imageInput: "responses", model: "gpt-6.1-sol", baseUrl: "https://api.jarvis.invalid/v1", apiKey: "k", headers: {} },
    budget,
    prompt: "test",
    deliverable: "tool_page",
    contract: "c",
    screenshots: [{ page: "tools/a.html", viewport: 1280, dataUrl: "data:image/png;base64," + onePixelPng.toString("base64") }],
  });
  assert.equal(skipped400.verdict, "skipped");
  assert.equal(budget.calls, 1, "attempted paid request is still conservatively accounted in budget");

  assert.deepEqual(
    classifyDiagnosticPitfalls("DOM binding mismatch on #btn; Visible canvas has zero width or height"),
    ["dom_binding_mismatch", "zero_size_canvas"],
  );
  const rec = [];
  recordPitfallEvent(rec, "tool_page", "Contract missing export parseCsv", false);
  recordPitfallEvent(rec, "tool_page", "Contract missing export parseCsv", true);
  assert.deepEqual(rec, [{ deliverable: "tool_page", category: "missing_module_export", repaired: true }]);
  assert.equal(parsePitfallHints(["dom_binding_mismatch", "evil_sql_drop"]).length, 1);
});
