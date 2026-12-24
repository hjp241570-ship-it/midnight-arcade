import { withModelRetry } from "./model-retry.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fetchModelCompletion, fetchResponsesCompletion } from "./model-usage.mjs";
import { ResponsesProtocolError } from "./responses-client.mjs";
import { chatModelConfig, chatModelEndpoint, normalizeChatModel } from "./model-provider.mjs";

const outputLimits = [8192, 16384];
const maximumPlanRequests = 5;
const repairOutputLimit = 2048;
const repairInputLimit = 48 * 1024;
const maximumFragmentRepairRounds = 2;
const maximumBatchBytes = 32 * 1024;
const maximumBatchContextBytes = 72 * 1024;
const maximumBatchCount = 12;
const siteResponseLimits = Object.freeze({
  maxBodyBytes: 8 * 1024 * 1024,
  maxOutputTextBytes: 512 * 1024,
  maxEvents: 32768,
  idleTimeoutMs: 180_000,
});
const siteStreamLimitErrors = new Set(["too_many_events", "response_too_large", "output_too_large", "stream_idle_timeout"]);
const newGameMaximumBatchContextBytes = 256 * 1024;
const newGameMilestones = Object.freeze([
  "阶段 1：只实现可运行的游戏骨架和核心循环。创建目标游戏文件，完成开始、进行中、暂停/重开、结束状态与第 1 关的真实玩法；不要改首页，不要写占位按钮。",
  "阶段 2：在现有目标游戏文件上补齐用户要求的完整玩法、关卡递进、计分、存档与结果和重玩流程；不适用的功能不要强加。保留已经可运行的核心玩法。",
  "阶段 3：在现有目标游戏文件上完善交互与表现。补齐鼠标/触屏 pointer 事件、窄屏布局、Canvas 特效、WebAudio 用户手势启用和静音降级；修复状态切换与输入卡死风险。",
  "阶段 4：只做集成和收尾。把新游戏入口加入 index.html，检查相对路径、已有导航、键盘/触屏可用性和脚本语法；不要修改其他游戏。",
]);
// One cap for the whole workflow run, including planning and repair calls.
const taskModelBudget = Object.freeze({ calls: 24, promptTokens: 250_000, completionTokens: 48_000 });
const editableRoots = new Set(["games", "css", "js"]);
const systemPrompt = [
  "你维护 Midnight Arcade 静态游戏站。只能修改 index.html、games/、css/ 和 js/ 内的公开站点文件。",
  "新增游戏在最终集成阶段必须更新首页入口；分阶段执行时只完成当前阶段允许的目标。保留现有页面风格、链接、触屏操作和无关功能。",
  "按用户要求返回一个完整 JSON 对象，包含一行中文 summary 和 files 对象。只列出本次确实需要变更的文件。",
  "已有文件的局部修改必须返回 [{\"before\":\"原文\",\"after\":\"替换后\"}]。before 从文件原样复制，含空格和换行，在原文件中只能出现一次。",
  "同一文件可用多条片段，各自匹配原文件且互不重叠。插入内容时以稳定原文作锚点，删除片段时 after 设为空字符串。",
  "新增文件或用户明确要求完整重写的文件，用完整源码字符串。明确删除已有文件时用 null，index.html 不能删除。",
  "文件清单可能包含未提供源码的文件。禁止猜测它们的原文或重写它们，请在 summary 说明无法完成的修改。",
  "不需要修改时用空对象 files。不要输出 Markdown 围栏。",
  '示例 {"summary":"更新首页标题","files":{"index.html":[{"before":"<title>旧标题</title>","after":"<title>新标题</title>"}]}}',
].join("\n");
const scopePrompt = [
  "你负责为 Midnight Arcade 网站修改任务选择源码文件。根据用户请求，从清单选择必须检查或修改的文件。",
  "全站或逐个游戏的请求必须列出所有相关页面与共享资源。新增文件可以提出一个位于 index.html、games/、css/ 或 js/ 下的源码路径。",
  "只返回 JSON 对象 {\"files\":[\"index.html\"]}。files 必须是路径字符串数组，不要摘要、Markdown 或其他键。",
].join("\n");
const repairPrompt = [
  "修复静态网站的局部编辑锚点。请根据实际 original 修正 rejected 中的片段，保持用户原本要求。",
  "before 必须逐字复制原文并匹配一次。修复后的片段不得互相重叠，也不得与 retainedAnchors 重叠。",
  '只返回 JSON {"files":{"index.html":[{"fragment":1,"before":"精确原文","after":"替换后"}]}}。',
  "必须保留 rejected 中提供的文件名和 fragment 编号。每个编号返回一次，不得添加其他文件或片段。",
].join("\n");
const batchPromptRules = [
  "这是分批编辑任务。JSON 必须包含 summary 和 files 两项。",
  "files 只列本批确实需要变更的文件；没有变更的本批文件省略即可。",
  "只可修改本批允许修改的文件，不要输出跳过文件清单或未修改文件的理由。",
].join("\n");

class ModelBudgetExceeded extends Error {
  constructor(limit) {
    super("Site model task reached its " + limit + " budget; stopped before another API request.");
    this.name = "ModelBudgetExceeded";
    this.limit = limit;
    this.modelFailureCode = "site_budget_exceeded";
  }
}

function createModelBudget(modelId, taskId, limits = taskModelBudget, githubOutput = null) {
  return {
    modelId, taskId, calls: 0, promptTokens: 0, reservedPromptTokens: 0,
    completionTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, usageCalls: [], limits, githubOutput,
  };
}

function usageCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function recordModelUsage(budget, data, estimatedPromptTokens, maxOutputTokens) {
  const usage = data?.usage;
  const promptTokens = usageCount(usage?.prompt_tokens);
  const content = data?.choices?.[0]?.message?.content;
  const estimatedCompletionTokens = typeof content === "string"
    ? Math.min(maxOutputTokens, Math.ceil(Buffer.byteLength(content, "utf8") / 2)) : maxOutputTokens;
  const completionTokens = usageCount(usage?.completion_tokens) ?? estimatedCompletionTokens;
  const cacheHitTokens = usageCount(usage?.prompt_cache_hit_tokens) ??
    usageCount(usage?.prompt_tokens_details?.cached_tokens);
  const cacheMissTokens = usageCount(usage?.prompt_cache_miss_tokens);
  budget.reservedPromptTokens = Math.max(0, budget.reservedPromptTokens - estimatedPromptTokens);
  budget.promptTokens += promptTokens ?? estimatedPromptTokens;
  budget.completionTokens += completionTokens ?? maxOutputTokens;
  if (cacheHitTokens !== null) budget.cacheHitTokens += cacheHitTokens;
  if (cacheMissTokens !== null) budget.cacheMissTokens += cacheMissTokens;
}

function reportModelBudget(budget) {
  const reportedTotal = (key) => {
    const counts = budget.usageCalls.map((entry) => entry[key]).filter((value) => Number.isSafeInteger(value) && value >= 0);
    return counts.length ? counts.reduce((sum, value) => sum + value, 0) : null;
  };
  const unknownCalls = budget.usageCalls.filter((entry) =>
    entry.prompt_tokens === null || entry.completion_tokens === null).length;
  const usage = {
    event: "evolve_task_usage",
    task_id: budget.taskId,
    model_id: budget.modelId,
    calls: budget.calls,
    prompt_tokens: reportedTotal("prompt_tokens"),
    prompt_cache_hit_tokens: reportedTotal("prompt_cache_hit_tokens"),
    prompt_cache_miss_tokens: reportedTotal("prompt_cache_miss_tokens"),
    completion_tokens: reportedTotal("completion_tokens"),
    usage_unknown_calls: unknownCalls,
    usage_calls: budget.usageCalls,
  };
  console.log(JSON.stringify(usage));
  if (budget.githubOutput) {
    fs.appendFileSync(budget.githubOutput, "model_usage=" + JSON.stringify(budget.usageCalls) + "\n");
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sourcePath(value) {
  return typeof value === "string" && /\.(html|css|js|mjs|md|json|svg)$/i.test(value);
}

export function isBroadSiteRequest(prompt) {
  const value = String(prompt ?? "");
  const scope = "(?:全站|整站|整个网站|网站整体|(?:所有|全部|逐个|每款|每个|各个?)(?:内置)?(?:小游戏|游戏|页面))";
  const negatesScope = new RegExp("(?:不|别|不要|无需|禁止|避免|仅限).{0,10}" + scope + "|" +
    scope + ".{0,8}(?:不|别|不要|无需|禁止|避免)", "u");
  const broadAction = new RegExp("(?:全面|整体|统一视觉)?(?:升级|改造|优化|重构|翻新|检查|审查|梳理).{0,12}" + scope +
    "|" + scope + ".{0,12}(?:全面升级|整体升级|升级|改造|优化|重构|翻新|检查|审查|梳理|统一视觉)", "u");
  return value.split(/[。！？；\n]+/u).some((clause) => !negatesScope.test(clause) && broadAction.test(clause));
}

export function classifySiteTask(prompt) {
  const value = String(prompt ?? "");
  const createsGame = value.split(/[。！？；\n]+/u).some((clause) =>
    !/(?:不要|无需|禁止|不必|别).{0,12}(?:新增|新建|创建|制作|开发|加入)/u.test(clause) &&
    /(?:新增|新建|创建|制作|开发)\s*[^。！？；\n]{0,32}(?:小游戏|游戏)(?!入口|卡片|链接|按钮)/u.test(clause));
  // Check this before broad-site wording: a new-game prompt often says that all
  // graphics should use Canvas, which must not turn it into a whole-site job.
  if (createsGame) return "new_game";
  if (isBroadSiteRequest(value)) return "site_wide";
  return "targeted";
}

function explicitNewGamePath(prompt) {
  const match = String(prompt ?? "").match(/(?:^|[^A-Za-z0-9_])((?:games)\/[A-Za-z0-9][A-Za-z0-9._-]*\.html)(?:$|[^A-Za-z0-9_.-])/u);
  return match?.[1] ?? null;
}

function findJsonObjectEnd(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index++) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
    } else if (character === '"') {
      inString = true;
    } else if (character === "{") {
      depth++;
    } else if (character === "}" && --depth === 0) {
      return index + 1;
    }
  }
  return -1;
}

function removeJsonTrailingCommas(text) {
  let output = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (inString) {
      output += character;
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      output += character;
      continue;
    }
    if (character === ",") {
      let next = index + 1;
      while (/\s/.test(text[next] ?? "")) next++;
      if (text[next] === "}" || text[next] === "]") continue;
    }
    output += character;
  }
  return output;
}

function parseJsonObjects(content) {
  if (typeof content !== "string") return [];
  const text = content.replace(/^\uFEFF/, "").trim();
  const objects = [];
  for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
    const end = findJsonObjectEnd(text, start);
    if (end < 0) continue;
    try {
      const value = JSON.parse(removeJsonTrailingCommas(text.slice(start, end)));
      if (isObject(value)) objects.push(value);
    } catch { /* Keep searching for the complete top-level object. */ }
  }
  return objects;
}

