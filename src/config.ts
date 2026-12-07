import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { CrewConfig, ProviderFamily, RoleDefinition } from "./types.js";

export function isProviderFamily(value: unknown): value is ProviderFamily {
  return value === "claude" || value === "codex" || value === "gemini" || value === "custom";
}

export function isPositiveTimeout(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function getDefaultConfig(cwd: string): CrewConfig {
  const defaultTimeoutSec = 600;
  return {
    schemaVersion: 1,
    runsDir: resolve(cwd, ".agent-crew/runs"),
    defaultTimeoutSec,
    enforceCrossProviderReview: true,
    roles: {
      builder: {
        id: "builder", name: "Builder", description: "Implement the requested change.",
        provider: "codex", model: "gpt-5.3-codex", timeoutSec: defaultTimeoutSec,
      },
      reviewer: {
        id: "reviewer", name: "Reviewer", description: "Review changes for bugs and regressions.",
        provider: "claude", model: "claude-sonnet-4-6", timeoutSec: defaultTimeoutSec, readOnly: true,
      },
      architect: {
        id: "architect", name: "Architect", description: "Evaluate designs and tradeoffs.",
        provider: "claude", model: "claude-opus-4-6", timeoutSec: defaultTimeoutSec, readOnly: true,
      },
      tester: {
        id: "tester", name: "Tester", description: "Verify behavior and reproduce failures.",
        provider: "gemini", model: "gemini-2.5-pro", timeoutSec: defaultTimeoutSec,
      },
    },
  };
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new Error(`${label} must be a non-empty string without NUL characters`);
  }
  return value;
}

function isWithin(root: string, file: string): boolean {
  const rel = relative(root, file);
  return Boolean(rel) && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

export async function resolvePromptFile(cwd: string, file: string): Promise<string> {
  const root = resolve(cwd);
  const target = resolve(root, file);
  const realRoot = await realpath(root);
  if (!isWithin(root, target) && !isWithin(realRoot, target)) {
    throw new Error(`promptFile must resolve within cwd: ${file}`);
  }
  const realFile = await realpath(target);
  if (!isWithin(realRoot, realFile)) {
    throw new Error(`promptFile must resolve within cwd: ${file}`);
  }
  return realFile;
}

export async function loadConfig(cwd: string, explicitPath?: string): Promise<CrewConfig> {
  const configPath = resolve(cwd, explicitPath ?? "agent-crew.json");
  let source: string;
  try {
    source = await readFile(configPath, "utf8");
  } catch (error) {
    if (explicitPath === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return getDefaultConfig(cwd);
    }
    throw error;
  }

  try {
    const raw = object(JSON.parse(source), "Config");
    if (raw.schemaVersion !== 1) throw new Error("schemaVersion must be 1");
    const defaults = getDefaultConfig(cwd);
    const defaultTimeoutSec = raw.defaultTimeoutSec === undefined ? defaults.defaultTimeoutSec : raw.defaultTimeoutSec;
    const enforceCrossProviderReview = raw.enforceCrossProviderReview === undefined
      ? defaults.enforceCrossProviderReview : raw.enforceCrossProviderReview;
    if (!isPositiveTimeout(defaultTimeoutSec)) throw new Error("defaultTimeoutSec must be positive");
    if (typeof enforceCrossProviderReview !== "boolean") {
      throw new Error("enforceCrossProviderReview must be a boolean");
    }

    const roles: Record<string, RoleDefinition> = Object.create(null);
    for (const [id, value] of Object.entries(object(raw.roles, "roles"))) {
      if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) throw new Error(`Invalid role ID: ${id}`);
      const role = object(value, `Role "${id}"`);
      if (role.id !== undefined && role.id !== id) {
        throw new Error(`Role "${id}" must have a matching id`);
      }
      if (!isProviderFamily(role.provider)) throw new Error(`Invalid provider for role "${id}"`);
      const timeoutSec = role.timeoutSec === undefined ? defaultTimeoutSec : role.timeoutSec;
      if (!isPositiveTimeout(timeoutSec)) throw new Error(`Timeout for role "${id}" must be positive`);
      if (role.readOnly !== undefined && typeof role.readOnly !== "boolean") {
        throw new Error(`readOnly for role "${id}" must be a boolean`);
      }
      if (role.systemPrompt !== undefined && typeof role.systemPrompt !== "string") {
        throw new Error(`systemPrompt for role "${id}" must be a string`);
      }
      if (role.description !== undefined && typeof role.description !== "string") {
        throw new Error(`Description for role "${id}" must be a string`);
      }
      if (role.command !== undefined || role.provider === "custom") {
        validateCommand(role.command, id);
      }
      roles[id] = {
        id,
        name: nonEmptyString(role.name === undefined ? id : role.name, `Name for role "${id}"`),
        description: role.description ?? "",
        provider: role.provider,
        model: nonEmptyString(role.model, `Model for role "${id}"`),
        timeoutSec,
        ...(role.readOnly !== undefined && { readOnly: role.readOnly }),
        ...(role.systemPrompt !== undefined && { systemPrompt: role.systemPrompt }),
        ...(role.command !== undefined && { command: role.command as string[] }),
        ...(role.promptFile !== undefined && {
          promptFile: await resolvePromptFile(cwd, nonEmptyString(role.promptFile, "promptFile")),
        }),
      };
    }

    return {
      schemaVersion: 1,
      runsDir: resolve(cwd, nonEmptyString(raw.runsDir === undefined ? defaults.runsDir : raw.runsDir, "runsDir")),
      defaultTimeoutSec,
      enforceCrossProviderReview,
      roles: { ...roles },
    };
  } catch (error) {
    throw new Error(`Invalid config at ${configPath}: ${(error as Error).message}`, { cause: error });
  }
}

export async function initProjectConfig(cwd: string): Promise<{ configPath: string; created: boolean }> {
  const configPath = resolve(cwd, "agent-crew.json");
  const config = { ...getDefaultConfig(cwd), runsDir: ".agent-crew/runs" };
  await mkdir(dirname(configPath), { recursive: true });
  try {
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx" });
    return { configPath, created: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return { configPath, created: false };
    throw error;
  }
}

function validateCommand(value: unknown, roleId: string): asserts value is [string, ...string[]] {
  if (!Array.isArray(value) || typeof value[0] !== "string" || !value[0].trim() ||
      !value.every((arg) => typeof arg === "string" && !arg.includes("\0"))) {
    throw new Error(`Role "${roleId}" requires a command with an executable and optional string arguments`);
  }
}

export function buildProviderInvocation(
  role: RoleDefinition, prompt: string, cwd: string,
): { command: string; args: string[]; stdin?: string } {
  switch (role.provider) {
    case "claude":
      return { command: "claude", args: ["-p", "--model", role.model, "--output-format", "text"], stdin: prompt };
    case "codex":
      return { command: "codex", args: ["exec", "--model", role.model, "-"], stdin: prompt };
    case "gemini":
      return { command: "gemini", args: ["--model", role.model], stdin: prompt };
    case "custom": {
      validateCommand(role.command, role.id);
      const [command, ...args] = role.command.map((arg) =>
        arg.replace(/\{\{(?:model|cwd)\}\}/g, (token) => token === "{{model}}" ? role.model : cwd));
      return { command, args, stdin: prompt };
    }
    default:
      throw new Error(`Invalid provider for role "${role.id}"`);
  }
}
