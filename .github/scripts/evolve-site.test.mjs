import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evolveSite } from "./evolve-site.mjs";

const original = "<html><title>旧标题</title><p>测试段落</p></html>";

function setup(t, replies) {
  const siteDir = fs.mkdtempSync(path.join(os.tmpdir(), "evolve-site-test-"));
  t.after(() => fs.rmSync(siteDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(siteDir, "index.html"), original, "utf8");
  fs.mkdirSync(path.join(siteDir, "games"));
  fs.writeFileSync(path.join(siteDir, "games/old.html"), "<html>旧游戏</html>", "utf8");
  const requests = [];
  const warnings = [];
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", (warning) => warnings.push(warning));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.deepseek.com/chat/completions");
    requests.push(JSON.parse(init.body));
    assert.ok(replies.length, "Unexpected additional model request");
    const reply = replies.shift();
    return reply instanceof Response ? reply : Response.json({ choices: [reply] });
  });
  return {
    run: (prompt = "更新游戏站") => evolveSite({ siteDir, prompt, apiKey: "fixture-key" }),
    path: (name) => path.join(siteDir, name),
    read: (name) => fs.readFileSync(path.join(siteDir, name), "utf8"),
    requests,
    warnings,
  };
}

function response(files, summary = "更新游戏站") {
  return { finish_reason: "stop", message: { content: JSON.stringify({ summary, files }) } };
}

function scope(files) {
  return { finish_reason: "stop", message: { content: JSON.stringify({ files }) } };
}

function batchResponse(paths, files = {}, summary = "更新网站") {
  const changed = new Set(Object.keys(files));
  const skipped = paths.filter((name) => !changed.has(name)).map((name) => ({ path: name, reason: "本批检查后无需改动" }));
  return { finish_reason: "stop", message: { content: JSON.stringify({ summary, files, skipped }) } };
}

test("a small edit uses original anchors and can be combined with creating and deleting files", async (t) => {
  const f = setup(t, [response({
    "index.html": [
      { before: "<p>测试段落</p>", after: '<a href="games/new.html">新游戏</a>' },
      { before: "<title>旧标题</title>", after: "<title>新标题</title>" },
    ],
    "games/new.html": "<html>新游戏</html>",
    "games/old.html": null,
  }, "更新首页\n更新游戏")]);

  assert.equal(await f.run(), "更新首页 更新游戏");
  assert.equal(f.requests.length, 1);
  assert.equal(f.read("index.html"), '<html><title>新标题</title><a href="games/new.html">新游戏</a></html>');
  assert.equal(f.read("games/new.html"), "<html>新游戏</html>");
  assert.equal(fs.existsSync(f.path("games/old.html")), false);
});

test("a complete whole-file rewrite remains supported", async (t) => {
  const f = setup(t, [response({ "index.html": "<html>新首页</html>" })]);
  await f.run();
  assert.equal(f.read("index.html"), "<html>新首页</html>");
});

test("JSON parsing tolerates BOM, fenced prose, and trailing commas without changing string contents", async (t) => {
  const content = '\uFEFF结果如下：\n```json\n{"summary":"更新标题","files":{"index.html":[{"before":"旧标题","after":"新标题,}"}],},}\n```\n完成';
  const f = setup(t, [{ finish_reason: "stop", message: { content } }]);
  await f.run();
  assert.equal(f.read("index.html"), original.replace("旧标题", "新标题,}"));
  assert.equal(f.requests.length, 1);
});

test("truncated JSON retries once with a larger budget before any write", async (t) => {
  const f = setup(t, [
    { finish_reason: "length", message: { content: '{"files":{"index.html":"半截' } },
    response({ "index.html": [{ before: "旧标题", after: "新标题" }] }),
  ]);
  await f.run();
  assert.deepEqual(f.requests.map((request) => request.max_tokens), [8192, 16384]);
  assert.ok(f.requests.every((request) => request.model === "deepseek-flash" && request.thinking.type === "disabled"));
  assert.equal(f.requests[1].messages[0].content, f.requests[0].messages[0].content);
  assert.ok(f.requests[1].messages[1].content.startsWith(f.requests[0].messages[1].content));
  assert.equal(f.read("index.html"), original.replace("旧标题", "新标题"));
});