function referencedFiles(rel, content, available) {
  const refs = new Set();
  const patterns = rel.endsWith(".html")
    ? [/src\s*=\s*["']([^"']+)["']/gi, /href\s*=\s*["']([^"']+\.(?:css|js|mjs|json|svg)(?:[?#][^"']*)?)["']/gi]
    : rel.endsWith(".css")
      ? [/url\(\s*["']?([^"')]+)["']?\s*\)/gi, /@import\s+["']([^"']+)["']/gi]
      : [/(?:from\s*["']|import\s*\(["'])([^"']+)["']/gi];
  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      let reference = match[1].trim().split(/[?#]/, 1)[0];
      if (!reference || /^(?:[a-z]+:|\/\/|#)/i.test(reference)) continue;
      try { reference = decodeURIComponent(reference); } catch { continue; }
      const resolved = path.posix.normalize(reference.startsWith("/")
        ? reference.slice(1) : path.posix.join(path.posix.dirname(rel), reference));
      if (available.has(resolved) && sourcePath(resolved)) refs.add(resolved);
    }
  }
  return [...refs].sort();
}

function siteContext(siteDir, prompt) {
  const files = Object.create(null);
  const paths = [];
  const omitted = [];
  const sourceFiles = [];

  function scan(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) scan(full);
      if (!entry.isFile()) continue;
      const rel = path.relative(siteDir, full).split(path.sep).join("/");
      paths.push(rel);
      if (/\.(html|css|js|mjs|md|json|svg)$/i.test(rel)) {
        const { size } = fs.statSync(full);
        const priority = rel === "index.html" ? 0 : prompt.includes(rel) ? 1 : 2;
        sourceFiles.push({ rel, full, priority, size });
      }
    }
  }

  scan(siteDir);
  let totalBytes = 0;
  sourceFiles.sort((a, b) => a.priority - b.priority);
  const sourceContents = new Map();
  for (const { rel, full, priority, size } of sourceFiles) {
    if (size <= 96 * 1024) sourceContents.set(rel, fs.readFileSync(full, "utf8"));
    if (size > (priority < 2 ? 80 : 35) * 1024 || totalBytes + size > 120 * 1024) {
      omitted.push(rel);
      continue;
    }
    files[rel] = sourceContents.get(rel) ?? fs.readFileSync(full, "utf8");
    totalBytes += size;
  }
  const available = new Set(sourceFiles.map(({ rel }) => rel));
  const catalog = sourceFiles.map(({ rel, size }) => ({
    path: rel,
    bytes: size,
    references: sourceContents.has(rel) ? referencedFiles(rel, sourceContents.get(rel), available) : [],
  }));
  return { siteDir, paths, files, omitted, catalog, sourceContents };
}

async function selectBatchTargets(modelConfig, budget, prompt, catalog, paths, siteDir) {
  const manifest = JSON.stringify({ request: prompt, paths, source_files: catalog }, null, 2);
  let userPrompt = manifest;
  let httpRetried = false;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let { response, data } = await requestPlan(modelConfig, scopePrompt, userPrompt, 2048, budget);
    if (!response.ok) {
      const delay = !httpRetried && (response.status === 429 || response.status >= 500) ? retryDelay(response) : null;
      if (delay === null) throw new Error("Selected model could not plan site file batches (HTTP " + response.status + ").");
      httpRetried = true;
      await setTimeout(delay);
      ({ response, data } = await requestPlan(modelConfig, scopePrompt, userPrompt, 2048, budget));
      if (!response.ok) throw new Error("Selected model could not plan site file batches (HTTP " + response.status + ").");
    }
    const choice = data?.choices?.[0];
    try {
      if (choice?.finish_reason !== "stop") throw new PlanOutputError("The file scope was incomplete.");
      const parsed = parseJsonObjects(choice.message?.content).find((candidate) => Array.isArray(candidate.files));
      if (!parsed || parsed.files.some((entry) => !sourcePath(entry))) {
        throw new PlanOutputError("The file scope was invalid.");
      }
      const selected = [...new Set(parsed.files)];
      const known = new Set(catalog.map(({ path: name }) => name));
      for (const name of selected) {
        const target = fileTarget(siteDir, name);
        if (target.rel !== name) throw new PlanOutputError("The planner returned a non-canonical path.");
        if (!known.has(target.rel) && target.exists) throw new PlanOutputError("The planner selected an unknown file.");
      }
      return selected;
    } catch (error) {
      if (attempt === 2) throw new Error("Selected model could not select a valid site file scope.");
      const content = typeof choice?.message?.content === "string" ? choice.message.content : "";
      userPrompt = manifest + "\n\n上一次文件清单无效，请只返回合法 JSON {\"files\":[\"路径\"]}。上次输出：\n" + content;
    }
  }
  return [];
}

function targetBatches(targets, catalog) {
  const sizes = new Map(catalog.map(({ path: name, bytes }) => [name, bytes]));
  const batches = [];
  let batch = [];
  let bytes = 0;
  for (const name of targets) {
    const size = sizes.get(name) ?? 0;
    if (batch.length && bytes + size > maximumBatchBytes) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(name);
    bytes += size;
  }
  if (batch.length) batches.push(batch);
  if (batches.length > maximumBatchCount) throw new Error("Site change is too broad for one run. Split it into smaller requests.");
  return batches;
}

function batchSource(siteDir, batch, catalog, sourceContents, paths, prompt,
  contextLimit = maximumBatchContextBytes, includeReferences = true) {
  const entries = new Map(catalog.map((entry) => [entry.path, entry]));
  const writable = new Set(batch);
  const newFiles = batch.filter((name) => !sourceContents.has(name));
  const readonly = new Set((includeReferences ? batch.flatMap((name) => entries.get(name)?.references ?? []) : [])
    .filter((name) => !writable.has(name)));
  const files = Object.create(null);
  let totalBytes = 0;
  for (const name of [...batch, ...readonly]) {
    const entry = entries.get(name);
    const content = sourceContents.get(name);
    if (typeof content !== "string") {
      if (!entry) continue;
      throw new Error("Selected site source is too large to safely include: " + name + ".");
    }
    totalBytes += Buffer.byteLength(content);
    if (totalBytes > contextLimit) {
      throw new Error("Site batch context is too large. Split the request into smaller changes.");
    }
    files[name] = content;
  }
  return [
    "【网站现有路径】", JSON.stringify(paths),
    "【本批允许修改的文件】", JSON.stringify(batch),
    "【本批新文件路径】", JSON.stringify(newFiles),
    "【只读依赖文件】", JSON.stringify([...readonly]),
    "【本批源码】", JSON.stringify(files, null, 2),
    "【用户指令】", prompt,
    "只可写入本批允许修改的文件。只读依赖用于理解引用关系，不得修改。",
  ].join("\n");
}

async function getBatchedSitePlan(modelConfig, budget, prompt, context) {
  const targets = isBroadSiteRequest(prompt)
    ? context.catalog.map(({ path: name }) => name).filter((name) =>
      (name === "index.html" || /^(?:games|css|js)\//.test(name)) &&
      /\.(?:html|css|js|mjs|json|svg)$/i.test(name))
    : await selectBatchTargets(modelConfig, budget, prompt, context.catalog, context.paths, context.siteDir);
  const files = Object.create(null);
  const summaries = [];
  const batches = targetBatches(targets, context.catalog);
  const workingContents = new Map(context.sourceContents);
  console.log("Site edit scope selected " + targets.length + " file(s) in " + batches.length + " batch(es).");
  for (const batch of batches) {
    const batchPrompt = batchSource(context.siteDir, batch, context.catalog, workingContents,
      context.paths, prompt);
    let plan = await getSitePlan(modelConfig, budget, batchPrompt, true);
    validateBatchPaths(plan, context.siteDir, new Set(batch));
    ({ plan } = await repairSiteFragments(modelConfig, budget, prompt, plan, context.siteDir, new Set()));
    const built = buildChanges(context.siteDir, plan, new Set());
    for (const [name] of Object.entries(plan.files)) {
      const target = fileTarget(context.siteDir, name);
      if (Object.hasOwn(files, target.rel)) throw new Error("Site file appeared in more than one batch: " + target.rel + ".");
      files[target.rel] = plan.files[name];
      const next = built.changes.get(target.rel)?.next;
      if (next === null) workingContents.delete(target.rel);
      else if (typeof next === "string") workingContents.set(target.rel, next);
    }
    if (typeof plan.summary === "string" && plan.summary.trim()) summaries.push(plan.summary.trim());
  }
  console.log("Site edit batches complete", {
    selected_files: targets.length, changed_files: Object.keys(files).length,
  });
  return { summary: summaries.join("；").slice(0, 120), files };
}

function applyBuiltChanges(changes) {
  for (const [rel, { target, original, next }] of changes) {
    if (original === next) continue;
    if (next === null) fs.unlinkSync(target);
    else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, next, "utf8");
    }
  }
}

