import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { projectFixture } from "./project-test-fixture.mjs";
import {
  buildSandboxDockerArgs,
  candidateRequiresNetworkInstall,
  defaultSandboxImage,
  localSandboxTestController,
} from "./project-sandbox.mjs";

test("sandbox container arguments enforce network=none, capability drop, and zero host secret inheritance", () => {
  const originalSecret = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = "sk-live-super-secret-must-never-leak";
  try {
    const args = buildSandboxDockerArgs({
      workspaceDir: "/tmp/ws",
      browserRuntimeDir: "/tmp/br",
      ioDir: "/tmp/io",
      metadata: { source_run_id: "555", source_attempt: "1", round: 0, base_commit: "a".repeat(40) },
      uid: 1001,
      gid: 1001,
    });
    const joined = args.join(" ");
    assert.ok(args.includes("--rm"));
    assert.ok(joined.includes("--network none"));
    assert.ok(joined.includes("--cap-drop=ALL"));
    assert.ok(joined.includes("--security-opt=no-new-privileges"));
    assert.ok(joined.includes("--user 1001:1001"));
    assert.ok(joined.includes(":/browser-runtime:ro"));
    assert.ok(joined.includes(defaultSandboxImage));
    assert.doesNotMatch(joined, /DEEPSEEK_API_KEY|JARVIS_API_KEY|ARCABOX_API_KEY|TASK_RESULT_SECRET|sk-live-super-secret/);
  } finally {
    if (originalSecret === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = originalSecret;
  }
});

test("localSandboxTestController drives fast secretless repair rounds on preview or main branches and falls back when npm install is needed", async (t) => {
  const f = projectFixture(t);
  f.write(f.candidate, "src/sum.mjs", "export const sum = (a, b) => a - b;\n");
  const sha = f.git(f.baseline, "rev-parse", "HEAD").trim();
  const previewBranch = "preview/11111111-1111-4111-8111-111111111111";
  const runtimeDir = path.join(f.root, "browser-runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, "package.json"), "{\"name\":\"runtime\"}\n");

  const env = {
    GITHUB_REPOSITORY: "owner/repo",
    GITHUB_RUN_ID: "777",
    GITHUB_RUN_ATTEMPT: "1",
    PROJECT_BASE_COMMIT: sha,
    PROJECT_BASE_BRANCH: previewBranch,
    RUNNER_TEMP: f.root,
    GITHUB_WORKSPACE: f.baseline,
    PROJECT_BROWSER_RUNTIME: runtimeDir,
    PROJECT_TEST_TOKEN: "fixture-token",
  };

  const dockerCalls = [];
  const execImpl = (binary, args, options = {}) => {
    if (binary === "git") {
      // Delegate real git clone / checkout / remote remove so we verify actual git workspace isolation!
      return f.spawnGit ? f.spawnGit(args, options) : (() => {
        try { f.git(options.cwd ?? f.baseline, ...args); return { status: 0 }; }
        catch (error) { return { status: 1, error }; }
      })();
    }
    if (binary === "docker") {
      dockerCalls.push({ args, env: options.env });
      assert.equal(options.env.DEEPSEEK_API_KEY, undefined);
      const ioMount = args.find((a) => a.endsWith(":/sandbox-io:rw"));
      const hostIoDir = ioMount.slice(0, -":/sandbox-io:rw".length);
      const wsMount = args.find((a) => a.endsWith(":/workspace:rw"));
      const hostWsDir = wsMount.slice(0, -":/workspace:rw".length);
      // Confirm git origin remote was stripped inside the sandboxed workspace clone.
      assert.throws(() => f.git(hostWsDir, "remote", "get-url", "origin"));

      const patchBytes = fs.readFileSync(path.join(hostIoDir, "project-patch/site.patch"));
      const roundEnv = args.find((a) => a.startsWith("VALIDATION_ROUND=")).split("=")[1];
      const round = Number(roundEnv);
      const passed = round === 1;
      const { patchDigest } = f;
      const cryptoHash = patchDigest
        ? patchDigest(patchBytes)
        : (fs.readFileSync(path.join(hostIoDir, "project-patch/contract.json"), "utf8") &&
           JSON.parse(fs.readFileSync(path.join(hostIoDir, "project-patch/contract.json"), "utf8")).patch_sha);
      fs.writeFileSync(path.join(hostIoDir, "project-report/validation.json"), JSON.stringify({
        version: 1,
        source_run_id: "777",
        source_attempt: "1",
        round,
        base_commit: sha,
        patch_sha: cryptoHash,
        audit_digest: "digest-ok",
        phase: passed ? "complete" : "node_tests",
        passed,
        repairable: true,
        diagnostics: passed ? "" : "AssertionError: expected 5 got -1",
      }));
      return { status: 0, stdout: "", stderr: "" };
    }
    throw new Error("Unexpected binary: " + binary);
  };

  const apiRequestedRefs = [];
  const api = async (endpoint) => {
    apiRequestedRefs.push(endpoint);
    return { object: { sha } };
  };

  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});

  let repairs = 0;
  const controller = localSandboxTestController(env, { api, execImpl });
  const report = await controller({
    projectDir: f.candidate,
    acceptanceContract: { audit_digest: "digest-ok", bindings: [], requirements: [], contract: "sum" },
    repairCount: () => repairs,
    repair: async () => {
      repairs++;
      f.write(f.candidate, "src/sum.mjs", "export const sum = (a, b) => Number(a) + Number(b);\n");
    },
  });

  assert.equal(report.passed, true);
  assert.equal(repairs, 1);
  assert.equal(dockerCalls.length, 2);
  assert.ok(apiRequestedRefs.every((ref) => ref === "/git/ref/heads/" + previewBranch));

  // If a candidate adds external npm dependencies in package.json, it must delegate to remote fallback.
  assert.equal(candidateRequiresNetworkInstall(f.candidate), false);
  f.write(f.candidate, "package.json", JSON.stringify({ name: "app", dependencies: { lodash: "^4.17.21" } }));
  assert.equal(candidateRequiresNetworkInstall(f.candidate), true);
  let fallbackCalled = false;
  const withFallback = localSandboxTestController(env, {
    api,
    execImpl,
    fallback: () => async () => { fallbackCalled = true; return { passed: true, phase: "complete" }; },
  });
  await withFallback({ projectDir: f.candidate, repairCount: () => 0, repair: async () => {} });
  assert.equal(fallbackCalled, true);
});

test("publish-evolve revalidate job executes candidate tests without write permissions or secrets", () => {
  const workflow = fs.readFileSync(new URL("../workflows/publish-evolve.yml", import.meta.url), "utf8");
  const [revalidateSection] = workflow.split("\n  publish:\n");
  assert.match(revalidateSection, /revalidate:/);
  assert.match(revalidateSection, /contents: read/);
  assert.match(revalidateSection, /persist-credentials: false/);
  assert.doesNotMatch(revalidateSection, /secrets\.|contents: write|actions: write|TASK_RESULT_SECRET/);
});
