import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, extname, resolve } from "node:path";
import { buildProviderInvocation } from "./config.js";
import { runWorker } from "./runner.js";
import type { CrewConfig, ProviderFamily } from "./types.js";

const windows = process.platform === "win32";

async function findExecutable(command: string, cwd: string): Promise<string | undefined> {
  const explicit = command.includes("/") || (windows && /[\\:]/.test(command));
  const directories = explicit ? [""] : (process.env.PATH ?? "").split(delimiter);
  const extensions = windows && !extname(command)
    ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";") : [""];
  for (const directory of directories) {
    for (const extension of extensions) {
      const path = resolve(cwd, directory.replace(/^"|"$/g, ""), command + extension);
      try {
        if (!(await stat(path)).isFile()) continue;
        await access(path, windows ? constants.F_OK : constants.X_OK);
        return path;
      } catch {
        // Continue searching PATH.
      }
    }
  }
  return undefined;
}

async function probe(command: string, cwd: string) {
  const path = await findExecutable(command, cwd);
  if (!path) return { ready: false, error: "Executable not found." };
  const batch = windows && /\.(cmd|bat)$/i.test(path);
  // cmd expands percent expressions even inside quotes. Reject those paths before invoking it.
  if (batch && /[%!\r\n"]/.test(path)) return { path, ready: false, error: "Unsafe batch path." };
  try {
    const invocation = batch
      ? { command: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/v:off", "/c", `""${path}" --version"`] }
      : { command: path, args: ["--version"] };
    const result = await runWorker(invocation, cwd, process.env, 5, { windowsVerbatimArguments: batch });
    if (result.timedOut) return { path, ready: false, error: "--version timed out after 5s." };
    if (result.error || result.exitCode !== 0) {
      return { path, ready: false, error: result.error ?? `--version failed (${result.exitCode ?? result.signal ?? "unknown exit"}).` };
    }
    const version = (result.stdout.trim() || result.stderr.trim()).split(/\r?\n/, 1)[0].slice(0, 512);
    return { path, ready: true, version: version || undefined };
  } catch (error) {
    return { path, ready: false, error: (error as Error).message };
  }
}

export async function diagnose(cwd: string, config: CrewConfig) {
  const groups = new Map<string, { provider: ProviderFamily; command: string; roles: string[] }>();
  for (const role of Object.values(config.roles)) {
    // Probe the executable only. Configured arguments may start a model.
    const { command } = buildProviderInvocation(role, "", cwd);
    const key = JSON.stringify([role.provider, windows ? command.toLowerCase() : command]);
    const group = groups.get(key);
    if (group) group.roles.push(role.id);
    else groups.set(key, { provider: role.provider, command, roles: [role.id] });
  }
  const [git, providers] = await Promise.all([
    probe("git", cwd),
    Promise.all([...groups.values()].map(async (group) => {
      const { path: resolvedPath, ...result } = await probe(group.command, cwd);
      return { ...group, resolvedPath, ...result };
    })),
  ]);
  return { schemaVersion: 1, platform: process.platform, nodeVersion: process.version, cwd, git, providers };
}

export function formatDiagnosis(diagnosis: Awaited<ReturnType<typeof diagnose>>): string {
  const format = (entry: { ready: boolean; version?: string; error?: string }) =>
    entry.ready ? `ready${entry.version ? ` (${entry.version})` : ""}` : entry.error;
  return [
    `Node ${diagnosis.nodeVersion} on ${diagnosis.platform} in ${diagnosis.cwd}`,
    `git: ${format(diagnosis.git)}`,
    ...diagnosis.providers.map((entry) =>
      `${entry.provider}/${entry.command} [${entry.roles.join(", ")}]: ${format(entry)}`),
    "",
  ].join("\n");
}
