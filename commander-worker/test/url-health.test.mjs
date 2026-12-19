import assert from "node:assert/strict";
import test from "node:test";
import { checkHealthUrls, formatHealthReport, normalizeHealthCheckUrls } from "../src/url-health.mjs";

test("URL health configuration accepts a small set of public HTTPS URLs and rejects unsafe inputs", () => {
  assert.deepEqual(normalizeHealthCheckUrls([
    "https://status.cloudflare.com/", "https://www.cloudflare.com/health",
  ]), ["https://status.cloudflare.com/", "https://www.cloudflare.com/health"]);
  for (const value of [
    ["http://example.org/"], ["https://user:pass@example.org/"], ["https://example.org/?token=x"],
    ["https://example.org/#fragment"], ["https://example.org:8443/"], ["https://localhost/"],
    ["https://service.internal/"], ["https://service.example/"], ["https://127.0.0.1/"],
    ["https://[::1]/"], ["https://example.org/", "https://example.org/"],
    Array.from({ length: 6 }, (_, index) => `https://host${index}.example.org/`),
  ]) assert.equal(normalizeHealthCheckUrls(value), null, JSON.stringify(value));
  assert.equal(normalizeHealthCheckUrls(["https://example.org/".repeat(40)]), null);
});

test("health checks use bounded HEAD requests, do not follow redirects, and format failures safely", async () => {
  const requests = [];
  let time = 100;
  const results = await checkHealthUrls([
    "https://status.cloudflare.com/", "https://www.cloudflare.com/health", "https://down.example.org/",
  ], {
    now: () => time,
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      time += 17;
      if (url.includes("down")) throw new Error("private upstream detail");
      return new Response(null, { status: url.includes("status") ? 302 : 204 });
    },
  });
  assert.equal(requests.length, 3);
  assert.ok(requests.every(({ init }) => init.method === "HEAD" && init.redirect === "manual" &&
    init.signal instanceof AbortSignal && init.body === undefined));
  assert.deepEqual(results.map(({ status, reachable }) => [status, reachable]), [[302, true], [204, true], [null, false]]);
  assert.ok(results.every(({ elapsedMs }) => Number.isSafeInteger(elapsedMs) && elapsedMs >= 0));
  const report = formatHealthReport("生产站点检查", results, Date.parse("2026-12-20T01:00:00Z"));
  assert.match(report, /生产站点检查/);
  assert.match(report, /重定向 HTTP 302/);
  assert.match(report, /连接失败/);
  assert.match(report, /未读取页面内容/);
  assert.doesNotMatch(report, /private upstream detail/);
});
