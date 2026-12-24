import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evolveProject } from "./evolve-project.mjs";
import { buildRepoDigest, executeScoutProbe } from "./project-scout.mjs";

test("buildRepoDigest automatically extracts Worker SQLite schemas, shared CSS variables and title-matched page dependencies", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "project-scout-digest-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(dir, "commander-worker/src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "css"), { recursive: true });
  fs.mkdirSync(path.join(dir, "games"), { recursive: true });
  fs.mkdirSync(path.join(dir, "js"), { recursive: true });

  fs.writeFileSync(path.join(dir, "css/style.css"), ":root { --bg-deep: #0b1020; --accent-cyan: #00f0ff; }\n");
  fs.writeFileSync(path.join(dir, "index.html"),
    '<div id="filters"><button data-filter="action">动作</button></div>' +
    '<div id="gameGrid"><article class="card"><h3>贪吃蛇</h3><a href="games/snake.html">开始</a></article></div>');
  fs.writeFileSync(path.join(dir, "games/snake.html"), '<div id="board"></div><script type="module" src="../js/snake.mjs"></script>');
  fs.writeFileSync(path.join(dir, "js/snake.mjs"), "export function stepSnake(state) { return state; }\n");
  fs.writeFileSync(path.join(dir, "commander-worker/src/store.mjs"),
    'sql.exec("CREATE TABLE IF NOT EXISTS reminders (reminder_id TEXT PRIMARY KEY, chat_id INTEGER NOT NULL, state TEXT NOT NULL)");\n');

  const names = ["commander-worker/src/store.mjs", "css/style.css", "games/snake.html", "index.html", "js/snake.mjs"];
  const digest = buildRepoDigest(dir, names, "修改贪吃蛇游戏并给 Worker 数据库增加提醒统计接口");

  assert.deepEqual(digest.shared_css_variables, ["--bg-deep", "--accent-cyan"]);
  assert.ok(digest.worker_sqlite_schemas.some((s) => s.includes("reminders(reminder_id TEXT PRIMARY KEY")));
  assert.deepEqual(digest.mentioned_contracts["games/snake.html"].ids, ["board"]);
  assert.deepEqual(digest.mentioned_contracts["js/snake.mjs"].exports, ["stepSnake"]);
});

test("executeScoutProbe enforces strict read-only path boundaries and returns bounded excerpts and search hits", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "project-scout-probe-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(dir, ".github/workflows"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".github/workflows/evolve.yml"), "SECRET_WORKFLOW: true\n");
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "ROOT_CONTROL_PLANE\n");
  fs.writeFileSync(path.join(dir, "src/ledger.mjs"), "export function computeBalance(rows) {\n  return rows.reduce((s, r) => s + r.cents, 0);\n}\n");

  const result = executeScoutProbe(dir, ["src/ledger.mjs"], {
    inspect_files: [".github/workflows/evolve.yml", "AGENTS.md", "../outside.txt", "src/ledger.mjs"],
    search_terms: ["computeBalance", "SECRET_WORKFLOW"],
    reason: "Inspect existing ledger calculation",
  });

  assert.deepEqual(result.inspect_files, ["src/ledger.mjs"]);
  assert.match(result.file_excerpts["src/ledger.mjs"], /computeBalance/);
  assert.equal(result.file_excerpts[".github/workflows/evolve.yml"], undefined);
  assert.ok(result.search_hits.computeBalance[0].includes("src/ledger.mjs:1:"));
  assert.equal(result.search_hits.SECRET_WORKFLOW, undefined);
});

test("PROJECT_SCOUT step 0 feeds real source excerpts into planning and persists across checkpoint recovery without re-billing", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "project-scout-e2e-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectDir = path.join(root, "repo");
  const checkpointPath = path.join(root, "checkpoint.json");
  fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(projectDir, "src/store.mjs"), "export const TABLE_COLUMNS = ['id', 'amount_cents', 'category'];\n");

  const requests = [];
  let replies = [
    // Call 1 (Attempt 1): Step 0 Scout probe
    { inspect_files: ["src/store.mjs"], search_terms: ["amount_cents"], reason: "Check column names" },
    // Call 2 (Attempt 1): Plan (receives scout_findings!)
    {
      summary: "新增按分类汇总模块",
      contract: "复用 src/store.mjs 的 amount_cents 字段做汇总",
      steps: [{ summary: "新增汇总器", instruction: "实现 sumByCategory", files: ["src/summary.mjs"], read_files: ["src/store.mjs"] }],
    },
    // Call 3 (Attempt 1): Step 1 fails transiently with HTTP 503 twice (local retry exhausted -> checkpoint saved)
    new Response("upstream unavailable", { status: 503 }),
    new Response("upstream unavailable", { status: 503 }),
  ];

  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    const next = replies.shift();
    if (next instanceof Response) return next;
    return Response.json({
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify(next) } }],
      usage: { prompt_tokens: 25, completion_tokens: 30 },
    });
  });

  const baseOptions = {
    projectDir,
    checkpointPath,
    prompt: "基于现有存储字段新增按分类金额汇总函数",
    modelId: "deepseek",
    taskId: "11111111-1111-4111-8111-111111111111",
    baseCommit: "a".repeat(40),
    runId: "901",
    env: { DEEPSEEK_API_KEY: "fixture-key", PROJECT_SCOUT: "true" },
    retrySleep: async () => {},
  };

  await assert.rejects(evolveProject({ ...baseOptions, runAttempt: 1 }), /模型网关或上游服务暂时失败/);
  assert.equal(requests.length, 4);
  const planPayload = JSON.parse(requests[1].messages.at(-1).content);
  assert.match(planPayload.scout_findings.file_excerpts["src/store.mjs"], /amount_cents/);
  assert.ok(planPayload.scout_findings.search_hits.amount_cents.length > 0);

  // Attempt 2 resumes straight at Step 1 without re-running Scout or Plan!
  replies = [{
    summary: "完成汇总器",
    files: { "src/summary.mjs": "import { TABLE_COLUMNS } from './store.mjs';\nexport const cols = TABLE_COLUMNS;\n" },
  }];
  const summary = await evolveProject({ ...baseOptions, runAttempt: 2 });
  assert.equal(summary, "新增按分类汇总模块");
  assert.equal(requests.length, 5, "attempt 2 must only make 1 call for the unfinished step");
  assert.match(fs.readFileSync(path.join(projectDir, "src/summary.mjs"), "utf8"), /TABLE_COLUMNS/);
});
