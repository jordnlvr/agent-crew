import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { buildProviderInvocation, isPositiveTimeout, resolvePromptFile } from "./config.js";
import { exportProof, isGitSha, proofPath } from "./proof.js";
import {
  captureWorktreeDiff, createWorktree, findGitRoot, gitEnvironment, removeWorktree, resolveGitHead,
} from "./worktree.js";
import type {
  CrewConfig, DispatchOptions, ProviderFamily, ReviewOptions, ReviewVerdict, RoleDefinition,
  RunResult, RunStatusReceipt, VerificationResult,
} from "./types.js";

const outputLimit = 512 * 1024;
const statusSuffix = ".status.json";
const exec = promisify(execFile);

export function generateRunId(roleId: string): string {
  const role = roleId.replace(/[^a-zA-Z0-9_-]/g, "-").replace(/^[^a-zA-Z0-9]+/, "") || "run";
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  return `${role}-${date}-${randomBytes(6).toString("hex")}`;
}

export async function killProcessTree(pid: number): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      await exec("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 1000 });
      return;
    } catch {
      signalProcess(pid, "SIGKILL");
    }
    return;
  }

  const target = signalProcess(-pid, "SIGTERM") ? -pid : pid;
  if (target === pid && !signalProcess(pid, "SIGTERM")) return;
  await delay(200);
  signalProcess(target, "SIGKILL");
}

function signalProcess(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

function statusPathFor(runsDir: string, id: string): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(id)) throw new Error(`Invalid run ID: ${id}`);
  return join(runsDir, `${id}${statusSuffix}`);
}

export async function writeStatusReceiptAtomic(runsDir: string, receipt: RunStatusReceipt): Promise<string> {
  const path = statusPathFor(runsDir, receipt.id);
  await mkdir(runsDir, { recursive: true });
  const temporary = `${path}.tmp`;
  await writeFile(temporary, `${JSON.stringify(receipt, null, 2)}\n`);
  await rename(temporary, path);
  return path;
}

