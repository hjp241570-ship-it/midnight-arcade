import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { classifyProjectIntent, evolveProject } from "./evolve-project.mjs";

const taskId = "11111111-1111-4111-8111-111111111111";

function reply(value, usage = { prompt_tokens: 20, completion_tokens: 30 }) {
  return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(value) } }], usage });
}

function responsesReply(value, model = "gpt-6-astra") {
  return Response.json({ status: "completed", model,
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(value) }] }],
    usage: { input_tokens: 20, output_tokens: 30 },
  });
}

function requestInput(request) {
  return JSON.parse(request.payload.input?.at(-1)?.content ?? request.payload.messages.at(-1).content);
}

function setup(t, outputs, { modelId = "deepseek", env = {}, request, githubOutput } = {}) {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "evolve-project-test-"));
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
  const requests = [];
  const logs = [];
  t.mock.method(console, "log", (value) => logs.push(value));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const payload = JSON.parse(init.body);
    requests.push({ url: String(url), init, payload });
    if (request) return request({ url, init, payload, index: requests.length - 1 });
    assert.ok(outputs.length, "Unexpected model request");
    const next = outputs.shift();
    return next instanceof Response ? next : reply(next);
  });
  return {
    projectDir,
    requests,
    logs,
    file: (name) => path.join(projectDir, name),
    read: (name) => fs.readFileSync(path.join(projectDir, name), "utf8"),
    run: (prompt = "Build a project feature", budgetLimits, model = modelId) => evolveProject({
      projectDir, prompt, modelId: model, taskId, budgetLimits, githubOutput,
      env: { DEEPSEEK_API_KEY: "fixture-deepseek", JARVIS_API_KEY: "fixture-jarvis", ...env },
    }),
  };
}

function plan(steps, summary = "项目功能升级") { return { summary, steps }; }
function step(summary, files, instruction = "完成实际实现。", read_files = []) {
  return { summary, files, instruction, read_files };
}

test("large project tasks create and modify more than five files and 250 lines", async (t) => {
  const files = [
    "api/server.mjs", "api/routes.mjs", "api/store.mjs", "api/schema.sql", "api/service.test.mjs", "docs/api.md",
  ];
  const outputs = [plan([
    step("服务端入口", files.slice(0, 2)),
    step("数据层和路由", files.slice(2, 4)),
    step("测试和文档", files.slice(4)),
  ])];
  for (let index = 0; index < files.length; index += 2) {
    const changes = {};
    for (const name of files.slice(index, index + 2)) {
      changes[name] = Array.from({ length: 65 }, (_, line) => `// ${path.basename(name)} implementation line ${line + 1}`)
        .join("\n") + "\n";
    }
    outputs.push({ summary: "完成 " + files[index], files: changes });
  }
  const f = setup(t, outputs);
  assert.equal(await f.run(), "项目功能升级");
  assert.equal(f.requests.length, 4);
  assert.equal(new Set(files.map((name) => f.read(name))).size, 6);
  const addedLines = files.reduce((total, name) => total + f.read(name).split("\n").length - 1, 0);
  assert.ok(addedLines > 250);
  assert.ok(files.every((name) => fs.existsSync(f.file(name))));
});

test("backend tests, application config, and server code can be new or modified project targets", async (t) => {
  const f = setup(t, [plan([
    step("后端测试和配置", ["commander-worker/test/new-feature.test.mjs", "backend/package.json"]),
  ]), {
    summary: "新增后端验收流程",
    files: {
      "commander-worker/test/new-feature.test.mjs": "test('feature', () => {});\n",
      "backend/package.json": '{"name":"new-backend","type":"module"}\n',
    },
  }]);
  fs.mkdirSync(path.dirname(f.file("commander-worker/src/service.mjs")), { recursive: true });
  fs.writeFileSync(f.file("commander-worker/src/service.mjs"), "export const version = 1;\n");
  await f.run();
  assert.equal(f.read("commander-worker/test/new-feature.test.mjs"), "test('feature', () => {});\n");
  assert.match(f.read("backend/package.json"), /new-backend/);
  // Existing backend implementation can be selected by the planner and edited.
  const g = setup(t, [plan([step("调整后端服务", ["commander-worker/src/service.mjs"])]), {
    summary: "更新后端服务", files: { "commander-worker/src/service.mjs": "export const version = 2;\n" },
  }]);
  fs.mkdirSync(path.dirname(g.file("commander-worker/src/service.mjs")), { recursive: true });
  fs.writeFileSync(g.file("commander-worker/src/service.mjs"), "export const version = 1;\n");
  await g.run();
  assert.equal(g.read("commander-worker/src/service.mjs"), "export const version = 2;\n");
});

