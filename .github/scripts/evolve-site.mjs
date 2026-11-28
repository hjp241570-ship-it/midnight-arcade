import fs from "node:fs";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { fetchModelCompletion } from "../../commander-worker/src/model-usage.mjs";

const model = "deepseek-flash";
const outputLimits = [8192, 16384];
const editableRoots = new Set(["games", "css", "js"]);
const systemPrompt = [
  "你维护 Midnight Arcade 静态游戏站。只能修改 index.html、games/、css/ 和 js/ 内的公开站点文件。",
  "新增游戏必须同时更新首页入口。保留现有页面风格、链接、触屏操作和无关功能。",
  "按用户要求返回一个完整 JSON 对象，包含一行中文 summary 和 files 对象。只列出本次确实需要变更的文件。",
  "已有文件的局部修改必须返回 [{\"before\":\"原文\",\"after\":\"替换后\"}]。before 从文件原样复制，含空格和换行，在原文件中只能出现一次。",
  "同一文件可用多条片段，各自匹配原文件且互不重叠。插入内容时以稳定原文作锚点，删除片段时 after 设为空字符串。",
  "新增文件或用户明确要求完整重写的文件，用完整源码字符串。明确删除已有文件时用 null，index.html 不能删除。",
  "不需要修改时用空对象 files。不要输出 Markdown 围栏。",
  '示例 {"summary":"更新首页标题","files":{"index.html":[{"before":"<title>旧标题</title>","after":"<title>新标题</title>"}]}}',
].join("\n");

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function siteContext(siteDir) {
  const files = Object.create(null);
  const paths = [];
  let totalBytes = 0;

  function scan(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) scan(full);
      if (!entry.isFile()) continue;
      const rel = path.relative(siteDir, full).split(path.sep).join("/");
      paths.push(rel);
      if (!/\.(html|css|js|mjs|md|json|svg)$/i.test(rel)) continue;
      const { size } = fs.statSync(full);
      if (size > 35 * 1024 || totalBytes + size > 120 * 1024) continue;
      files[rel] = fs.readFileSync(full, "utf8");
      totalBytes += size;
    }
  }

  scan(siteDir);
  return [paths, files];
}

async function getSitePlan(apiKey, userPrompt) {
  let retryHint = "";
  for (const maxTokens of outputLimits) {
    const { response, data } = await fetchModelCompletion("evolve", model, "https://api.deepseek.com/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt + retryHint },
        ],
        response_format: { type: "json_object" },
        thinking: { type: "disabled" },
        max_tokens: maxTokens,
        temperature: 0.25,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(75_000),
    });

    const canRetry = maxTokens === outputLimits[0];
    if (!response.ok) {
      if (!canRetry || response.status < 500) throw new Error("DeepSeek returned HTTP " + response.status + ".");
      console.warn("DeepSeek returned HTTP " + response.status + "; retrying once.");
      await setTimeout(3000);
      continue;
    }

    const choice = data?.choices?.[0];
    if (choice?.finish_reason === "length") {
      if (!canRetry) {
        throw new Error("DeepSeek output exceeded " + maxTokens + " tokens. Split the request into smaller changes.");
      }
      console.warn("DeepSeek output reached " + maxTokens + " tokens; retrying with a larger limit.");
      retryHint = "\n\n上一轮输出被截断。保留改动要求，尽量用短片段表达已有文件的修改，确保 JSON 完整。";
      continue;
    }
    if (choice?.finish_reason !== "stop") throw new Error("DeepSeek did not finish generating a site plan.");

    const content = choice.message?.content;
    if (typeof content !== "string" || !content.trim()) throw new Error("DeepSeek returned an empty site plan.");
    try {
      return JSON.parse(content.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1"));
    } catch {
      throw new Error("DeepSeek finished but returned invalid JSON.");
    }
  }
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

function replaceFragments(original, edits, rel) {
  if (!edits.length) throw new Error("No edit fragments supplied for " + rel + ".");
  const matched = edits.map((edit) => {
    if (!isObject(edit) || typeof edit.before !== "string" || !edit.before || typeof edit.after !== "string") {
      throw new Error("Invalid edit fragment for " + rel + ".");
    }
    const start = original.indexOf(edit.before);
    if (start < 0 || original.indexOf(edit.before, start + 1) >= 0) {
      throw new Error("Edit fragment must match exactly once in " + rel + ".");
    }
    return { start, end: start + edit.before.length, after: edit.after };
  }).sort((a, b) => a.start - b.start);

  let content = "";
  let previousEnd = 0;
  for (const { start, end, after } of matched) {
    if (start < previousEnd) throw new Error("Overlapping edit fragments in " + rel + ".");
    content += original.slice(previousEnd, start) + after;
    previousEnd = end;
  }
  return content + original.slice(previousEnd);
}

function buildChanges(siteDir, plan) {
  if (!isObject(plan) || !isObject(plan.files)) throw new Error("DeepSeek returned an invalid files object.");
  const changes = new Map();
  for (const [name, change] of Object.entries(plan.files)) {
    const { rel, target, exists } = fileTarget(siteDir, name);
    if (changes.has(rel)) throw new Error("File is listed more than once: " + rel + ".");
    const original = exists ? fs.readFileSync(target, "utf8") : null;
    let next = change;
    if (change === null) {
      if (rel === "index.html") throw new Error("Deleting index.html is not allowed.");
    } else if (Array.isArray(change) && original !== null) {
      next = replaceFragments(original, change, rel);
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
  return changes;
}

export async function evolveSite({ siteDir, prompt, apiKey }) {
  const [paths, files] = siteContext(siteDir);
  const userPrompt = [
    "【仓库现有文件列表】", JSON.stringify(paths, null, 2),
    "【现有文件内容】", JSON.stringify(files, null, 2),
    "【用户指令】", prompt,
  ].join("\n");
  const plan = await getSitePlan(apiKey, userPrompt);
  const changes = buildChanges(siteDir, plan);
  const summary = (typeof plan.summary === "string" ? plan.summary.replace(/[\r\n]+/g, " ").trim() : "")
    .slice(0, 120) || "Auto evolve site via DeepSeek";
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
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const summary = await evolveSite({
      siteDir: path.join(process.env.RUNNER_TEMP, "evolve-site"),
      prompt: process.env.SITE_PROMPT.trim(),
      apiKey: process.env.DEEPSEEK_API_KEY,
    });
    fs.appendFileSync(process.env.GITHUB_OUTPUT, "commit_msg=" + summary + "\n");
  } catch (error) {
    console.error("Website change failed:", error.message);
    process.exitCode = 1;
  }
}
