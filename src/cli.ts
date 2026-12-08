#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { initProjectConfig, isPositiveTimeout, isProviderFamily, loadConfig } from "./config.js";
import { diagnose, formatDiagnosis } from "./doctor.js";
import { formatRolesList, formatRunsTable, formatRunSummary } from "./format.js";
import { exportProof } from "./proof.js";
import { dispatchRole, listRuns, readRun, runReview, selectCrossProviderReviewer } from "./runner.js";
import { captureWorktreeDiff, findGitRoot, resolveGitHead } from "./worktree.js";

const help = `Usage: agent-crew <command> [options]

  init
  roles [--json]
  doctor [--cwd <dir>] [--json] [--strict]
  run <role> (--task <text> | --task-file <path>) [--cwd <dir>]
      [--worktree] [--keep-worktree] [--timeout <sec>] [--runs-dir <dir>]
      [--model <m>] [--provider <p>] [--thread-id <id>] [--project-id <id>] [--json]
      [--verify <command>] [--proof-out <dir>] [--check-name <name>] [--head-sha <sha>]
  review --builder-provider <claude|codex|gemini|custom> [--role <reviewer>]
      [--diff-file <path>] [--task <summary>] [--cwd <dir>]
      [--allow-same-provider] [--runs-dir <dir>] [--json]
      [--proof-out <dir>] [--head-sha <sha>]
  proof-export <runId> --out <dir> [--runs-dir <dir>] [--check-name <name>] [--head-sha <sha>] [--json]
  list [--runs-dir <dir>] [--json]
  status <runId> [--runs-dir <dir>] [--json]
  inspect <runId> [--runs-dir <dir>] [--json]

  --help, -h
  --version, -v
`;

const string = { type: "string" } as const;
const boolean = { type: "boolean" } as const;
const output = { json: boolean };
const runs = { ...output, "runs-dir": string };
const proof = { "proof-out": string, "head-sha": string };
const commandOptions = {
  init: {},
  roles: output,
  doctor: { ...output, cwd: string, strict: boolean },
  run: {
    ...runs, ...proof, cwd: string, task: string, "task-file": string, worktree: boolean, "keep-worktree": boolean,
    timeout: string, model: string, provider: string, "thread-id": string, "project-id": string,
    verify: string, "check-name": string,
  },
  review: {
    ...runs, ...proof, cwd: string, task: string, "builder-provider": string, role: string,
    "diff-file": string, "allow-same-provider": boolean,
  },
  "proof-export": { ...runs, out: string, "check-name": string, "head-sha": string },
  list: runs,
  status: runs,
  inspect: runs,
} satisfies Record<string, ParseArgsConfig["options"]>;

function print(json: boolean | undefined, value: unknown, formatted: () => string): void {
  process.stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : formatted());
}