test("a later milestone receives the prior milestone's saved source before it writes", async (t) => {
  const f = setup(t, [plan([
    step("建立服务", ["backend/service.mjs"]),
    step("补齐路由", ["backend/routes.mjs"], "复用服务导出的 API。", ["backend/service.mjs"]),
  ]), {
    summary: "建立服务", files: { "backend/service.mjs": "export function getStatus() { return 'ok'; }\n" },
  }, {
    summary: "连接路由", files: { "backend/routes.mjs": "import { getStatus } from './service.mjs';\nexport const route = getStatus;\n" },
  }]);
  await f.run();
  const second = requestInput(f.requests[2]);
  assert.equal(second.read_only["backend/service.mjs"], "export function getStatus() { return 'ok'; }\n");
  assert.equal(f.read("backend/routes.mjs"), "import { getStatus } from './service.mjs';\nexport const route = getStatus;\n");
});

test("a step cannot modify an unplanned file even if it names a valid repository path", async (t) => {
  const f = setup(t, [plan([step("只改服务", ["backend/service.mjs"])]), {
    summary: "绕过计划", files: {
      "backend/service.mjs": "export const value = 1;\n",
      "backend/other.mjs": "export const unsafe = true;\n",
    },
  }]);
  await assert.rejects(f.run(), /unread or unplanned file/);
  assert.equal(fs.existsSync(f.file("backend/service.mjs")), false, "model failure must not partially write the snapshot");
  assert.equal(fs.existsSync(f.file("backend/other.mjs")), false);
});

test("a step cannot silently skip a planned implementation file", async (t) => {
  const f = setup(t, [plan([step("服务和集成入口", ["backend/service.mjs", "backend/index.mjs"])]), {
    summary: "仅完成服务", files: { "backend/service.mjs": "export const ready = true;\n" },
  }, {summary: "仍遗漏", files: {"backend/service.mjs": "export const ready = true;\n"}}]);
  await assert.rejects(f.run(), /omitted a planned target/);
  assert.equal(fs.existsSync(f.file("backend/service.mjs")), false);
  assert.equal(fs.existsSync(f.file("backend/index.mjs")), false);
});

test("plans reject new file-directory conflicts and case aliases before execution", async (t) => {
  for (const files of [
    ["backend/service.mjs", "backend/service.mjs/route.mjs"],
    ["backend/Service.mjs", "backend/service.mjs"],
  ]) {
    const f = setup(t, [plan([step("无效路径组合", files)])]);
    await assert.rejects(f.run(), /conflicting file paths/);
    assert.equal(f.requests.length, 1);
    assert.equal(fs.existsSync(f.file(files[0])), false);
  }
});

test("invalid plans, path traversal, deletion, and forbidden paths fail closed", async (t) => {
  const invalidPlans = [
    plan([step("越界", ["../outside.mjs"])]),
    plan([step("密钥", [".env.production"])]),
    plan([step("路径", ["backend/../outside.mjs"])]),
    plan([step("控制面", [".github/workflows/new-check.yml"])]),
    plan([step("规则", ["AGENTS.md"])]),
  ];
  for (const invalid of invalidPlans) {
    const f = setup(t, [invalid]);
    await assert.rejects(f.run(), /Project path/);
    assert.equal(f.requests.length, 1);
  }
  const deletion = setup(t, [plan([step("删除", ["backend/service.mjs"])]), {
    summary: "删除服务", files: { "backend/service.mjs": null },
  }]);
  fs.mkdirSync(path.dirname(deletion.file("backend/service.mjs")), { recursive: true });
  fs.writeFileSync(deletion.file("backend/service.mjs"), "export const keep = true;\n");
  await assert.rejects(deletion.run(), /cannot delete/);
  assert.equal(deletion.read("backend/service.mjs"), "export const keep = true;\n");
});

test("project outputs containing credential material are rejected before any write", async (t) => {
  const f = setup(t, [plan([step("泄露密钥", ["backend/config.mjs"])]), {
    summary: "bad", files: { "backend/config.mjs": 'export const key = "ghp_abcdefghijklmnopqrstuvwxyz1234567890";\n' },
  }]);
  await assert.rejects(f.run(), /credential material/);
  assert.equal(fs.existsSync(f.file("backend/config.mjs")), false);
});

test("model selection is pinned to its provider and a missing chosen key cannot fall back", async (t) => {
  const f = setup(t, [responsesReply(plan([step("新增服务", ["backend/service.mjs"])])),
    responsesReply({ summary: "新增服务", files: { "backend/service.mjs": "export const ready = true;\n" } }),
  ], { modelId: "astra" });
  await f.run();
  assert.ok(f.requests.every(({ url, init, payload }) => url === "https://jarvisai.to/v1/responses" &&
    init.headers.Authorization === "Bearer fixture-jarvis" && payload.model === "gpt-6-astra"));

  const noKey = setup(t, [], { env: { JARVIS_API_KEY: "" } });
  await assert.rejects(noKey.run("新增服务", undefined, "astra"), /JARVIS_API_KEY/);
  assert.equal(noKey.requests.length, 0);
});

test("model-call budget stops before writing any planned project change", async (t) => {
  const f = setup(t, [plan([step("入口", ["backend/service.mjs"])]), {
    summary: "服务", files: { "backend/service.mjs": "export const ready = true;\n" },
  }]);
  await assert.rejects(f.run("新增服务", { calls: 1, promptTokens: 10_000, completionTokens: 1_000 }), /model call budget/);
  assert.equal(fs.existsSync(f.file("backend/service.mjs")), false);
});

