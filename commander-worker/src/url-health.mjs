const maxUrls = 5;
const maxUrlLength = 300;
const requestTimeoutMs = 8_000;

export function normalizeHealthCheckUrls(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > maxUrls) return null;
  const urls = [];
  for (const candidate of value) {
    if (typeof candidate !== "string" || candidate.length > maxUrlLength) return null;
    let url;
    try {
      url = new URL(candidate);
    } catch {
      return null;
    }
    const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
        !hostname.includes(".") || hostname === "localhost" ||
        /\.(?:localhost|local|internal|test|invalid|example)$/.test(hostname) ||
        /^[\d.]+$/.test(hostname) || hostname.startsWith("[") || url.port) return null;
    url.hostname = hostname;
    urls.push(url.href);
  }
  return [...new Set(urls)].length === urls.length ? urls : null;
}

export async function checkHealthUrls(urls, {
  fetchImpl = fetch,
  now = () => Date.now(),
} = {}) {
  return Promise.all(urls.map(async (url) => {
    const startedAt = now();
    try {
      // HEAD avoids downloading page content. Redirects are deliberately not followed.
      const response = await fetchImpl(url, {
        method: "HEAD",
        redirect: "manual",
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      return {
        url,
        status: response.status,
        reachable: response.status >= 200 && response.status < 400,
        elapsedMs: Math.max(0, now() - startedAt),
      };
    } catch {
      return { url, status: null, reachable: false, elapsedMs: Math.max(0, now() - startedAt) };
    }
  }));
}

export function formatHealthReport(summary, urls, checkedAt) {
  const rows = urls.map((result, index) => {
    const status = result.status === null ? "连接失败"
      : result.status >= 300 && result.status < 400 ? "重定向 HTTP " + result.status
        : "HTTP " + result.status;
    return (index + 1) + ". " + (result.reachable ? "正常" : "异常") + " · " +
      status + " · " + result.elapsedMs + " ms\n" + result.url;
  });
  return ["🔎 定时网址巡检：" + summary,
    "检查时间：" + new Date(checkedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) +
      "（北京时间）",
    ...rows,
    "本次仅检查 HTTPS 状态码，未读取页面内容，也未跟随重定向。"].join("\n");
}
