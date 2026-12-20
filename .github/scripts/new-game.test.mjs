import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evolveSite } from "./evolve-site.mjs";

const model = "gpt-6-astra";
const target = "games/shadow-tailor.html";

function completedPlan(files, summary = "完成阶段") {
  return Response.json({
    status: "completed",
    model,
    output: [{
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: JSON.stringify({ summary, files }) }],
    }],
    usage: { input_tokens: 42, output_tokens: 18 },
  });
}

function completedScope(files) {
  return Response.json({
    status: "completed",
    model,
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify({ files }) }] }],
  });
}

function incompleteStream() {
  const event = { type: "response.output_text.delta", delta: "{\"files\":{}" };
  return new Response(
    "event: response.output_text.delta\ndata: " + JSON.stringify(event) + "\n\n",
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

function fixture(t, replies, { files = {} } = {}) {
  const siteDir = fs.mkdtempSync(path.join(os.tmpdir(), "midnight-new-game-test-"));
  t.after(() => fs.rmSync(siteDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(siteDir, "games"), { recursive: true });
  fs.writeFileSync(path.join(siteDir, "index.html"),
    "<!doctype html><html><body><main><h1>Midnight Arcade</h1><p>入口</p></main></body></html>", "utf8");
  fs.writeFileSync(path.join(siteDir, "games/old.html"), "<!doctype html><html><body>KEEP OLD</body></html>", "utf8");
  for (const [name, value] of Object.entries(files)) {
    const full = path.join(siteDir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, value, "utf8");
  }
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(String(url), "https://jarvisai.to/v1/responses");
    const payload = JSON.parse(init.body);
    requests.push(payload);
    assert.ok(replies.length, "unexpected extra model call");
    const next = replies.shift();
    return next instanceof Response ? next : completedPlan(next);
  });
  return {
    siteDir,
    requests,
    run(prompt, budgetLimits) {
      return evolveSite({
        siteDir,
        prompt,
        modelId: "astra",
        taskId: "22222222-2222-4222-8222-222222222222",
        budgetLimits,
        env: { JARVIS_API_KEY: "fixture-key" },
      });
    },
    read(name) { return fs.readFileSync(path.join(siteDir, name), "utf8"); },
    exists(name) { return fs.existsSync(path.join(siteDir, name)); },
  };
}

function newGamePrompt(extra = "") {
  return [
    `在 Midnight Arcade 新增完整可玩的 HTML5 游戏 ${target}，主题为“影子裁缝铺”：玩家在深蓝夜城中修补顾客的破损影子，并逐步解锁记忆。`,
    "必须按四阶段实现：先做可运行核心循环和第一关，再补齐完整玩法与关卡，再打磨输入/反馈，最后单独集成首页入口。保留现有站点和所有游戏。",
    "共三关，每关60秒；第一关固定光源和单缺口教学，第二关双缺口且灯光可旋转，第三关三缺口、移动目标和干扰纸片。拖动台灯改变影子轮廓，按住沿轮廓剪裁补丁，拖至缺口按形状匹配度判定，成功后沿虚线快速划过完成缝合。",
    "实现开始、暂停、重开本关、结算和再来一次；分数、连击、1至3星、记忆解锁和最高分 localStorage。剪错或缝错扣时并显示反馈，连续完美缝合加分。",
    "使用 Canvas 2D 程序绘图，不引入外部资源；支持鼠标、触屏 Pointer Events、窄屏布局、键盘可操作性及页面缩放。WebAudio 只在用户手势后启动，失败时静音降级。",
    "不得改 index.html 之外的既有页面、其他游戏、Worker 或配置；仅允许新增指定游戏页，并在最终阶段更新首页入口。检查语法、路径、完整游戏流程和失败恢复。",
    extra,
  ].join("\n");
}

function fourStagePlans() {
  const stage1 = "<!doctype html><html><body><main id=\"game\">STAGE_ONE</main><script>const state = 'one';</script></body></html>";
  return [
    completedPlan({ [target]: stage1 }, "骨架"),
    completedPlan({ [target]: [{ before: "STAGE_ONE", after: "STAGE_ONE STAGE_TWO" }] }, "玩法"),
    completedPlan({ [target]: [{ before: "STAGE_ONE STAGE_TWO", after: "STAGE_ONE STAGE_TWO STAGE_THREE" }] }, "交互"),
    completedPlan({ "index.html": [{ before: "<p>入口</p>", after: `<p>入口</p><a href=\"${target}\">影子裁缝铺</a>` }] }, "集成"),
  ];
}

test("大型新游戏按四阶段执行，后续阶段看到前阶段源码并保持范围窄", async (t) => {
  const f = fixture(t, fourStagePlans());
  const result = await f.run(newGamePrompt("所有图形由 Canvas 绘制。"));
  assert.match(result, /集成/);
  assert.equal(f.requests.length, 4);
  assert.deepEqual(f.requests.map((request) => request.model), Array(4).fill(model));
  assert.match(f.requests[0].input[0].content, /阶段 1/);
  assert.match(f.requests[1].input[0].content, /STAGE_ONE/);
  assert.match(f.requests[2].input[0].content, /STAGE_ONE STAGE_TWO/);
  assert.match(f.requests[3].input[0].content, /index\.html/);
  assert.doesNotMatch(f.requests[0].input[0].content, /KEEP OLD/);
  assert.match(f.read(target), /STAGE_ONE STAGE_TWO STAGE_THREE/);
  assert.match(f.read("index.html"), new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("越界文件在阶段 2 被拒绝，原站点没有半成品", async (t) => {
  const replies = fourStagePlans();
  replies[1] = completedPlan({ [target]: [{ before: "STAGE_ONE", after: "BROKEN" }], "games/old.html": "<html>NO</html>" });
  const f = fixture(t, replies);
  const index = f.read("index.html");
  await assert.rejects(f.run(newGamePrompt()), /outside its planned batch/);
  assert.equal(f.requests.length, 2);
  assert.equal(f.read("index.html"), index);
  assert.equal(f.exists(target), false);
  assert.match(f.read("games/old.html"), /KEEP OLD/);
});

test("配置目录路径不能由模型写入", async (t) => {
  const replies = fourStagePlans();
  replies[1] = completedPlan({ [target]: [{ before: "STAGE_ONE", after: "BROKEN" }], "commander-worker/worker.js": "export default {};" });
  const f = fixture(t, replies);
  const index = f.read("index.html");
  await assert.rejects(f.run(newGamePrompt()), /outside the editable site files/);
  assert.equal(f.requests.length, 2);
  assert.equal(f.read("index.html"), index);
  assert.equal(f.exists(target), false);
});

test("空阶段、删除目标和非法脚本都会在临时区失败", async (t) => {
  const empty = fixture(t, [completedPlan({})]);
  await assert.rejects(empty.run(newGamePrompt()), /did not provide a safe update/);
  assert.equal(empty.exists(target), false);

  const deleted = fixture(t, [fourStagePlans()[0], completedPlan({ [target]: null })]);
  await assert.rejects(deleted.run(newGamePrompt()), /cannot delete/);
  assert.equal(deleted.exists(target), false);

  const invalid = fixture(t, [completedPlan({
    [target]: "<!doctype html><html><body><script>function (</script></body></html>",
  })]);
  await assert.rejects(invalid.run(newGamePrompt()), /Milestone site validation failed/);
  assert.equal(invalid.exists(target), false);
});

test("已有目标文件拒绝覆盖，第四阶段没有入口也不发布", async (t) => {
  const collision = fixture(t, [], { files: { [target]: "<!doctype html><html>KEEP</html>" } });
  await assert.rejects(collision.run(newGamePrompt()), /already exists/);
  assert.match(collision.read(target), /KEEP/);

  const plans = fourStagePlans();
  plans[3] = completedPlan({ "index.html": [{ before: "<p>入口</p>", after: "<p>别的入口</p>" }] });
  const missingEntry = fixture(t, plans);
  const index = missingEntry.read("index.html");
  await assert.rejects(missingEntry.run(newGamePrompt()), /did not add the new game entry/);
  assert.equal(missingEntry.read("index.html"), index);
  assert.equal(missingEntry.exists(target), false);
});

test("任务预算耗尽时不发起下一阶段调用且不留下半成品", async (t) => {
  const f = fixture(t, fourStagePlans());
  await assert.rejects(f.run(newGamePrompt(), { calls: 2, promptTokens: 100_000, completionTokens: 10_000 }), /API call budget/);
  assert.equal(f.requests.length, 2);
  assert.equal(f.exists(target), false);
  assert.doesNotMatch(f.read("index.html"), /shadow-tailor/);
});

test("不完整 SSE 流最多重试一次，仍失败时不留下半成品", async (t) => {
  const f = fixture(t, [incompleteStream(), incompleteStream()]);
  await assert.rejects(f.run(newGamePrompt()), /stream_truncated/);
  assert.equal(f.requests.length, 2);
  assert.equal(f.exists(target), false);
});

test("没有路径的新游戏请求必须安全失败，不能让模型随意猜目录", async (t) => {
  const f = fixture(t, [completedScope(["index.html"])]);
  await assert.rejects(f.run("新增一款大型游戏，不指定文件名。"), /must select a new page/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.exists("games/guessed.html"), false);
});

test("阶段二临时上游失败只重试当前阶段，保留阶段一成果", async (t) => {
  const replies = fourStagePlans();
  replies.splice(1, 0, new Response('data: {"type":"error","error":{"code":"server_error","message":"fixture-private-diagnostic"}}\n\n',
    { headers: { "Content-Type": "text/event-stream" } }));
  const f = fixture(t, replies);
  await f.run(newGamePrompt());
  assert.equal(f.requests.length, 5);
  assert.equal(f.requests[1].input[0].content, f.requests[2].input[0].content);
  assert.match(f.read(target), /STAGE_ONE STAGE_TWO STAGE_THREE/);
});