test("later updates to the same file see its latest content and preserve earlier milestones", async (t) => {
  const f = setup(t, [plan([
    step("新建计数器", ["backend/counter.mjs"]),
    step("添加重置", ["backend/counter.mjs"]),
  ]), { summary: "计数器", files: { "backend/counter.mjs": "export let counter = 0;\n" } }, {
    summary: "重置", files: { "backend/counter.mjs": [{
      before: "export let counter = 0;", after: "export let counter = 0;\nexport function reset() { counter = 0; }",
    }] },
  }]);
  await f.run();
  assert.equal(requestInput(f.requests[2]).source["backend/counter.mjs"], "export let counter = 0;\n");
  assert.equal(f.read("backend/counter.mjs"), "export let counter = 0;\nexport function reset() { counter = 0; }\n");
});

test("a late invalid JSON result leaves all earlier prepared milestones unpublished", async (t) => {
  const f = setup(t, [plan([
    step("新建服务", ["backend/service.mjs"]),
    step("新增测试", ["backend/service.test.mjs"]),
  ]), { summary: "服务", files: { "backend/service.mjs": "export const ready = true;\n" } },
  Response.json({ choices: [{ finish_reason: "stop", message: { content: '{"summary":"incomplete"' } }] }),
  ]);
  await assert.rejects(f.run(), /invalid JSON/);
  assert.equal(fs.existsSync(f.file("backend/service.mjs")), false);
  assert.equal(fs.existsSync(f.file("backend/service.test.mjs")), false);
});

test("read-only sources cannot be modified through the output files map", async (t) => {
  const f = setup(t, [plan([step("服务", ["backend/service.mjs"], "参考现有配置。", ["backend/config.json"])]), {
    summary: "改配置", files: { "backend/config.json": '{"mustStay":false}\n' },
  }]);
  fs.mkdirSync(path.dirname(f.file("backend/config.json")), { recursive: true });
  fs.writeFileSync(f.file("backend/config.json"), '{"mustStay":true}\n');
  await assert.rejects(f.run(), /unread or unplanned file/);
  assert.equal(f.read("backend/config.json"), '{"mustStay":true}\n');
});

test("project manifests reject symbolic links before any model request", async (t) => {
  const f = setup(t, []);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "evolve-project-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, "keep.mjs"), "export const keep = true;\n");
  fs.symlinkSync(outside, f.file("linked"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(f.run(), /link/);
  assert.equal(f.requests.length, 0);
  assert.equal(fs.readFileSync(path.join(outside, "keep.mjs"), "utf8"), "export const keep = true;\n");
});

test("network failures preserve unknown usage and do not retry another model or expose secrets", async (t) => {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "evolve-project-output-"));
  t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }));
  const githubOutput = path.join(outputDir, "output.txt");
  const f = setup(t, [], {
    modelId: "sol", githubOutput,
    request: async () => { throw new TypeError("fixture-network-error"); },
  });
  await assert.rejects(f.run(), /fixture-network-error/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].url, "https://jarvisai.to/v1/responses");
  const usage = JSON.parse(fs.readFileSync(githubOutput, "utf8").trim().replace(/^model_usage=/, ""));
  assert.equal(usage.length, 1);
  assert.equal(usage[0].outcome, "network_error");
  assert.equal(usage[0].prompt_tokens, null);
  assert.equal(usage[0].completion_tokens, null);
  assert.equal(usage[0].requested_model, "gpt-6.1-sol");
  assert.doesNotMatch(JSON.stringify(usage), /fixture-jarvis|fixture-deepseek|Build a project feature/);
});

test("nonunique and overlapping anchors fail instead of guessing a target", async (t) => {
  const f = setup(t, [plan([step("调整服务", ["backend/service.mjs"])]), {
    summary: "局部调整", files: { "backend/service.mjs": [{ before: "same", after: "changed" }] },
  }, {summary: "仍不唯一", files: {"backend/service.mjs": [{before:"same",after:"changed"}]}}]);
  fs.mkdirSync(path.dirname(f.file("backend/service.mjs")), { recursive: true });
  fs.writeFileSync(f.file("backend/service.mjs"), "// same\n// same\n");
  await assert.rejects(f.run(), /must match exactly once/);
  assert.equal(f.read("backend/service.mjs"), "// same\n// same\n");
});

test("project planning retries a transient provider event once and counts every attempt", async (t) => {
  const f = setup(t, [new Response('data: {"type":"response.failed","response":{"error":{"code":"server_error"}}}\n\n',
    { headers: { "Content-Type": "text/event-stream" } }),
    responsesReply(plan([step("新增服务", ["backend/service.mjs"])])),
    responsesReply({ summary: "完成服务", files: { "backend/service.mjs": "export const ready = true;\n" } }),
  ], { modelId: "sol" });
  await f.run();
  assert.equal(f.requests.length, 3);
  assert.equal(f.requests[0].payload.model, f.requests[1].payload.model);
  assert.equal(f.read("backend/service.mjs"), "export const ready = true;\n");
  const usage = f.logs.map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .find((entry) => entry?.event === "evolve_task_usage");
  assert.equal(usage.calls, 3);
  assert.equal(usage.usage_unknown_calls, 1);
});

