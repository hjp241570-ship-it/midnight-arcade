import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const excludedDirectories = new Set([
  ".git", "node_modules", ".wrangler", ".next", ".nuxt", ".cache", ".venv", "venv", "__pycache__",
  "dist", "build", "coverage", "target",
]);

function command(binary, args, cwd, label) {
  const env = { ...process.env };
  // A test runner invoked from another test must start a fresh child runner.
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(binary, args, {
    cwd, env, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 10 * 60_000,
  });
  const output = (result.stdout ?? "") + (result.stderr ?? "");
  if (result.error || result.status !== 0) {
    throw new Error(label + " failed" + (result.status === null ? "" : " (exit " + result.status + ")") +
      "." + (result.error ? " " + result.error.message : "") + (output ? "\n" + output : ""));
  }
  return output;
}

function regularFile(cwd, rel) {
  if (typeof rel !== "string" || !rel || rel.includes("\\") || path.posix.isAbsolute(rel) ||
      rel.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("Invalid tracked project path.");
  }
  let target = cwd;
  for (const [index, part] of rel.split("/").entries()) {
    target = path.join(target, part);
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || (index < rel.split("/").length - 1 ? !stat.isDirectory() : !stat.isFile())) {
      throw new Error("Project test inputs must be regular files without links: " + rel);
    }
  }
  return target;
}

function npmCli() {
  const candidates = [path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")];
  for (const entry of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(entry, "node_modules", "npm", "bin", "npm-cli.js"));
    if (process.platform !== "win32") candidates.push(path.join(entry, "npm"));
  }
  for (const candidate of candidates) {
    try {
      const resolved = fs.realpathSync(candidate);
      if (fs.statSync(resolved).isFile() && (resolved.endsWith(".js") || path.basename(resolved) === "npm")) return resolved;
    } catch { /* Try the next trusted Node/npm installation on PATH. */ }
  }
  throw new Error("Cannot locate npm-cli.js; install Node.js with npm before running project tests.");
}

export function isProjectNodeTest(rel) {
  if (!/\.(?:js|mjs|cjs)$/i.test(rel)) return false;
  const parts = rel.split("/");
  return parts.slice(0, -1).some((part) => /^(?:tests?|__tests__)$/i.test(part)) ||
    /^(?:test(?:[-_.].+)?|.+\.(?:test|spec))\.(?:js|mjs|cjs)$/i.test(parts.at(-1));
}

export function runProjectTests(cwd = process.cwd()) {
  cwd = path.resolve(cwd);
  const tracked = [...new Set(command("git", ["ls-files", "--cached", "-z"], cwd, "Tracked project file discovery")
    .split("\0").filter(Boolean))]
    .filter((rel) => !rel.split("/").some((part) => excludedDirectories.has(part.toLowerCase()))).sort();
  const known = new Set(tracked);
  const packages = [];
  for (const rel of tracked.filter((name) => path.posix.basename(name) === "package.json")) {
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(regularFile(cwd, rel), "utf8")); }
    catch (error) { throw new Error("Cannot read project dependency manifest " + rel + ": " + error.message); }
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("Invalid project dependency manifest: " + rel);
    let needsInstall = false;
    for (const key of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      if (manifest[key] === undefined) continue;
      if (!manifest[key] || typeof manifest[key] !== "object" || Array.isArray(manifest[key])) {
        throw new Error("Invalid " + key + " in project dependency manifest: " + rel);
      }
      needsInstall ||= Object.keys(manifest[key]).length > 0;
    }
    if (!needsInstall) continue;
    const directory = path.posix.dirname(rel);
    const lock = directory === "." ? "package-lock.json" : directory + "/package-lock.json";
    if (!known.has(lock)) throw new Error("Project dependencies in " + rel + " require a tracked " + lock + " for npm ci.");
    regularFile(cwd, lock);
    packages.push({ manifest: rel, directory: path.dirname(path.join(cwd, rel)) });
  }
  // Check every lockfile before installing, so a missing lock cannot be hidden by
  // an earlier package install. Lifecycle scripts are never part of this step.
  let output = "";
  const installedPackages = [];
  if (packages.length) {
    const cli = npmCli();
    for (const pkg of packages) {
      output += command(process.execPath, [cli, "ci", "--ignore-scripts", "--no-audit", "--no-fund"],
        pkg.directory, "Project dependency installation for " + pkg.manifest);
      installedPackages.push(pkg.manifest);
    }
  }
  const testFiles = tracked.filter(isProjectNodeTest);
  for (const rel of testFiles) regularFile(cwd, rel);
  if (testFiles.length) {
    output += command(process.execPath, ["--test", "--", ...testFiles.map((rel) => path.join(cwd, rel))],
      cwd, "Tracked Node project tests");
  } else output += "No tracked Node project tests were found.\n";
  return { testFiles, installedPackages, output };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length > 3) throw new Error("Usage: node run-project-tests.mjs [project-directory]");
    process.stdout.write(runProjectTests(process.argv[2]).output);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
