import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evolveSite, isBroadSiteRequest, classifySiteTask } from "./evolve-site.mjs";

const original = "<html><title>旧标题</title><p>测试段落</p></html>";

function setup(t, replies, options = {}) {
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
    assert.equal(String(url), options.modelId && options.modelId !== "deepseek"
      ? (options.modelId.startsWith("fangzhou") ? "https://arcabox.org/v1/responses" : "https://jarvisai.to/v1/responses") : "https://api.deepseek.com/v1/chat/completions");
    requests.push(JSON.parse(init.body));
    assert.ok(replies.length, "Unexpected additional model request");
    const reply = replies.shift();
    return reply instanceof Response ? reply : Response.json({ choices: [reply] });
  });
  return {
    run: (prompt = "更新游戏站", modelId = options.modelId ?? "deepseek", budgetLimits, githubOutput) => evolveSite({
      siteDir, prompt, modelId, taskId: "11111111-1111-4111-8111-111111111111",
      budgetLimits, githubOutput,
      env: { DEEPSEEK_API_KEY: "fixture-key", JARVIS_API_KEY: "fixture-jarvis", ARCABOX_API_KEY: "fixture-arcabox", ...options.env },
    }),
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
  void paths;
  return { finish_reason: "stop", message: { content: JSON.stringify({ summary, files }) } };
}

function responsesPlan(files, summary = "更新游戏站", model = "gpt-6.1-sol") {
  return Response.json({ status: "completed", model, output: [
    { type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify({ summary, files }) }] },
  ], usage: { input_tokens: 42, output_tokens: 18, input_tokens_details: { cached_tokens: 10 } } });
}

function responsesScope(paths, model = "gpt-6-astra") {
  return Response.json({ status: "completed", model, output: [
    { type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify({ files: paths }) }] },
  ] });
}