test("seven-step task survives the two recovered provider failures from the incident while keeping reserves bounded", async (t) => {
  function fixtureReplies() {
    const steps = Array.from({ length: 7 }, (_, i) => step("阶段 " + (i + 1), ["backend/step" + (i + 1) + ".mjs"]));
    const response = (value, input, output) => Response.json({ status: "completed", model: "gpt-6.1-sol",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(value) }] }],
      usage: { input_tokens: input, output_tokens: output } });
    const failed = () => new Response('data: {"type":"error","error":{"code":"fixture-unknown-provider-code"}}\n\n',
      { headers: { "Content-Type": "text/event-stream" } });
    const outputs = [response(plan(steps), 1371, 6009)];
    for (let i = 0; i < 7; i++) {
      if (i < 2) outputs.push(failed());
      outputs.push(response({ summary: "完成阶段", files: { [steps[i].files[0]]: "export const ready = true;\n" } },
        i === 0 ? 24265 : i === 1 ? 11592 : 1000, i === 0 ? 7454 : i === 1 ? 4763 : 1000));
    }
    return outputs;
  }
  const old = setup(t, fixtureReplies(), { modelId: "sol" });
  await assert.rejects(old.run("完成七步项目", { completionTokens: 48_000 }), (error) => {
    assert.equal(error.modelFailureCode, "project_budget_exceeded");
    assert.match(error.message, /50994\/48000/);
    assert.match(error.message, /未知用量预留 32768/);
    return true;
  });
  assert.equal(fs.existsSync(old.file("backend/step1.mjs")), false);
  const fixed = setup(t, fixtureReplies(), { modelId: "sol" });
  await fixed.run();
  const usage = fixed.logs.map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .find((entry) => entry?.event === "evolve_task_usage");
  assert.equal(usage.completed_steps, 7);
  assert.equal(usage.calls, 10);
  assert.equal(usage.completion_tokens, 23226);
  assert.equal(usage.reserved_unknown_completion_tokens, 32768);
  assert.equal(usage.completion_budget_used, 55994);
  assert.ok(usage.completion_budget_used < usage.budget_limits.completionTokens);
  assert.equal(fixed.read("backend/step7.mjs"), "export const ready = true;\n");
});

test("invalid generated JavaScript is repaired once in the current stage before it can be saved", async (t) => {
  const invalid = { summary: "broken", files: { "backend/service.mjs": "export const broken = ;\n" } };
  const valid = { summary: "fixed", files: { "backend/service.mjs": "export const ready = true;\n" } };
  const f = setup(t, [plan([step("service", ["backend/service.mjs"])]), invalid, valid]);
  await f.run();
  assert.equal(f.requests.length, 3);
  const feedback = requestInput(f.requests[2]);
  assert.match(feedback.syntax_feedback, /backend\/service.mjs:1/);
  assert.match(feedback.syntax_feedback, /Unexpected token/);
  assert.equal(feedback.invalid_output.files["backend/service.mjs"], invalid.files["backend/service.mjs"]);
  assert.equal(f.read("backend/service.mjs"), valid.files["backend/service.mjs"]);
  const exhausted = setup(t, [plan([step("service", ["backend/service.mjs"])]), invalid]);
  await assert.rejects(exhausted.run("新增服务", { calls: 2 }), /model call budget/);
  assert.equal(fs.existsSync(exhausted.file("backend/service.mjs")), false);
});

test("a second syntax failure stops without publishing or weakening validation", async (t) => {
  const invalid = { summary: "broken", files: { "backend/service.mjs": "export const broken = ;\n" } };
  const f = setup(t, [plan([step("service", ["backend/service.mjs"])]), invalid, invalid]);
  await assert.rejects(f.run(), (error) => {
    assert.equal(error.modelFailureCode, "project_syntax_invalid");
    assert.match(error.message, /backend\/service.mjs:1/);
    assert.match(error.message, /已修复 1 次/);
    return true;
  });
  assert.equal(f.requests.length, 3);
  assert.equal(fs.existsSync(f.file("backend/service.mjs")), false);
});


test("Arcabox project tasks pin both planning and implementation to the selected provider", async (t) => {
  for (const id of ["fangzhou", "fangzhou62", "fangzhou63"]) await t.test(id, async (st) => {
    const model = id === "fangzhou63" ? "gpt-6.3-astra" : id === "fangzhou62" ? "gpt-6.2-sol" : "gpt-6.1-sol";
    const f = setup(st, [responsesReply(plan([step("Add service", ["api/service.mjs"])]), model),
      responsesReply({summary:"Ready",files:{"api/service.mjs":"export const ready = true;\n"}}, model)],
      {modelId:id, env:{ARCABOX_API_KEY:"fixture-arcabox"}});
    await f.run();
    assert.equal(f.requests.length, 2);
    assert.match(f.read("api/service.mjs"), /ready = true/);
    for (const r of f.requests) {
      assert.equal(r.url, "https://arcabox.org/v1/responses");
      assert.equal(r.init.headers.Authorization, "Bearer fixture-arcabox");
      assert.equal(r.init.headers["x-openai-actor-authorization"], "local-image-extension");
      assert.equal(r.payload.model, model);
    }
  });
});