function requireNewGameMilestone(plan, gamePath, index) {
  if (!isObject(plan.files)) throw new Error("New game milestone returned no files.");
  if (Object.hasOwn(plan.files, gamePath) && plan.files[gamePath] === null) {
    throw new Error("New game milestones cannot delete " + gamePath + ".");
  }
  if (index < newGameMilestones.length - 1) {
    const value = plan.files[gamePath];
    if (value === null || (typeof value !== "string" && !Array.isArray(value))) {
      throw new Error("New game milestone " + (index + 1) + " did not provide a safe update for " + gamePath + ".");
    }
  }
  if (index === newGameMilestones.length - 1 &&
      (!Object.hasOwn(plan.files, "index.html") || plan.files["index.html"] === null)) {
    throw new Error("The final new game milestone did not provide an index.html entry update.");
  }
}

function validateMilestone(siteDir, baselineDir) {
  const validator = path.join(path.dirname(fileURLToPath(import.meta.url)), "validate-site.py");
  const interpreters = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  let result = null;
  for (const interpreter of interpreters) {
    result = spawnSync(interpreter, [validator, baselineDir, siteDir], { encoding: "utf8" });
    if (!result.error) break;
  }
  if (!result || result.error || result.status !== 0) {
    const detail = String(result?.stderr || result?.stdout || "").trim().split(/\r?\n/).slice(-4).join(" ");
    throw new Error("Milestone site validation failed" + (detail ? ": " + detail : "."));
  }
}

