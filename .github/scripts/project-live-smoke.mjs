import fs from "node:fs";
import path from "node:path";
import { evolveProject } from "./evolve-project.mjs";
import { snapshotProject } from "./project-policy.mjs";
import { createCandidatePatch } from "./project-test-client.mjs";

const env = process.env;
const scenarios = {
  memory: "制作一个森林翻牌记忆小游戏：8张牌组成4对，开始、翻两张匹配、错误配对后复原、步数计分、暂停/继续、重开和全部配对胜利。",
  harvest: "制作一个果园回合制采摘小游戏：每回合选择采摘或休息，体力影响采摘收益，6回合后结算分数；有开始、暂停/继续、重开和终局反馈。",
};
const scenario = env.LIVE_SCENARIO;
if (!Object.hasOwn(scenarios, scenario)) throw new Error("Invalid live test scenario");
const candidate = path.join(env.RUNNER_TEMP, "live-candidate-" + scenario);
const output = path.join(env.RUNNER_TEMP, "live-output-" + scenario);
fs.mkdirSync(output, { recursive: true });
snapshotProject(env.GITHUB_WORKSPACE, candidate);
const slug = "reliability-" + scenario;
const prompt = scenarios[scenario] + "这是一次真实生成与验收任务。固定文件：games/" + slug + ".html、css/" + slug + ".css、js/" + slug + "-core.mjs、js/" + slug + ".mjs、tests/" + slug + ".test.mjs、docs/" + slug + ".md；并在index.html添加入口。" +
  "先确定跨文件状态/DOM/模块导出契约，分4至6步完成实际代码。核心规则是无DOM纯函数，Node测试必须覆盖正常玩法、非法输入、暂停恢复与重开。页面与控制器使用真实选择器、触控按钮和键盘，390px手机无横向溢出；普通按钮明确标识开始、暂停、继续和重新开始。保留现有游戏、测试和入口，不得改已有测试、依赖、工作流、密钥或部署配置。";
try {
  const summary = await evolveProject({ projectDir: candidate, prompt, modelId: env.LIVE_MODEL_ID, env,
    budgetLimits: { calls: 16, promptTokens: 2_000_000, completionTokens: 300_000 },
    checkpointPath: path.join(output, "checkpoint.json"), baseCommit: env.GITHUB_SHA, runId: env.GITHUB_RUN_ID });
  createCandidatePatch(env.GITHUB_WORKSPACE, candidate, path.join(output, "site.patch"));
  fs.writeFileSync(path.join(output, "task.json"), JSON.stringify({ scenario, model: env.LIVE_MODEL_ID, summary, base: env.GITHUB_SHA }));
} catch (error) { console.error("Real task stopped:", error.modelFailureCode ?? error.name); process.exitCode = 1; }