test("an ambiguous patch is corrected using the original source without replaying planning", async (t) => {
  const f=setup(t,[plan([step("Update service",["src/app.mjs"])]),
    {summary:"bad anchor",files:{"src/app.mjs":[{before:"same",after:"new"}]}},
    {summary:"fixed",files:{"src/app.mjs":"// corrected\nexport const ready = true;\n"}}]);
  fs.mkdirSync(path.dirname(f.file("src/app.mjs")),{recursive:true});
  fs.writeFileSync(f.file("src/app.mjs"),"// same\n// same\n");
  await f.run();
  assert.equal(f.requests.length,3);
  assert.match(f.read("src/app.mjs"),/ready = true/);
  const input=requestInput(f.requests.at(-1));
  assert.match(input.syntax_feedback,/match exactly once/);
  assert.equal(input.source["src/app.mjs"],"// same\n// same\n");
});

test("invalid planner schemas are corrected once before any implementation writes", async(t)=>{
  const f=setup(t,[{summary:"bad",steps:[{summary:"missing fields"}]},
    plan([step("Add service",["src/ready.mjs"])]),
    {summary:"ready",files:{"src/ready.mjs":"export const ready = true;\n"}}]);
  await f.run();
  assert.equal(f.requests.length,3);
  assert.match(requestInput(f.requests[1]).plan_feedback,/invalid step/);
  assert.match(f.read("src/ready.mjs"),/ready = true/);
});

test("malformed, oversized and duplicate read-only lists receive one bounded plan correction", async (t) => {
  for (const refs of ["index.html", Array(7).fill("index.html"), ["index.html", "index.html"]]) {
    await t.test(JSON.stringify(refs), async (st) => {
      const f = setup(st, [plan([step("Add service", ["src/ready.mjs"], "Implement", refs)]),
        plan([step("Add service", ["src/ready.mjs"], "Implement", ["index.html"])]),
        { summary: "ready", files: { "src/ready.mjs": "export const ready = true;\n" } }]);
      fs.writeFileSync(f.file("index.html"), "<main>existing</main>\n");
      await f.run();
      assert.equal(f.requests.length, 3);
      assert.equal(requestInput(f.requests[1]).plan_feedback, "Invalid project read-only references.");
      assert.equal(requestInput(f.requests[2]).read_only["index.html"], "<main>existing</main>\n");
      assert.equal(f.read("index.html"), "<main>existing</main>\n");
      assert.match(f.read("src/ready.mjs"), /ready = true/);
    });
  }
});

test("a second invalid read-only list stops before implementation and cannot reset its budget", async (t) => {
  const invalid = plan([step("Add service", ["src/ready.mjs"], "Implement", ["index.html", "index.html"])]);
  const f = setup(t, [invalid, invalid]);
  await assert.rejects(f.run(), /Invalid project read-only references/);
  assert.equal(f.requests.length, 2);
  assert.equal(fs.existsSync(f.file("src/ready.mjs")), false);
  const exhausted = setup(t, [invalid]);
  await assert.rejects(exhausted.run("Build", { calls: 1 }), /model call budget/);
  assert.equal(exhausted.requests.length, 1);
  assert.equal(fs.existsSync(exhausted.file("src/ready.mjs")), false);
});

test("reference path policy violations are never retried as list formatting errors", async (t) => {
  for (const refs of [["../outside.mjs"], [".env"]]) {
    await t.test(JSON.stringify(refs), async (st) => {
      const f = setup(st, [plan([step("Add service", ["src/ready.mjs"], "Implement", refs)])]);
      await assert.rejects(f.run());
      assert.equal(f.requests.length, 1);
      assert.equal(fs.existsSync(f.file("src/ready.mjs")), false);
    });
  }
});

test("a corrected list still cannot grant access to protected source paths", async (t) => {
  const f = setup(t, [plan([step("Add service", ["src/ready.mjs"], "Implement", "index.html")]),
    plan([step("Add service", ["src/ready.mjs"], "Implement", [".env"])])]);
  await assert.rejects(f.run());
  assert.equal(f.requests.length, 2);
  assert.equal(fs.existsSync(f.file("src/ready.mjs")), false);
});


test("unknown safe reference paths are corrected without weakening path policy", async (t) => {
  const f = setup(t, [plan([step("Add service", ["src/ready.mjs"], "Implement", ["missing.mjs"])]),
    plan([step("Add service", ["src/ready.mjs"])]),
    {summary:"ready",files:{"src/ready.mjs":"export const ready = true;\n"}}]);
  await f.run();
  assert.equal(f.requests.length, 3);
  assert.match(requestInput(f.requests[1]).plan_feedback, /unknown read-only/);
});


