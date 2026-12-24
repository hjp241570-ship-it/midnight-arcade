// Closed-loop failure/repair telemetry using strictly allowlisted enum IDs.
// Raw source code and user prompts never enter cross-task pitfall statistics.

export const pitfallCatalog = Object.freeze({
  dom_binding_mismatch: "历史高频坑预警【DOM 机器值失配】：HTML 元素的 id / data-* 属性值必须与控制器及 bindings 声明完全一致，严禁用中文可见按钮文案代替机器状态值。",
  missing_module_export: "历史高频坑预警【跨模块导出缺失】：导入本地 ./ 或 ../ 模块前必须逐字核对 source_contracts.exports 真实导出名，禁止猜测未导出的默认或具名符号。",
  mobile_viewport_overflow: "历史高频坑预警【390px 窄屏横向溢出】：固定宽度容器、Canvas、表格与按钮组必须设置 max-width:100% 或响应式换行，确保 390px 手机视口 scrollWidth 不超出。",
  zero_size_canvas: "历史高频坑预警【可见 Canvas 零尺寸】：可见 <canvas> 必须声明正整数 width/height 属性及非零 CSS 渲染尺寸，初始化时不得为 0×0。",
  pause_resume_deadlock: "历史高频坑预警【暂停后无可用恢复控件】：点击暂停后必须保留或切换出处于 enabled 且可见状态的“继续”或“开始/暂停”切换按钮。",
  homepage_card_wiring: "历史高频坑预警【首页卡片分类或链接失配】：首页 #gameGrid 新增卡片的 data-cat 必须属于 #filters 已有 data-filter 分类，且包含非空 <h3> 与有效 <a href>。",
  visual_hierarchy_overlap: "历史高频坑预警【视觉撞色或元素遮挡】：确保深浅背景与正文对比度清晰可读，HUD 状态栏与弹窗不得遮挡核心交互区，禁止无样式毛坯排版。",
  state_trace_order_drift: "历史高频坑预警【状态更新顺序偏差】：严格按 golden_examples 与需求规定的“先计算、再扣减、最后截断”顺序编写逻辑与测试预言，禁止合并或颠倒步骤。",
  edit_anchor_mismatch: "历史高频坑预警【局部补丁锚点失配】：edits 的 before 必须从当前最新源码逐字复制且唯一匹配；不确定唯一时直接返回完整文件源码。",
  placeholder_stub: "历史高频坑预警【残留占位标记】：严禁在注释或正文中留下 // TODO、FIXME、待实现、待补充、此处省略等半成品占位符。",
});

export const allowedDeliverables = new Set([
  "game", "tool_page", "backend", "docs", "data_script", "refactor_fix", "general",
]);

export function isAllowedPitfallCategory(category) {
  return typeof category === "string" && Object.hasOwn(pitfallCatalog, category);
}

export function classifyDiagnosticPitfalls(diagnostics = "") {
  const text = String(diagnostics ?? "");
  const found = new Set();
  if (/DOM binding mismatch|Missing declared loaded HTML/i.test(text)) found.add("dom_binding_mismatch");
  if (/Contract missing export/i.test(text)) found.add("missing_module_export");
  if (/overflows viewport 390/i.test(text)) found.add("mobile_viewport_overflow");
  if (/Visible canvas has zero width or height/i.test(text)) found.add("zero_size_canvas");
  if (/no enabled resume control/i.test(text)) found.add("pause_resume_deadlock");
  if (/Invalid card data-cat|Homepage card missing/i.test(text)) found.add("homepage_card_wiring");
  if (/\[visual_critique\]/i.test(text)) found.add("visual_hierarchy_overlap");
  if (/Project edit fragment/i.test(text)) found.add("edit_anchor_mismatch");
  if (/placeholder stubs/i.test(text)) found.add("placeholder_stub");
  if (/AssertionError|ERR_ASSERTION/i.test(text)) found.add("state_trace_order_drift");
  return [...found];
}

export function recordPitfallEvent(recorder, deliverable, diagnosticsOrCategory, repaired = false) {
  if (!Array.isArray(recorder)) return;
  const safeDeliverable = allowedDeliverables.has(deliverable) ? deliverable : "general";
  const categories = isAllowedPitfallCategory(diagnosticsOrCategory)
    ? [diagnosticsOrCategory]
    : classifyDiagnosticPitfalls(diagnosticsOrCategory);
  for (const category of categories) {
    const existing = recorder.find((item) => item.deliverable === safeDeliverable && item.category === category);
    if (existing) {
      existing.repaired = Boolean(existing.repaired || repaired);
    } else if (recorder.length < 12) {
      recorder.push({ deliverable: safeDeliverable, category, repaired: Boolean(repaired) });
    }
  }
}

export function parsePitfallHints(rawHints) {
  if (!rawHints) return [];
  let list = [];
  if (Array.isArray(rawHints)) list = rawHints;
  else if (typeof rawHints === "string" && rawHints.trim()) {
    try {
      const parsed = JSON.parse(rawHints);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = rawHints.split(",").map((s) => s.trim());
    }
  }
  const unique = [...new Set(list.filter(isAllowedPitfallCategory))].slice(0, 4);
  return unique.map((id) => pitfallCatalog[id]);
}