test("a truncated plan followed by invalid JSON gets one bounded format repair", async (t) => {
  const malformed = '{"summary":"全面升级","files":{"index.html":[{"before":"<title>旧标题</title>","after":"<title>新标题</title>"}]';
  const f = setup(t, [
    { finish_reason: "length", message: { content: '{"files":{"index.html":' } },
    { finish_reason: "stop", message: { content: malformed } },
    response({ "index.html": [{ before: "<title>旧标题</title>", after: "<title>新标题</title>" }] }),
  ]);

  await f.run("全面升级首页");

  assert.deepEqual(f.requests.map(({ max_tokens }) => max_tokens), [8192, 16384, 16384]);
  assert.match(f.requests[2].messages[1].content, /上一轮计划没有通过 JSON 校验/);
  assert.ok(f.requests[2].messages[1].content.endsWith(malformed));
  assert.equal(f.read("index.html"), original.replace("<title>旧标题</title>", "<title>新标题</title>"));
});

test("two invalid JSON repairs stop safely without writing any files", async (t) => {
  const f = setup(t, [
    { finish_reason: "stop", message: { content: '{"files":{' } },
    { finish_reason: "stop", message: { content: '{"files":{' } },
    { finish_reason: "stop", message: { content: '{"files":{' } },
  ]);
  await assert.rejects(f.run(), /finished but returned invalid JSON/);
  assert.equal(f.requests.length, 3);
  assert.match(f.requests[2].messages[1].content, /前一轮格式修复仍未通过校验/);
  assert.equal(f.read("index.html"), original);
});

test("a second bounded JSON repair can recover a plan after two malformed responses", async (t) => {
  const f = setup(t, [
    { finish_reason: "stop", message: { content: '{"files":{' } },
    { finish_reason: "stop", message: { content: '{"files":{"index.html":' } },
    response({ "index.html": [{ before: "旧标题", after: "新标题" }] }),
  ]);
  await f.run();
  assert.equal(f.requests.length, 3);
  assert.equal(f.read("index.html"), original.replace("旧标题", "新标题"));
});

test("a second truncation is reported clearly and leaves the snapshot intact", async (t) => {
  const f = setup(t, [
    { finish_reason: "length", message: { content: '{"files":' } },
    { finish_reason: "length", message: { content: '{"files":{ "index.html":"半截' } },
  ]);
  await assert.rejects(f.run(), /exceeded 16384 tokens/);
  assert.equal(f.requests.length, 2);
  assert.equal(f.read("index.html"), original);
});

test("repair only requests missing and ambiguous fragments and keeps all valid edits", async (t) => {
  const f = setup(t, [
    response({
      "games/new.html": "<html>其他文件的完整源代码</html>",
      "./index.html": [
        { before: "不存在", after: "新标题" },
        { before: "html", after: '<html lang="zh-CN">' },
        { before: "测试段落", after: "保留这条有效修改" },
      ],
    }),
    response({
      "index.html": [
        { fragment: 2, before: "<html>", after: '<html lang="zh-CN">' },
        { fragment: 1, before: "旧标题", after: "新标题" },
      ],
    }),
  ]);
  await f.run();
  const repairInput = JSON.parse(f.requests[1].messages[1].content);
  assert.deepEqual(Object.keys(repairInput.files), ["index.html"]);
  assert.deepEqual(repairInput.files["index.html"].retainedAnchors, ["测试段落"]);
  assert.deepEqual(repairInput.files["index.html"].rejected.map(({ issue }) => issue), [
    "anchor_missing", "anchor_multiple_matches",
  ]);
  assert.equal(f.requests[1].max_tokens, 2048);
  assert.match(f.warnings[0], /index\.html fragment 1 anchor_missing.*fragment 2 anchor_multiple_matches/);
  assert.doesNotMatch(f.warnings[0], /不存在|旧标题|保留这条有效修改/);
  assert.equal(f.read("games/new.html"), "<html>其他文件的完整源代码</html>");
  assert.equal(f.read("index.html"), '<html lang="zh-CN"><title>新标题</title><p>保留这条有效修改</p></html>');
});

