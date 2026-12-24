// Domain-agnostic delivery framework: a fixed skeleton (contract sections, golden
// examples, recorded decisions, anti-stub checks) plus per-deliverable quality
// floors. Floors are minimums, never a ceiling and never a reason to override
// an explicit user requirement; creative_space marks where the model decides.

export const universalFloor = Object.freeze([
  "contract 覆盖六段：目标与价值、范围与文件、核心模型（数据/状态/接口/不变量）、行为与边界（正常/错误/空/上限及更新先后顺序）、黄金样例、实施步骤",
  "golden_examples 给出 2 至 4 组“输入/操作 → 期望输出/状态”，严格按用户规则逐步推算，实现与测试共用同一组样例",
  "新增能力必须同时具备真实实现、自动化测试与用户可达入口；禁止 TODO/FIXME/待实现/占位文本或空壳函数",
  "保留未涉及的既有功能与接口，改动范围与用户目标相称",
]);

const profiles = Object.freeze({
  game: {
    label: "交互游戏",
    floor: [
      "纯规则零 DOM 核心（js/<slug>-core.mjs）与界面控制器（js/<slug>.js）分离，具备节奏递进、风险权衡或关卡反馈",
      "开始、暂停/继续、重开与终局状态完整；暂停和终局禁止操作",
      "方向键/空格在运行态 preventDefault 防滚屏，INPUT/TEXTAREA/SELECT/可编辑区域聚焦时不拦截",
      "requestAnimationFrame 帧时间 dt 限幅（<=50ms），visibilitychange 隐藏时自动暂停；390px 手机触控大按钮且无横向溢出",
      "单局计分接入 window.Arcade?.saveScore 与首页卡片 data-best，首页分类与搜索入口可达",
    ],
    creative: ["题材与世界观表现", "机制组合与难度曲线", "视觉、动效与音效风格", "差异化玩法亮点"],
  },
  tool_page: {
    label: "工具/应用页面",
    floor: [
      "纯逻辑模块（js/<slug>-core.mjs 等）与界面分离，可被 Node 单测直接调用",
      "覆盖空状态、处理中、错误、成功四种界面反馈；非法输入有就地友好提示且不崩溃",
      "表单控件有关联 label，键盘可完成全部操作且焦点可见；390px 手机无横向溢出",
      "适合时用 localStorage 记住上次输入或偏好，读取失败时安全降级",
      "提供首页或导航入口",
    ],
    creative: ["交互形式与信息布局", "结果可视化方式", "提升效率的便捷功能", "视觉风格"],
  },
  backend: {
    label: "后端/Worker 服务",
    floor: [
      "所有外部输入做类型、长度与范围校验，失败返回明确状态码与不泄露内部细节的错误信息",
      "不放宽既有鉴权、签名与权限检查；不写入或记录密钥、令牌等敏感数据",
      "重复请求与并发重入安全（幂等或显式拒绝），外部调用有超时与大小上限",
      "测试覆盖成功路径、非法输入、权限拒绝与边界上限；保持既有接口与已保存数据兼容",
    ],
    creative: ["内部模块划分与命名", "数据结构与查询方式", "错误提示措辞"],
  },
  docs: {
    label: "文档/内容",
    floor: [
      "面向读者组织结构：目的与适用场景 → 快速开始 → 详细说明 → 常见问题/排错",
      "示例、命令与文件路径必须与仓库实际源码一致且可直接运行，不臆造不存在的功能",
      "禁止“待补充”“此处省略”等空段落；术语前后一致",
    ],
    creative: ["章节组织方式", "示例选材", "图表或对照表的使用"],
  },
  data_script: {
    label: "数据处理/脚本",
    floor: [
      "核心处理写成可单测的纯函数，CLI 或入口只负责参数解析与读写",
      "输入格式校验与清晰报错；输出确定性（排序、格式固定）；默认不覆盖源数据",
      "黄金样例测试覆盖正常数据、空输入与异常/脏数据",
    ],
    creative: ["处理流程拆分", "输出呈现格式", "可选参数设计"],
  },
  refactor_fix: {
    label: "修复/重构/优化",
    floor: [
      "先用新建测试复现问题或锁定现有行为，再做修改，修改后该测试通过",
      "定位并修复根因，最小必要改动，不用吞掉异常或放宽校验来掩盖问题",
      "保持对外行为、接口与数据兼容；在 contract 中写明根因与修复思路",
    ],
    creative: ["修复实现方式", "必要的内部结构整理"],
  },
  general: {
    label: "通用项目任务",
    floor: [],
    creative: ["实现方式", "结构组织", "呈现风格"],
  },
});

const keywordRules = [
  ["game", /(?:游戏|小游戏|关卡|玩法|闯关|对战|得分|计分|最高分|\bgames?\b)/giu],
  ["backend", /(?:接口|\bAPI\b|Worker|后端|服务端|webhook|回调|数据库|\bD1\b|Durable|鉴权|签名|路由|endpoint|Telegram|机器人)/giu],
  ["docs", /(?:文档|说明书|README|指南|教程|手册|文章|\bdocs?\b|使用说明|更新日志)/giu],
  ["data_script", /(?:脚本|数据清洗|统计|报表|导出|导入|解析|CSV|批量处理|转换数据|爬取)/giu],
  ["tool_page", /(?:工具|计算器|转换器|生成器|编辑器|面板|看板|仪表盘|查询页|表单|待办|记账|日历|页面|网页应用|小应用|\bapp\b)/giu],
];
const fixPattern = /(?:修复|修bug|bug|报错|异常|崩溃|重构|性能优化|优化性能|卡顿|兼容性|清理代码|回归)/iu;
const createPattern = /(?:新增|新建|创建|做一个|做个|开发一个|写一个|搭建|生成一个|加一个|增加一个)/u;