function responsesPlanWithManyEvents(files, model = "gpt-6-astra", eventCount = 5000) {
  const completedResponse = {
    status: "completed", model,
    output: [{ type: "message", role: "assistant", status: "completed", content: [
      { type: "output_text", text: JSON.stringify({ summary: "更新网站", files }) },
    ] }],
    usage: { input_tokens: 42, output_tokens: 18 },
  };
  const lifecycle = 'event: response.in_progress\ndata: {"type":"response.in_progress"}\n\n';
  const terminal = "event: response.completed\ndata: " + JSON.stringify({
    type: "response.completed", response: completedResponse,
  }) + "\n\n";
  return new Response(lifecycle.repeat(eventCount) + terminal, {
    headers: { "Content-Type": "text/event-stream" },
  });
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

test("whole-site detection requires explicit scope and ignores incidental or negated terms", () => {
  for (const prompt of ["全面升级所有游戏", "全站统一视觉升级", "全面升级全站", "检查所有内置游戏",
    "不做全站改造；全面升级所有游戏"]) {
    assert.equal(isBroadSiteRequest(prompt), true, prompt);
  }
  for (const prompt of [
    "新增游戏；所有游戏图形由 Canvas 绘制",
    "只改这个游戏的页面，不要对全站改造",
    "为一款游戏调整样式",
  ]) {
    assert.equal(isBroadSiteRequest(prompt), false, prompt);
  }
});

test("new game classification outranks incidental whole-site wording", () => {
  assert.equal(classifySiteTask("新增游戏；所有游戏图形由 Canvas 绘制"), "new_game");
  assert.equal(classifySiteTask("新增游戏入口，全面升级首页文案"), "targeted");
  assert.equal(classifySiteTask("全面升级所有游戏"), "site_wide");
  assert.equal(classifySiteTask("只改赛车游戏，不要对全站改造"), "targeted");
});

test("new game tasks fail closed for missing or existing destination paths", async (t) => {
  const missing = setup(t, [responsesScope(["index.html"])], { modelId: "astra" });
  await assert.rejects(missing.run("新增一款完整 HTML5 游戏", "astra"), /must select a new page/);
  assert.equal(missing.requests.length, 1);

  const collision = setup(t, [], { modelId: "astra" });
  fs.writeFileSync(collision.path("games/existing.html"), "<html>KEEP</html>", "utf8");
  await assert.rejects(collision.run("新增游戏 games/existing.html", "astra"), /already exists/);
  assert.equal(collision.read("games/existing.html"), "<html>KEEP</html>");
  assert.equal(collision.requests.length, 0);
});

test("a failed new game milestone never changes the isolated site snapshot", async (t) => {
  const f = setup(t, [responsesPlan({
    "games/shadow-tailor.html": '<!doctype html><html><body><main id="bad">broken<script>function (</script></main></body></html>',
  }, "invalid first milestone", "gpt-6-astra")], { modelId: "astra" });
  const baseline = f.read("index.html");
  await assert.rejects(f.run("新增游戏 games/shadow-tailor.html", "astra"), /Milestone site validation failed/);
  assert.equal(f.read("index.html"), baseline);
  assert.equal(fs.existsSync(f.path("games/shadow-tailor.html")), false);
});

test("a later game milestone cannot change an unrelated game", async (t) => {
  const f = setup(t, [
    responsesPlan({ "games/shadow-tailor.html": '<!doctype html><html><body>NEW</body></html>' }, "one", "gpt-6-astra"),
    responsesPlan({
      "games/shadow-tailor.html": [{ before: "NEW", after: "NEW TWO" }],
      "games/old.html": "<html>NOT ALLOWED</html>",
    }, "two", "gpt-6-astra"),
  ], { modelId: "astra" });
  fs.writeFileSync(f.path("games/unrelated.html"), "<html>KEEP</html>", "utf8");
  const baseline = f.read("index.html");
  await assert.rejects(f.run("新增游戏 games/shadow-tailor.html", "astra"), /outside its planned batch/);
  assert.equal(f.read("index.html"), baseline);
  assert.equal(f.read("games/unrelated.html"), "<html>KEEP</html>");
  assert.equal(fs.existsSync(f.path("games/shadow-tailor.html")), false);
});

test("a new game request mentioning all game graphics selects only relevant files", async (t) => {
  const stage1 = '<!doctype html><html><body><main id="stage1">STAGE1_MARKER</main><script>const milestone = "stage-one";</script></body></html>';
  const f = setup(t, [responsesPlan({
    "games/shadow-tailor.html": stage1,
  }, "建立骨架", "gpt-6-astra"), responsesPlan({
    "games/shadow-tailor.html": [{ before: "STAGE1_MARKER", after: "STAGE1_MARKER STAGE2" }],
  }, "补齐玩法", "gpt-6-astra"), responsesPlan({
    "games/shadow-tailor.html": [{ before: "STAGE1_MARKER STAGE2", after: "STAGE1_MARKER STAGE2 STAGE3" }],
  }, "完善交互", "gpt-6-astra"), responsesPlan({
    "index.html": [{ before: "<p>测试段落</p>", after: '<a href="games/shadow-tailor.html">影子裁缝铺</a>' }],
  }, "加入入口", "gpt-6-astra")], { modelId: "astra" });
  for (let index = 0; index < 11; index++) {
    fs.writeFileSync(f.path(`games/unrelated-${index}.html`), `UNRELATED_${index}_` + "x".repeat(12 * 1024), "utf8");
  }
  await f.run("在网站新增一款游戏 games/shadow-tailor.html；所有游戏图形均由 Canvas 程序绘制。", "astra");
  assert.equal(f.requests.length, 4);
  assert.match(f.requests[0].input[0].content, /阶段 1/);
  assert.match(f.requests[1].input[0].content, /STAGE1_MARKER/);
  assert.match(f.requests[2].input[0].content, /STAGE1_MARKER STAGE2/);
  assert.match(f.requests[3].input[0].content, /index\.html/);
  assert.doesNotMatch(f.requests[0].input[0].content, /UNRELATED_/);
  assert.match(f.read("games/shadow-tailor.html"), /STAGE1_MARKER STAGE2 STAGE3/);
  assert.match(f.read("index.html"), /games\/shadow-tailor\.html/);
});

test("a complete whole-file rewrite remains supported", async (t) => {
  const f = setup(t, [response({ "index.html": "<html>新首页</html>" })]);
  await f.run();
  assert.equal(f.read("index.html"), "<html>新首页</html>");
});

test("the selected Sol model uses its Jarvis Responses endpoint and credentials", async (t) => {
  const f = setup(t, [responsesPlan({
    "index.html": [{ before: "旧标题", after: "Sol 标题" }],
  })], { modelId: "sol" });
  await f.run("更新首页标题");
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].model, "gpt-6.1-sol");
  assert.equal(f.requests[0].stream, true);
  assert.equal(f.requests[0].store, false);
  assert.equal(f.requests[0].text.format.type, "json_object");
  assert.equal(f.read("index.html"), original.replace("旧标题", "Sol 标题"));
});

