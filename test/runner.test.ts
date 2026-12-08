import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  dispatchRole, getDefaultConfig, listRuns, readRun, runReview, selectCrossProviderReviewer,
  type CrewConfig, type RoleDefinition,
} from "../dist/index.js";

const exec = promisify(execFile);

async function fixture(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "agent crew runner-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  return { cwd, runsDir: join(cwd, ".agent-crew", "runs") };
}

function customRole(id: string, script: string): RoleDefinition {
  return {
    id, name: id, description: "Test worker", provider: "custom", model: "node",
    command: [process.execPath, "-e", script], timeoutSec: 10,
  };
}

function configWith(cwd: string, ...roles: RoleDefinition[]): CrewConfig {
  return { ...getDefaultConfig(cwd), roles: Object.fromEntries(roles.map((role) => [role.id, role])) };
}

function git(cwd: string, ...args: string[]) {
  return exec("git", args, { cwd, windowsHide: true });
}

async function gitFixture(t: TestContext) {
  const { cwd } = await fixture(t);
  const repo = join(cwd, "repo");
  await mkdir(repo);
  await git(repo, "init");
  await git(repo, "config", "user.email", "test@example.com");
  await git(repo, "config", "user.name", "Integration Test");
  await git(repo, "config", "commit.gpgsign", "false");
  await git(repo, "config", "core.autocrlf", "false");
  await writeFile(join(repo, "tracked.txt"), "baseline\n");
  await git(repo, "add", "tracked.txt");
  await git(repo, "commit", "-m", "Initial commit");
  return { cwd: repo, runsDir: join(cwd, "runs") };
}