export function detectDeliverable(prompt, explicitPaths = []) {
  const text = String(prompt ?? "");
  const scores = Object.fromEntries(Object.keys(profiles).map((id) => [id, 0]));
  for (const name of explicitPaths) {
    if (name.startsWith("games/")) scores.game += 3;
    else if (name.startsWith("commander-worker/")) scores.backend += 3;
    else if (name.startsWith("docs/") || name.endsWith(".md")) scores.docs += 3;
  }
  for (const [id, pattern] of keywordRules) scores[id] += (text.match(pattern) ?? []).length;
  const isFix = fixPattern.test(text) && !createPattern.test(text);
  if (isFix) scores.refactor_fix += 4;
  const ranked = Object.entries(scores).filter(([id, score]) => id !== "general" && score > 0)
    .sort((a, b) => b[1] - a[1]);
  const primary = ranked[0]?.[0] ?? "general";
  const secondary = ranked.slice(1, 3).filter(([, score]) => score >= 2).map(([id]) => id);
  return { primary, secondary };
}

export function deliverableProfile(prompt, explicitPaths = []) {
  const { primary, secondary } = detectDeliverable(prompt, explicitPaths);
  const ids = [primary, ...secondary];
  return {
    deliverable: primary,
    deliverable_label: profiles[primary].label,
    also_involves: secondary,
    quality_floor: [...universalFloor, ...ids.flatMap((id) => profiles[id].floor)],
    creative_space: [...new Set(ids.flatMap((id) => profiles[id].creative))],
  };
}

export function profileIds() {
  return Object.keys(profiles);
}

const codePlaceholderPatterns = [
  ["TODO/FIXME", /(?:(?:\/\/|\/\*+|<!--|#|--)\s*(?:TODO|FIXME|TBD)\b|\bError\s*\(\s*["'`]\s*(?:TODO|FIXME|TBD)\b)/g],
  ["not implemented", /not\s+(?:yet\s+)?implemented/gi],
  ["待实现/待补充", /(?:此处省略|省略其余|其余代码同上|以下省略|(?:\/\/|\/\*+|<!--|#|--)\s*(?:待实现|待补充|待完善)|>\s*(?:待实现|待补充|敬请期待|功能开发中)\s*<|^\s*(?:[-*>]\s*)?(?:待实现|待补充|待完善)[。！.…\s]*$)/gmu],
  ["coming soon", /(?:(?:\/\/|\/\*+|<!--|#|--)\s*coming\s+soon\b|>\s*coming\s+soon[!.\s]*<|^\s*coming\s+soon[!.\s]*$)/gmi],
  ["lorem ipsum", /lorem\s+ipsum/gi],
];

const docPlaceholderPatterns = [
  ["TODO/FIXME", /(?:<!--\s*(?:TODO|FIXME|TBD)\b|^\s*(?:[-*>]|\d+\.)?\s*(?:TODO|FIXME|TBD)\s*(?:[:：].*)?$)/gm],
  ["not implemented", /not\s+(?:yet\s+)?implemented/gi],
  ["待实现/待补充", /(?:此处省略|省略其余|其余代码同上|以下省略|<!--\s*(?:待实现|待补充|待完善)|^\s*(?:[-*>]|\d+\.)?\s*(?:待实现|待补充|待完善|敬请期待|功能开发中)[。！.…\s]*$)/gmu],
  ["coming soon", /(?:<!--\s*coming\s+soon\b|^\s*(?:[-*>]|\d+\.)?\s*coming\s+soon[!.\s]*$)/gmi],
  ["lorem ipsum", /lorem\s+ipsum/gi],
];

// Reports only markers newly introduced by this change, so pre-existing notes in
// a file never block an unrelated edit, and domain strings like status="TODO" in
// a Todo/Kanban tool or inline doc examples never trigger false positives.
export function newPlaceholderMarkers(name, before, after) {
  if (!/\.(?:html|css|js|mjs|cjs|md|py|sql)$/i.test(name ?? "")) return [];
  const patterns = /\.md$/i.test(name) ? docPlaceholderPatterns : codePlaceholderPatterns;
  const count = (text, pattern) => (String(text ?? "").match(pattern) ?? []).length;
  return patterns.filter(([, pattern]) => count(after, pattern) > count(before, pattern)).map(([label]) => label);
}

const textField = (value, max) => typeof value === "string" && value.trim().length > 0 && value.length <= max;

export function validateFrameworkFields(plan, ErrorType = Error) {
  if (plan?.decisions !== undefined) {
    if (!Array.isArray(plan.decisions) || plan.decisions.length > 8 || plan.decisions.some((d) =>
      !d || !textField(d.topic, 120) || !textField(d.choice, 600) || !textField(d.why, 600))) {
      throw new ErrorType("decisions must be an array of at most 8 {topic,choice,why} design choices.");
    }
  }
  if (plan?.golden_examples !== undefined) {
    if (!Array.isArray(plan.golden_examples) || plan.golden_examples.length > 8 || plan.golden_examples.some((g) =>
      !g || !textField(g.input, 800) || !textField(g.expected, 800))) {
      throw new ErrorType("golden_examples must be an array of at most 8 {input,expected} examples.");
    }
  }
  return plan;
}
