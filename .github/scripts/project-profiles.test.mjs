import assert from "node:assert/strict";
import test from "node:test";
import { deliverableProfile, detectDeliverable, newPlaceholderMarkers, validateFrameworkFields } from "./project-profiles.mjs";

test("deliverable detection routes requests to the matching quality floor instead of always assuming a game", () => {
  assert.equal(detectDeliverable("新增一款深海潜艇声呐探宝小游戏，主打氧气压力权衡").primary, "game");
  assert.equal(detectDeliverable("给 Telegram 机器人的 Worker 加一个查询最近任务的接口").primary, "backend");
  assert.equal(detectDeliverable("写一份部署和使用说明文档").primary, "docs");
  assert.equal(detectDeliverable("做一个记账小工具页面，可以按月统计").primary, "tool_page");
  assert.equal(detectDeliverable("修复首页搜索框输入中文时报错的 bug").primary, "refactor_fix");
  assert.equal(detectDeliverable("把项目整体弄得更好").primary, "general");
  assert.equal(detectDeliverable("调整一下", ["commander-worker/src/tools.mjs"]).primary, "backend");
});

test("non-game floors never inherit game-only rules while every floor keeps the universal skeleton", () => {
  const backend = deliverableProfile("给 Worker 新增任务查询接口");
  const text = backend.quality_floor.join("\n");
  assert.equal(backend.deliverable, "backend");
  assert.doesNotMatch(text, /saveScore|preventDefault|data-best/);
  assert.match(text, /黄金样例/);
  assert.match(text, /输入做类型/);
  assert.ok(backend.creative_space.length > 0);
  const game = deliverableProfile("新增一款小游戏");
  assert.match(game.quality_floor.join("\n"), /saveScore/);
});

test("placeholder detection only reports markers newly introduced by the change", () => {
  assert.deepEqual(newPlaceholderMarkers("js/a.js", "", "export const a = 1;\n"), []);
  assert.deepEqual(newPlaceholderMarkers("js/a.js", "", "// TODO: finish\n"), ["TODO/FIXME"]);
  assert.deepEqual(newPlaceholderMarkers("js/a.js", "", "throw new Error('TODO implement');\n"), ["TODO/FIXME"]);
  assert.deepEqual(newPlaceholderMarkers("js/a.js", "// TODO old\n", "// TODO old\nexport const b = 2;\n"), []);
  assert.deepEqual(newPlaceholderMarkers("docs/a.md", "# 标题\n", "# 标题\n\n## 用法\n待补充\n"), ["待实现/待补充"]);
  assert.deepEqual(newPlaceholderMarkers("data/a.json", "", "{\"note\":\"TODO\"}"), []);
  assert.deepEqual(newPlaceholderMarkers("js/todo.js", "", "const todos = []; // list of todo items\n"), []);
  // Todo/Kanban apps with uppercase status="TODO" or UI headings, and docs mentioning `// TODO` inline, must not false-positive.
  assert.deepEqual(newPlaceholderMarkers("js/todo-board.js", "", 'export const COLUMNS = ["TODO", "DOING", "DONE"];\n'), []);
  assert.deepEqual(newPlaceholderMarkers("tools/todo.html", "", "<h1>TODO 待办事项看板</h1><button data-col=\"TODO\">TODO</button>\n"), []);
  assert.deepEqual(newPlaceholderMarkers("docs/guide.md", "", "系统会自动拦截 `// TODO` 与 `待补充` 等敷衍占位注释。\n"), []);
});

test("framework fields are optional but strictly bounded when present", () => {
  assert.doesNotThrow(() => validateFrameworkFields({}));
  assert.doesNotThrow(() => validateFrameworkFields({
    decisions: [{ topic: "图表", choice: "环形图", why: "类别少时更直观" }],
    golden_examples: [{ input: "收 100、支 30", expected: "结余 70" }],
  }));
  assert.throws(() => validateFrameworkFields({ decisions: [{ topic: "x" }] }), /decisions/);
  assert.throws(() => validateFrameworkFields({ golden_examples: "a" }), /golden_examples/);
  assert.throws(() => validateFrameworkFields({ golden_examples: Array.from({ length: 9 }, () => ({ input: "a", expected: "b" })) }), /golden_examples/);
});
