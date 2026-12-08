import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const role = (...args: string[]) => ({ provider: "custom", model: "node", command: [process.execPath, ...args] });

async function project(t: TestContext, roles: Record<string, ReturnType<typeof role>>, git = false) {
  const root = await mkdtemp(join(tmpdir(), "agent crew release-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "checkout with spaces");
  const runsDir = join(root, "runs");
  const proofs = join(root, "proof receipts");
  await mkdir(cwd);
  const gitCommand = (...args: string[]) => exec("git", args, { cwd });
  if (git) {
    await gitCommand("init", "--object-format=sha1");
    await gitCommand("-c", "user.name=Integration Tests", "-c", "user.email=test@example.com",
      "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Base");
  }
  await writeFile(join(cwd, "agent-crew.json"), JSON.stringify({ schemaVersion: 1, runsDir, roles }));
  const invoke = (...args: string[]) => exec(process.execPath, [cli, ...args], { cwd });
  const head = async () => (await gitCommand("rev-parse", "HEAD")).stdout.trim();
  return { root, cwd, runsDir, proofs, invoke, head };
}

function assertCommonProof(proof, run, sha: string) {
  assert.equal(proof.schemaVersion, 1);
  assert.equal(proof.id, run.id);
  assert.equal(proof.producer, "agent-crew");
  assert.match(proof.headSha, /^[a-f0-9]{40}$/);
  assert.equal(proof.headSha, sha);
  assert.equal(proof.observedAt, run.completedAt);
  assert.equal(new Date(proof.observedAt).toISOString(), proof.observedAt);
}

test("doctor probes real Node, PATHEXT or explicit paths with spaces, Git, and missing commands", async (t) => {
  const windows = process.platform === "win32";
  const { cwd, invoke } = await project(t, {});
  const folder = join(cwd, "version tools");
  await mkdir(folder);
  const shim = join(folder, windows ? "version.cmd" : "version");
  await writeFile(shim, windows ? '@echo off\r\n"%DOCTOR_NODE%" %*\r\n'
    : '#!/bin/sh\nexec "$DOCTOR_NODE" "$@"\n');
  if (!windows) await chmod(shim, 0o755);
  const roles = {
    node: role("-e", "process.exit(79)"),
    duplicate: role("ignored-script.js"),
    spaced: { ...role(), command: [windows ? shim.slice(0, -4) : shim] },
    missing: { ...role(), command: [join(folder, "missing")] },
  };
  const configure = (roles) => writeFile(join(cwd, "agent-crew.json"), JSON.stringify({ schemaVersion: 1, roles }));
  await configure(roles);
  const doctor = (...args: string[]) => exec(process.execPath, [cli, "doctor", "--cwd", cwd, ...args], {
    cwd: tmpdir(), env: { ...process.env, DOCTOR_NODE: process.execPath },
  });
  const result = JSON.parse((await doctor("--json")).stdout);
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.platform, process.platform);
  assert.equal(result.nodeVersion, process.version);
  assert.equal(result.cwd, cwd);
  assert.equal(result.git.ready, true);
  assert.match(result.git.version, /^git version /);
  assert.equal(result.providers.length, 3);
  assert.deepEqual(result.providers[0].roles, ["node", "duplicate"]);
  assert.equal(result.providers[0].version, process.version);
  assert.equal(result.providers[1].resolvedPath.toLowerCase(), shim.toLowerCase());
  assert.equal(result.providers[1].version, process.version);
  assert.equal(result.providers[2].ready, false);
  assert.match(result.providers[2].error, /not found/i);
  await assert.rejects(doctor("--strict", "--json"), { code: 1 });
  const { missing, ...ready } = roles;
  await configure(ready);
  assert.match((await doctor("--strict")).stdout, /git: ready/);
});

test("run captures the final HEAD, verification, diff digest, and a passing check receipt", async (t) => {
  const { cwd, runsDir, proofs, root, invoke, head } = await project(t, {
    worker: role("-e", 'require("node:fs").writeFileSync("worker.txt", "worker output")'),
  }, true);
  const baseSha = await head();
  const command = "git add worker.txt && git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit -m verified";
  const run = JSON.parse((await invoke("run", "worker", "--task", "change", "--verify", command,
    "--proof-out", proofs, "--check-name", "test", "--json")).stdout);
  assert.equal(run.schemaVersion, 1);
  assert.equal(run.state, "succeeded");
  assert.equal(run.baseSha, baseSha);
  assert.equal(run.headSha, await head());
  assert.notEqual(run.headSha, baseSha);
  assert.equal(run.diffSha256, createHash("sha256").update(await readFile(run.diffFile)).digest("hex"));
  assert.equal(run.verification.status, "pass");
  assert.equal(run.verification.exitCode, 0);
  assert.ok(Number.isInteger(run.verification.durationMs) && run.verification.durationMs >= 0);
  assert.equal(run.verification.logFile, join(runsDir, `${run.id}.verify.log`));
  assert.match(await readFile(run.verification.logFile, "utf8"), /verified/);
  assert.equal(JSON.parse(await readFile(join(runsDir, `${run.id}.status.json`), "utf8")).proofReceiptFile, run.proofReceiptFile);
  assert.equal(run.cwd, cwd);
  const proof = JSON.parse(await readFile(run.proofReceiptFile, "utf8"));
  assertCommonProof(proof, run, await head());
  assert.equal(proof.kind, "check");
  assert.equal(proof.status, "pass");
  assert.equal(proof.name, "test");
  assert.equal(proof.command, command);
  assert.equal(proof.exitCode, 0);
  assert.equal(proof.durationMs, run.verification.durationMs);
  assert.match(proof.logExcerpt, /verified/);
  assert.deepEqual(proof.metadata, { role: "worker", provider: "custom", model: "node" });

  const out = join(root, "export");
  const exported = JSON.parse((await invoke("proof-export", run.id, "--out", out,
    "--runs-dir", runsDir, "--json", "--check-name", "ci-test")).stdout);
  assert.deepEqual(exported, { ...proof, name: "ci-test" });
  assert.deepEqual(exported, JSON.parse(await readFile(join(out, `${run.id}.proof.json`), "utf8")));
});

test("verification failures record the real exit code and fail the run and proof", async (t) => {
  const { cwd, proofs, invoke, head } = await project(t, { worker: role("-e", "console.log('done')") }, true);
  await writeFile(join(cwd, "fail.cjs"), 'console.error("verification failed"); process.exitCode = 7;');
  let run;
  await assert.rejects(invoke("run", "worker", "--task", "check", "--proof-out", proofs,
    "--verify", "node fail.cjs", "--json"), (error: { code: number; stdout: string }) => {
    run = JSON.parse(error.stdout);
    return error.code === 1;
  });
  assert.equal(run.state, "failed");
  assert.equal(run.exitCode, 0);
  assert.equal(run.verification.status, "fail");
  assert.equal(run.verification.exitCode, 7);
  assert.ok(run.verification.durationMs >= 0);
  assert.match(await readFile(run.verification.logFile, "utf8"), /verification failed/);
  const proof = JSON.parse(await readFile(run.proofReceiptFile, "utf8"));
  assertCommonProof(proof, run, await head());
  assert.equal(proof.name, "verify");
  assert.equal(proof.status, "fail");
  assert.equal(proof.exitCode, 7);
});

test("review marks only explicit, successful first-line verdicts and exports the same review", async (t) => {
  const roles = {
    approve: role("-e", 'console.log("\\n## Verdict: **pAsS**\\nNo issues")'),
    changes: role("-e", 'console.log("FAIL: regression")'),
    request: role("-e", 'console.log("REQUEST-CHANGES: regression")'),
    note: role("-e", 'console.log("COMMENT: observation")'),
    ambiguous: role("-e", 'console.log("Review complete\\nPASS")'),
    conflicting: role("-e", 'console.log("PASS/FAIL")'),
    crashed: role("-e", 'console.log("PASS"); process.exitCode = 4'),
  };
  const { proofs, root, invoke, head } = await project(t, roles, true);
  const sha = await head();
  for (const [roleId, verdict] of Object.entries({
    approve: "approve", changes: "request-changes", request: "request-changes", note: "comment",
    ambiguous: "inconclusive", conflicting: "inconclusive", crashed: "inconclusive",
  })) {
    let run;
    const result = invoke("review", "--builder-provider", "codex", "--role", roleId,
      "--proof-out", proofs, "--json");
    if (roleId === "crashed") {
      await assert.rejects(result, (error: { code: number; stdout: string }) => {
        run = JSON.parse(error.stdout);
        return error.code === 1;
      });
    } else {
      run = JSON.parse((await result).stdout);
    }
    assert.equal(run.reviewVerdict, verdict);
    const proof = JSON.parse(await readFile(run.proofReceiptFile, "utf8"));
    assertCommonProof(proof, run, sha);
    assert.equal(proof.kind, "review");
    assert.equal(proof.verdict, verdict);
    assert.equal(proof.reviewer, roleId);
    assert.equal(proof.provider, "custom");
    assert.equal(proof.model, "node");
    assert.match(proof.summary, /^[^\r\n]+$/);
    if (roleId === "approve") {
      const exported = await invoke("proof-export", run.id, "--out", join(root, "export"), "--json");
      assert.deepEqual(JSON.parse(exported.stdout), proof);
    }
  }
});

test("proof requires a real Git HEAD or a valid explicit SHA and a completed run", async (t) => {
  const repo = await project(t, {}, true);
  const sha = await repo.head();
  const { runsDir, proofs, invoke } = await project(t, { worker: role("-e", "console.log('done')") });
  const args = ["run", "worker", "--task", "change"];
  await assert.rejects(invoke(...args, "--proof-out", proofs), { code: 2, stderr: /Git repository.*--head-sha/ });
  await assert.rejects(invoke(...args, "--proof-out", proofs, "--head-sha", "bad"), { code: 2, stderr: /40-character/ });
  const run = JSON.parse((await invoke(...args, "--json")).stdout);
  const exportArgs = ["proof-export", run.id, "--out", proofs, "--json"];
  await assert.rejects(invoke(...exportArgs), { code: 2, stderr: /40-character Git HEAD/ });
  const proof = JSON.parse((await invoke(...exportArgs, "--head-sha", sha)).stdout);
  assertCommonProof(proof, run, sha);
  const inline = JSON.parse((await invoke(...args, "--proof-out", proofs, "--head-sha", sha, "--json")).stdout);
  assertCommonProof(JSON.parse(await readFile(inline.proofReceiptFile, "utf8")), inline, sha);
  const pending = { ...run, state: "running", completedAt: undefined };
  await writeFile(join(runsDir, `${run.id}.status.json`), JSON.stringify(pending));
  await assert.rejects(invoke(...exportArgs, "--head-sha", sha), { code: 2, stderr: /has not completed/ });
});
