import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const projectScope = "project_add_modify_v1";
const excludedDirectories = new Set([
  ".git", ".github", "node_modules", ".wrangler", ".next", ".nuxt", ".cache", ".venv", "venv", "__pycache__",
  ".ssh", ".aws", ".azure", ".config", ".codex", ".gemini", "dist", "build", "coverage", "target",
]);
const privateName = /^(?:\.env.*|\.dev\.vars.*|\.npmrc|\.pypirc|\.netrc|\.dockerconfigjson|\.terraformrc|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519|ecdsa)|auth\.json|secret\.dpapi|kubeconfig|terraform\.tfstate(?:\..*)?)$/i;
const privateExtension = /\.(?:pem|key|p12|pfx|keystore|jks|dpapi|sqlite|sqlite3|db|log|pyc|exe|dll|bin|zip|7z|tfstate|png|jpe?g|gif|webp|avif|ico|mp3|wav|ogg|mp4|webm|woff2?|ttf|otf|pdf|wasm|class|jar|so|dylib|psd)$/i;
const maxTextBytes = 1024 * 1024;
const sensitiveValue = /(?:^|[^A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9_-]{24,}|AIza[A-Za-z0-9_-]{30,}|AKIA[0-9A-Z]{16}|(?:xox[baprs]-|hf_)[A-Za-z0-9-]{20,}|api\.telegram\.org\/bot\d{6,}:[A-Za-z0-9_-]{25,})(?:$|[^A-Za-z0-9])/;
const credentialAssignment = /(?:^|[\s,{;])["']?[A-Za-z0-9_-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|secret|auth[_-]?token|webhook[_-]?secret)[A-Za-z0-9_-]*["']?\s*[:=]\s*(?:["']([^\x00-\x20\x7f-\uffff"',;}{]{20,})["']|([A-Za-z0-9_./+=-]{20,})(?=$|[\s,;#}]))/gim;
const placeholderCredential = /^(?:your[-_ ]|replace[-_ ]|example[-_ ]|sample[-_ ]|dummy[-_ ]|fixture[-_ ]|test[-_ ]|mock[-_ ]|changeme|change[-_ ]me|process\.env\.|env\.|os\.environ|secrets?\.|document\.|window\.|globalThis\.|localStorage\.|sessionStorage\.|navigator\.|location\.|crypto\.|<[^>]+>|\$\{[^}]+\})|^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$|^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+$/;

export function isProjectPath(rel) {
  if (typeof rel !== "string" || !rel || rel.length > 500 || /[\\\x00-\x1f\x7f:<>"|?*]/.test(rel)) return false;
  const parts = rel.split("/");
  const windowsDevices = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
  return !parts.some((part) => !part || Buffer.byteLength(part, "utf8") > 255 || part === "." || part === ".." || /[. ]$/.test(part) ||
    excludedDirectories.has(part.toLowerCase()) || part.toLowerCase() === "agents.md" ||
    privateName.test(part) || windowsDevices.test(part)) && !privateExtension.test(rel);
}

export function projectTarget(root, rel) {
  if (!isProjectPath(rel)) throw new Error("Project path is private, generated, or invalid: " + String(rel).slice(0, 160));
  const base = path.resolve(root);
  let target = base;
  let stat;
  const parts = rel.split("/");
  for (const [index, part] of parts.entries()) {
    target = path.join(target, part);
    stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || !(index < parts.length - 1 ? stat.isDirectory() : stat.isFile()))) {
      throw new Error("Project paths must be regular files without links: " + rel);
    }
  }
  return { rel, target, exists: Boolean(stat) };
}

export function projectFiles(root, { rejectForbidden = false } = {}) {
  const files = [];
  function walk(directory, prefix = "") {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const rel = prefix + entry.name;
      if (!isProjectPath(rel)) {
        if (rejectForbidden) throw new Error("Project candidate contains a forbidden path: " + rel);
        continue;
      }
      if (entry.isSymbolicLink()) throw new Error("Project contains a link: " + rel);
      if (entry.isDirectory()) walk(path.join(directory, entry.name), rel + "/");
      else if (entry.isFile()) files.push(rel);
      else throw new Error("Project contains a non-regular file: " + rel);
    }
  }
  walk(root);
  return files.sort();
}

export function validateProjectText(rel, bytes) {
  if (bytes.length > maxTextBytes || bytes.includes(0)) throw new Error("Project source must be bounded text: " + rel);
  let content;
  try { content = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error("Project source must be UTF-8: " + rel); }
  const assignments = [...content.matchAll(credentialAssignment)];
  if (/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/.test(content) || sensitiveValue.test(content) ||
      assignments.some((assignment) => !placeholderCredential.test(assignment[1] ?? assignment[2]))) {
    throw new Error("Possible credential material in project file: " + rel);
  }
  return content;
}

function command(binary, args, options = {}) {
  const result = spawnSync(binary, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, ...options });
  if (result.error || result.status !== 0) throw new Error("Trusted project check failed: " + binary + " " + args[0]);
  return result.stdout;
}

