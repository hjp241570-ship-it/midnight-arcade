import fs from "node:fs";
import path from "node:path";
import { sourceContract } from "./project-contracts.mjs";
import { isProjectPath, validateProjectText } from "./project-policy.mjs";
import { checkedPath, sourceFileLimit } from "./project-stage.mjs";

const maxInspectFiles = 6;
const maxSearchTerms = 5;
const maxFileExcerptChars = 6_000;
const maxTotalScoutBytes = 42 * 1024;

export const scoutInstructions = [
  "你是项目规划前的第0步只读源码探针（Read-Only Scout）。在正式制定跨文件契约和实施步骤前，你可以从 source_files 清单中挑选最需要核对内部实现、数据库表结构、接口签名或样式变量的已有文件（最多6个），以及需要全仓检索的精确符号/关键词（最多5个）。",
  "何时需要探针：修改已有页面/游戏/工具、扩展 commander-worker 后端或数据库、复用既有公共组件/样式、修复或重构已有功能。",
  "何时可跳过：纯新建独立功能且 repo_digest 已包含所需首页入口、公共API与测试辅助导出时，直接返回空数组，不浪费上下文。",
  "严禁请求 source_files 之外或受保护的路径。只输出 JSON：{\"inspect_files\":[\"已有路径\"],\"search_terms\":[\"精确关键词\"],\"reason\":\"一句话探针目的\"}，不要输出 Markdown 围栏。",
].join("\n");

function readSafeProjectFile(projectDir, name) {
  if (!isProjectPath(name)) return null;
  try {
    const target = checkedPath(projectDir, name);
    if (!target.exists) return null;
    const stat = fs.statSync(target.target);
    if (!stat.isFile() || stat.size > sourceFileLimit) return null;
    const bytes = fs.readFileSync(target.target);
    return validateProjectText(name, bytes);
  } catch {
    return null;
  }
}

