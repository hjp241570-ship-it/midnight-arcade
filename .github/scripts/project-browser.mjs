import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { projectTarget } from "./project-policy.mjs";
import { projectWebGraph } from "./project-contracts.mjs";

export async function acceptInBrowser({ cwd, changed, runtime, executablePath, artifactDir } = {}) {
  const graph = projectWebGraph(cwd, changed);
  if (!graph.pages.length) return { pages: [], checks: 0 };
  if (!runtime) throw new Error("Browser infrastructure failed: runtime is required for changed web pages.");
  const { chromium } = createRequire(path.join(runtime, "package.json"))("playwright");
  const files = new Set(graph.tracked), failures = [], observations = [];
  const server = http.createServer((req, res) => {
    try {
      const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname).slice(1) || "index.html";
      const name = [pathname, pathname + ".html", pathname + "/index.html"].find((n) => files.has(n));
      if (!name) { res.writeHead(404); res.end(); return; }
      const file = projectTarget(cwd, name).target;
      if (fs.statSync(file).size > 2 * 1024 * 1024) throw new Error("size");
      const type = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml" }[path.extname(name)] ?? "application/octet-stream";
      res.writeHead(200, { "Content-Type": type + "; charset=utf-8", "Cache-Control": "no-store" });
      res.end(fs.readFileSync(file));
    } catch { res.writeHead(403); res.end(); }
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const origin = "http://127.0.0.1:" + server.address().port;
  let browser;
  try {
    try { browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ["--disable-dev-shm-usage"] }); }
    catch { throw new Error("Browser infrastructure failed: Chromium could not start; no paid code repair."); }
    for (const name of graph.pages) for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      const context = await browser.newContext({ viewport, serviceWorkers: "block" });
      await context.routeWebSocket("**/*", (socket) => socket.close());
      // Candidate JS may run, but cannot reach provider APIs, cloud metadata or other hosts.
      await context.route("**/*", (route) => {
        const url = new URL(route.request().url());
        return url.origin === origin ? route.continue() : route.abort("blockedbyclient");
      });
      const page = await context.newPage();
      const issues = [];
      page.on("pageerror", (error) => issues.push(error.message));
      page.on("response", (response) => {
        if (response.url().startsWith(origin) && response.status() >= 400 && !response.url().endsWith("/favicon.ico")) issues.push("HTTP " + response.status() + " " + new URL(response.url()).pathname);
      });
      page.on("dialog", (dialog) => dialog.dismiss());
      try {
        await page.goto(origin + "/" + name, { waitUntil: "networkidle", timeout: 15000 });
        await page.waitForTimeout(100);
        const ids = await page.locator("[id]").evaluateAll((nodes) => nodes.map((n) => n.id));
        if (new Set(ids).size !== ids.length) issues.push("DOM duplicate element IDs");
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 4);
        if (overflow) issues.push("Layout overflows viewport " + viewport.width);
        // Exercise start/pause/resume/reset only, without clicking arbitrary links or destructive controls.
        const clicks = [];
        let paused = false;
        for (const [action, pattern] of [["start", /开始|start|play/i], ["pause", /暂停|pause/i], ["resume", /继续|resume|continue/i], ["restart", /重新开始|重开|restart|reset/i]]) {
          const buttons = page.getByRole("button", { name: pattern });
          let clicked = false;
          for (let index = 0; index < await buttons.count(); index++) {
            const button = buttons.nth(index);
            if (!await button.isVisible() || !await button.isEnabled()) continue;
            clicks.push((await button.innerText()).slice(0, 60));
            await button.click({ timeout: 2000 });
            clicked = true;
            await page.waitForTimeout(80);
            break;
          }
          if (action === "pause") paused = clicked;
          if (action === "resume" && paused && !clicked) issues.push("Paused game has no enabled resume control");
        }
        observations.push({ page: name, viewport: viewport.width, controls: clicks });
      } catch (error) { issues.push(error.message); }
      if (issues.length) {
        failures.push(name + " [" + viewport.width + "]: " + [...new Set(issues)].join("; ").slice(0, 4000));
        if (artifactDir) { fs.mkdirSync(artifactDir, { recursive: true }); await page.screenshot({ path: path.join(artifactDir, name.replace(/\W/g, "_") + "-" + viewport.width + ".png"), fullPage: false }).catch(() => {}); }
      }
      await context.close();
    }
  } finally { await browser?.close(); await new Promise((resolve) => server.close(resolve)); }
  if (artifactDir) { fs.mkdirSync(artifactDir, { recursive: true }); fs.writeFileSync(path.join(artifactDir, "browser.json"), JSON.stringify({ observations, failures })); }
  if (failures.length) throw new Error("Browser acceptance failed:\n" + failures.join("\n").slice(0, 10000));
  return { pages: graph.pages, checks: observations.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const changed = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    console.log(JSON.stringify(await acceptInBrowser({ cwd: process.cwd(), changed,
      runtime: process.env.PROJECT_BROWSER_RUNTIME, executablePath: process.env.PROJECT_BROWSER_EXECUTABLE,
      artifactDir: process.env.PROJECT_BROWSER_ARTIFACTS })));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
