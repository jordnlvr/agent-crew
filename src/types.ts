export type ProviderFamily = "claude" | "codex" | "gemini" | "custom";

export type RunState = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export type ReviewVerdict = "approve" | "request-changes" | "comment" | "inconclusive";

export interface VerificationResult {
  command: string;
  status: "pass" | "fail" | "error";
  exitCode?: number;
  durationMs: number;
  logFile?: string;
}

export interface RoleDefinition {
  id: string;
  name: string;
  description: string;
  provider: ProviderFamily;
  model: string;
  timeoutSec: number;
  readOnly?: boolean;
  command?: string[];
  promptFile?: string;
  systemPrompt?: string;
}

export interface CrewConfig {
  schemaVersion: 1;
  runsDir: string;
  defaultTimeoutSec: number;
  enforceCrossProviderReview: boolean;
  roles: Record<string, RoleDefinition>;
}

/**
 * SchemaVersion 1 worker status receipt.
 * Compatible with Cloudroom `thread-activity` (`json-folder` mode).
 */
export interface RunStatusReceipt {
  schemaVersion: 1;
  id: string;
  title: string;
  state: RunState;
  updatedAt: string;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  role: string;
  name: string;
  provider: ProviderFamily;
  model: string;
  cwd: string;
  worktreePath?: string;
  worktreeBranch?: string;
  threadId?: string;
  projectId?: string;
  exitCode?: number;
  timedOut?: boolean;
  summary: string;
  reportFile?: string;
  diffFile?: string;
  baseSha?: string;
  headSha?: string;
  diffSha256?: string;
  verification?: VerificationResult;
  reviewVerdict?: ReviewVerdict;
  proofReceiptFile?: string;
  checkName?: string;
}

export interface DispatchOptions {
  roleId: string;
  task: string;
  title?: string;
  cwd: string;
  config: CrewConfig;
  runsDir?: string;
  timeoutSec?: number;
  worktree?: boolean;
  keepWorktree?: boolean;
  threadId?: string;
  projectId?: string;
  modelOverride?: string;
  providerOverride?: ProviderFamily;
  env?: Record<string, string>;
  verify?: string;
  proofOut?: string;
  checkName?: string;
  headSha?: string;
}

export interface ReviewOptions {
  builderProvider: ProviderFamily;
  reviewerRoleId?: string;
  diffText: string;
  taskSummary: string;
  cwd: string;
  config: CrewConfig;
  allowSameProvider?: boolean;
  proofOut?: string;
  headSha?: string;
  runsDir?: string;
  timeoutSec?: number;
  threadId?: string;
  projectId?: string;
}

export interface RunResult {
  receipt: RunStatusReceipt;
  stdout: string;
  stderr: string;
  reportPath: string;
  diffPath?: string;
  statusPath: string;
}
