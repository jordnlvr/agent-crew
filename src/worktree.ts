import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

async function canonicalPath(target: string): Promise<string> {
  const abs = resolve(target);
  const tail: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const base = await realpath(cursor);
      return tail.length ? join(base, ...tail.reverse()) : base;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return abs;
      tail.push(cursor.slice(parent.length).replace(/^[/\\]+/, ""));
      cursor = parent;
    }
  }
}

const exec = promisify(execFile);

export function gitEnvironment(overrides?: Record<string, string>): NodeJS.ProcessEnv {
  const env = { ...process.env, ...overrides };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX"]) {
    delete env[name];
  }
  return env;
}

function git(cwd: string, args: string[], env = gitEnvironment()) {
  return exec("git", args, { cwd, env, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
}

export async function findGitRoot(cwd: string): Promise<string | undefined> {
  try {
    return (await git(cwd, ["rev-parse", "--show-toplevel"])).stdout.trimEnd();
  } catch {
    return undefined;
  }
}

export async function resolveGitHead(cwd: string): Promise<string | undefined> {
  try {
    return (await git(cwd, ["rev-parse", "--verify", "HEAD"])).stdout.trim();
  } catch {
    return undefined;
  }
}

export async function createWorktree(
  repoDir: string, runId: string,
): Promise<{ worktreePath: string; branch: string; baseCommit: string }> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(runId)) throw new Error(`Invalid run ID: ${runId}`);
  const worktreePath = join(tmpdir(), `agent-crew-wt-${runId}`);
  const branch = `agent-crew/${runId}`;
  const baseCommit = (await git(repoDir, ["rev-parse", "--verify", "HEAD"])).stdout.trim();
  await git(repoDir, ["-c", "core.logAllRefUpdates=true", "worktree", "add", "-b", branch, worktreePath, baseCommit]);
  return { worktreePath, branch, baseCommit };
}

export async function captureWorktreeDiff(
  worktreePath: string, baseCommit?: string, ignoredPaths: string[] = [],
): Promise<string> {
  const root = await findGitRoot(worktreePath);
  if (!root) throw new Error(`Cannot find Git worktree for ${worktreePath}`);
  const existingObjects = resolve(root, (await git(root, ["rev-parse", "--git-path", "objects"])).stdout.trimEnd());
  const directory = await mkdtemp(join(tmpdir(), "agent-crew-index-"));
  const objects = join(directory, "objects");
  const env = { ...gitEnvironment(), GIT_INDEX_FILE: join(directory, "index"), GIT_OBJECT_DIRECTORY: objects };
  try {
    // Keep both the temporary index and any blobs written by git add outside the repository.
    await mkdir(join(objects, "info"), { recursive: true });
    await writeFile(join(objects, "info", "alternates"), `${existingObjects}\n`);
    if (baseCommit) await git(root, ["read-tree", baseCommit], env);
    // Keep progress artifacts out of patches even when the project does not gitignore them.
    const realRoot = await canonicalPath(root);
    const exclusions: string[] = [];
    for (const file of ignoredPaths) {
      const rel = relative(realRoot, await canonicalPath(file));
      if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) continue;
      exclusions.push(`:(exclude,literal)${rel.split(sep).join("/")}`);
    }
    const paths = [".", ...exclusions];
    await git(root, ["add", "-A", "--", ...paths], env);
    const args = ["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "--no-color"];
    if (baseCommit) args.push(baseCommit);
    return (await git(root, [...args, "--", ...paths], env)).stdout;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function removeWorktree(
  repoDir: string, worktreePath: string, branch: string, baseCommit?: string,
): Promise<void> {
  if (!/^agent-crew\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(branch)) return;
  try {
    const ref = `refs/heads/${branch}`;
    const initialCommit = baseCommit ??
      (await git(repoDir, ["reflog", "show", "--format=%H", ref]).catch(() => undefined))
        ?.stdout.trim().split("\n").at(-1);
    await git(repoDir, ["worktree", "remove", "--force", "--", worktreePath]);
    if (initialCommit) {
      // A worker commit (or concurrent ref update) leaves the branch available for recovery.
      await git(repoDir, ["update-ref", "-d", ref, initialCommit]);
    }
  } catch {
    // Cleanup is best effort. Git preserves a branch that moved away from its base.
  }
}