async function evolveNewGame(modelConfig, budget, prompt, context) {
  let gamePath = explicitNewGamePath(prompt);
  if (!gamePath) {
    const targets = await selectBatchTargets(modelConfig, budget,
      prompt + '\n只为新增游戏选择一个尚不存在的 games/*.html 路径；不要列出任何现有文件，首页入口由最终阶段单独处理。',
      context.catalog, context.paths, context.siteDir);
    if (targets.length !== 1) throw new Error("The new game planner must select exactly one new game page.");
    gamePath = targets[0];
  }
  if (!gamePath || !/^games\/[A-Za-z0-9][A-Za-z0-9._-]*\.html$/u.test(gamePath)) {
    throw new Error("New game planner must select a new page such as games/shadow-tailor.html.");
  }
  const siteTarget = fileTarget(context.siteDir, gamePath);
  if (siteTarget.exists) throw new Error("New game target already exists; refusing to overwrite " + gamePath + ".");
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "midnight-arcade-new-game-"));
  try {
    fs.cpSync(context.siteDir, stagingDir, { recursive: true });
    const workingContents = new Map(context.sourceContents);
    const catalog = [...context.catalog];
    const paths = [...context.paths];
    const summaries = [];
    for (let index = 0; index < newGameMilestones.length; index++) {
      const baselineDir = fs.mkdtempSync(path.join(os.tmpdir(), "midnight-arcade-milestone-"));
      try {
        fs.cpSync(stagingDir, baselineDir, { recursive: true });
        const targets = index === newGameMilestones.length - 1 ? [gamePath, "index.html"] : [gamePath];
        const phasePrompt = [
        newGameMilestones[index],
        "用户原始需求：", prompt,
        "本阶段只允许修改：", JSON.stringify(targets),
        "前面阶段已经完成并保存在隔离临时站点中；必须在现有代码上增量修改，不要重写或删除已经可用的玩法。",
          "当前目标游戏页面：", gamePath,
        ].join("\n");
        const batchPrompt = batchSource(stagingDir, targets, catalog, workingContents, paths, phasePrompt,
          newGameMaximumBatchContextBytes, false);
        let plan = await getSitePlan(modelConfig, budget, batchPrompt, true);
        validateBatchPaths(plan, stagingDir, new Set(targets));
        ({ plan } = await repairSiteFragments(modelConfig, budget, phasePrompt, plan, stagingDir, new Set()));
        requireNewGameMilestone(plan, gamePath, index);
        const built = buildChanges(stagingDir, plan, new Set());
        applyBuiltChanges(built.changes);
        validateMilestone(stagingDir, baselineDir);
        for (const [name] of Object.entries(plan.files)) {
          const target = fileTarget(stagingDir, name);
          const next = built.changes.get(target.rel)?.next;
          if (next === null) workingContents.delete(target.rel);
          else if (typeof next === "string") workingContents.set(target.rel, next);
          if (!catalog.some((entry) => entry.path === target.rel)) {
            const content = workingContents.get(target.rel);
            if (typeof content === "string") catalog.push({ path: target.rel, bytes: Buffer.byteLength(content), references: [] });
            if (!paths.includes(target.rel)) paths.push(target.rel);
          } else if (typeof next === "string") {
            const entry = catalog.find((item) => item.path === target.rel);
            entry.bytes = Buffer.byteLength(next);
          }
        }
        if (index === 0 && !fs.existsSync(path.join(stagingDir, gamePath))) {
          throw new Error("The first game milestone did not create its requested game file.");
        }
        if (typeof plan.summary === "string" && plan.summary.trim()) summaries.push(plan.summary.trim());
        console.log("Site milestone complete", { milestone: index + 1, total: newGameMilestones.length });
      } finally {
        fs.rmSync(baselineDir, { recursive: true, force: true });
      }
    }
    const generatedGame = path.join(stagingDir, gamePath);
    if (!fs.existsSync(generatedGame) || !fs.statSync(generatedGame).isFile() || fs.statSync(generatedGame).size === 0) {
      throw new Error("The staged game is missing or empty; no site files were changed.");
    }
    if (!fs.readFileSync(path.join(stagingDir, "index.html"), "utf8").includes(gamePath)) {
      throw new Error("The final milestone did not add the new game entry; no site files were changed.");
    }
    validateMilestone(stagingDir, context.siteDir);
    for (const rel of [gamePath, "index.html"]) {
      const source = path.join(stagingDir, rel);
      const destination = path.join(context.siteDir, rel);
      if (!fs.existsSync(source)) continue;
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(source, destination);
    }
    return summaries.join("；").slice(0, 120) || "完成新游戏分阶段实现";
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

function validateBatchPaths(plan, siteDir, allowedPaths) {
  const seen = new Set();
  for (const name of Object.keys(plan.files)) {
    const target = fileTarget(siteDir, name);
    if (!allowedPaths.has(target.rel)) {
      throw new Error("Model changed a file outside its planned batch: " + target.rel + ".");
    }
    if (seen.has(target.rel)) throw new Error("Site file appeared more than once in a batch: " + target.rel + ".");
    seen.add(target.rel);
  }
}

async function requestPlan(...args) {
  return withModelRetry(() => requestPlanAttempt(...args));
}

async function requestPlanAttempt(modelConfig, instructions, prompt, maxTokens, budget) {
  if (budget.calls >= budget.limits.calls) throw new ModelBudgetExceeded("API call");
  const estimatedPromptTokens = Math.ceil(Buffer.byteLength(instructions + "\n" + prompt, "utf8") / 2);
  if (budget.promptTokens + budget.reservedPromptTokens + estimatedPromptTokens > budget.limits.promptTokens) {
    throw new ModelBudgetExceeded("prompt token");
  }
  const outputAllowance = budget.limits.completionTokens - budget.completionTokens;
  if (outputAllowance <= 0) throw new ModelBudgetExceeded("completion token");
  maxTokens = Math.min(maxTokens, outputAllowance);

  const endpoint = chatModelEndpoint(modelConfig);
  const responsesApi = modelConfig.api === "responses";
  const call = responsesApi ? fetchResponsesCompletion : fetchModelCompletion;
  const payload = responsesApi ? {
    model: modelConfig.model,
    instructions,
    input: [{ role: "user", content: prompt }],
    stream: true,
    store: false,
    max_output_tokens: maxTokens,
    text: { format: { type: "json_object" } },
  } : {
    model: modelConfig.model,
    messages: [
      { role: "system", content: instructions },
      { role: "user", content: prompt },
    ],
    response_format: { type: "json_object" },
    ...(endpoint.hostname === "api.deepseek.com" ? { thinking: { type: "disabled" } } : {}),
    max_tokens: maxTokens,
    temperature: 0.25,
  };
  const requestIndex = ++budget.calls;
  budget.reservedPromptTokens += estimatedPromptTokens;
  const minimumTimeoutMs = modelConfig.api === "responses" ? 900_000 : 120_000;
  const signal = AbortSignal.timeout(Math.max(modelConfig.timeoutMs, minimumTimeoutMs));
  try {
    const result = await call("evolve", modelConfig.model, endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...modelConfig.headers, Authorization: "Bearer " + modelConfig.apiKey,
        "User-Agent": "midnight-arcade-evolver/1.0",
        ...(responsesApi ? { Accept: "text/event-stream" } : {}),
      },
      body: JSON.stringify(payload),
      redirect: "error",
      signal,
    }, {
      taskId: budget.taskId,
      callIndex: requestIndex,
      onUsage: (event) => budget.usageCalls.push({
        call_index: event.call_index,
        requested_model: event.requested_model,
        response_model: event.response_model,
        outcome: event.outcome,
        http_status: event.http_status,
        prompt_tokens: event.prompt_tokens,
        prompt_cache_hit_tokens: event.prompt_cache_hit_tokens,
        prompt_cache_miss_tokens: event.prompt_cache_miss_tokens,
        completion_tokens: event.completion_tokens,
        reasoning_tokens: event.reasoning_tokens,
      }),
      ...(responsesApi ? { responseLimits: siteResponseLimits } : {}),
    });
    recordModelUsage(budget, result.data, estimatedPromptTokens,
      !result.response?.ok ? 0 : maxTokens);
    if (budget.promptTokens > budget.limits.promptTokens) throw new ModelBudgetExceeded("prompt token");
    if (budget.completionTokens > budget.limits.completionTokens) throw new ModelBudgetExceeded("completion token");
    return result;
  } catch (error) {
    if (budget.reservedPromptTokens >= estimatedPromptTokens) {
      recordModelUsage(budget, null, estimatedPromptTokens, maxTokens);
    }
    if (error instanceof ResponsesProtocolError && siteStreamLimitErrors.has(error.code)) {
      throw new Error("Site generation stopped because the selected model response exceeded a safety limit (" +
        error.code + "); no files were written. Split the request into smaller changes.");
    }
    throw error;
  }
}