test("plan format families share one correction boundary and preserve the cross-file contract", async (t) => {
  const valid = plan([step("Add service", ["src/ready.mjs"])]);
  valid.contract = "状态: idle -> running -> paused; restart -> idle; score starts at 0";
  const cases = [null, [], {summary:"bad"}, {...valid,summary:""}, {...valid,steps:[]},
    {...valid,steps:Array(24).fill(valid.steps[0])}, {...valid,contract:{}},
    plan([{...valid.steps[0],summary:"x".repeat(161)}]),
    plan([{...valid.steps[0],instruction:"x".repeat(6001)}]),
    plan([{...valid.steps[0],files:["src/ready.mjs","src/ready.mjs"]}]),
    plan([{...valid.steps[0],files:[null]}]),
    plan([{...valid.steps[0],read_files:[null]}])];
  for (const [index, bad] of cases.entries()) await t.test(String(index), async (st) => {
    const f=setup(st,[bad,valid,{summary:"ready",files:{"src/ready.mjs":"export const ready=true;\n"}}]);
    await f.run();
    assert.equal(f.requests.length,3);
    assert.equal(requestInput(f.requests[2]).project_contract,valid.contract);
  });
});

test("malformed JSON planning output is corrected once, while repeated malformed output stops", async (t) => {
  const malformed = () => Response.json({choices:[{finish_reason:"stop",message:{content:"{broken"}}],usage:{prompt_tokens:20,completion_tokens:30}});
  const f=setup(t,[malformed(),plan([step("Add service",["src/ready.mjs"])]),{summary:"ready",files:{"src/ready.mjs":"export const ready=true;\n"}}]);
  await f.run(); assert.equal(f.requests.length,3);
  const g=setup(t,[malformed(),malformed()]);
  await assert.rejects(g.run(),(error)=>error.modelFailureCode==="project_plan_invalid");
  assert.equal(g.requests.length,2);
  assert.equal(fs.existsSync(g.file("src/ready.mjs")),false);
});

test("malformed fields cannot hide explicit protected paths behind a formatting retry", async (t) => {
  const f=setup(t,[plan([{summary:"missing fields",files:[".env"],read_files:"bad"}])]);
  await assert.rejects(f.run(),/not allowed/);
  assert.equal(f.requests.length,1);
});


test("incident regression: overlapping patch fragments receive a full-source correction", async (t) => {
  const f=setup(t,[plan([step("Update",["src/app.mjs"])]),
    {summary:"overlap",files:{"src/app.mjs":[{before:"abcdef",after:"abc"},{before:"cdef",after:"def"}]}},
    {summary:"fixed",files:{"src/app.mjs":"// corrected\nexport const ready=true;\n"}}]);
  fs.mkdirSync(path.dirname(f.file("src/app.mjs")),{recursive:true});
  fs.writeFileSync(f.file("src/app.mjs"),"// abcdef\n");
  await f.run(); assert.equal(f.requests.length,3);
  assert.match(requestInput(f.requests[2]).syntax_feedback,/overlap/);
});

test("unchanged output cannot masquerade as a completed stage or retry forever", async (t) => {
  const noop={summary:"no-op",files:{"src/app.mjs":"export const ready=true;\n"}};
  const f=setup(t,[plan([step("Update",["src/app.mjs"])]),noop,noop]);
  fs.mkdirSync(path.dirname(f.file("src/app.mjs")),{recursive:true});
  fs.writeFileSync(f.file("src/app.mjs"),noop.files["src/app.mjs"]);
  await assert.rejects(f.run(),/made no changes/); assert.equal(f.requests.length,3);
});

test("classifyProjectIntent separates brief creative requests, strict specs and idempotent automations", () => {
  const brief = classifyProjectIntent("新增一款深海潜艇声呐探宝小游戏，主打声呐脉冲视觉与氧气压力权衡。");
  assert.equal(brief.mode, "brief_creative");
  assert.equal(brief.idempotent_guard, false);

  const strict = classifyProjectIntent([
    "【目标与路径】新增 `games/crystal-forge.html`、`js/crystal-forge-core.mjs` 与 `js/crystal-forge.js`。",
    "【精确状态与公式】score += temp * 3，temp = Math.max(1, temp - 1)。",
    "【实施步骤】第 1 步先写核心模块，第 2 步写控制器。",
  ].join("\n"));
  assert.equal(strict.mode, "strict_spec");
  assert.ok(strict.explicit_paths.includes("games/crystal-forge.html"));

  const idempotent = classifyProjectIntent(
    "检查尚未接入最高分的游戏，每次补齐 1 款；若所有计分游戏均已接入则本次不修改文件。",
    { SITE_AUTOMATION_ID: "" },
  );
  assert.equal(idempotent.idempotent_guard, true);
});