test("repair handles malformed edit fragments without discarding valid edits", async (t) => {
  const f = setup(t, [
    response({ "games/guess.html": [
      { before: "<p>旧规则</p>", after: "<p>新规则</p>" },
      { before: "<p>输入数字</p>" },
      null,
    ] }),
    response({ "games/guess.html": [
      { fragment: 2, before: "<p>输入数字</p>", after: "<p>请输入数字</p>" },
      { fragment: 3, before: "<p>失败提示</p>", after: "<p>猜错了，请再试一次</p>" },
    ] }),
  ]);
  const guessPath = f.path("games/guess.html");
  fs.writeFileSync(guessPath, "<main><p>输入数字</p><p>失败提示</p><p>旧规则</p></main>", "utf8");

  await f.run("优化猜数字游戏提示");

  const repairInput = JSON.parse(f.requests[1].messages[1].content);
  assert.deepEqual(repairInput.files["games/guess.html"].retainedAnchors, ["<p>旧规则</p>"]);
  assert.deepEqual(repairInput.files["games/guess.html"].rejected.map(({ fragment, issue }) => [fragment, issue]), [
    [2, "invalid_fragment_schema"], [3, "invalid_fragment_schema"],
  ]);
  assert.equal(f.read("games/guess.html"),
    "<main><p>请输入数字</p><p>猜错了，请再试一次</p><p>新规则</p></main>");
});

test("repair can distinguish the two identical slot link targets in the homepage", async (t) => {
  const navigationLink = '<a href="games/slot.html">老虎机</a>';
  const homepage = `<html><nav>${navigationLink}</nav><article><a href="games/slot.html">开始玩</a></article></html>`;
  const correctedLink = navigationLink.replace(">老虎机<", ">像素老虎机<");
  const f = setup(t, [
    response({ "index.html": [{ before: 'href="games/slot.html"', after: 'href="games/slot.html"' }] }),
    response({ "index.html": [{ fragment: 1, before: navigationLink, after: correctedLink }] }),
  ]);
  fs.writeFileSync(f.path("index.html"), homepage, "utf8");
  await f.run();
  assert.match(f.warnings[0], /index\.html fragment 1 anchor_multiple_matches/);
  assert.equal(f.read("index.html"), homepage.replace(navigationLink, correctedLink));
});

test("a second anchor repair only receives the fragments still failing exact-match checks", async (t) => {
  const f = setup(t, [
    response({ "index.html": [{ before: "html", after: '<html lang="zh-CN">' }] }),
    response({ "index.html": [{ fragment: 1, before: "html", after: '<html lang="zh-CN">' }] }),
    response({ "index.html": [{ fragment: 1, before: "<p>测试段落</p>", after: "<p>已修复</p>" }] }),
  ]);
  await f.run();
  assert.equal(f.requests.length, 3);
  const secondRepair = JSON.parse(f.requests[2].messages[1].content);
  assert.deepEqual(secondRepair.files["index.html"].rejected.map(({ issue }) => [issue]), [["anchor_multiple_matches"]]);
  assert.equal(f.read("index.html"), original.replace("<p>测试段落</p>", "<p>已修复</p>"));
});

test("invalid repair JSON gets one bounded format correction before anchor validation", async (t) => {
  const f = setup(t, [
    response({ "index.html": [{ before: "缺失锚点", after: "新标题" }] }),
    { finish_reason: "stop", message: { content: '{"files":{"index.html":' } },
    response({ "index.html": [{ fragment: 1, before: "旧标题", after: "新标题" }] }),
  ]);
  await f.run();
  assert.equal(f.requests.length, 3);
  assert.match(f.requests[2].messages[1].content, /上一次片段修复输出没有通过 JSON 校验/);
  assert.equal(f.read("index.html"), original.replace("旧标题", "新标题"));
});

test("truncation can be followed by a small repair for overlapping fragments", async (t) => {
  const f = setup(t, [
    { finish_reason: "length", message: { content: '{"files":' } },
    response({
      "games/new.html": "<html>新游戏</html>",
      "index.html": [{ before: "<title>旧标题", after: "首段" }, { before: "旧标题</title>", after: "尾段" }],
    }),
    response({
      "index.html": [
        { fragment: 1, before: "<title>旧标题</title>", after: "<title>新标题</title>" },
        { fragment: 2, before: "<p>测试段落</p>", after: '<a href="games/new.html">新游戏</a>' },
      ],
    }),
  ]);
  await f.run();
  assert.deepEqual(f.requests.map(({ max_tokens }) => max_tokens), [8192, 16384, 2048]);
  assert.match(f.warnings[1], /fragment 1 anchor_overlap.*fragment 2 anchor_overlap/);
  assert.equal(f.read("games/new.html"), "<html>新游戏</html>");
  assert.equal(f.read("index.html"), '<html><title>新标题</title><a href="games/new.html">新游戏</a></html>');
});