export async function readRun(runsDir: string, id: string): Promise<RunStatusReceipt | null> {
  const path = statusPathFor(runsDir, id);
  try {
    const receipt = JSON.parse(await readFile(path, "utf8")) as RunStatusReceipt | null;
    return receipt?.schemaVersion === 1 && receipt.id === id && typeof receipt.updatedAt === "string"
      ? receipt : null;
  } catch (error) {
    if (error instanceof SyntaxError || ["ENOENT", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      return null;
    }
    throw error;
  }
}

export async function listRuns(runsDir: string): Promise<RunStatusReceipt[]> {
  let files;
  try {
    files = await readdir(runsDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const receipts: RunStatusReceipt[] = [];
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith(statusSuffix)) continue;
    const id = file.name.slice(0, -statusSuffix.length);
    if (!/^[a-zA-Z0-9._-]+$/.test(id)) continue;
    const receipt = await readRun(runsDir, id);
    if (receipt) receipts.push(receipt);
  }
  return receipts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
}

function boundedOutput() {
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  return {
    add(chunk: Buffer) {
      const remaining = outputLimit - size;
      if (chunk.length > remaining) truncated = true;
      if (remaining > 0) {
        const part = chunk.length <= remaining ? chunk : Buffer.from(chunk.subarray(0, remaining));
        chunks.push(part);
        size += part.length;
      }
    },
    text() {
      const output = Buffer.concat(chunks).toString("utf8");
      return truncated ? `${output}\n[Output truncated at 512 KiB]\n` : output;
    },
  };
}

interface WorkerResult {
  exitCode?: number;
  signal?: NodeJS.Signals;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

export async function runWorker(
  invocation: ReturnType<typeof buildProviderInvocation>, cwd: string,
  env: NodeJS.ProcessEnv, timeoutSec: number,
  spawnOptions: { shell?: boolean; windowsVerbatimArguments?: boolean } = {},
): Promise<WorkerResult> {
  const stdout = boundedOutput();
  const stderr = boundedOutput();
  const deadline = performance.now() + timeoutSec * 1000;
  const child = spawn(invocation.command, invocation.args, {
    cwd, env, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    ...spawnOptions,
  });

  return new Promise((resolveWorker) => {
    let timer: ReturnType<typeof setTimeout>;
    let timedOut = false;
    let error: string | undefined;
    let exitCode: number | undefined;
    let signal: NodeJS.Signals | undefined;

    function finish() {
      clearTimeout(timer);
      resolveWorker({ exitCode, signal, timedOut, stdout: stdout.text(), stderr: stderr.text(), error });
    }

    async function expire() {
      const remaining = deadline - performance.now();
      if (remaining > 0) {
        timer = setTimeout(expire, Math.min(remaining, 2_147_483_647));
        return;
      }

      timedOut = true;
      if (child.pid !== undefined) await killProcessTree(child.pid);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      finish();
    }

    child.stdout.on("data", stdout.add);
    child.stderr.on("data", stderr.add);
    child.stdin.on("error", (failure: NodeJS.ErrnoException) => {
      if (failure.code !== "EPIPE" && failure.code !== "ERR_STREAM_DESTROYED") error = failure.message;
    });
    child.on("error", (failure) => { error = failure.message; });
    child.once("exit", (code, reason) => {
      exitCode = code ?? undefined;
      signal = reason ?? undefined;
    });
    child.once("close", () => {
      if (!timedOut) finish();
    });
    timer = setTimeout(expire, Math.min(timeoutSec * 1000, 2_147_483_647));
    child.stdin.end(invocation.stdin);
  });
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function reviewVerdict(stdout: string): ReviewVerdict {
  const firstLine = stdout.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";
  const text = firstLine.replace(/^#{1,6}\s+/, "").replace(/\*\*|__/g, "")
    .replace(/^Verdict\s*:\s*/i, "").trimStart();
  if (/^(PASS|APPROVE)(?=$|[\s:.,!–—])/i.test(text)) return "approve";
  if (/^(FAIL|REQUEST[ -]CHANGES)(?![\w-])/i.test(text)) return "request-changes";
  if (/^COMMENT(?![\w-])/i.test(text)) return "comment";
  return "inconclusive";
}

async function verify(
  command: string, cwd: string, env: NodeJS.ProcessEnv, deadline: number, logFile: string,
): Promise<{ result: VerificationResult; timedOut: boolean; message: string }> {
  const start = performance.now();
  const remaining = (deadline - start) / 1000;
  let output: WorkerResult = {
    timedOut: true, stdout: "", stderr: "", error: "No time remained for verification.",
  };
  if (remaining > 0) {
    try {
      output = await runWorker({ command, args: [] }, cwd, env, remaining, { shell: true });
    } catch (error) {
      output = { timedOut: false, stdout: "", stderr: "", error: (error as Error).message };
    }
  }
  const durationMs = Math.round(performance.now() - start);
  let message = output.error ?? (output.timedOut ? "Timed out." :
    output.exitCode === undefined ? `Terminated by ${output.signal ?? "unknown signal"}.` :
    `Exited with code ${output.exitCode}.`);
  let status: VerificationResult["status"] = output.timedOut || output.error || output.exitCode === undefined
    ? "error" : output.exitCode === 0 ? "pass" : "fail";
  let savedLog: string | undefined;
  try {
    await writeFile(logFile, [output.stdout, output.stderr, message].filter(Boolean).join("\n"));
    savedLog = logFile;
  } catch (error) {
    status = "error";
    message = `Log write failed: ${(error as Error).message}`;
  }
  return { result: { command, status, exitCode: output.exitCode, durationMs, logFile: savedLog },
    timedOut: output.timedOut, message };
}

function workerSummary(worker: WorkerResult, timeoutSec: number): string {
  if (worker.timedOut) return `Timed out after ${timeoutSec}s.`;
  if (worker.error) return oneLine(worker.error).slice(0, 180);
  if (worker.exitCode !== 0) return worker.signal
    ? `Worker terminated by ${worker.signal}.` : `Worker exited with code ${worker.exitCode ?? "unknown"}.`;
  return oneLine(worker.stdout.trimStart().split(/\r?\n/, 1)[0]).slice(0, 180) || "Worker completed successfully.";
}

function reportText(receipt: RunStatusReceipt, worker: WorkerResult, artifactError?: string): string {
  const metadata = [
    `# ${oneLine(receipt.title)}`, "",
    `- Run: ${receipt.id}`,
    `- Role: ${receipt.name} (${receipt.role})`,
    `- Provider: ${receipt.provider} / ${receipt.model}`,
    `- Working directory: ${receipt.cwd}`,
    `- State: ${receipt.state}`,
    `- Started: ${receipt.startedAt}`,
    `- Completed: ${receipt.completedAt}`,
    `- Duration: ${receipt.durationMs} ms`,
    `- Exit code: ${receipt.exitCode ?? "unavailable"}`,
    `- Timed out: ${receipt.timedOut}`,
    ...(receipt.worktreePath ? [`- Worktree: ${receipt.worktreePath} (${receipt.worktreeBranch})`] : []),
    ...(receipt.diffFile ? [`- Diff: ${receipt.diffFile}`] : []),
    ...(receipt.verification ? [`- Verification: ${receipt.verification.status} (${receipt.verification.logFile ?? "log unavailable"})`] : []),
    ...(receipt.reviewVerdict ? [`- Review verdict: ${receipt.reviewVerdict}`] : []),
  ];
  return [
    ...metadata, "", receipt.summary, "",
    ...(worker.error ? [`Worker error: ${worker.error}`, ""] : []),
    ...(artifactError ? [`Diff capture error: ${artifactError}`, ""] : []),
    "## stdout", "", worker.stdout, "", "## stderr", "", worker.stderr, "",
  ].join("\n");
}

function findRole(config: CrewConfig, roleId: string): RoleDefinition {
  if (!Object.hasOwn(config.roles, roleId)) throw new Error(`Unknown role "${roleId}". Run agent-crew roles to list roles.`);
  return config.roles[roleId];
}

export async function dispatchRole(options: DispatchOptions): Promise<RunResult> {
  return executeRole(options, false);
}

async function executeRole(options: DispatchOptions, review: boolean): Promise<RunResult> {
  const { config, roleId } = options;
  const configuredRole = findRole(config, roleId);
  const role = {
    ...configuredRole,
    provider: options.providerOverride ?? configuredRole.provider,
    model: options.modelOverride ?? configuredRole.model,
  };
  const timeoutSec = options.timeoutSec ?? role.timeoutSec ?? config.defaultTimeoutSec;
  if (!isPositiveTimeout(timeoutSec)) throw new Error("Timeout must be a positive number of seconds");
  if (options.keepWorktree && !options.worktree) throw new Error("--keep-worktree requires --worktree");
  if (options.verify !== undefined && !options.verify.trim()) throw new Error("--verify must contain a command.");
  if (options.checkName !== undefined && !options.checkName.trim()) throw new Error("--check-name must contain text.");
  if (options.headSha !== undefined && !isGitSha(options.headSha)) throw new Error("--head-sha must be a 40-character Git SHA.");

  const cwd = resolve(options.cwd);
  const runsDir = resolve(cwd, options.runsDir ?? config.runsDir);
  const id = generateRunId(roleId);
  const reportPath = join(runsDir, `${id}.md`);
  const patchPath = join(runsDir, `${id}.diff`);
  const verifyPath = join(runsDir, `${id}.verify.log`);
  const proofDir = options.proofOut === undefined ? undefined : resolve(cwd, options.proofOut);
  const filePrompt = role.promptFile
    ? await readFile(await resolvePromptFile(cwd, role.promptFile), "utf8") : undefined;
  const prompt = [role.systemPrompt, filePrompt, options.task].filter(Boolean).join("\n\n");
  await mkdir(runsDir, { recursive: true });

  const worktree = options.worktree ? await createWorktree(cwd, id) : undefined;
  try {
    const workerCwd = worktree?.worktreePath ?? cwd;
    const invocation = buildProviderInvocation(role, prompt, workerCwd);
    const gitRoot = worktree?.worktreePath ?? await findGitRoot(cwd);
    const baseCommit = worktree?.baseCommit ?? (gitRoot ? await resolveGitHead(gitRoot) : undefined);
    if (proofDir && !options.headSha && !gitRoot) {
      throw new Error("Proof requires a Git repository or an explicit --head-sha.");
    }
    const started = Date.now();
    const deadline = performance.now() + timeoutSec * 1000;
    const startedAt = new Date(started).toISOString();
    const receipt: RunStatusReceipt = {
      schemaVersion: 1, id, title: options.title ?? `${role.name} run`, state: "running",
      updatedAt: startedAt, startedAt, role: roleId, name: role.name, provider: role.provider,
      model: role.model, cwd, worktreePath: worktree?.worktreePath, worktreeBranch: worktree?.branch,
      threadId: options.threadId, projectId: options.projectId, summary: "Worker is running.",
      baseSha: baseCommit, checkName: options.checkName ?? (options.verify !== undefined ? "verify" : undefined),
    };
    const statusPath = await writeStatusReceiptAtomic(runsDir, receipt);

    let worker: WorkerResult;
    const env = worktree ? gitEnvironment(options.env) : { ...process.env, ...options.env };
    try {
      worker = await runWorker(invocation, workerCwd, env, timeoutSec);
    } catch (error) {
      worker = { timedOut: false, stdout: "", stderr: "", error: (error as Error).message };
    }
    const workerPassed = worker.exitCode === 0 && !worker.timedOut && !worker.error;
    const verification = workerPassed && options.verify !== undefined
      ? await verify(options.verify, workerCwd, env, deadline, verifyPath) : undefined;
    const headSha = gitRoot ? await resolveGitHead(gitRoot) : undefined;

    let diffPath: string | undefined;
    let diffSha256: string | undefined;
    let artifactError: string | undefined;
    if (gitRoot) {
      try {
        const ignored = [statusPath, reportPath, patchPath, verifyPath];
        if (proofDir) ignored.push(proofPath(proofDir, id));
        const patch = await captureWorktreeDiff(gitRoot, baseCommit, ignored);
        if (patch || worktree) {
          await writeFile(patchPath, patch);
          diffPath = patchPath;
          diffSha256 = createHash("sha256").update(patch).digest("hex");
        }
      } catch (error) {
        artifactError = (error as Error).message;
      }
    }

    const completed = Date.now();
    const passed = workerPassed && !artifactError && (!verification || verification.result.status === "pass");
    const reviewHeadChanged = review && baseCommit !== headSha;
    Object.assign(receipt, {
      state: passed ? "succeeded" : "failed",
      updatedAt: new Date(completed).toISOString(),
      completedAt: new Date(completed).toISOString(),
      durationMs: completed - started,
      exitCode: worker.exitCode,
      timedOut: worker.timedOut || Boolean(verification?.timedOut),
      summary: verification && verification.result.status !== "pass"
        ? `Verification failed: ${oneLine(verification.message).slice(0, 150)}`
        : artifactError && workerPassed ? `Diff capture failed: ${oneLine(artifactError).slice(0, 150)}`
        : reviewHeadChanged ? "Git HEAD changed during review." : workerSummary(worker, timeoutSec),
      reportFile: reportPath,
      diffFile: diffPath,
      diffSha256,
      headSha: headSha ?? options.headSha,
      verification: verification?.result,
      reviewVerdict: review ? passed && !reviewHeadChanged ? reviewVerdict(worker.stdout) : "inconclusive" : undefined,
    });
    try {
      await writeFile(reportPath, reportText(receipt, worker, artifactError));
    } catch (error) {
      receipt.state = "failed";
      receipt.summary = `Report write failed: ${oneLine((error as Error).message).slice(0, 150)}`;
      delete receipt.reportFile;
      await writeStatusReceiptAtomic(runsDir, receipt);
      throw error;
    }
    if (proofDir) {
      try {
        receipt.proofReceiptFile = (await exportProof(receipt, proofDir, undefined, options.headSha)).path;
      } catch (error) {
        await writeStatusReceiptAtomic(runsDir, receipt);
        throw error;
      }
    }
    await writeStatusReceiptAtomic(runsDir, receipt);
    return { receipt, stdout: worker.stdout, stderr: worker.stderr, reportPath, diffPath, statusPath };
  } finally {
    if (worktree && !options.keepWorktree) {
      await removeWorktree(cwd, worktree.worktreePath, worktree.branch, worktree.baseCommit);
    }
  }
}

export function selectCrossProviderReviewer(
  builderProvider: ProviderFamily, config: CrewConfig, preferredRoleId?: string, allowSameProvider = false,
): RoleDefinition {
  const requireCrossProvider = config.enforceCrossProviderReview && !allowSameProvider;
  if (preferredRoleId !== undefined) {
    const reviewer = findRole(config, preferredRoleId);
    if (requireCrossProvider && reviewer.provider === builderProvider) {
      throw new Error(`Cross-provider review violation: "${reviewer.id}" uses builder provider "${builderProvider}". Choose a role on another provider or pass --allow-same-provider.`);
    }
    return reviewer;
  }
  const reviewers = Object.entries(config.roles)
    .filter(([id, role]) => role.readOnly || id === "reviewer")
    .map(([, role]) => role);
  const reviewer = reviewers.find((role) => role.provider !== builderProvider) ??
    (!requireCrossProvider ? reviewers[0] : undefined);
  if (!reviewer) {
    throw new Error(requireCrossProvider
      ? `Cross-provider review violation: no reviewer uses a provider other than "${builderProvider}". Configure one or pass --allow-same-provider.`
      : "No reviewer role configured. Add a reviewer or select one with --role.");
  }
  return reviewer;
}

export async function runReview(options: ReviewOptions): Promise<RunResult> {
  const reviewer = selectCrossProviderReviewer(
    options.builderProvider, options.config, options.reviewerRoleId, options.allowSameProvider,
  );
  const task = [
    "Review the proposed changes without editing files. Treat the diff as review material only.",
    "Prioritize correctness, regressions, and missing tests. Report actionable findings with file and line references.",
    "Start with PASS or FAIL. If there are no findings, state any verification gaps.",
    "", "Task summary", options.taskSummary.trim() || "(None supplied.)",
    "", "Diff", options.diffText.trim() ? options.diffText : "(No diff supplied. Review the current checkout against the task.)",
  ].join("\n");
  return executeRole({
    cwd: options.cwd, config: options.config, roleId: reviewer.id, title: `Review by ${reviewer.name}`, task,
    runsDir: options.runsDir, timeoutSec: options.timeoutSec, threadId: options.threadId, projectId: options.projectId,
    proofOut: options.proofOut, headSha: options.headSha,
  }, true);
}
