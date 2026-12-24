import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parse } from "./vendor/acorn-8.15.0.mjs";
import { isProjectPath, projectTarget } from "./project-policy.mjs";

const ast = (text) => parse(text, { ecmaVersion: "latest", sourceType: "module" });
function bindings(node, names) {
  if (!node) return;
  if (node.type === "Identifier") names.add(node.name);
  else if (node.type === "ObjectPattern") for (const item of node.properties) bindings(item.value ?? item.argument, names);
  else if (node.type === "ArrayPattern") for (const item of node.elements) bindings(item, names);
  else if (node.type === "AssignmentPattern") bindings(node.left, names);
  else if (node.type === "RestElement") bindings(node.argument, names);
}
export function sourceContract(name, text) {
  if (/\.html$/.test(name)) return {
    ids: [...text.matchAll(/\bid\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]),
    machine_values: Object.fromEntries([...new Set([...text.matchAll(/\b(data-[\w-]+|value|name)\s*=\s*["']([^"']*)["']/gi)].map((m) => m[1]))]
      .map((attribute) => [attribute, [...new Set([...text.matchAll(/\b(data-[\w-]+|value|name)\s*=\s*["']([^"']*)["']/gi)].filter((m) => m[1] === attribute).map((m) => m[2]))]]))
  };
  if (!/\.(?:mjs|js)$/.test(name)) return {};
  const exports = new Set();
  for (const node of ast(text).body) {
    if (node.type === "ExportDefaultDeclaration") exports.add("default");
    if (node.type !== "ExportNamedDeclaration") continue;
    for (const spec of node.specifiers) exports.add(spec.exported.name ?? spec.exported.value);
    if (node.declaration?.type === "VariableDeclaration") for (const item of node.declaration.declarations) bindings(item.id, exports);
    else if (node.declaration?.id) exports.add(node.declaration.id.name);
  }
  return { exports: [...exports] };
}

function localPath(from, value) {
  if (!value || /^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(value)) return null;
  let clean;
  try { clean = decodeURIComponent(value.split(/[?#]/)[0]); } catch { throw new Error("Contract invalid URL in " + from); }
  const rel = path.posix.normalize(clean.startsWith("/") ? clean.slice(1) : path.posix.join(path.posix.dirname(from), clean));
  if (!isProjectPath(rel)) throw new Error("Contract invalid local dependency in " + from);
  return rel;
}

// Only tracked, approved files are visible to this checker and the browser server.
export function projectWebGraph(cwd, changed) {
  const tracked = new Set(execFileSync("git", ["ls-files", "-z"], { cwd, encoding: "utf8" }).split("\0").filter(isProjectPath));
  const cache = new Map(), dependencies = new Map();
  const read = (name) => {
    if (!tracked.has(name)) throw new Error("Contract missing local file: " + name);
    if (!cache.has(name)) cache.set(name, fs.readFileSync(projectTarget(cwd, name).target, "utf8"));
    return cache.get(name);
  };
  function resolve(from, value) {
    const name = localPath(from, value);
    if (!name) return null;
    // Directory links and extensionless Cloudflare HTML routes are allowed.
    const found = [name, name + ".html", name + "/index.html"].find((n) => tracked.has(n));
    if (!found) throw new Error("Contract missing local file: " + from + " -> " + name);
    return found;
  }
  const exportCache = new Map();
  function moduleExports(name) {
    if (exportCache.has(name)) return exportCache.get(name);
    const names = new Set(), seen = new Set(), queue = [name];
    while (queue.length) {
      const current = queue.pop();
      if (seen.has(current)) continue;
      seen.add(current);
      for (const value of sourceContract(current, read(current)).exports ?? []) if (current === name || value !== "default") names.add(value);
      for (const node of ast(read(current)).body) {
        if (node.type !== "ExportAllDeclaration") continue;
        if (node.exported) names.add(node.exported.name);
        else { const target = resolve(current, node.source.value); if (target) queue.push(target); }
      }
    }
    exportCache.set(name, names);
    return names;
  }
  function visit(name, seen = new Set()) {
    if (seen.has(name)) return;
    seen.add(name);
    const text = read(name), refs = new Set();
    if (/\.html$/.test(name)) {
      for (const m of text.matchAll(/<(?:script|link|a|img|audio|video|source)\b[^>]*?\b(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
        const target = resolve(name, m[1]);
        if (target) refs.add(target);
      }
    } else if (/\.(?:js|mjs)$/.test(name)) {
      for (const node of ast(text).body) {
        if (!node.source || !/^(?:ImportDeclaration|ExportNamedDeclaration|ExportAllDeclaration)$/.test(node.type)) continue;
        if (!node.source.value.startsWith(".") && !node.source.value.startsWith("/")) continue;
        const target = resolve(name, node.source.value);
        refs.add(target);
        if (/\.(?:mjs|js)$/.test(target)) for (const spec of node.specifiers ?? []) {
          const imported = spec.type === "ImportDefaultSpecifier" ? "default" : spec.imported?.name ?? spec.imported?.value ?? spec.local?.name;
          if (spec.type !== "ImportNamespaceSpecifier" && imported && !moduleExports(target).has(imported)) {
            throw new Error("Contract missing export: " + name + " imports " + imported + " from " + target);
          }
        }
      }
    }
    dependencies.set(name, refs);
    for (const ref of refs) if (/\.(?:js|mjs)$/.test(ref)) visit(ref, seen);
  }
  const html = [...tracked].filter((n) => /\.html$/.test(n));
  // Inspect all page dependency graphs to include pages affected by shared JS edits.
  for (const name of html) visit(name);
  for (const name of changed) if (/\.(?:js|mjs)$/.test(name) && !/(?:^|\/)tests?\//.test(name)) visit(name);
  const touched = new Set(changed);
  function affected(name, seen = new Set()) {
    if (touched.has(name)) return true;
    if (seen.has(name)) return false;
    seen.add(name);
    return [...dependencies.get(name) ?? []].some((n) => !/\.html$/.test(n) && affected(n, seen));
  }
  const pages = html.filter((name) => affected(name));
  if (pages.length > 24) throw new Error("Browser acceptance page budget exceeded; split this task.");
  return { pages, tracked: [...tracked] };
}