test("successful worker sees its running receipt and receives the composed stdin prompt", async (t) => {
  const { cwd, runsDir } = await fixture(t);
  const role = customRole("worker", `
    const fs = require("node:fs");
    const path = require("node:path");
    const dir = process.env.TEST_RUNS_DIR;
    const file = fs.readdirSync(dir).find((name) => name.endsWith(".status.json"));
    const receipt = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    if (receipt.state !== "running") process.exit(9);
    process.stdout.write(fs.readFileSync(0, "utf8"));
  `);
  const promptFile = join(cwd, "worker.md");
  await writeFile(promptFile, "Role prompt");
  const result = await dispatchRole({
    cwd, config: configWith(cwd, { ...role, systemPrompt: "System prompt", promptFile }),
    roleId: role.id, task: "Do the work", threadId: "test-thread", projectId: "test-project",
    env: { TEST_RUNS_DIR: runsDir },
  });

  assert.match(result.receipt.id, /^[a-zA-Z0-9._-]+$/);
  assert.equal(result.receipt.schemaVersion, 1);
  assert.equal(result.receipt.state, "succeeded");
  assert.equal(result.receipt.exitCode, 0);
  assert.equal(result.receipt.threadId, "test-thread");
  assert.equal(result.receipt.projectId, "test-project");
  assert.equal(result.stdout, "System prompt\n\nRole prompt\n\nDo the work");
  assert.equal(result.receipt.summary, "System prompt");
  assert.equal(result.statusPath, join(runsDir, `${result.receipt.id}.status.json`));
  assert.equal(result.reportPath, join(runsDir, `${result.receipt.id}.md`));
  assert.match(await readFile(result.reportPath, "utf8"), /## stdout\n\nSystem prompt/);
  assert.deepEqual(await readRun(runsDir, result.receipt.id), JSON.parse(await readFile(result.statusPath, "utf8")));
  await writeFile(join(runsDir, "malformed.status.json"), "{");
  await writeFile(join(runsDir, "partial.status.json.tmp"), "{}");
  assert.deepEqual((await listRuns(runsDir)).map(({ id }) => id), [result.receipt.id]);
  assert.equal(await readRun(runsDir, "missing"), null);
  await assert.rejects(readRun(runsDir, "../outside"), /Invalid run ID/);
});

test("nonzero exits capture stderr and set a failed receipt", async (t) => {
  const { cwd } = await fixture(t);
  const role = customRole("worker", 'console.error("failed on purpose"); process.exitCode = 7;');
  const result = await dispatchRole({ cwd, config: configWith(cwd, role), roleId: role.id, task: "fail" });
  assert.equal(result.receipt.state, "failed");
  assert.equal(result.receipt.exitCode, 7);
  assert.equal(result.receipt.timedOut, false);
  assert.match(result.stderr, /failed on purpose/);
  assert.match(await readFile(result.reportPath, "utf8"), /## stderr\n\nfailed on purpose/);
});

test("a missing executable produces a failed receipt and report", async (t) => {
  const { cwd } = await fixture(t);
  const role = { ...customRole("worker", ""), command: [join(cwd, "missing-executable")] };
  const result = await dispatchRole({ cwd, config: configWith(cwd, role), roleId: role.id, task: "fail" });
  assert.equal(result.receipt.state, "failed");
  assert.match(result.receipt.summary, /ENOENT/);
  assert.match(await readFile(result.reportPath, "utf8"), /Worker error:.*ENOENT/);
});

test("bounds stdout and stderr independently while draining the worker pipes", async (t) => {
  const { cwd } = await fixture(t);
  const role = customRole("worker", 'process.stdout.write("a".repeat(750_000)); process.stderr.write("b".repeat(750_000));');
  const result = await dispatchRole({ cwd, config: configWith(cwd, role), roleId: role.id, task: "write" });
  assert.equal(result.receipt.state, "succeeded");
  for (const [output, character] of [[result.stdout, "a"], [result.stderr, "b"]]) {
    assert.equal(output, `${character.repeat(512 * 1024)}\n[Output truncated at 512 KiB]\n`);
  }
});

test("the 1s timeout kills a real worker, child, and grandchild in under 3s", async (t) => {
  const { cwd } = await fixture(t);
  const marker = join(cwd, "survived");
  const descendant = `
    const fs = require("node:fs");
    process.on("SIGTERM", () => {});
    process.stdout.write("grandchild ready\\n");
    setTimeout(() => fs.appendFileSync(process.env.TEST_MARKER, "grandchild survived"), 2000);
    setTimeout(() => {}, 10000);
  `;
  const child = `
    const { spawn } = require("node:child_process");
    process.on("SIGTERM", () => {});
    process.stdout.write("child ready\\n");
    spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], { stdio: "inherit" });
    setTimeout(() => require("node:fs").appendFileSync(process.env.TEST_MARKER, "child survived"), 2000);
    setTimeout(() => {}, 10000);
  `;
  const role = customRole("worker", `
    const { spawn } = require("node:child_process");
    process.on("SIGTERM", () => {});
    spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: "inherit" });
    setTimeout(() => {}, 10000);
  `);
  const start = performance.now();
  const result = await dispatchRole({
    cwd, config: configWith(cwd, role), roleId: role.id, task: "time out", timeoutSec: 1, env: { TEST_MARKER: marker },
  });
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 3000, `timeout took ${elapsed} ms`);
  assert.equal(result.receipt.state, "failed");
  assert.equal(result.receipt.timedOut, true);
  assert.match(result.receipt.summary, /Timed out after 1s/);
  assert.match(result.stdout, /^child ready/m);
  assert.match(result.stdout, /^grandchild ready/m);
  await delay(Math.max(0, 2300 - elapsed));
  await assert.rejects(access(marker), { code: "ENOENT" });
});

test("worktree patch contains exact tracked changes and new files while preserving the original checkout", async (t) => {
  const { cwd, runsDir } = await gitFixture(t);
  await writeFile(join(cwd, "tracked.txt"), "staged in main\n");
  await git(cwd, "add", "tracked.txt");
  await writeFile(join(cwd, "main-only.txt"), "untracked in main\n");
  const before = (await git(cwd, "status", "--porcelain")).stdout;
  const role = customRole("worker", `
    const fs = require("node:fs");
    if (fs.readFileSync("tracked.txt", "utf8") !== "baseline\\n" || fs.existsSync("main-only.txt")) process.exit(8);
    fs.writeFileSync("tracked.txt", "worker change\\n");
    fs.writeFileSync("new.txt", "worker new file\\n");
  `);
  const result = await dispatchRole({
    cwd, config: configWith(cwd, role), roleId: role.id, task: "change tracked file", worktree: true, runsDir,
  });

  assert.equal(result.receipt.state, "succeeded");
  const patch = await readFile(result.diffPath!, "utf8");
  assert.match(patch, /diff --git a\/tracked\.txt b\/tracked\.txt/);
  assert.match(patch, /@@ -1 \+1 @@\n-baseline\n\+worker change\n/);
  assert.match(patch, /diff --git a\/new\.txt b\/new\.txt[\s\S]*\+worker new file\n/);
  assert.doesNotMatch(patch, /staged in main|main-only\.txt/);
  assert.equal((await git(cwd, "status", "--porcelain")).stdout, before);
  assert.equal(await readFile(join(cwd, "tracked.txt"), "utf8"), "staged in main\n");
  assert.equal(await readFile(join(cwd, "main-only.txt"), "utf8"), "untracked in main\n");
  await assert.rejects(access(result.receipt.worktreePath!), { code: "ENOENT" });
  assert.equal((await git(cwd, "branch", "--list", result.receipt.worktreeBranch!)).stdout, "");
});

test("direct Git capture ignores its own artifacts and leaves the index alone", async (t) => {
  const { cwd } = await gitFixture(t);
  const role = customRole("worker", 'require("node:fs").writeFileSync("new.txt", "direct change\\n");');
  const result = await dispatchRole({ cwd, config: configWith(cwd, role), roleId: role.id, task: "add a file" });
  assert.equal(result.receipt.state, "succeeded");
  const patch = await readFile(result.diffPath!, "utf8");
  assert.match(patch, /\+direct change\n/);
  assert.doesNotMatch(patch, /\.agent-crew/);
  assert.equal((await git(cwd, "diff", "--cached")).stdout, "");
  const blob = (await git(cwd, "hash-object", "new.txt")).stdout.trim();
  await assert.rejects(git(cwd, "cat-file", "-e", blob), { code: 1 });
});

test("keepWorktree leaves the isolated checkout available", async (t) => {
  const { cwd, runsDir } = await gitFixture(t);
  const role = customRole("worker", 'require("node:fs").writeFileSync("tracked.txt", "kept");');
  const { receipt } = await dispatchRole({
    cwd, config: configWith(cwd, role), roleId: role.id, task: "keep", worktree: true, keepWorktree: true, runsDir,
  });
  if (receipt.worktreePath) {
    const path = receipt.worktreePath;
    t.after(() => rm(path, { force: true, recursive: true }));
  }
  assert.equal(receipt.state, "succeeded");
  assert.equal(await readFile(join(receipt.worktreePath!, "tracked.txt"), "utf8"), "kept");
  assert.equal(await readFile(join(cwd, "tracked.txt"), "utf8"), "baseline\n");
});

test("cleanup removes a committed worktree and preserves its advanced branch", async (t) => {
  const { cwd, runsDir } = await gitFixture(t);
  const role = customRole("worker", `
    const { execFileSync } = require("node:child_process");
    const fs = require("node:fs");
    fs.writeFileSync("tracked.txt", "committed change\\n");
    execFileSync("git", ["commit", "-am", "Worktree commit"]);
  `);
  const result = await dispatchRole({
    cwd, config: configWith(cwd, role), roleId: role.id, task: "commit", worktree: true, runsDir,
  });
  assert.equal(result.receipt.state, "succeeded");
  assert.match(await readFile(result.diffPath!, "utf8"), /\+committed change/);
  await assert.rejects(access(result.receipt.worktreePath!), { code: "ENOENT" });
  assert.equal((await git(cwd, "log", "-1", "--format=%s", result.receipt.worktreeBranch!)).stdout.trim(), "Worktree commit");
});

test("review rejects the builder provider, runs another provider, and honors an explicit override", async (t) => {
  const { cwd, runsDir } = await fixture(t);
  const reviewer = { ...customRole("reviewer", 'process.stdout.write(require("node:fs").readFileSync(0));'), readOnly: true };
  const config = configWith(cwd, reviewer, getDefaultConfig(cwd).roles.architect);
  const request = { cwd, config, taskSummary: "Review this behavior", diffText: "+new line" };
  await assert.rejects(runReview({
    ...request, builderProvider: "custom", reviewerRoleId: "reviewer",
  }), /Cross-provider review violation.*--allow-same-provider/);
  await assert.rejects(access(runsDir), { code: "ENOENT" });
  assert.equal(selectCrossProviderReviewer("custom", config).id, "architect");
  const cross = await runReview({ ...request, builderProvider: "claude" });
  assert.equal(cross.receipt.state, "succeeded");
  assert.equal(cross.receipt.provider, "custom");
  assert.match(cross.stdout, /without editing files[\s\S]*Review this behavior[\s\S]*\+new line/);
  const same = await runReview({
    ...request, builderProvider: "custom", reviewerRoleId: "reviewer", allowSameProvider: true,
  });
  assert.equal(same.receipt.state, "succeeded");
  assert.equal(same.receipt.provider, "custom");
});

test("built CLI runs, lists and reads receipts, and exits 0, 1 and 2", async (t) => {
  const { cwd, runsDir } = await fixture(t);
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const invoke = (...args: string[]) => exec(process.execPath, [cli, ...args], { cwd });
  const config = configWith(cwd, customRole("builder", 'console.log("done")'),
    customRole("reviewer", "process.exit(4)"));
  await writeFile(join(cwd, "agent-crew.json"), JSON.stringify(config));
  await writeFile(join(cwd, "task.txt"), "write output");
  await writeFile(join(cwd, "patch.diff"), "+change");
  const { stdout } = await invoke("run", "builder", "--task-file", "task.txt", "--json");
  const receipt = JSON.parse(stdout);
  assert.equal(receipt.state, "succeeded");
  assert.equal(receipt.exitCode, 0);
  assert.deepEqual(JSON.parse((await invoke("status", receipt.id, "--json")).stdout), receipt);
  assert.deepEqual(JSON.parse((await invoke("list", "--json")).stdout), [receipt]);
  await assert.rejects(invoke("run", "reviewer", "--task", "fail", "--json"),
    (error: { code: number; stdout: string }) => error.code === 1 && JSON.parse(error.stdout).exitCode === 4);
  await assert.rejects(invoke("run", "builder", "--task", "invalid", "--timeout", "0"), { code: 2 });
  await assert.rejects(invoke("review", "--builder-provider", "custom", "--role", "reviewer", "--diff-file", "patch.diff"),
    { code: 2, stderr: /Cross-provider review violation/ });
  assert.equal((await readdir(runsDir)).filter((name) => name.endsWith(".status.json")).length, 2);
});