export function snapshotProject(source, target) {
  fs.mkdirSync(target, { recursive: true });
  const tracked = command("git", ["ls-files", "-z"], { cwd: source }).split("\0").filter(Boolean);
  for (const rel of tracked) {
    if (!isProjectPath(rel)) continue;
    const original = projectTarget(source, rel);
    const bytes = fs.readFileSync(original.target);
    // Binary assets stay in Git; they are neither sent to the model nor editable through this text executor.
    if (bytes.includes(0) || bytes.length > maxTextBytes) continue;
    try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { continue; }
    validateProjectText(rel, bytes);
    const destination = projectTarget(target, rel).target;
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, bytes);
  }
}

export function validateProjectCandidate(baseline, candidate) {
  const files = projectFiles(candidate, { rejectForbidden: true });
  const baselineFiles = projectFiles(baseline);
  const known = new Set(files);
  for (const rel of baselineFiles) {
    const bytes = fs.readFileSync(projectTarget(baseline, rel).target);
    let textFile = bytes.length <= maxTextBytes && !bytes.includes(0);
    if (textFile) {
      try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { textFile = false; }
    }
    if (!textFile) {
      if (known.has(rel) && !fs.readFileSync(projectTarget(candidate, rel).target).equals(bytes)) {
        throw new Error("Project tasks cannot replace binary or oversized files: " + rel);
      }
      continue;
    }
    if (!known.has(rel)) throw new Error("Project file deletion is not authorized: " + rel);
  }
  for (const rel of files) validateProjectText(rel, fs.readFileSync(projectTarget(candidate, rel).target));
  return files;
}

export function checkProjectIndex(cwd = process.cwd()) {
  const changed = command("git", ["diff", "--cached", "--no-renames", "--name-status", "-z"], { cwd }).split("\0");
  const names = [];
  for (let index = 0; changed[index]; index += 2) {
    const status = changed[index], rel = changed[index + 1];
    if (!["A", "M"].includes(status) || !isProjectPath(rel)) throw new Error("Unapproved project operation: " + status + " " + rel);
    const mode = command("git", ["--literal-pathspecs", "ls-files", "--stage", "--", rel], { cwd }).split(" ")[0];
    if (!["100644", "100755"].includes(mode)) throw new Error("Unapproved project file mode: " + rel);
    const output = spawnSync("git", ["show", ":" + rel], { cwd, maxBuffer: 2 * maxTextBytes });
    if (output.status !== 0) throw new Error("Cannot inspect staged project file: " + rel);
    validateProjectText(rel, output.stdout);
    names.push(rel);
  }
  if (names.includes("commander-worker/wrangler.jsonc")) {
    const baseline = spawnSync("git", ["show", "HEAD:commander-worker/wrangler.jsonc"], { cwd, maxBuffer: maxTextBytes });
    if (baseline.status !== 0) throw new Error("Cannot inspect the baseline Wrangler configuration.");
    const candidate = spawnSync("git", ["show", ":commander-worker/wrangler.jsonc"], { cwd, maxBuffer: maxTextBytes });
    if (candidate.status !== 0) throw new Error("Cannot inspect the staged Wrangler configuration.");
    validateWranglerTransition(baseline.stdout.toString("utf8"), candidate.stdout.toString("utf8"));
  }
  return names;
}

