import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { buildProviderInvocation, getDefaultConfig, initProjectConfig, loadConfig } from "../dist/index.js";

async function project(t: TestContext): Promise<string> {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "agent-crew-config-")));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  return cwd;
}

test("missing config uses the four built-in roles and a project-local runs directory", async (t) => {
  const cwd = await project(t);
  const config = await loadConfig(cwd);
  assert.deepEqual(config, getDefaultConfig(cwd));
  assert.equal(config.schemaVersion, 1);
  assert.equal(config.runsDir, join(cwd, ".agent-crew", "runs"));
  assert.equal(config.defaultTimeoutSec, 600);
  assert.equal(config.enforceCrossProviderReview, true);
  assert.deepEqual(Object.values(config.roles).map(({ id, provider, model, readOnly }) =>
    [id, provider, model, readOnly ?? false]), [
    ["builder", "codex", "gpt-5.3-codex", false],
    ["reviewer", "claude", "claude-sonnet-4-6", true],
    ["architect", "claude", "claude-opus-4-6", true],
    ["tester", "gemini", "gemini-2.5-pro", false],
  ]);
});

test("loads a custom config and resolves paths and default timeout against the project", async (t) => {
  const cwd = await project(t);
  await mkdir(join(cwd, "prompts"));
  await writeFile(join(cwd, "prompts", "worker.md"), "Worker instructions");
  await writeFile(join(cwd, "custom.json"), JSON.stringify({
    schemaVersion: 1, runsDir: "receipts", defaultTimeoutSec: 25, enforceCrossProviderReview: false,
    roles: {
      "test-worker": { provider: "custom", model: "local", command: [process.execPath], promptFile: "prompts/worker.md" },
    },
  }));
  const config = await loadConfig(cwd, "custom.json");
  assert.equal(config.runsDir, join(cwd, "receipts"));
  assert.equal(config.enforceCrossProviderReview, false);
  assert.deepEqual(config.roles["test-worker"], {
    id: "test-worker", name: "test-worker", description: "", provider: "custom", model: "local",
    timeoutSec: 25, command: [process.execPath], promptFile: join(cwd, "prompts", "worker.md"),
  });
  await assert.rejects(loadConfig(cwd, "missing.json"), { code: "ENOENT" });
});

test("rejects invalid schemas, role IDs, providers, timeouts, and custom commands", async (t) => {
  const cwd = await project(t);
  const path = join(cwd, "agent-crew.json");
  const worker = { provider: "codex", model: "test" };
  const invalid = [
    [{ schemaVersion: 2, roles: { worker } }, /schemaVersion/],
    [{ roles: { "../worker": worker } }, /Invalid role ID/],
    [{ roles: { worker: { ...worker, provider: "unknown" } } }, /Invalid provider/],
    [{ roles: { worker: { ...worker, timeoutSec: 0 } } }, /must be positive/],
    [{ roles: { worker: { ...worker, timeoutSec: null } } }, /must be positive/],
    [{ defaultTimeoutSec: -1, roles: { worker } }, /defaultTimeoutSec must be positive/],
    [{ roles: { worker: { ...worker, provider: "custom", command: [] } } }, /requires a command/],
  ] as const;
  for (const [config, message] of invalid) {
    await writeFile(path, JSON.stringify({ schemaVersion: 1, ...config }));
    await assert.rejects(loadConfig(cwd), message);
  }
});

test("rejects lexical and symlink prompt-file escapes", async (t) => {
  const parent = await project(t);
  const cwd = join(parent, "project");
  await mkdir(cwd);
  await writeFile(join(parent, "outside.md"), "Outside the project");
  const setPromptFile = (promptFile: string) => writeFile(join(cwd, "agent-crew.json"), JSON.stringify({
    schemaVersion: 1, roles: { worker: { provider: "codex", model: "test", promptFile } },
  }));
  await setPromptFile("../outside.md");
  await assert.rejects(loadConfig(cwd), /promptFile must resolve within cwd/);
  const outsideDirectory = join(parent, "outside");
  await mkdir(outsideDirectory);
  await writeFile(join(outsideDirectory, "prompt.md"), "Outside the project");
  await symlink(outsideDirectory, join(cwd, "linked"), process.platform === "win32" ? "junction" : "dir");
  await setPromptFile("linked/prompt.md");
  await assert.rejects(loadConfig(cwd), /promptFile must resolve within cwd/);
});

test("init creates a portable starter and concurrent calls never overwrite it", async (t) => {
  const cwd = await project(t);
  const results = await Promise.all([initProjectConfig(cwd), initProjectConfig(cwd)]);
  assert.equal(results.filter(({ created }) => created).length, 1);
  const path = join(cwd, "agent-crew.json");
  assert.ok(results.every(({ configPath }) => configPath === path));
  assert.equal(JSON.parse(await readFile(path, "utf8")).runsDir, ".agent-crew/runs");
  assert.deepEqual(await loadConfig(cwd), getDefaultConfig(cwd));
  await writeFile(path, "existing file");
  assert.deepEqual(await initProjectConfig(cwd), { configPath: path, created: false });
  assert.equal(await readFile(path, "utf8"), "existing file");
});

test("provider invocations pass long prompts over stdin and expand custom templates", () => {
  const cwd = join(tmpdir(), "cwd with spaces");
  const prompt = "task\n".repeat(100_000);
  const { builder, reviewer, tester } = getDefaultConfig(cwd).roles;
  assert.deepEqual(buildProviderInvocation(builder, prompt, cwd), {
    command: "codex", args: ["exec", "--model", "gpt-5.3-codex", "-"], stdin: prompt,
  });
  assert.deepEqual(buildProviderInvocation(reviewer, prompt, cwd), {
    command: "claude", args: ["-p", "--model", "claude-sonnet-4-6", "--output-format", "text"], stdin: prompt,
  });
  assert.deepEqual(buildProviderInvocation(tester, prompt, cwd), {
    command: "gemini", args: ["--model", "gemini-2.5-pro"], stdin: prompt,
  });
  assert.deepEqual(buildProviderInvocation({
    ...builder, provider: "custom", command: ["{{cwd}}/worker", "--model={{model}}", "{{cwd}}"],
  }, prompt, cwd), {
    command: `${cwd}/worker`, args: ["--model=gpt-5.3-codex", cwd], stdin: prompt,
  });
});
