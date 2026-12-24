import fs from "node:fs";
import path from "node:path";
import { parse as parseModuleAst } from "./vendor/acorn-8.15.0.mjs";
import { sourceContract } from "./project-contracts.mjs";
import { isProjectPath, projectTarget, validateProjectText, validateProjectSource, ProjectSyntaxError } from "./project-policy.mjs";
import { newPlaceholderMarkers } from "./project-profiles.mjs";
import { isProjectTestFile } from "./project-test-repair.mjs";

export const sourceFileLimit = 128 * 1024;

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function checkedPath(projectDir, value) {
  if (typeof value !== "string" || !isProjectPath(value)) throw new Error("Project path is not allowed.");
  const target = projectTarget(projectDir, value);
  if (target.rel !== value) throw new Error("Project path must be canonical.");
  return target;
}

export function sourceContracts(sources) {
  return Object.fromEntries(Object.entries(sources).filter(([, text]) => typeof text === "string")
    .map(([name, text]) => [name, sourceContract(name, text)]));
}

export function findNormalizedProjectSpan(original, before) {
  const splitLines = (text) => {
    const rows = [];
    let cursor = 0;
    while (cursor <= text.length) {
      const next = text.indexOf("\n", cursor);
      if (next < 0) {
        rows.push({ start: cursor, end: text.length, norm: text.slice(cursor).replace(/\r$/, "").replace(/[ \t]+$/, "") });
        break;
      }
      rows.push({ start: cursor, end: next + 1, norm: text.slice(cursor, next).replace(/\r$/, "").replace(/[ \t]+$/, "") });
      cursor = next + 1;
    }
    return rows;
  };
  const origRows = splitLines(original);
  const needleRows = splitLines(before);
  if (!needleRows.length || (needleRows.length === 1 && !needleRows[0].norm)) return null;
  const spans = [];
  for (let i = 0; i + needleRows.length <= origRows.length; i++) {
    let ok = true;
    for (let j = 0; j < needleRows.length; j++) {
      if (origRows[i + j].norm !== needleRows[j].norm) { ok = false; break; }
    }
    if (ok) {
      const lastRow = origRows[i + needleRows.length - 1];
      const endsWithNewline = before.endsWith("\n");
      const rawSlice = original.slice(lastRow.start, lastRow.end);
      const lineBodyEnd = lastRow.start + rawSlice.replace(/\r?\n$/, "").length;
      spans.push({ offset: origRows[i].start, end: endsWithNewline ? lastRow.end : lineBodyEnd });
    }
  }
  return spans.length === 1 ? spans[0] : null;
}

export function editedContent(original, edits) {
  if (!Array.isArray(edits) || !edits.length) throw new Error("Project edit fragments cannot be empty.");
  const usesCrlf = original.includes("\r\n");
  const matches = edits.map((edit) => {
    if (!object(edit) || typeof edit.before !== "string" || !edit.before || typeof edit.after !== "string") {
      throw new Error("Invalid project edit fragment.");
    }
    const offset = original.indexOf(edit.before);
    if (offset >= 0) {
      if (original.indexOf(edit.before, offset + 1) >= 0) throw new Error("Project edit fragment must match exactly once.");
      return { offset, end: offset + edit.before.length, after: edit.after };
    }
    const fallback = findNormalizedProjectSpan(original, edit.before);
    if (!fallback) throw new Error("Project edit fragment must match exactly once.");
    const adaptedAfter = usesCrlf && !edit.after.includes("\r\n") ? edit.after.replace(/\n/g, "\r\n") : edit.after;
    return { offset: fallback.offset, end: fallback.end, after: adaptedAfter };
  }).sort((a, b) => a.offset - b.offset);
  let next = "", end = 0;
  for (const match of matches) {
    if (match.offset < end) throw new Error("Project edit fragments must not overlap.");
    next += original.slice(end, match.offset) + match.after;
    end = match.end;
  }
  return next + original.slice(end);
}

export function loadSource(projectDir, name, working, originals) {
  if (working.has(name)) return working.get(name);
  const target = checkedPath(projectDir, name);
  if (!target.exists) {
    originals.set(name, null);
    return null;
  }
  if (fs.statSync(target.target).size > sourceFileLimit) throw new Error("Project source is too large for one step: " + name);
  const buffer = fs.readFileSync(target.target);
  validateProjectText(name, buffer);
  const text = buffer.toString("utf8");
  originals.set(name, text);
  working.set(name, text);
  return text;
}