test("evolve reports provider-returned token counts through the explicit GitHub output channel", async (t) => {
  const f = setup(t, [responsesPlan({
    "index.html": [{ before: "旧标题", after: "新标题" }],
  }, "更新", "gpt-6-astra")], { modelId: "astra" });
  const output = path.join(os.tmpdir(), "midnight-evolve-output-" + crypto.randomUUID());
  t.after(() => fs.rmSync(output, { force: true }));
  await f.run("更新首页标题", "astra", undefined, output);
  const contents = fs.readFileSync(output, "utf8");
  const calls = JSON.parse(/^model_usage=(.*)$/mu.exec(contents)?.[1]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    call_index: 1, requested_model: "gpt-6-astra", response_model: "gpt-6-astra",
    outcome: "received", http_status: 200, prompt_tokens: 42,
    prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 32,
    completion_tokens: 18, reasoning_tokens: null,
  });
  assert.doesNotMatch(contents, /旧标题|新标题/);
});

test("every allowlisted Jarvis model is routed consistently for site edits", async (t) => {
  for (const [modelId, model] of [["sol", "gpt-6.1-sol"], ["sol62", "gpt-6.2-sol"], ["fangzhou", "gpt-6.1-sol"], ["fangzhou62", "gpt-6.2-sol"], ["fangzhou63", "gpt-6.3-astra"], ["astra", "gpt-6-astra"], ["astra63", "gpt-6.3-astra"]]) {
    await t.test(modelId, async (st) => {
      const timeouts = [];
      st.mock.method(AbortSignal, "timeout", (milliseconds) => {
        timeouts.push(milliseconds);
        return new AbortController().signal;
      });
      const f = setup(st, [responsesPlan({
        "index.html": [{ before: "旧标题", after: modelId }],
      }, "更新网站", model)], { modelId });
      await f.run("更新首页标题");
      assert.deepEqual(timeouts, [900_000]);
      assert.equal(String(f.requests[0].model), model);
      assert.equal(f.requests[0].stream, true);
      assert.equal(f.requests[0].store, false);
      assert.equal(f.requests[0].text.format.type, "json_object");
    });
  }
});

test("site edit Responses calls accept a large but bounded SSE event stream", async (t) => {
  const f = setup(t, [responsesPlanWithManyEvents({
    "index.html": [{ before: "旧标题", after: "Astra 标题" }],
  })], { modelId: "astra" });
  await f.run("更新首页标题");
  assert.equal(f.read("index.html"), original.replace("旧标题", "Astra 标题"));
});

test("a stream beyond the site safety cap fails clearly without retrying or writing files", async (t) => {
  const lifecycle = 'event: response.in_progress\ndata: {"type":"response.in_progress"}\n\n';
  const tooManyEvents = new Response(lifecycle.repeat(32769), {
    headers: { "Content-Type": "text/event-stream" },
  });
  const f = setup(t, [tooManyEvents], { modelId: "astra" });
  await assert.rejects(f.run("更新首页标题"), /safety limit \(too_many_events\); no files were written/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.read("index.html"), original);
});

