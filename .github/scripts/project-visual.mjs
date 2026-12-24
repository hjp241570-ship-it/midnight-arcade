import fs from "node:fs";
import path from "node:path";
import { chatModelEndpoint } from "./model-provider.mjs";
import { fetchResponsesCompletion } from "./model-usage.mjs";
import { budgetError, tokenCount } from "./project-budget.mjs";

const maxScreenshots = 4;
const maxImageBytes = 2 * 1024 * 1024;
const streamLimits = Object.freeze({
  maxBodyBytes: 8 * 1024 * 1024,
  maxOutputTextBytes: 128 * 1024,
  maxEvents: 8192,
  idleTimeoutMs: 120_000,
});

export const visualCritiqueInstructions = [
  "你是独立的前端多模态视觉与可用性验收审查器。你将看到真实无头浏览器在桌面端（1280×800）和手机端（390×844）渲染出的页面实机截图。",
  "只在发现【客观明确的视觉/交互缺陷】时才返回 verdict:'revise'：①文字与背景撞色导致难以辨认（如深色底深色字、浅色底白字）；②组件、HUD状态栏、弹窗或文字互相重叠遮挡核心操作区；③明显的无样式毛坯房（大片默认裸HTML控件挤在左上角、CSS未生效）；④按钮/卡片内容被严重裁切截断，或主画布/内容区一片死黑/空白无任何有效视觉反馈。",
  "禁止因主观配色偏好、字体审美差异等吹毛求疵打回。若整体层级清晰、可读性良好、桌面与手机布局正常，必须返回 verdict:'pass'。",
  "只输出 JSON：{\"verdict\":\"pass\"|\"revise\",\"findings\":[\"指明页面、视口宽度及具体视觉缺陷与修改建议（最多4条）\"]}，不要输出 Markdown 围栏。",
].join("\n");

function parseJsonObject(raw) {
  let text = String(raw ?? "").replace(/^\uFEFF/, "").trim();
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
  if (fenced) text = fenced[1].trim();
  return JSON.parse(text);
}

export function collectBrowserScreenshots(browserArtifactsDir) {
  if (typeof browserArtifactsDir !== "string" || !browserArtifactsDir || !fs.existsSync(browserArtifactsDir)) return [];
  const manifestPath = path.join(browserArtifactsDir, "browser.json");
  let entries = [];
  if (fs.existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (Array.isArray(parsed?.screenshots)) entries = parsed.screenshots;
    } catch { /* Fall back to directory scan. */ }
  }
  if (!entries.length) {
    entries = fs.readdirSync(browserArtifactsDir)
      .filter((name) => /\.(?:png)$/i.test(name))
      .sort()
      .map((file) => {
        const viewport = /-390\.png$/i.test(file) ? 390 : 1280;
        return { page: file.replace(/-(?:1280|390)\.png$/i, ""), viewport, file };
      });
  }
  // Prefer non-homepage target pages first so newly built apps/games get visual priority.
  const sorted = [...entries].sort((a, b) => Number(a.page === "index.html") - Number(b.page === "index.html"));
  const loaded = [];
  for (const item of sorted) {
    if (loaded.length >= maxScreenshots) break;
    const baseName = path.basename(String(item.file ?? ""));
    if (!baseName.endsWith(".png")) continue;
    const fullPath = path.join(browserArtifactsDir, baseName);
    try {
      const stat = fs.lstatSync(fullPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 64 || stat.size > maxImageBytes) continue;
      const bytes = fs.readFileSync(fullPath);
      if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) continue;
      loaded.push({
        page: String(item.page ?? baseName),
        viewport: Number(item.viewport) || 1280,
        dataUrl: "data:image/png;base64," + bytes.toString("base64"),
      });
    } catch { /* Ignore unreadable screenshot artifact. */ }
  }
  return loaded;
}

