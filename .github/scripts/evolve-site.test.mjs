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
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.deepseek.com/chat/completions");
    requests.push(JSON.parse(init.body));
    assert.ok(replies.length, "Unexpected additional model request");
    const reply = replies.shift();
    return reply instanceof Response ? reply : Response.json({ choices: [reply] });
  });
  return {
    run: () => evolveSite({ siteDir, prompt: "更新游戏站", apiKey: "fixture-key" }),
    path: (name) => path.join(siteDir, name),
    read: (name) => fs.readFileSync(path.join(siteDir, name), "utf8"),
    requests,
  };
}

function response(files, summary = "更新游戏站") {
  return { finish_reason: "stop", message: { content: JSON.stringify({ summary, files }) } };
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

test("a second truncation is reported clearly and leaves the snapshot intact", async (t) => {
  const f = setup(t, [
    { finish_reason: "length", message: { content: '{"files":' } },
    { finish_reason: "length", message: { content: '{"files":{ "index.html":"半截' } },
  ]);
  await assert.rejects(f.run(), /exceeded 16384 tokens/);
  assert.equal(f.requests.length, 2);
  assert.equal(f.read("index.html"), original);
});

test("missing, ambiguous, or overlapping anchors reject the entire plan", async (t) => {
  const f = setup(t, [
    response({ "games/new.html": "<html>新游戏</html>", "index.html": [{ before: "不存在", after: "新标题" }] }),
    response({ "index.html": [{ before: "html", after: "main" }] }),
    response({ "index.html": [{ before: "<title>旧标题", after: "首段" }, { before: "旧标题</title>", after: "尾段" }] }),
  ]);
  await assert.rejects(f.run(), /match exactly once/);
  await assert.rejects(f.run(), /match exactly once/);
  await assert.rejects(f.run(), /Overlapping edit fragments/);
  assert.equal(fs.existsSync(f.path("games/new.html")), false);
  assert.equal(f.read("index.html"), original);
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