test("planner receives repo_digest contracts, tolerates fenced JSON and matches CRLF/trailing-space anchors", async (t) => {
  const fencedPlan = Response.json({
    choices: [{ finish_reason: "stop", message: { content: "```json\n" + JSON.stringify(plan([
      step("更新首页和核心", ["index.html", "js/demo-core.mjs"]),
      step("新增控制器", ["js/demo.js"], "导入核心", ["js/demo-core.mjs"]),
    ])) + "\n```" } }],
    usage: { prompt_tokens: 30, completion_tokens: 40 },
  });
  // Step 2 first attempts to import a non-existent symbol `wrongSymbol`, triggering in-flight contract repair.
  const f = setup(t, [
    fencedPlan,
    {
      summary: "更新首页与核心",
      files: {
        "index.html": [{ before: "<div id=\"gameGrid\">\n  <!-- slot -->\n</div>", after: "<div id=\"gameGrid\">\n  <a href=\"games/demo.html\">Demo</a>\n</div>" }],
        "js/demo-core.mjs": "export function createDemoState() { return { score: 0 }; }\n",
      },
    },
    {
      summary: "错误导入名",
      files: { "js/demo.js": "import { wrongSymbol } from './demo-core.mjs';\nexport const run = wrongSymbol;\n" },
    },
    {
      summary: "修正导入名",
      files: { "js/demo.js": "import { createDemoState } from './demo-core.mjs';\nexport const run = createDemoState;\n" },
    },
  ], { env: { LLM_BASE_URL: "https://openai-compatible.example/v1" } });
  fs.writeFileSync(f.file("index.html"), "<div id=\"filters\"><button data-filter=\"puzzle\">益智</button></div>\r\n<div id=\"gameGrid\">   \r\n  <!-- slot -->\t\r\n</div>\r\n");
  fs.mkdirSync(path.dirname(f.file("js/common.js")), { recursive: true });
  fs.writeFileSync(f.file("js/common.js"), "window.Arcade = { saveScore() {} };\n");
  fs.mkdirSync(path.dirname(f.file("tests/helpers/dom-fixture.mjs")), { recursive: true });
  fs.writeFileSync(f.file("tests/helpers/dom-fixture.mjs"), "export function parseHtmlDocument() {}\n");

  await f.run("新增 demo 游戏并复用 js/common.js");
  assert.equal(f.requests.length, 4);
  assert.equal(f.requests[0].payload.thinking, undefined, "non-DeepSeek compatible endpoints must not receive unknown thinking field");
  const planInput = requestInput(f.requests[0]);
  assert.ok(planInput.repo_digest?.homepage);
  assert.match(planInput.repo_digest.shared_score_api, /window\.Arcade\.saveScore/);
  assert.ok(planInput.repo_digest.test_helpers.some((h) => h.includes("dom-fixture.mjs")));
  assert.match(requestInput(f.requests[3]).syntax_feedback, /Contract missing export 'wrongSymbol'/);
  assert.match(f.read("index.html"), /games\/demo\.html/);
  assert.ok(f.read("index.html").includes("\r\n"), "CRLF line endings in existing file are preserved");
});

test("conditional idempotent automation tasks can finish cleanly as a verified no-op", async (t) => {
  const noopPlan = {
    summary: "所有计分游戏均已接入最高分，本次无需修改",
    noop: true,
    noop_reason: "检查现有游戏列表确认全部已绑定 data-best 与 saveScore",
    contract: "幂等检查：全部目标已满足时零改动退出",
    requirements: [{ id: "idem", quote: "若所有计分游戏均已接入则本次不修改文件", semantics: "No-op when complete", traces: ["all wired => 0 file edits"] }],
    bindings: [],
    steps: [],
  };
  const f = setup(t, [noopPlan, { verdict: "pass", findings: [] }], {
    env: { PROJECT_REQUIREMENTS_AUDIT: "true", SITE_AUTOMATION_ID: "22222222-2222-4222-8222-222222222222" },
  });
  const summary = await f.run("检查单局计分游戏最高分接入；若所有计分游戏均已接入则本次不修改文件。");
  assert.match(summary, /无需修改/);
  assert.equal(f.requests.length, 2);
});

test("generic framework: a brief backend request gets a backend floor, shares golden examples and rejects placeholder stubs once", async (t) => {
  const backendPlan = {
    ...plan([step("新增查询服务与测试", ["backend/recent.mjs", "backend/recent.test.mjs"])], "新增最近任务查询"),
    contract: "目标：返回最近任务；边界：0 条/超过 5 条。",
    decisions: [{ topic: "排序", choice: "按创建时间倒序", why: "用户关心最新任务" }],
    golden_examples: [{ input: "7 条任务", expected: "只返回最新 5 条" }],
  };
  const f = setup(t, [
    backendPlan,
    { summary: "占位实现", files: {
      "backend/recent.mjs": "export function recent(list) {\n  // TODO: implement\n  return [];\n}\n",
      "backend/recent.test.mjs": "import { recent } from './recent.mjs';\n",
    } },
    { summary: "完整实现", files: {
      "backend/recent.mjs": "export function recent(list) {\n  return [...list].sort((a, b) => b.at - a.at).slice(0, 5);\n}\n",
      "backend/recent.test.mjs": "import { recent } from './recent.mjs';\n",
    } },
  ]);
  t.mock.method(console, "warn", () => {});
  await f.run("给 Worker 后端加一个查询最近任务的接口");
  const planInput = requestInput(f.requests[0]);
  assert.equal(planInput.request_profile.deliverable, "backend");
  assert.doesNotMatch(planInput.request_profile.quality_floor.join("\n"), /saveScore|data-best/);
  assert.ok(planInput.request_profile.creative_space.length);
  const stepInput = requestInput(f.requests[1]);
  assert.deepEqual(stepInput.golden_examples, backendPlan.golden_examples);
  assert.deepEqual(stepInput.decisions, backendPlan.decisions);
  assert.equal(stepInput.deliverable, "backend");
  assert.match(requestInput(f.requests[2]).syntax_feedback, /placeholder stubs/);
  assert.doesNotMatch(f.read("backend/recent.mjs"), /TODO/);
});

