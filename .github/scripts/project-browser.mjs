import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { projectTarget } from "./project-policy.mjs";
import { projectWebGraph } from "./project-contracts.mjs";
import { validateBindings } from "./project-requirements.mjs";

export async function acceptInBrowser({ cwd, changed, bindings = [], runtime, executablePath, artifactDir } = {}) {
  validateBindings(bindings);
  const graph = projectWebGraph(cwd, [...changed, ...bindings.map((b) => b.page)]);
  if (!graph.pages.length) return { pages: [], checks: 0 };
  if (!runtime) throw new Error("Browser infrastructure failed: runtime is required for changed web pages.");
  const { chromium } = createRequire(path.join(runtime, "package.json"))("playwright");
  const files = new Set(graph.tracked), failures = [], observations = [], screenshots = [];
  const server = http.createServer((req, res) => {
    try {
      const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname).slice(1) || "index.html";
      const name = [pathname, pathname + ".html", pathname + "/index.html"].find((n) => files.has(n));
      if (!name) { res.writeHead(404); res.end(); return; }
      const file = projectTarget(cwd, name).target;
      if (fs.statSync(file).size > 2 * 1024 * 1024) throw new Error("size");
      const type = {
        ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
        ".json": "application/json", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml",
        ".txt": "text/plain", ".csv": "text/csv", ".md": "text/markdown", ".xml": "application/xml",
      }[path.extname(name)] ?? "application/octet-stream";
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
        const checkBindings = async (when) => {
          for (const b of bindings.filter((b) => b.page === name && (b.when ?? "loaded") === when)) {
            const values = await page.locator(b.selector).evaluateAll((nodes, attribute) => nodes.map((n) => n.getAttribute(attribute)), b.attribute);
            if (!values.length || values.some((v) => !b.values.includes(v))) issues.push("DOM binding mismatch: " + b.selector + " @" + b.attribute + " actual=" + JSON.stringify(values) + " allowed=" + JSON.stringify(b.values));
          }
        };
        await page.goto(origin + "/" + name, { waitUntil: "networkidle", timeout: 15000 });
        await page.waitForTimeout(100);
        await checkBindings("loaded");
        const ids = await page.locator("[id]").evaluateAll((nodes) => nodes.map((n) => n.id));
        if (new Set(ids).size !== ids.length) issues.push("DOM duplicate element IDs");
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 4);
        if (overflow) issues.push("Layout overflows viewport " + viewport.width);
        const zeroCanvas = await page.locator("canvas").evaluateAll((nodes) => nodes.some((canvas) => {
          const style = getComputedStyle(canvas);
          if (canvas.hidden || style.display === "none" || style.visibility === "hidden") return false;
          const rect = canvas.getBoundingClientRect();
          return canvas.width < 1 || canvas.height < 1 || rect.width < 1 || rect.height < 1;
        }));
        if (zeroCanvas) issues.push("Visible canvas has zero width or height");
        if (name === "index.html") {
          const homeIssue = await page.evaluate(() => {
            const grid = document.getElementById("gameGrid");
            if (!grid) return null;
            const validCats = new Set([...document.querySelectorAll("#filters [data-filter]")].map((n) => n.getAttribute("data-filter")).filter(Boolean));
            for (const card of grid.querySelectorAll("article.card")) {
              const cat = card.getAttribute("data-cat");
              if (validCats.size && cat && !validCats.has(cat)) return "Invalid card data-cat: " + cat;
              if (!card.querySelector("h3")?.textContent?.trim() || !card.querySelector("a[href]")) return "Homepage card missing title or link";
            }
            return null;
          });
          if (homeIssue) issues.push(homeIssue);
        }
        // Exercise start/pause/resume/reset only, without clicking arbitrary links or destructive controls.
        const startPattern = /^(?!.*(?:重新开始|重开|\brestart\b|\breplay\b)).*(?:开始|\b(?:start|play)\b)/i;
        const pausePattern = /暂停|\bpause\b/i;
        const resumePattern = /继续|\b(?:resume|continue)\b/i;
        const restartPattern = /重新开始|重开|\b(?:restart|reset)\b/i;
        const clicks = [];
        let paused = false, pauseControl = null;
        for (const [action, pattern] of [["start", startPattern], ["pause", pausePattern], ["resume", resumePattern], ["restart", restartPattern]]) {
          const buttons = page.getByRole("button", { name: pattern });
          let clicked = false;
          for (let index = 0; index < await buttons.count(); index++) {
            const button = buttons.nth(index);
            if (!await button.isVisible() || !await button.isEnabled()) continue;
            clicks.push((await button.innerText()).slice(0, 60));
            await button.click({ timeout: 2000 });
            clicked = true;
            if (action === "pause") pauseControl = button;
            await page.waitForTimeout(80);
            break;
          }
          if (action === "resume" && paused && !clicked && pauseControl &&
              await pauseControl.isVisible() && await pauseControl.isEnabled()) {
            const toggledLabel = (await pauseControl.innerText()).trim();
            if (startPattern.test(toggledLabel)) {
              clicks.push(toggledLabel.slice(0, 60));
              await pauseControl.click({ timeout: 2000 });
              clicked = true;
              await page.waitForTimeout(80);
            }
          }
          if (action === "pause") paused = clicked;
          if (action === "start") await checkBindings("started");
          if (action === "resume" && paused && !clicked) issues.push("Paused game has no enabled resume control");
        }
        observations.push({ page: name, viewport: viewport.width, controls: clicks });
      } catch (error) { issues.push(error.message); }
      if (issues.length) {
        failures.push(name + " [" + viewport.width + "]: " + [...new Set(issues)].join("; ").slice(0, 4000));
        if (artifactDir) { fs.mkdirSync(artifactDir, { recursive: true }); await page.screenshot({ path: path.join(artifactDir, name.replace(/\W/g, "_") + "-" + viewport.width + ".png"), fullPage: false }).catch(() => {}); }
      } else if (artifactDir && screenshots.length < 6) {
        const shotFile = name.replace(/\W/g, "_") + "-" + viewport.width + ".png";
        fs.mkdirSync(artifactDir, { recursive: true });
        await page.screenshot({ path: path.join(artifactDir, shotFile), fullPage: false })
          .then(() => { screenshots.push({ page: name, viewport: viewport.width, file: shotFile }); })
          .catch(() => {});
      }
      await context.close();
    }
  } finally { await browser?.close(); await new Promise((resolve) => server.close(resolve)); }
  if (artifactDir) { fs.mkdirSync(artifactDir, { recursive: true }); fs.writeFileSync(path.join(artifactDir, "browser.json"), JSON.stringify({ observations, failures, screenshots })); }
  if (failures.length) throw new Error("Browser acceptance failed:\n" + failures.join("\n").slice(0, 10000));
  return { pages: graph.pages, checks: observations.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const input = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    console.log(JSON.stringify(await acceptInBrowser({ cwd: process.cwd(), changed: Array.isArray(input) ? input : input.changed, bindings: Array.isArray(input) ? [] : input.bindings,
      runtime: process.env.PROJECT_BROWSER_RUNTIME, executablePath: process.env.PROJECT_BROWSER_EXECUTABLE,
      artifactDir: process.env.PROJECT_BROWSER_ARTIFACTS })));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
