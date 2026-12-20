import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { snapshotProject } from "./project-policy.mjs";

export function projectFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "project-functional-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baseline = path.join(root, "baseline"), candidate = path.join(root, "candidate");
  fs.mkdirSync(baseline);
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString("utf8");
  const write = (cwd, name, text) => {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, name), text);
  };
  git(baseline, "init", "-q"); git(baseline, "config", "core.autocrlf", "false");
  write(baseline, "src/sum.mjs", "export const sum = (a, b) => a + b;\n");
  write(baseline, "tests/sum.test.mjs", "import test from 'node:test'; import assert from 'node:assert/strict';\n" +
    "import { sum } from '../src/sum.mjs'; test('numeric sum', () => assert.equal(sum(2, 3), 5));\n");
  git(baseline, "add", "-A");
  git(baseline, "-c", "user.name=Functional Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "baseline");
  snapshotProject(baseline, candidate);
  let cloneCount = 0;
  const clone = () => {
    const target = path.join(root, "checked-" + (++cloneCount));
    git(root, "clone", "--quiet", "--no-hardlinks", "--config", "core.autocrlf=false", baseline, target);
    return target;
  };
  return { root, baseline, candidate, git, write, clone };
}