export function parseJsonc(source) {
  let stripped = "", inString = false, escaped = false;
  for (let index = 0; index < source.length; index++) {
    const char = source[index], next = source[index + 1];
    if (inString) {
      stripped += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      stripped += char;
    } else if (char === "/" && next === "/") {
      while (index < source.length && source[index] !== "\n") index++;
      stripped += "\n";
    } else if (char === "/" && next === "*") {
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) index++;
      if (index >= source.length) throw new Error("Unterminated Wrangler JSONC comment.");
      index++;
    } else stripped += char;
  }
  let normalized = "", string = false, slash = false;
  for (let index = 0; index < stripped.length; index++) {
    const char = stripped[index];
    if (string) {
      normalized += char;
      if (slash) slash = false;
      else if (char === "\\") slash = true;
      else if (char === '"') string = false;
      continue;
    }
    if (char === '"') { string = true; normalized += char; continue; }
    if (char === ",") {
      let lookahead = index + 1;
      while (/\s/.test(stripped[lookahead] ?? "")) lookahead++;
      if (["}", "]"].includes(stripped[lookahead])) continue;
    }
    normalized += char;
  }
  return JSON.parse(normalized);
}

export function validateWranglerTransition(baselineText, candidateText) {
  let baseline, candidate;
  try {
    baseline = parseJsonc(baselineText);
    candidate = parseJsonc(candidateText);
  } catch {
    throw new Error("Invalid Wrangler JSONC configuration.");
  }
  if (baseline.name !== "commander-worker" || baseline.main !== "src/runtime.mjs" ||
      candidate.name !== baseline.name || candidate.main !== baseline.main) {
    throw new Error("Wrangler worker identity and entry point are protected.");
  }
  if (candidate.build || candidate.unsafe) throw new Error("Custom Wrangler build commands and unsafe bindings are not allowed.");
  const previousBindings = baseline.durable_objects?.bindings ?? [];
  const currentBindings = candidate.durable_objects?.bindings ?? [];
  const stable = (value) => JSON.stringify(value, (key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right))) : item);
  if (previousBindings.some((old) => !currentBindings.some((next) => stable(next) === stable(old)))) {
    throw new Error("Existing Durable Object bindings cannot be removed or changed.");
  }
  const previousMigrations = baseline.migrations ?? [];
  const currentMigrations = candidate.migrations ?? [];
  if (currentMigrations.length < previousMigrations.length ||
      previousMigrations.some((old, index) => stable(currentMigrations[index]) !== stable(old))) {
    throw new Error("Existing Durable Object migrations cannot be removed or changed.");
  }
  return candidate;
}

export function validateWranglerRefs(cwd = process.cwd(), baseRef = "HEAD^", targetRef = "HEAD") {
  if (![baseRef, targetRef].every((ref) => /^(?!-)[A-Za-z0-9][A-Za-z0-9._/-]*(?:[~^]\d*)*$/.test(ref))) throw new Error("Invalid Wrangler revision.");
  const read = (ref) => {
    const result = spawnSync("git", ["show", ref + ":commander-worker/wrangler.jsonc"], { cwd, maxBuffer: maxTextBytes });
    if (result.status !== 0) throw new Error("Cannot read Wrangler configuration revision.");
    return result.stdout.toString("utf8");
  };
  return validateWranglerTransition(read(baseRef), read(targetRef));
}

