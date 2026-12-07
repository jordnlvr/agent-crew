import type { RoleDefinition, RunStatusReceipt } from "./types.js";

export function formatRunSummary(receipt: RunStatusReceipt): string {
  return `${receipt.id} [${receipt.state}] ${receipt.title}\n`;
}

export function formatRunsTable(receipts: RunStatusReceipt[]): string {
  return receipts.map(formatRunSummary).join("");
}

export function formatRolesList(roles: RoleDefinition[]): string {
  return roles.map((r) => `${r.id} (${r.provider}/${r.model})`).join("\n") + "\n";
}