export function verifyInFlightStageContracts(pending, projectDir, working, bindings = null) {
  const pendingMap = new Map(pending);
  const readCandidate = (rel) => {
    if (pendingMap.has(rel)) return pendingMap.get(rel);
    if (working.has(rel)) return working.get(rel);
    if (!isProjectPath(rel)) return null;
    try {
      const target = checkedPath(projectDir, rel);
      if (!target.exists || fs.statSync(target.target).size > sourceFileLimit) return null;
      return fs.readFileSync(target.target, "utf8");
    } catch {
      return null;
    }
  };
  for (const [name, next] of pending) {
    if (/\.(?:js|mjs)$/.test(name) && !isProjectTestFile(name)) {
      let tree;
      try { tree = parseModuleAst(next, { ecmaVersion: "latest", sourceType: "module" }); }
      catch { continue; }
      for (const node of tree.body) {
        if (!node.source || !/^(?:ImportDeclaration|ExportNamedDeclaration)$/.test(node.type)) continue;
        const rawSpec = node.source.value;
        if (typeof rawSpec !== "string" || (!rawSpec.startsWith("./") && !rawSpec.startsWith("../"))) continue;
        const cleanSpec = rawSpec.split(/[?#]/, 1)[0];
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(name), cleanSpec));
        if (!/\.(?:js|mjs)$/.test(resolved)) continue;
        const targetText = readCandidate(resolved);
        if (typeof targetText !== "string") continue;
        let targetAst;
        try { targetAst = parseModuleAst(targetText, { ecmaVersion: "latest", sourceType: "module" }); }
        catch { continue; }
        if (targetAst.body.some((item) => item.type === "ExportAllDeclaration" && !item.exported)) continue;
        const exported = new Set(sourceContract(resolved, targetText).exports ?? []);
        for (const spec of node.specifiers ?? []) {
          if (spec.type === "ImportNamespaceSpecifier") continue;
          const symbol = spec.type === "ImportDefaultSpecifier"
            ? "default" : (spec.imported?.name ?? spec.imported?.value ?? spec.local?.name);
          if (symbol && !exported.has(symbol)) {
            throw new ProjectSyntaxError(name, null, "Contract missing export '" + symbol + "' from " + resolved);
          }
        }
      }
    } else if (/\.html$/.test(name) && Array.isArray(bindings) && bindings.length) {
      const htmlContract = sourceContract(name, next);
      const htmlIds = new Set(htmlContract.ids ?? []);
      for (const b of bindings) {
        if (b?.page !== name || (b.when ?? "loaded") !== "loaded") continue;
        const idMatch = /^#([\w-]+)$/.exec(b.selector?.trim() ?? "");
        if (idMatch && !htmlIds.has(idMatch[1])) {
          throw new ProjectSyntaxError(name, null, "Missing declared loaded HTML ID selector " + b.selector);
        }
        const dataMatch = /^\[(data-[\w-]+)\]$/.exec(b.selector?.trim() ?? "");
        if (dataMatch && !Object.hasOwn(htmlContract.machine_values ?? {}, dataMatch[1])) {
          throw new ProjectSyntaxError(name, null, "Missing declared loaded HTML attribute selector " + b.selector);
        }
      }
    }
  }
}

export function applyStep(value, step, sources, projectDir, working, touched, validateChange = () => {}, bindings = null) {
  if (typeof value.summary !== "string" || !object(value.files)) throw new Error("Project step returned an invalid files object.");
  const allowed = new Set(step.files);
  const pending = [];
  for (const [name, change] of Object.entries(value.files)) {
    checkedPath(projectDir, name);
    if (!allowed.has(name) || !Object.hasOwn(sources, name)) throw new Error("Project step changed an unread or unplanned file: " + name);
    if (change === null) throw new Error("Project tasks cannot delete files.");
    const original = sources[name];
    const next = typeof change === "string" ? change
      : Array.isArray(change) && typeof original === "string" ? editedContent(original, change) : null;
    if (typeof next !== "string" || next.includes("\0") || Buffer.byteLength(next) > 512 * 1024) {
      throw new Error("Invalid or oversized project file change: " + name);
    }
    validateProjectText(name, Buffer.from(next, "utf8"));
    validateProjectSource(name, next);
    validateChange(name, next);
    if (!isProjectTestFile(name)) {
      const markers = newPlaceholderMarkers(name, typeof original === "string" ? original : "", next);
      if (markers.length) throw new Error("Project step left placeholder stubs in " + name + ": " + markers.join(", "));
    }
    pending.push([name, next]);
  }
  if (pending.length !== allowed.size) throw new Error("Project step omitted a planned target file.");
  verifyInFlightStageContracts(pending, projectDir, working, bindings);
  for (const [name, next] of pending) { working.set(name, next); touched.add(name); }
}