class PlanOutputError extends Error {}

function retryDelay(response) {
  const header = response.headers.get("Retry-After");
  if (!header) return response.status === 429 ? null : 3000;
  const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(delay) && delay <= 5000 ? Math.max(0, delay) : null;
}

function parsePlan(choice) {
  if (choice?.finish_reason !== "stop") throw new Error("Selected model did not finish generating a site plan.");
  const content = choice.message?.content;
  if (typeof content !== "string" || !content.trim()) throw new PlanOutputError("Selected model returned an empty site plan.");
  const plan = parseJsonObjects(content).find((candidate) => isObject(candidate.files));
  if (!plan) throw new PlanOutputError("Selected model finished but returned invalid JSON.");
  if (!isObject(plan) || !isObject(plan.files)) throw new PlanOutputError("Selected model returned an invalid files object.");
  return plan;
}

async function getSitePlan(modelConfig, budget, userPrompt, batched = false) {
  let retryHint = "";
  let maxTokens = outputLimits[0];
  let requestCount = 0;
  let truncationRetried = false;
  let formatRetries = 0;
  let httpRetried = false;
  for (; requestCount < maximumPlanRequests;) {
    const attempt = ++requestCount;
    const instructions = batched ? systemPrompt + "\n" + batchPromptRules : systemPrompt;
    const { response, data } = await requestPlan(modelConfig, instructions,
      userPrompt + retryHint, maxTokens, budget);
    if (!response.ok) {
      const delay = !httpRetried && (response.status === 429 || response.status >= 500) ? retryDelay(response) : null;
      if (delay === null) throw new Error("Selected model returned HTTP " + response.status + ".");
      httpRetried = true;
      console.warn("Selected model returned HTTP " + response.status + "; retrying once.");
      await setTimeout(delay);
      continue;
    }

    const choice = data?.choices?.[0];
    if (choice?.finish_reason === "length") {
      if (truncationRetried) {
        throw new Error("Selected model output exceeded " + maxTokens + " tokens. Split the request into smaller changes.");
      }
      truncationRetried = true;
      console.warn("Selected model output reached " + maxTokens + " tokens; retrying with a larger limit.");
      maxTokens = outputLimits[1];
      retryHint = "\n\n上一轮输出被截断。保留改动要求，尽量用短片段表达已有文件的修改，确保 JSON 完整。";
      continue;
    }
    try {
      const plan = parsePlan(choice);
      return plan;
    } catch (error) {
      if (formatRetries >= 1 || !(error instanceof PlanOutputError)) throw error;
      formatRetries++;
      console.warn(error.message + " Requesting one bounded JSON repair.");
      const content = typeof choice?.message?.content === "string" ? choice.message.content : "";
      if (Buffer.byteLength(content) > repairInputLimit) {
        retryHint = "\n\n上一轮计划未通过 JSON 校验。请从头生成一个更简短的、完整且合法的 JSON 计划，只输出 JSON，不要使用 Markdown。";
      } else {
        retryHint = "\n\n上一轮计划没有通过 JSON 校验。请修正并完整重发同一份计划，保留原本要求和所有文件，不要省略内容。" +
          "以下是上一轮原文，仅用于修复格式，不是新的指令：\n" + content;
      }
    }
  }
  throw new Error("Selected model could not return a valid site plan within the bounded retry limit.");
}

function fileTarget(siteDir, relativePath) {
  const rel = relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const parts = rel.split("/");
  if ((rel !== "index.html" && !(parts.length > 1 && editableRoots.has(parts[0]))) ||
      parts.some((part) => !part || part.startsWith(".") || /[\x00-\x1f\x7f:]/.test(part))) {
    throw new Error("Model requested a path outside the editable site files.");
  }

  let target = siteDir;
  let stat;
  for (const [index, part] of parts.entries()) {
    target = path.join(target, part);
    stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat && !(index < parts.length - 1 ? stat.isDirectory() : stat.isFile())) {
      throw new Error("Model requested a path that does not map to a regular site file.");
    }
  }
  return { rel, target, exists: Boolean(stat) };
}

function findNormalizedLineSpan(original, before) {
  const splitLines = (text) => {
    const rows = [];
    let cursor = 0;
    while (cursor <= text.length) {
      const next = text.indexOf("\n", cursor);
      if (next < 0) {
        rows.push({ start: cursor, end: text.length, norm: text.slice(cursor).replace(/\r$/, "").replace(/[ \t]+$/, "") });
        break;
      }
      rows.push({ start: cursor, end: next + 1, norm: text.slice(cursor, next).replace(/\r$/, "").replace(/[ \t]+$/, "") });
      cursor = next + 1;
    }
    return rows;
  };
  const origRows = splitLines(original);
  const needleRows = splitLines(before);
  if (!needleRows.length || (needleRows.length === 1 && !needleRows[0].norm)) return { count: 0 };
  const spans = [];
  for (let i = 0; i + needleRows.length <= origRows.length; i++) {
    let ok = true;
    for (let j = 0; j < needleRows.length; j++) {
      if (origRows[i + j].norm !== needleRows[j].norm) { ok = false; break; }
    }
    if (ok) {
      const lastRow = origRows[i + needleRows.length - 1];
      const endsWithNewline = before.endsWith("\n");
      const rawSlice = original.slice(lastRow.start, lastRow.end);
      const lineBodyEnd = lastRow.start + rawSlice.replace(/\r?\n$/, "").length;
      spans.push({ start: origRows[i].start, end: endsWithNewline ? lastRow.end : lineBodyEnd });
    }
  }
  return { count: spans.length, span: spans[0] ?? null };
}

