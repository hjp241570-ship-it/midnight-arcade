import { normalizeHealthCheckUrls } from "./url-health.mjs";

const tools = new Map([
  ["site_edit", Object.freeze({
    id: "site_edit",
    version: 1,
    label: "网站修改",
    executor: "github_workflow",
    normalizeConfig(value) {
      const prompt = typeof value?.prompt === "string" ? value.prompt.trim() : "";
      return prompt && prompt.length <= 1800 ? { prompt } : null;
    },
  })],
  ["url_health_check", Object.freeze({
    id: "url_health_check",
    version: 1,
    label: "网址巡检",
    executor: "worker",
    normalizeConfig(value) {
      const urls = normalizeHealthCheckUrls(value?.urls);
      return urls ? { urls } : null;
    },
  })],
]);

export function getAutomationTool(toolId) {
  return tools.get(toolId) ?? null;
}

export function normalizeAutomationConfig(toolId, value) {
  return getAutomationTool(toolId)?.normalizeConfig(value) ?? null;
}