export async function runVisualCritique({ config, budget, prompt, deliverable, contract, screenshots }) {
  if (!config || config.api !== "responses" || config.imageInput !== "responses" || !Array.isArray(screenshots) || !screenshots.length) {
    return { verdict: "skipped", findings: [] };
  }
  const metadataText = JSON.stringify({
    request: String(prompt ?? "").slice(0, 1500),
    deliverable,
    contract_excerpt: String(contract ?? "").slice(0, 1500),
    screenshots: screenshots.map((s, idx) => ({ index: idx + 1, page: s.page, viewport_width: s.viewport })),
  });
  // Low-detail vision inputs use ~85-300 tokens per image; reserve conservatively in budget ledger.
  const estimate = Math.ceil(Buffer.byteLength(visualCritiqueInstructions + metadataText, "utf8") / 2) + screenshots.length * 400;
  const requestedOutput = 1536;
  if (budget.calls >= budget.limits.calls || budget.input + estimate > budget.limits.promptTokens ||
      budget.limits.completionTokens - budget.output < 256) {
    return { verdict: "skipped", findings: [] };
  }
  const maxOutput = Math.min(requestedOutput, budget.limits.completionTokens - budget.output);
  const endpoint = chatModelEndpoint(config);
  const payload = {
    model: config.model,
    instructions: visualCritiqueInstructions,
    input: [{
      role: "user",
      content: [
        { type: "input_text", text: metadataText },
        ...screenshots.map((s) => ({ type: "input_image", image_url: s.dataUrl, detail: "low" })),
      ],
    }],
    stream: true,
    store: false,
    max_output_tokens: maxOutput,
    text: { format: { type: "json_object" } },
  };

  const callIndex = ++budget.calls;
  const row = {
    call_index: callIndex, requested_model: config.model, response_model: null, outcome: "unknown",
    http_status: null, prompt_tokens: null, prompt_cache_hit_tokens: null, prompt_cache_miss_tokens: null,
    completion_tokens: null, reasoning_tokens: null, attempt: budget.attempt,
    reserved_prompt_tokens: estimate, reserved_completion_tokens: maxOutput,
  };
  budget.usage.push(row);
  budget.input += estimate; budget.inputReserve += estimate;
  budget.output += maxOutput; budget.outputReserve += maxOutput;
  budget.persist();

  let received;
  try {
    const { response, data } = await fetchResponsesCompletion("evolve", config.model, endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json", ...config.headers, Authorization: "Bearer " + config.apiKey,
        "User-Agent": "midnight-arcade-visual-auditor/1.0", Accept: "text/event-stream",
      },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(config.timeoutMs || 90_000),
    }, {
      taskId: budget.taskId,
      callIndex,
      responseLimits: streamLimits,
      onUsage: (event) => {
        received = event;
        Object.assign(row, {
          call_index: event.call_index, requested_model: event.requested_model, response_model: event.response_model,
          outcome: event.outcome, http_status: event.http_status, prompt_tokens: event.prompt_tokens,
          prompt_cache_hit_tokens: event.prompt_cache_hit_tokens, prompt_cache_miss_tokens: event.prompt_cache_miss_tokens,
          completion_tokens: event.completion_tokens, reasoning_tokens: event.reasoning_tokens,
        });
      },
    });
    // If upstream temporarily disables image input (400/415/422) or errors, degrade gracefully without killing a functionally passing build.
    if (!response?.ok || data?.choices?.[0]?.finish_reason !== "stop") {
      console.warn("Visual screenshot critique skipped (upstream status " + (response?.status ?? "incomplete") + ").");
      return { verdict: "skipped", findings: [] };
    }
    const parsed = parseJsonObject(data.choices[0].message?.content);
    if (!parsed || !["pass", "revise"].includes(parsed.verdict) || !Array.isArray(parsed.findings)) {
      return { verdict: "skipped", findings: [] };
    }
    const findings = parsed.findings
      .filter((f) => typeof f === "string" && f.trim().length > 0)
      .map((f) => f.trim().slice(0, 600))
      .slice(0, 4);
    if (parsed.verdict === "revise" && findings.length > 0) {
      return { verdict: "revise", findings };
    }
    return { verdict: "pass", findings: [] };
  } catch (error) {
    console.warn("Visual screenshot critique skipped due to transport/parse issue: " + (error?.message ?? "unknown"));
    return { verdict: "skipped", findings: [] };
  } finally {
    const knownInput = tokenCount(received?.prompt_tokens), knownOutput = tokenCount(received?.completion_tokens);
    if (knownInput !== null) { budget.input += knownInput - estimate; budget.inputReserve -= estimate; }
    if (knownOutput !== null) { budget.output += knownOutput - maxOutput; budget.outputReserve -= maxOutput; }
    budget.persist();
    if (budget.input > budget.limits.promptTokens) throw budgetError(budget, "input");
    if (budget.output > budget.limits.completionTokens) throw budgetError(budget, "output");
  }
}