async function main(args: string[]): Promise<number> {
  const [command, ...argv] = args;
  if (command === undefined || command === "--help" || command === "-h") {
    process.stdout.write(help);
    return 0;
  }
  if (command === "--version" || command === "-v") {
    const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    process.stdout.write(`${version}\n`);
    return 0;
  }
  if (!Object.hasOwn(commandOptions, command)) throw new Error(`Unknown command "${command}". Run agent-crew --help.`);

  const options: NonNullable<ParseArgsConfig["options"]> = {
    ...commandOptions[command as keyof typeof commandOptions],
    help: { type: "boolean", short: "h" },
  };
  const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true });
  const str = (key: string) => values[key] as string | undefined;
  const flag = (key: string) => values[key] as boolean | undefined;
  if (flag("help")) {
    process.stdout.write(help);
    return 0;
  }
  const expected = ["run", "status", "inspect", "proof-export"].includes(command) ? 1 : 0;
  if (positionals.length !== expected) {
    throw new Error(`Expected ${expected ? "one argument" : "no arguments"} for "${command}". Run agent-crew --help.`);
  }

  const cwd = resolve(str("cwd") ?? process.cwd());
  const json = flag("json");
  if (command === "init") {
    const { configPath, created } = await initProjectConfig(cwd);
    process.stdout.write(`${created ? "Created" : "Already exists:"} ${configPath}\n`);
    return 0;
  }

  const config = await loadConfig(cwd);
  const runsDir = resolve(cwd, str("runs-dir") ?? config.runsDir);
  switch (command) {
    case "doctor": {
      const result = await diagnose(cwd, config);
      print(json, result, () => formatDiagnosis(result));
      return flag("strict") && (!result.git.ready || result.providers.some(({ ready }) => !ready)) ? 1 : 0;
    }
    case "proof-export": {
      const out = str("out");
      if (!out?.trim()) throw new Error("Provide --out <dir>.");
      const receipt = await readRun(runsDir, positionals[0]);
      if (!receipt) throw new Error(`Unknown run "${positionals[0]}"`);
      const proof = await exportProof(receipt, resolve(cwd, out), str("check-name"), str("head-sha"));
      print(json, proof.receipt, () => `${proof.path}\n`);
      return 0;
    }
    case "roles": {
      const roles = Object.values(config.roles);
      print(json, roles, () => formatRolesList(roles));
      return 0;
    }
    case "list": {
      const receipts = await listRuns(runsDir);
      print(json, receipts, () => formatRunsTable(receipts));
      return 0;
    }
    case "status":
    case "inspect": {
      const receipt = await readRun(runsDir, positionals[0]);
      if (!receipt) throw new Error(`Unknown run "${positionals[0]}"`);
      print(json, receipt, () => formatRunSummary(receipt));
      return 0;
    }
    case "run": {
      const taskText = str("task");
      const taskFile = str("task-file");
      if ((taskText === undefined) === (taskFile === undefined)) {
        throw new Error("Provide exactly one of --task or --task-file.");
      }
      const provider = str("provider");
      if (provider !== undefined && !isProviderFamily(provider)) throw new Error(`Invalid provider "${provider}"`);
      const timeout = str("timeout");
      const timeoutSec = timeout === undefined ? undefined : Number(timeout);
      if (timeout !== undefined && !isPositiveTimeout(timeoutSec)) throw new Error("--timeout must be positive.");
      const task = taskFile === undefined ? taskText! : await readFile(resolve(cwd, taskFile), "utf8");
      if (!task.trim()) throw new Error("Task must contain text.");
      const result = await dispatchRole({
        roleId: positionals[0], task, cwd, config, runsDir, timeoutSec, providerOverride: provider,
        modelOverride: str("model"), threadId: str("thread-id"), projectId: str("project-id"),
        worktree: flag("worktree"), keepWorktree: flag("keep-worktree"),
        verify: str("verify"), proofOut: str("proof-out"), checkName: str("check-name"), headSha: str("head-sha"),
      });
      print(json, result.receipt, () => formatRunSummary(result.receipt));
      return result.receipt.state === "succeeded" ? 0 : 1;
    }
    case "review": {
      const builderProvider = str("builder-provider");
      if (!isProviderFamily(builderProvider)) {
        throw new Error("--builder-provider must be claude, codex, gemini, or custom.");
      }
      const reviewerRoleId = str("role");
      const allowSameProvider = flag("allow-same-provider");
      selectCrossProviderReviewer(builderProvider, config, reviewerRoleId, allowSameProvider);
      const diffFile = str("diff-file");
      const root = diffFile === undefined ? await findGitRoot(cwd) : undefined;
      const diffText = diffFile !== undefined ? await readFile(resolve(cwd, diffFile), "utf8")
        : root ? await captureWorktreeDiff(root, await resolveGitHead(root)) : "";
      const result = await runReview({
        builderProvider, reviewerRoleId, allowSameProvider, diffText, taskSummary: str("task") ?? "",
        cwd, config, runsDir, proofOut: str("proof-out"), headSha: str("head-sha"),
      });
      print(json, result.receipt, () => formatRunSummary(result.receipt));
      return result.receipt.state === "succeeded" ? 0 : 1;
    }
    default:
      throw new Error(`Unknown command "${command}". Run agent-crew --help.`);
  }
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`agent-crew: ${message}\n`);
  process.exitCode = 2;
});