test("DeepSeek site edits keep the existing 120 second timeout", async (t) => {
  const timeouts = [];
  t.mock.method(AbortSignal, "timeout", (milliseconds) => {
    timeouts.push(milliseconds);
    return new AbortController().signal;
  });
  const f = setup(t, [response({
    "index.html": [{ before: "旧标题", after: "DeepSeek 标题" }],
  })]);
  await f.run("更新首页标题");
  assert.deepEqual(timeouts, [120_000]);
});

test("a selected Jarvis model fails closed when its key is missing, even if DeepSeek is configured", async (t) => {
  const f = setup(t, [], { modelId: "sol", env: { JARVIS_API_KEY: undefined } });
  await assert.rejects(f.run(), /JARVIS_API_KEY/);
  assert.equal(f.requests.length, 0);
});

test("the task-wide prompt budget rejects oversized work before making a billable request", async (t) => {
  const f = setup(t, []);
  await assert.rejects(f.run("x".repeat(600_000)), /prompt token budget/);
  assert.equal(f.requests.length, 0);
});

test("one task-wide call budget covers plan generation and fragment repair", async (t) => {
  const f = setup(t, [response({ "index.html": [{ before: "MISSING", after: "unapplied" }] })]);
  await assert.rejects(f.run("更新首页标题", "deepseek", {
    calls: 1, promptTokens: 100_000, completionTokens: 48_000,
  }), /API call budget/);
  assert.equal(f.requests.length, 1);
});

test("reported usage crossing the task budget prevents accepting or writing the plan", async (t) => {
  const f = setup(t, [Response.json({
    choices: [response({ "index.html": [{ before: "旧标题", after: "新标题" }] })],
    usage: { prompt_tokens: 10, completion_tokens: 101 },
  })]);
  await assert.rejects(f.run("更新首页标题", "deepseek", {
    calls: 24, promptTokens: 100_000, completionTokens: 100,
  }), /completion token budget/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.read("index.html"), original);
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

test("one invalid JSON repair stops safely without writing any files", async (t) => {
  const f = setup(t, [
    { finish_reason: "stop", message: { content: '{"files":{' } },
    { finish_reason: "stop", message: { content: '{"files":{' } },
  ]);
  await assert.rejects(f.run(), /finished but returned invalid JSON/);
  assert.equal(f.requests.length, 2);
  assert.match(f.requests[1].messages[1].content, /上一轮计划没有通过 JSON 校验/);
  assert.equal(f.read("index.html"), original);
});

test("one bounded JSON repair can recover a plan after a malformed response", async (t) => {
  const f = setup(t, [
    { finish_reason: "stop", message: { content: '{"files":{' } },
    response({ "index.html": [{ before: "旧标题", after: "新标题" }] }),
  ]);
  await f.run();
  assert.equal(f.requests.length, 2);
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

test("batched plans can omit unchanged paths without a skipped-file manifest", async (t) => {
  const f = setup(t, [batchResponse(["index.html", "games/old.html"], {
    "index.html": [{ before: "旧标题", after: "新标题" }],
  })]);
  await f.run("全面升级全站");
  assert.equal(f.read("index.html"), original.replace("旧标题", "新标题"));
  assert.equal(f.read("games/old.html"), "<html>旧游戏</html>");
});

test("a batched plan that includes a path outside its batch is rejected before any write", async (t) => {
  const f = setup(t, [batchResponse(["index.html", "games/old.html"], {
    "index.html": [{ before: "旧标题", after: "不应写入" }],
    "css/unplanned.css": ".unexpected { color: red; }",
  })]);
  await assert.rejects(f.run("全面升级全站"), /outside its planned batch/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.read("index.html"), original);
  assert.equal(fs.existsSync(f.path("css/unplanned.css")), false);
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