test("malformed decisions or golden examples receive one bounded plan correction", async (t) => {
  const bad = { ...plan([step("实现", ["src/app.mjs"])]), golden_examples: [{ input: "only input" }] };
  const good = { ...plan([step("实现", ["src/app.mjs"])]), golden_examples: [{ input: "1+1", expected: "2" }] };
  const f = setup(t, [bad, good, { summary: "完成", files: { "src/app.mjs": "export const add = (a, b) => a + b;\n" } }]);
  t.mock.method(console, "warn", () => {});
  await f.run();
  assert.equal(f.requests.length, 3);
  assert.match(requestInput(f.requests[1]).plan_feedback, /golden_examples/);
});

test("audited tasks with decisions and golden_examples preserve requirementDigest in acceptanceContract and support doc repair targets", async (t) => {
  const { requirementDigest } = await import("./project-requirements.mjs");
  const { isProjectRepairTarget } = await import("./evolve-project.mjs");
  assert.equal(isProjectRepairTarget("docs/guide.md"), true);
  assert.equal(isProjectRepairTarget("package.json"), false);
  assert.equal(isProjectRepairTarget("commander-worker/wrangler.jsonc"), false);

  const promptText = "新增部署说明文档 docs/deploy.md 与辅助脚本 scripts/deploy-info.mjs。";
  const auditedPlan = {
    summary: "新增部署说明与脚本",
    contract: "六段契约：目标、路径、模型、边界、样例、步骤",
    requirements: [{ id: "r1", quote: "新增部署说明文档 docs/deploy.md 与辅助脚本 scripts/deploy-info.mjs", semantics: "Create docs and script", traces: ["deployInfo() => version 1"] }],
    bindings: [],
    decisions: [{ topic: "章节结构", choice: "四段式读者手册", why: "便于快速检索" }],
    golden_examples: [{ input: "deployInfo()", expected: "{\"version\":1}" }],
    steps: [step("写入文档与脚本", ["docs/deploy.md", "scripts/deploy-info.mjs"])],
  };
  let capturedContract = null;
  let repairedOnce = false;
  const f = setup(t, [
    auditedPlan,
    { verdict: "pass", findings: [] },
    { summary: "首轮文档与脚本", files: { "docs/deploy.md": "# 部署说明\n\n版本 0\n", "scripts/deploy-info.mjs": "export const version = 0;\n" } },
    {
      summary: "修复文档与脚本版本号",
      diagnosis: { kind: "implementation", evidence: "expected version 1", expected_behavior: "version 1", observed_behavior: "version 0" },
      steps: [step("更新版本为 1", ["docs/deploy.md", "scripts/deploy-info.mjs"])],
    },
    { summary: "已修复为版本 1", files: { "docs/deploy.md": "# 部署说明\n\n版本 1\n", "scripts/deploy-info.mjs": "export const version = 1;\n" } },
  ], { env: { PROJECT_REQUIREMENTS_AUDIT: "true" } });

  await evolveProject({
    projectDir: f.projectDir,
    prompt: promptText,
    modelId: "deepseek",
    taskId,
    env: { DEEPSEEK_API_KEY: "fixture-deepseek", PROJECT_REQUIREMENTS_AUDIT: "true" },
    testController: async ({ acceptanceContract, repair }) => {
      capturedContract = acceptanceContract;
      assert.equal(acceptanceContract.audit_digest, requirementDigest(acceptanceContract),
        "acceptanceContract must include decisions and golden_examples so isolated validation matches audit_digest");
      if (!repairedOnce) {
        repairedOnce = true;
        await repair({ passed: false, repairable: true, patch_sha: "a".repeat(64), diagnostics: "AssertionError: expected version 1 in docs/deploy.md" });
      }
    },
  });
  assert.ok(capturedContract);
  assert.deepEqual(capturedContract.decisions, auditedPlan.decisions);
  assert.deepEqual(capturedContract.golden_examples, auditedPlan.golden_examples);
  // Both repair planning and repair execution must receive golden_examples and decisions.
  assert.deepEqual(requestInput(f.requests[3]).golden_examples, auditedPlan.golden_examples);
  assert.deepEqual(requestInput(f.requests[4]).decisions, auditedPlan.decisions);
  assert.match(f.read("docs/deploy.md"), /版本 1/);
  assert.match(f.read("scripts/deploy-info.mjs"), /version = 1/);
});