export function buildRepoDigest(projectDir, names, prompt) {
  const known = new Set(names);
  const digest = {};
  const titleMatchedPaths = new Set();
  if (known.has("index.html")) {
    const home = readSafeProjectFile(projectDir, "index.html");
    if (home) {
      const categories = [...new Set([...home.matchAll(/data-filter\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]).filter((c) => c !== "all"))];
      const existingGames = [...new Set([...home.matchAll(/href\s*=\s*["']\/?((?:games|tools|apps)\/[A-Za-z0-9._-]+\.html)["']/gi)].map((m) => m[1]))];
      const dataBestKeys = [...new Set([...home.matchAll(/data-best\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]))];
      for (const cardMatch of home.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)) {
        const block = cardMatch[0];
        const title = /<h3>([^<]+)<\/h3>/i.exec(block)?.[1]?.trim();
        const href = /href\s*=\s*["']\/?([^"'#?]+\.html)["']/i.exec(block)?.[1];
        if (title && title.length >= 2 && prompt.includes(title) && href && known.has(href)) {
          titleMatchedPaths.add(href);
        }
      }
      digest.homepage = {
        categories: categories.length ? categories : ["action", "puzzle", "casual", "sandbox"],
        existing_game_entries: existingGames.slice(0, 40),
        existing_data_best_keys: dataBestKeys.slice(0, 40),
        card_template: '<article class="card" data-cat="puzzle" data-name="中文名 english keywords"><div class="cover c-neon"><span aria-hidden="true">🎮</span></div><div class="card-body"><h3>名称</h3><p>一句话核心说明</p><div class="row"><a class="btn small" href="games/slug.html">开始</a><span class="best" data-best="slug"></span></div></div></article>',
      };
    }
  }
  if (known.has("js/common.js")) {
    digest.shared_score_api = "window.Arcade.saveScore(gameKey, score) / window.Arcade.getBest(gameKey)；配合首页卡片 <span class=\"best\" data-best=\"gameKey\"></span> 自动渲染本地最高分";
  }
  if (known.has("css/style.css")) {
    const styleText = readSafeProjectFile(projectDir, "css/style.css");
    if (styleText) {
      const vars = [...new Set([...styleText.matchAll(/(--[A-Za-z0-9_-]+)\s*:/g)].map((m) => m[1]))].slice(0, 24);
      if (vars.length) digest.shared_css_variables = vars;
    }
  }
  const helpers = [];
  if (known.has("tests/helpers/dom-fixture.mjs")) {
    helpers.push("tests/helpers/dom-fixture.mjs: export { parseHtmlDocument, createDomEnvironment, FixtureElement, dispatchBubblingEvent, shareWriteLog }");
  } else if (known.has("tests/helpers/dom-events.mjs")) {
    helpers.push("tests/helpers/dom-events.mjs: export { dispatchBubblingEvent, shareWriteLog }");
  }
  if (helpers.length) digest.test_helpers = helpers;

  // Extract Worker SQLite table schemas automatically when backend files exist and request involves backend/Worker.
  if (/(?:Worker|后端|接口|命令|数据库|提醒|自动化|Telegram|callback|webhook|task-store)/iu.test(prompt)) {
    const workerTables = [];
    for (const name of names.filter((n) => n.startsWith("commander-worker/src/") && n.endsWith(".mjs"))) {
      const src = readSafeProjectFile(projectDir, name);
      if (!src) continue;
      for (const m of src.matchAll(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([A-Za-z0-9_]+)\s*\(([^;]{1,600})\)/gi)) {
        const cols = m[2].replace(/["'+\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 260);
        workerTables.push(name + " -> " + m[1] + "(" + cols + ")");
      }
    }
    if (workerTables.length) digest.worker_sqlite_schemas = workerTables.slice(0, 12);
  }

  const candidateSet = new Set([
    ...titleMatchedPaths,
    ...names.filter((name) => prompt.includes(name) || (name.includes("/") && prompt.includes(path.posix.basename(name)))),
  ]);
  // Follow local <script src> and <link href> from matched HTML pages so related JS/CSS contracts are visible immediately.
  for (const htmlName of [...candidateSet].filter((n) => n.endsWith(".html"))) {
    const html = readSafeProjectFile(projectDir, htmlName);
    if (!html) continue;
    for (const m of html.matchAll(/\b(?:src|href)\s*=\s*["']([^"'#?]+)["']/gi)) {
      const rel = path.posix.normalize(m[1].startsWith("/") ? m[1].slice(1) : path.posix.join(path.posix.dirname(htmlName), m[1]));
      if (known.has(rel) && rel !== "index.html" && rel !== "css/style.css" && rel !== "js/common.js") candidateSet.add(rel);
    }
  }

  const contracts = {};
  for (const name of [...candidateSet].slice(0, 10)) {
    const content = readSafeProjectFile(projectDir, name);
    if (!content) continue;
    try {
      if (/\.(?:html|js|mjs)$/i.test(name)) {
        const info = sourceContract(name, content);
        if (Object.keys(info).length) contracts[name] = { bytes: Buffer.byteLength(content), ...info };
      }
    } catch { /* Ignore syntax anomalies during digest extraction. */ }
  }
  if (Object.keys(contracts).length) digest.mentioned_contracts = contracts;
  return Object.keys(digest).length ? digest : undefined;
}

export function normalizeScoutQuery(raw, knownSet) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { inspect_files: [], search_terms: [], reason: "" };
  const inspect = Array.isArray(raw.inspect_files)
    ? [...new Set(raw.inspect_files.filter((p) => typeof p === "string" && knownSet.has(p) && isProjectPath(p)))].slice(0, maxInspectFiles)
    : [];
  const terms = Array.isArray(raw.search_terms)
    ? [...new Set(raw.search_terms.filter((t) => typeof t === "string" && t.trim().length >= 2 && t.trim().length <= 64).map((t) => t.trim()))].slice(0, maxSearchTerms)
    : [];
  const reason = typeof raw.reason === "string" ? raw.reason.trim().slice(0, 200) : "";
  return { inspect_files: inspect, search_terms: terms, reason };
}

export function executeScoutProbe(projectDir, names, query) {
  const knownSet = new Set(names);
  const normalized = normalizeScoutQuery(query, knownSet);
  const files = {};
  let usedBytes = 0;

  for (const name of normalized.inspect_files) {
    const text = readSafeProjectFile(projectDir, name);
    if (!text) continue;
    const truncated = text.length > maxFileExcerptChars;
    const excerpt = truncated
      ? text.slice(0, Math.floor(maxFileExcerptChars * 0.7)) + "\n/* ... middle omitted (" + text.length + " chars total) ... */\n" +
        text.slice(-Math.floor(maxFileExcerptChars * 0.25))
      : text;
    const bytes = Buffer.byteLength(excerpt, "utf8");
    if (usedBytes + bytes > maxTotalScoutBytes) break;
    files[name] = excerpt;
    usedBytes += bytes;
  }

  const matches = {};
  if (normalized.search_terms.length && usedBytes < maxTotalScoutBytes) {
    for (const term of normalized.search_terms) {
      const hits = [];
      for (const name of names) {
        if (hits.length >= 10) break;
        const text = readSafeProjectFile(projectDir, name);
        if (!text || !text.includes(term)) continue;
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length && hits.length < 10; i++) {
          if (lines[i].includes(term)) {
            const snippet = lines.slice(Math.max(0, i - 1), Math.min(lines.length, i + 2)).join(" | ").slice(0, 240);
            hits.push(name + ":" + (i + 1) + ": " + snippet);
          }
        }
      }
      if (hits.length) {
        const bytes = Buffer.byteLength(JSON.stringify(hits), "utf8");
        if (usedBytes + bytes > maxTotalScoutBytes) break;
        matches[term] = hits;
        usedBytes += bytes;
      }
    }
  }

  return {
    reason: normalized.reason,
    inspect_files: Object.keys(files),
    search_terms: Object.keys(matches),
    ...(Object.keys(files).length ? { file_excerpts: files } : {}),
    ...(Object.keys(matches).length ? { search_hits: matches } : {}),
  };
}

export async function runProjectScout({ projectDir, names, prompt, requestProfile, repoDigest, catalog, call }) {
  if (!names.length) return { reason: "empty repository", inspect_files: [], search_terms: [] };
  let raw;
  try {
    raw = await call(scoutInstructions, {
      request: prompt,
      request_profile: { mode: requestProfile.mode, deliverable: requestProfile.deliverable, explicit_paths: requestProfile.explicit_paths },
      ...(repoDigest ? { repo_digest: repoDigest } : {}),
      source_files: catalog,
    }, 1024);
  } catch (error) {
    // Non-fatal schema hiccups on optional scouting must not kill planning; rethrow billing/provider errors.
    if (error?.modelRetryable !== undefined || error?.modelFailureCode) throw error;
    return { reason: "scout skipped due to format", inspect_files: [], search_terms: [] };
  }
  return executeScoutProbe(projectDir, names, raw);
}