test("a repair that still fails validation stops before writing any files", async (t) => {
  const f = setup(t, [
    response({ "games/new.html": "<html>新游戏</html>", "index.html": [{ before: "不存在", after: "新标题" }] }),
    response({ "index.html": [{ fragment: 1, before: "html", after: "main" }] }),
    response({ "index.html": [{ fragment: 1, before: "html", after: "main" }] }),
  ]);
  await assert.rejects(f.run(), /Site fragment repair failed after 2 rounds: index\.html fragment 1 anchor_multiple_matches/);
  assert.equal(f.requests.length, 3);
  assert.equal(fs.existsSync(f.path("games/new.html")), false);
  assert.equal(f.read("index.html"), original);
});

test("repair cannot change other files or a valid fragment in the same file", async (t) => {
  const initial = response({
    "games/new.html": "<html>新游戏</html>",
    "index.html": [{ before: "不存在", after: "新标题" }, { before: "测试段落", after: "有效" }],
  });
  const f = setup(t, [
    initial, response({ "games/new.html": "替换其他文件" }),
    initial, response({ "index.html": [{ fragment: 2, before: "测试段落", after: "越出修复范围" }] }),
  ]);
  await assert.rejects(f.run(), /Fragment repair changed the fragment scope/);
  await assert.rejects(f.run(), /Invalid or unexpected fragment number/);
  assert.equal(fs.existsSync(f.path("games/new.html")), false);
  assert.equal(f.read("index.html"), original);
});

test("a completed response with invalid JSON retries without raising the token cap", async (t) => {
  const f = setup(t, [
    { finish_reason: "stop", message: { content: '{"files":{"index.html":' } },
    response({ "index.html": [{ before: "旧标题", after: "新标题" }] }),
  ]);
  await f.run();
  assert.deepEqual(f.requests.map(({ max_tokens }) => max_tokens), [8192, 8192]);
  assert.match(f.warnings[0], /invalid JSON/);
  assert.equal(f.read("index.html"), original.replace("旧标题", "新标题"));
});

test("oversized site context is scoped and generated in batches before any write", async (t) => {
  const first = "<main><p>OLD_A</p>" + "a".repeat(36 * 1024);
  const second = "<main><p>OLD_B</p>" + "b".repeat(36 * 1024);
  const f = setup(t, [
    batchResponse(["index.html"]),
    batchResponse(["games/a.html"], { "games/a.html": [{ before: "OLD_A", after: "NEW_A" }] }),
    batchResponse(["games/b.html"], { "games/b.html": [{ before: "OLD_B", after: "NEW_B" }] }),
    batchResponse(["games/old.html"]),
  ]);
  fs.writeFileSync(f.path("games/a.html"), first, "utf8");
  fs.writeFileSync(f.path("games/b.html"), second, "utf8");

  await f.run("全面升级所有游戏");

  assert.equal(f.requests.length, 4);
  assert.match(f.requests[0].messages[1].content, /index\.html/);
  assert.match(f.requests[1].messages[1].content, /games\/a\.html/);
  assert.doesNotMatch(f.requests[1].messages[1].content, /NEW_B/);
  assert.match(f.requests[2].messages[1].content, /games\/b\.html/);
  assert.match(f.requests[3].messages[1].content, /games\/old\.html/);
  assert.equal(f.read("games/a.html"), first.replace("OLD_A", "NEW_A"));
  assert.equal(f.read("games/b.html"), second.replace("OLD_B", "NEW_B"));
});

test("a failed later site batch leaves earlier batch changes unapplied", async (t) => {
  const first = "<main><p>OLD_A</p>" + "a".repeat(36 * 1024);
  const second = "<main><p>OLD_B</p>" + "b".repeat(36 * 1024);
  const f = setup(t, [
    batchResponse(["index.html"]),
    batchResponse(["games/a.html"], { "games/a.html": [{ before: "OLD_A", after: "NEW_A" }] }),
    batchResponse(["games/b.html"]),
    { finish_reason: "stop", message: { content: "not json" } },
    { finish_reason: "stop", message: { content: "still not json" } },
    { finish_reason: "stop", message: { content: "still malformed" } },
  ]);
  fs.writeFileSync(f.path("games/a.html"), first, "utf8");
  fs.writeFileSync(f.path("games/b.html"), second, "utf8");

  await assert.rejects(f.run("全面升级所有游戏"), /invalid JSON/);
  assert.equal(f.read("games/a.html"), first);
  assert.equal(f.read("games/b.html"), second);
});