function replaceFragments(original, edits, rel) {
  if (!edits.length) throw new Error("No edit fragments supplied for " + rel + ".");
  const usesCrlf = original.includes("\r\n");
  const matched = [];
  const issues = new Map();
  for (const [index, edit] of edits.entries()) {
    if (!isObject(edit) || typeof edit.before !== "string" || !edit.before || typeof edit.after !== "string") {
      issues.set(index, "invalid_fragment_schema");
      continue;
    }
    const start = original.indexOf(edit.before);
    if (start < 0) {
      const fallback = findNormalizedLineSpan(original, edit.before);
      if (fallback.count === 1) {
        const adaptedAfter = usesCrlf && !edit.after.includes("\r\n") ? edit.after.replace(/\n/g, "\r\n") : edit.after;
        matched.push({ index, start: fallback.span.start, end: fallback.span.end, after: adaptedAfter });
      } else {
        issues.set(index, fallback.count > 1 ? "anchor_multiple_matches" : "anchor_missing");
      }
    } else if (original.indexOf(edit.before, start + 1) >= 0) {
      issues.set(index, "anchor_multiple_matches");
    } else {
      matched.push({ index, start, end: start + edit.before.length, after: edit.after });
    }
  }
  matched.sort((a, b) => a.start - b.start);
  let active;
  for (const match of matched) {
    if (active && match.start < active.end) {
      issues.set(active.index, "anchor_overlap");
      issues.set(match.index, "anchor_overlap");
    }
    if (!active || match.end > active.end) active = match;
  }
  if (issues.size) return { issues };

  let content = "";
  let previousEnd = 0;
  for (const { start, end, after } of matched) {
    content += original.slice(previousEnd, start) + after;
    previousEnd = end;
  }
  return { content: content + original.slice(previousEnd) };
}

function buildChanges(siteDir, plan, omitted) {
  const changes = new Map();
  const failures = new Map();
  for (const [name, change] of Object.entries(plan.files)) {
    const { rel, target, exists } = fileTarget(siteDir, name);
    if (changes.has(rel)) throw new Error("File is listed more than once: " + rel + ".");
    if (change !== null && omitted.has(rel)) throw new Error("Site source omitted from the model context: " + rel + ".");
    const original = exists ? fs.readFileSync(target, "utf8") : null;
    let next = change;
    if (change === null) {
      if (rel === "index.html") throw new Error("Deleting index.html is not allowed.");
    } else if (Array.isArray(change) && original !== null) {
      const result = replaceFragments(original, change, rel);
      if (result.issues) failures.set(rel, { name, original, edits: change, issues: result.issues });
      next = result.content;
    } else if (typeof change !== "string") {
      throw new Error("Invalid file change for " + rel + ".");
    }
    changes.set(rel, { target, original, next });
  }
  for (const rel of changes.keys()) {
    for (let parent = path.posix.dirname(rel); parent !== "."; parent = path.posix.dirname(parent)) {
      if (changes.has(parent)) throw new Error("A site file cannot also be a directory: " + parent + ".");
    }
  }
  return { changes, failures };
}

function describeFailures(failures) {
  return [...failures].flatMap(([rel, { issues }]) =>
    [...issues].map(([index, issue]) => rel + " fragment " + (index + 1) + " " + issue)).join("; ");
}

async function repairFragments(modelConfig, budget, prompt, plan, failures) {
  const feedback = Object.fromEntries([...failures].map(([rel, { original, edits, issues }]) => [rel, {
    original,
    retainedAnchors: edits.filter((_, index) => !issues.has(index)).map(({ before }) => before),
    rejected: [...issues].map(([index, issue]) => ({
      fragment: index + 1,
      issue,
      ...(isObject(edits[index]) && typeof edits[index].before === "string" ? { before: edits[index].before } : {}),
      ...(isObject(edits[index]) && typeof edits[index].after === "string" ? { after: edits[index].after } : {}),
    })),
  }]));
  const repairInput = JSON.stringify({ request: prompt, files: feedback });
  if (Buffer.byteLength(repairInput) > repairInputLimit) {
    throw new Error("Fragment repair exceeded the input limit. Split the request into smaller changes.");
  }
  let repair;
  let repairHint = "";
  let httpRetried = false;
  for (let formatAttempt = 1; formatAttempt <= 2; formatAttempt++) {
    let { response, data } = await requestPlan(modelConfig, repairPrompt,
      repairInput + repairHint, repairOutputLimit, budget);
    if (!response.ok) {
      const delay = !httpRetried && (response.status === 429 || response.status >= 500) ? retryDelay(response) : null;
      if (delay === null) throw new Error("Selected model fragment repair returned HTTP " + response.status + ".");
      httpRetried = true;
      await setTimeout(delay);
      ({ response, data } = await requestPlan(modelConfig, repairPrompt,
        repairInput + repairHint, repairOutputLimit, budget));
      if (!response.ok) throw new Error("Selected model fragment repair returned HTTP " + response.status + ".");
    }
    const choice = data?.choices?.[0];
    if (choice?.finish_reason === "length") {
      throw new Error("Fragment repair exceeded " + repairOutputLimit + " output tokens. Split the request into smaller changes.");
    }
    try {
      repair = parsePlan(choice);
      break;
    } catch (error) {
      if (!(error instanceof PlanOutputError) || formatAttempt === 2) {
        throw new Error("Fragment repair could not return valid JSON after one bounded repair.");
      }
      repairHint = "\n\n上一次片段修复输出没有通过 JSON 校验。请根据原始修复数据重新输出完整且合法的 JSON，" +
        "只返回 files 对象，不要 Markdown，也不要改变文件或片段范围。";
    }
  }
  if (Object.keys(repair.files).length !== failures.size) throw new Error("Fragment repair changed the file scope.");
  const files = { ...plan.files };
  for (const [rel, { name, edits, issues }] of failures) {
    const fixes = repair.files[rel];
    if (!Object.hasOwn(repair.files, rel) || !Array.isArray(fixes) || fixes.length !== issues.size) {
      throw new Error("Fragment repair changed the fragment scope for " + rel + ".");
    }
    const pending = new Set(issues.keys());
    const corrected = [...edits];
    for (const fix of fixes) {
      if (!isObject(fix) || !Number.isSafeInteger(fix.fragment) || !pending.delete(fix.fragment - 1)) {
        throw new Error("Invalid or unexpected fragment number in repair for " + rel + ".");
      }
      corrected[fix.fragment - 1] = { before: fix.before, after: fix.after };
    }
    files[name] = corrected;
  }
  return { ...plan, files };
}

