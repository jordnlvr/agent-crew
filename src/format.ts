import type { RoleDefinition, RunStatusReceipt } from "./types.js";

const stateBadges: Record<RunStatusReceipt["state"], string> = {
  queued: "QUEUED",
  running: "RUNNING",
  succeeded: "PASS",
  failed: "FAIL",
  cancelled: "CANCELLED",
};

const titleLimit = 48;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function singleLine(value: string): string {
  return value
    // Remove terminal control sequences before folding remaining controls.
    .replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ")
    .trim();
}

function truncateTitle(title: string): string {
  const segments = [];
  for (const { segment } of graphemes.segment(title)) {
    if (segments.length === titleLimit) {
      return segments.slice(0, -1).join("") + "…";
    }
    segments.push(segment);
  }
  return segments.join("");
}

function formatDuration(durationMs?: number): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) {
    return "-";
  }

  const tenths = Math.round(durationMs / 100);
  if (tenths < 600) {
    return `${tenths / 10}s`;
  }

  const seconds = Math.round(durationMs / 1_000);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function formatTable(headers: string[], rows: string[][]): string {
  const cells = [headers, ...rows];
  const widths = headers.map((header, index) =>
    rows.reduce((width, row) => Math.max(width, row[index].length), header.length),
  );

  return cells.map((row) =>
    row.map((cell, index) =>
      index === headers.length - 1 ? cell : cell.padEnd(widths[index]),
    ).join("  ").trimEnd(),
  ).join("\n") + "\n";
}

export function formatRunSummary(receipt: RunStatusReceipt): string {
  const title = singleLine(receipt.title);
  const summary = singleLine(receipt.summary);
  const lines = [
    `[${receipt.reviewVerdict?.toUpperCase() ?? stateBadges[receipt.state]}] ${singleLine(receipt.id)}${title ? `  ${title}` : ""}`,
    `Role: ${singleLine(receipt.role)} (${singleLine(receipt.provider)}/${singleLine(receipt.model)})`,
    `Duration: ${formatDuration(receipt.durationMs)}`,
    `CWD: ${singleLine(receipt.cwd)}`,
  ];

  if (receipt.worktreePath) lines.push(`Worktree: ${singleLine(receipt.worktreePath)}`);
  if (receipt.worktreeBranch) lines.push(`Branch: ${singleLine(receipt.worktreeBranch)}`);
  if (receipt.timedOut) lines.push("Timed out: yes");
  if (receipt.reportFile) lines.push(`Report: ${singleLine(receipt.reportFile)}`);
  if (receipt.diffFile) lines.push(`Diff: ${singleLine(receipt.diffFile)}`);
  if (receipt.verification) lines.push(`Verification: ${receipt.verification.status}`);
  if (receipt.reviewVerdict) lines.push(`Review verdict: ${receipt.reviewVerdict}`);
  if (receipt.proofReceiptFile) lines.push(`Proof: ${singleLine(receipt.proofReceiptFile)}`);
  if (summary) lines.push(`Summary: ${summary}`);

  return lines.join("\n") + "\n";
}

export function formatRunsTable(receipts: RunStatusReceipt[]): string {
  if (receipts.length === 0) return "No runs recorded yet.\n";

  return formatTable(
    ["ID", "State", "Role", "Provider/Model", "Duration", "Title"],
    receipts.map((receipt) => [
      singleLine(receipt.id),
      receipt.reviewVerdict?.toUpperCase() ?? stateBadges[receipt.state],
      singleLine(receipt.role),
      `${singleLine(receipt.provider)}/${singleLine(receipt.model)}`,
      formatDuration(receipt.durationMs),
      truncateTitle(singleLine(receipt.title)),
    ]),
  );
}

export function formatRolesList(roles: RoleDefinition[]): string {
  if (roles.length === 0) return "No roles configured.\n";

  return formatTable(
    ["ID", "Name", "Provider/Model", "Timeout", "Access", "Description"],
    roles.map((role) => [
      singleLine(role.id),
      singleLine(role.name),
      `${singleLine(role.provider)}/${singleLine(role.model)}`,
      `${role.timeoutSec}s`,
      role.readOnly ? "[READ ONLY]" : "Read/write",
      singleLine(role.description),
    ]),
  );
}