test("later game batches receive shared styles updated by an earlier batch", async (t) => {
  const css = ":root{--arcade-accent:OLD_COLOR;}\n" + " ".repeat(33 * 1024);
  const game = '<link rel="stylesheet" href="../css/style.css"><main>游戏</main>' + "g".repeat(36 * 1024);
  const f = setup(t, [
    batchResponse(["index.html"]),
    batchResponse(["css/style.css"], { "css/style.css": [{ before: "OLD_COLOR", after: "NEW_COLOR" }] }),
    batchResponse(["games/old.html"]),
  ]);
  fs.mkdirSync(f.path("css"));
  fs.writeFileSync(f.path("css/style.css"), css, "utf8");
  fs.writeFileSync(f.path("games/old.html"), game, "utf8");

  await f.run("全站统一视觉升级");

  assert.equal(f.requests.length, 3);
  assert.match(f.requests[2].messages[1].content, /只读依赖文件/);
  assert.match(f.requests[2].messages[1].content, /NEW_COLOR/);
  assert.doesNotMatch(f.requests[2].messages[1].content, /OLD_COLOR/);
  assert.equal(f.read("css/style.css"), css.replace("OLD_COLOR", "NEW_COLOR"));
  assert.equal(f.read("games/old.html"), game);
});

test("broad requests stop before model calls when the bounded batch limit is exceeded", async (t) => {
  const f = setup(t, []);
  const sources = [];
  for (let index = 0; index < 13; index++) {
    const rel = `games/bulk-${index}.html`;
    const source = `<main>${index}</main>` + "x".repeat(33 * 1024);
    fs.writeFileSync(f.path(rel), source, "utf8");
    sources.push([rel, source]);
  }

  await assert.rejects(f.run("全面升级所有游戏"), /too broad for one run/);
  assert.equal(f.requests.length, 0);
  for (const [rel, source] of sources) assert.equal(f.read(rel), source);
});

test("batched planning can create a new allowed site file", async (t) => {
  const large = "<main><p>OLD</p>" + "x".repeat(36 * 1024);
  const f = setup(t, [
    response(["games/new.html", "games/large.html"]),
    batchResponse(["games/new.html"], { "games/new.html": "<main>新游戏</main>" }),
    batchResponse(["games/large.html"], { "games/large.html": [{ before: "OLD", after: "NEW" }] }),
  ]);
  fs.writeFileSync(f.path("games/large.html"), large, "utf8");

  await f.run("升级游戏并增加一个新游戏页面");

  assert.equal(f.read("games/new.html"), "<main>新游戏</main>");
  assert.equal(f.read("games/large.html"), large.replace("OLD", "NEW"));
});

test("brief DeepSeek rate limits permit one retry and longer limits stop immediately", async (t) => {
  const f = setup(t, [
    new Response(null, { status: 429, headers: { "Retry-After": "0" } }),
    response({ "index.html": [{ before: "旧标题", after: "新标题" }] }),
    new Response(null, { status: 429, headers: { "Retry-After": "30" } }),
  ]);
  await f.run();
  await assert.rejects(f.run(), /HTTP 429/);
  assert.deepEqual(f.requests.map(({ max_tokens }) => max_tokens), [8192, 8192, 8192]);
});

test("omitted files are selected and passed in bounded batches before edits are accepted", async (t) => {
  const f = setup(t, [
    scope(["games/large.html"]),
    batchResponse(["games/large.html"], { "games/large.html": [{ before: "OLD", after: "NEW" }] }),
  ]);
  const source = "OLD" + "a".repeat(40_000);
  fs.writeFileSync(f.path("games/large.html"), source, "utf8");
  await f.run("优化猜数字游戏");
  assert.equal(f.requests.length, 2);
  assert.match(f.requests[0].messages[1].content, /games\/large\.html/);
  assert.ok(f.requests[1].messages[1].content.includes(source));
  assert.equal(f.read("games/large.html"), source.replace("OLD", "NEW"));
});

test("out-of-scope files, hidden files, and deletion of the homepage are rejected", async (t) => {
  const f = setup(t, [
    response({ "games/new.html": "可用", ".github/workflows/evolve.yml": "无效" }),
    response({ "games/.hidden": "无效" }),
    response({ "games/../index.html": "无效" }),
    response({ "index.html": null }),
  ]);
  for (let index = 0; index < 3; index++) await assert.rejects(f.run(), /outside the editable/);
  await assert.rejects(f.run(), /Deleting index.html/);
  assert.equal(fs.existsSync(f.path("games/new.html")), false);
  assert.equal(f.read("index.html"), original);
});
