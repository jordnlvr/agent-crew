import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { RunStatusReceipt } from "./types.js";

export function isGitSha(value: string | undefined): value is string {
  return value !== undefined && /^[a-f0-9]{40}$/i.test(value);
}

export function proofPath(directory: string, id: string): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(id)) throw new Error(`Invalid run ID: ${id}`);
  return join(resolve(directory), `${id}.proof.json`);
}

async function logExcerpt(path: string | undefined): Promise<string | undefined> {
  if (!path) return undefined;
  const file = await open(path, "r").catch(() => undefined);
  if (!file) return undefined;
  try {
    const buffer = Buffer.alloc(512);
    const { bytesRead } = await file.read(buffer);
    return buffer.subarray(0, bytesRead).toString("utf8").trim() || undefined;
  } finally {
    await file.close();
  }
}

export async function exportProof(
  run: RunStatusReceipt, directory: string, checkName?: string, headOverride?: string,
) {
  if (!run.completedAt || !["succeeded", "failed", "cancelled"].includes(run.state)) {
    throw new Error(`Run "${run.id}" has not completed.`);
  }
  const headSha = headOverride ?? run.headSha;
  if (!isGitSha(headSha)) throw new Error("Proof requires a 40-character Git HEAD SHA. Supply --head-sha explicitly.");
  const common = {
    schemaVersion: 1, id: run.id, producer: "agent-crew",
    headSha: headSha.toLowerCase(), observedAt: run.completedAt,
  };
  const verification = run.verification;
  const receipt = run.reviewVerdict ? {
    ...common, kind: "review", reviewer: run.role, provider: run.provider, model: run.model,
    verdict: run.reviewVerdict, summary: run.summary.replace(/\s+/g, " ").trim(),
  } : {
    ...common, kind: "check", name: checkName ?? run.checkName ?? (verification ? "verify" : run.role),
    status: run.state === "succeeded" ? "pass"
      : run.state === "cancelled" ? "skipped"
      : run.timedOut ? "error"
      : verification && verification.status !== "pass" ? verification.status
      : verification || run.exitCode === undefined || run.exitCode === 0 ? "error" : "fail",
    command: verification?.command,
    exitCode: verification ? verification.exitCode : run.exitCode,
    durationMs: verification?.durationMs ?? run.durationMs,
    logExcerpt: await logExcerpt(verification?.logFile),
    metadata: { role: run.role, provider: run.provider, model: run.model },
  };
  if ("name" in receipt && !receipt.name?.trim()) throw new Error("--check-name must contain text.");
  const path = proofPath(directory, run.id);
  const temporary = `${path}.${randomUUID()}.tmp`;
  await mkdir(directory, { recursive: true });
  try {
    await writeFile(temporary, `${JSON.stringify(receipt, null, 2)}\n`);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
  return { path, receipt };
}