export function stageProject(baseline, candidate) {
  const files = validateProjectCandidate(baseline, candidate);
  // The candidate has a different work tree. Do not reuse cached source stats:
  // equal-size edits can share timestamps and otherwise be mistaken for unchanged.
  command("git", ["read-tree", "--empty"], { cwd: baseline });
  command("git", ["read-tree", "HEAD"], { cwd: baseline });
  const gitDirectory = command("git", ["rev-parse", "--absolute-git-dir"], { cwd: baseline }).trim();
  if (files.length) {
    const gitOptions = ["--literal-pathspecs", "--git-dir=" + gitDirectory, "--work-tree=" + path.resolve(candidate)];
    const entries = command("git", ["ls-files", "--stage", "-z"], { cwd: baseline }).split("\0").filter(Boolean);
    const modes = new Map(entries.map((entry) => [entry.slice(entry.indexOf("\t") + 1), entry.slice(0, 6)]));
    // Stage blobs explicitly: stat caches and fsmonitor belong to the original
    // work tree and cannot determine whether an isolated candidate has changed.
    const hashes = command("git", [...gitOptions, "hash-object", "-w", "--stdin-paths"], {
      cwd: candidate, input: files.join("\n") + "\n",
    }).trim().split(/\r?\n/);
    if (hashes.length !== files.length || hashes.some((hash) => !/^[a-f0-9]{40,64}$/.test(hash))) throw new Error("Cannot hash candidate project files.");
    const index = files.map((rel, i) => (modes.get(rel) ?? "100644") + " " + hashes[i] + "\t" + rel + "\0").join("");
    command("git", ["update-index", "-z", "--index-info"], { cwd: baseline, input: index });
  }
  return checkProjectIndex(baseline);
}

export class ProjectSyntaxError extends Error {
  constructor(rel, line, category) {
    super("Generated source syntax invalid: " + rel + (line ? ":" + line : "") + " (" + category + ")");
    this.name = "ProjectSyntaxError";
    this.file = rel; this.line = line; this.category = category;
  }
}

export function validateProjectSource(rel, content) {
  if (/\.json$/.test(rel)) {
    try { JSON.parse(content); } catch { throw new ProjectSyntaxError(rel, null, "Invalid JSON"); }
    return;
  }
  if (/\.jsonc$/.test(rel)) {
    try { parseJsonc(content); } catch { throw new ProjectSyntaxError(rel, null, "Invalid JSONC"); }
    return;
  }
  let binary, args;
  if (/\.(?:js|mjs|cjs)$/.test(rel)) {
    binary = process.execPath;
    args = ["--check", "--input-type=" + (rel.endsWith(".cjs") ? "commonjs" : "module")];
  } else if (/\.py$/.test(rel)) {
    binary = process.platform === "win32" ? "python" : "python3";
    args = ["-I", "-X", "utf8", "-c", "import ast,sys; ast.parse(sys.stdin.read())"];
  } else return;
  const result = spawnSync(binary, args, { input: content, encoding: "utf8", maxBuffer: 64 * 1024, timeout: 15_000 });
  if (!result.error && result.status === 0) return;
  const stderr = result.stderr ?? "";
  const line = Number(/(?:\[stdin\]:|line )(\d+)/.exec(stderr)?.[1]) || null;
  const category = ["Invalid regular expression flags", "Invalid regular expression", "Unexpected token",
    "Unexpected identifier", "Unexpected end of input", "Invalid or unexpected token", "unterminated string literal",
    "invalid syntax", "IndentationError"].find((label) => stderr.includes(label)) ?? "Syntax check failed";
  throw new ProjectSyntaxError(rel, line, category);
}

export function checkProjectSyntax(cwd = process.cwd()) {
  for (const rel of checkProjectIndex(cwd)) validateProjectSource(rel, command("git", ["show", ":" + rel], { cwd }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, source, target] = process.argv.slice(2);
  try {
    if (action === "snapshot") snapshotProject(source, target);
    else if (action === "stage") stageProject(source, target);
    else if (action === "check-index") checkProjectIndex();
    else if (action === "check-syntax") checkProjectSyntax();
    else if (action === "check-wrangler") validateWranglerRefs(process.cwd(), source ?? "HEAD^", target ?? "HEAD");
    else throw new Error("Unknown project policy operation");
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