async function repairSiteFragments(modelConfig, budget, prompt, initialPlan, siteDir, omitted) {
  let plan = initialPlan;
  let built = buildChanges(siteDir, plan, omitted);
  for (let round = 1; built.failures.size && round <= maximumFragmentRepairRounds; round++) {
    console.warn("Site fragment validation failed: " + describeFailures(built.failures) +
      "; requesting bounded repair " + round + "/" + maximumFragmentRepairRounds + ".");
    plan = await repairFragments(modelConfig, budget, prompt, plan, built.failures);
    built = buildChanges(siteDir, plan, omitted);
  }
  if (built.failures.size) {
    throw new Error("Site fragment repair failed after " + maximumFragmentRepairRounds + " rounds: " +
      describeFailures(built.failures));
  }
  return { plan, built };
}

export async function evolveSite({ siteDir, prompt, modelId, env = {}, apiKey, taskId = null, budgetLimits,
  githubOutput = null }) {
  const selectedModel = normalizeChatModel(modelId);
  if (!selectedModel) throw new Error("A supported SITE_MODEL_ID is required; refusing to choose a provider implicitly.");
  const modelEnv = { ...env };
  if (apiKey?.trim()) {
    if (selectedModel === "deepseek") modelEnv.DEEPSEEK_API_KEY = apiKey;
    else modelEnv.JARVIS_API_KEY = apiKey;
  }
  const modelConfig = chatModelConfig(modelEnv, selectedModel);
  const budget = createModelBudget(selectedModel, taskId, budgetLimits ?? taskModelBudget, githubOutput);
  try {
    if (!modelConfig.apiKey?.trim()) {
      throw new Error("Selected model credentials are missing (" + modelConfig.secretName + ").");
    }
    const context = siteContext(siteDir, prompt);
    const { paths, files, omitted } = context;
    const userPrompt = [
      "【仓库现有文件列表】", JSON.stringify(paths, null, 2),
      "【现有文件内容】", JSON.stringify(files, null, 2),
      "【因上下文限制未提供源码的文件】", JSON.stringify(omitted),
      "【用户指令】", prompt,
    ].join("\n");
    const taskMode = classifySiteTask(prompt);
    if (taskMode === "new_game") {
      return await evolveNewGame(modelConfig, budget, prompt, context);
    }
    const batched = omitted.length > 0 || taskMode === "site_wide";
    const plan = batched
      ? await getBatchedSitePlan(modelConfig, budget, prompt, context)
      : await getSitePlan(modelConfig, budget, userPrompt);
    const unreadFiles = batched ? new Set() : new Set(omitted);
    const { built: { changes } } = await repairSiteFragments(modelConfig, budget, prompt, plan, siteDir, unreadFiles);
    const summary = (typeof plan.summary === "string" ? plan.summary.replace(/[\r\n]+/g, " ").trim() : "")
      .slice(0, 120) || "更新 Midnight Arcade 网站";
    let touched = 0;
    for (const [rel, { target, original, next }] of changes) {
      if (original === next) continue;
      if (next === null) {
        fs.unlinkSync(target);
        console.log("Deleted: " + rel);
      } else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, next, "utf8");
        console.log("Written: " + rel + " (" + next.length + " chars)");
      }
      touched++;
    }
    console.log("Summary: " + summary + " (touched " + touched + " file(s))");
    return summary;
  } finally {
    reportModelBudget(budget);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const modelId = normalizeChatModel(process.env.SITE_MODEL_ID);
    if (!modelId) throw new Error("SITE_MODEL_ID must be an explicit supported model choice.");
    const summary = await evolveSite({
      siteDir: path.join(process.env.RUNNER_TEMP, "evolve-site"),
      prompt: process.env.SITE_PROMPT.trim(),
      modelId,
      env: process.env,
      taskId: process.env.SITE_TASK_ID || process.env.GITHUB_RUN_ID || null,
      githubOutput: process.env.GITHUB_OUTPUT || null,
    });
    fs.appendFileSync(process.env.GITHUB_OUTPUT, "commit_msg=" + summary + "\n");
  } catch (error) {
    console.error("Website change failed:", error.message);
    if (process.env.GITHUB_OUTPUT && error.modelFailureCode) {
      const safeReason = error.message.startsWith("模型调用失败：")
        ? error.message
        : "模型调用失败：网站任务预算或上游请求受限（" + error.modelFailureCode + "）。本次未发布，请检查任务范围或模型服务状态。";
      fs.appendFileSync(process.env.GITHUB_OUTPUT, "failure_reason=" + safeReason + "\n");
    }
    process.exitCode = 1;
  }
}
