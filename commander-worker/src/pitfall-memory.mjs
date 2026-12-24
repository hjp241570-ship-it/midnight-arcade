const retentionMs = 180 * 24 * 60 * 60 * 1000;

export const allowedDeliverables = new Set([
  "game", "tool_page", "backend", "docs", "data_script", "refactor_fix", "general",
]);

export const pitfallWarnings = Object.freeze({
  dom_binding_mismatch: "HTML 元素的 id / data-* 机器值必须与控制器完全一致，禁止用可见中文文案代替机器标识",
  missing_module_export: "跨模块 import 前必须核对真实导出符号，避免未导出具名或默认符号",
  mobile_viewport_overflow: "容器、Canvas 与控件须响应式约束宽度，防止 390px 手机窄屏横向溢出",
  zero_size_canvas: "可见 Canvas 初始化必须声明非零宽高属性与有效 CSS 渲染尺寸",
  pause_resume_deadlock: "暂停态必须保留可见且 enabled 的继续/切换恢复按钮",
  homepage_card_wiring: "首页卡片须使用合法 data-cat 分类并补齐非空标题与有效链接",
  visual_hierarchy_overlap: "深浅底色与文字对比度须清晰可读，HUD/弹窗不得遮挡核心交互区",
  state_trace_order_drift: "严格按先计算、再扣减、后截断的状态更新顺序对齐实现与黄金样例断言",
  edit_anchor_mismatch: "局部补丁锚点须唯一精确匹配当前原文",
  placeholder_stub: "严禁遗留 TODO/FIXME/待实现等半成品占位标记",
});

export function validPitfallEvent(item) {
  return item !== null && typeof item === "object" && !Array.isArray(item) &&
    allowedDeliverables.has(item.deliverable) &&
    typeof item.category === "string" && Object.hasOwn(pitfallWarnings, item.category) &&
    typeof item.repaired === "boolean";
}

export function validPitfallList(list) {
  return Array.isArray(list) && list.length <= 12 && list.every(validPitfallEvent);
}

export function inferDeliverableFromPrompt(prompt) {
  const text = String(prompt ?? "");
  if (/(?:commander-worker|wrangler|durable\s*object|webhook|cloudflare\s*worker|后端|接口|路由|数据库|sqlite)/iu.test(text)) {
    return "backend";
  }
  if (/(?:^|\s)(?:docs\/|README\.md)|(?:文档|说明手册|架构文档|教程|指南)/iu.test(text) &&
      !/(?:games\/|tools\/|\.js\b|\.mjs\b)/i.test(text)) {
    return "docs";
  }
  if (/(?:修复|报错|异常|故障|重构|bug|regression|deadlock)/iu.test(text) &&
      !/(?:新增一款|新增网页小游戏|做一个新)/u.test(text)) {
    return "refactor_fix";
  }
  if (/(?:数据脚本|批处理|转换脚本|解析脚本|etl|cli\s*工具|\.py\b)/iu.test(text)) {
    return "data_script";
  }
  if (/(?:tools\/|工具页|小工具|计算器|记账|看板|仪表盘|编辑器|可视化|dashboard)/iu.test(text)) {
    return "tool_page";
  }
  if (/(?:games\/|小游戏|游戏|关卡|画布|canvas|得分|最高分|saveScore)/iu.test(text)) {
    return "game";
  }
  return "general";
}

export class PitfallMemory {
  constructor(store) {
    this.store = store;
    this.sql = store.sql;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS pitfall_stats (" +
      "deliverable TEXT NOT NULL, category TEXT NOT NULL, " +
      "hits INTEGER NOT NULL DEFAULT 0, repaired_hits INTEGER NOT NULL DEFAULT 0, " +
      "updated_at INTEGER NOT NULL, PRIMARY KEY (deliverable, category))",
    );
  }

  record(events, now = Date.now()) {
    if (!validPitfallList(events) || !events.length) return 0;
    const seen = new Map();
    for (const item of events) {
      const key = item.deliverable + ":" + item.category;
      seen.set(key, {
        deliverable: item.deliverable,
        category: item.category,
        repaired: Boolean(seen.get(key)?.repaired || item.repaired),
      });
    }
    for (const item of seen.values()) {
      this.sql.exec(
        "INSERT INTO pitfall_stats (deliverable, category, hits, repaired_hits, updated_at) VALUES (?, ?, 1, ?, ?) " +
        "ON CONFLICT(deliverable, category) DO UPDATE SET " +
        "hits = pitfall_stats.hits + 1, " +
        "repaired_hits = pitfall_stats.repaired_hits + excluded.repaired_hits, " +
        "updated_at = excluded.updated_at",
        item.deliverable, item.category, item.repaired ? 1 : 0, now,
      );
    }
    this.sql.exec("DELETE FROM pitfall_stats WHERE updated_at < ?", now - retentionMs);
    return seen.size;
  }

  hintsForPrompt(prompt, limit = 3) {
    const safeLimit = Math.max(1, Math.min(4, Number(limit) || 3));
    const deliverable = inferDeliverableFromPrompt(prompt);
    const rows = this.sql.exec(
      "SELECT category FROM pitfall_stats WHERE deliverable IN (?, 'general') AND hits > 0 " +
      "ORDER BY CASE WHEN deliverable = ? THEN 0 ELSE 1 END, hits DESC, updated_at DESC LIMIT ?",
      deliverable, deliverable, safeLimit * 2,
    ).toArray();
    const out = [];
    for (const row of rows) {
      if (Object.hasOwn(pitfallWarnings, row.category) && !out.includes(row.category)) {
        out.push(row.category);
        if (out.length >= safeLimit) break;
      }
    }
    return out;
  }

  hotspots(limit = 4) {
    const safeLimit = Math.max(1, Math.min(6, Number(limit) || 4));
    return this.sql.exec(
      "SELECT deliverable, category, hits, repaired_hits FROM pitfall_stats " +
      "WHERE hits > 0 ORDER BY hits DESC, updated_at DESC LIMIT ?",
      safeLimit,
    ).toArray()
      .filter((row) => allowedDeliverables.has(row.deliverable) && Object.hasOwn(pitfallWarnings, row.category))
      .map((row) => ({
        deliverable: row.deliverable,
        category: row.category,
        hits: row.hits,
        repairedHits: row.repaired_hits,
        warning: pitfallWarnings[row.category],
      }));
  }
}
