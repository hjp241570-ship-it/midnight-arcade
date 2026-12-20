import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evolveProject } from "./evolve-project.mjs";
import { checkProjectSyntax, snapshotProject, stageProject } from "./project-policy.mjs";
import { runProjectTests } from "./run-project-tests.mjs";

test("a project request produces a checked patch with working new backend code and preserved assets", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "project-pipeline-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baseline = path.join(root, "baseline");
  const candidate = path.join(root, "candidate");
  const checked = path.join(root, "checked");
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
  const write = (cwd, name, content) => {
    const target = path.join(cwd, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  fs.mkdirSync(baseline);
  git(baseline, "init", "-q");
  git(baseline, "config", "core.autocrlf", "false");
  write(baseline, "src/app.mjs", "export const version = 1;\n");
  write(baseline, ".github/workflows/trusted.yml", "name: trusted\n");
  write(baseline, "AGENTS.md", "Trusted editing instructions.\n");
  write(baseline, ".env.production", "API_KEY=fixture-private-value\n");
  const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
  write(baseline, "assets/logo.png", image);
  git(baseline, "add", "-A");
  git(baseline, "-c", "user.name=Pipeline Test", "-c", "user.email=pipeline@example.invalid",
    "commit", "-qm", "fixture baseline");
  git(root, "clone", "--quiet", "--no-hardlinks", "--config", "core.autocrlf=false", baseline, checked);
  snapshotProject(baseline, candidate);

  const sources = {
    "api/service.mjs": "export function status() { return { ready: true }; }\n",
    "api/routes.mjs": "import { status } from './service.mjs';\nexport const health = () => JSON.stringify(status());\n",
    "api/service.test.mjs": [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { health } from './routes.mjs';",
      "import { version } from '../src/app.mjs';",
      "test('the new backend integrates with the updated application', () => {",
      "  assert.deepEqual(JSON.parse(health()), { ready: true });",
      "  assert.equal(version, 2);",
      "});\n",
    ].join("\n"),
    "api/config.json": '{"healthPath":"/health"}\n',
    "docs/feature.md": Array.from({ length: 260 }, (_, index) => "Feature reference " + (index + 1)).join("\n") + "\n",
    "src/app.mjs": "export const version = 2;\n",
  };
  const groups = [
    ["api/service.mjs", "api/routes.mjs"],
    ["api/service.test.mjs", "api/config.json"],
    ["docs/feature.md", "src/app.mjs"],
  ];
  const replies = [{ summary: "新增后端功能", steps: groups.map((files, index) => ({
    summary: "阶段 " + (index + 1), instruction: "实现后端及集成。", files,
    read_files: index === 1 ? groups[0] : [],
  })) }, ...groups.map((files) => ({ summary: "完成后端阶段",
    files: Object.fromEntries(files.map((name) => [name, sources[name]])),
  }))];
  replies.splice(2, 0, new TypeError("fixture-stage-disconnect"));
  let modelCalls = 0;
  t.mock.method(console, "log", () => {});
  t.mock.method(globalThis, "fetch", async () => {
    modelCalls++;
    assert.ok(replies.length, "Unexpected model call");
    const next = replies.shift();
    if (next instanceof Error) throw next;
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(next) } }],
      usage: { prompt_tokens: 100, completion_tokens: 200 } });
  });
  const options = { projectDir: candidate, prompt: "新增完整后端与测试", modelId: "deepseek",
    checkpointPath: path.join(root, "checkpoint.json"), baseCommit: "fixture-base", runId: "fixture-run",
    env: { DEEPSEEK_API_KEY: "fixture-model-credential" } };
  await assert.rejects(evolveProject(options), /fixture-stage-disconnect/);
  assert.equal(fs.existsSync(path.join(candidate, "api/service.mjs")), false, "prepared stages remain unpublished");
  await evolveProject({ ...options, runAttempt: 2 });
  assert.equal(modelCalls, 5, "resume reuses the plan and first completed stage");
  assert.equal(replies.length, 0);
  assert.equal(fs.readFileSync(path.join(baseline, "src/app.mjs"), "utf8"), "export const version = 1;\n");
  assert.equal(fs.existsSync(path.join(baseline, "api/service.mjs")), false);

  assert.deepEqual(stageProject(baseline, candidate).sort(), Object.keys(sources).sort());
  checkProjectSyntax(baseline);
  const patch = git(baseline, "diff", "--cached", "--binary", "--no-renames");
  execFileSync("git", ["apply", "--index", "--whitespace=nowarn", "-"], { cwd: checked, input: patch, stdio: "pipe" });
  checkProjectSyntax(checked);
  const result = runProjectTests(checked);
  assert.deepEqual(result.testFiles, ["api/service.test.mjs"]);
  assert.match(result.output, /# pass 1/);
  assert.equal(git(checked, "diff", "--cached", "--name-only").toString().trim().split(/\r?\n/).length, 6);
  assert.deepEqual(fs.readFileSync(path.join(checked, "assets/logo.png")), image);
  for (const name of [".github/workflows/trusted.yml", "AGENTS.md", ".env.production"]) {
    assert.deepEqual(fs.readFileSync(path.join(checked, name)), fs.readFileSync(path.join(baseline, name)));
    assert.equal(fs.existsSync(path.join(candidate, name)), false);
  }
});
