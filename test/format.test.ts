import assert from "node:assert/strict";
import { test } from "node:test";

import { formatRolesList, formatRunsTable, formatRunSummary } from "../dist/format.js";
import type { RoleDefinition, RunStatusReceipt } from "../src/types.js";

function receipt(overrides: Partial<RunStatusReceipt> = {}): RunStatusReceipt {
  return {
    schemaVersion: 1,
    id: "run-1",
    title: "Handle missing files",
    state: "running",
    updatedAt: "2026-01-01T00:00:00Z",
    startedAt: "2026-01-01T00:00:00Z",
    role: "builder",
    name: "Builder",
    provider: "codex",
    model: "test-model",
    cwd: "/repo",
    summary: "Checked the error path.",
    ...overrides,
  };
}

const states = [
  ["queued", "QUEUED"],
  ["running", "RUNNING"],
  ["succeeded", "PASS"],
  ["failed", "FAIL"],
  ["cancelled", "CANCELLED"],
] as const;

for (const [state, badge] of states) {
  test(`formats ${state} in the summary and table`, () => {
    const run = receipt({ state });
    assert.ok(formatRunSummary(run).startsWith(`[${badge}] run-1  Handle missing files\n`));
    const row = formatRunsTable([run]).trimEnd().split("\n")[1];
    assert.deepEqual(row.split(/ {2,}/), [
      "run-1", badge, "builder", "codex/test-model", "-", "Handle missing files",
    ]);
  });
}

test("summary includes timing, worktree metadata, and paths when present", () => {
  const run = receipt({
    state: "failed",
    timedOut: true,
    durationMs: 130_000,
    worktreePath: "/worktrees/run 1",
    worktreeBranch: "crew/run-1",
    reportFile: "/runs/run-1.md",
    diffFile: "/runs/run-1.diff",
  });
  assert.deepEqual(formatRunSummary(run).trimEnd().split("\n"), [
    "[FAIL] run-1  Handle missing files",
    "Role: builder (codex/test-model)",
    "Duration: 2m 10s",
    "CWD: /repo",
    "Worktree: /worktrees/run 1",
    "Branch: crew/run-1",
    "Timed out: yes",
    "Report: /runs/run-1.md",
    "Diff: /runs/run-1.diff",
    "Summary: Checked the error path.",
  ]);
});

test("summary omits absent optional fields and gives sub-minute durations", () => {
  const run = receipt({ durationMs: 1_420, timedOut: false, summary: "" });
  assert.equal(formatRunSummary(run), [
    "[RUNNING] run-1  Handle missing files",
    "Role: builder (codex/test-model)",
    "Duration: 1.4s",
    "CWD: /repo",
    "",
  ].join("\n"));
  assert.match(formatRunSummary(receipt({ durationMs: 0 })), /^Duration: 0s$/m);
});

test("formats empty run and role lists", () => {
  assert.equal(formatRunsTable([]), "No runs recorded yet.\n");
  assert.equal(formatRolesList([]), "No roles configured.\n");
});

test("table aligns titles and truncates long titles at a grapheme boundary", () => {
  const title = "e\u0301".repeat(90);
  const runs = [
    receipt({ title, durationMs: 1_420 }),
    receipt({ id: "run-22", state: "cancelled", title: "Short title" }),
  ];
  const [header, first, second] = formatRunsTable(runs).trimEnd().split("\n");
  const titleStart = header.indexOf("Title");
  assert.deepEqual(header.split(/ {2,}/), [
    "ID", "State", "Role", "Provider/Model", "Duration", "Title",
  ]);
  assert.equal(first.slice(titleStart), "e\u0301".repeat(47) + "…");
  assert.equal(second.slice(titleStart), "Short title");
  assert.match(first, /  1\.4s  /);
});

test("normalizes line breaks, controls, and terminal escapes in titles and summaries", () => {
  const run = receipt({
    title: "Fix\r\n\x1b[31mpath\x1b[0m\tchecks",
    summary: "First\x00part\u2028second\u2029part\x1b]0;window title\x07\x85done\u202e",
  });
  const summary = formatRunSummary(run).trimEnd().split("\n");
  const table = formatRunsTable([run]).trimEnd().split("\n");
  assert.equal(summary.length, 5);
  assert.equal(summary[0], "[RUNNING] run-1  Fix path checks");
  assert.equal(summary[4], "Summary: First part second part done");
  assert.equal(table.length, 2);
  assert.ok(table[1].endsWith("Fix path checks"));
});

test("role list shows access badges, timeouts, and aligned single-line descriptions", () => {
  const builder: RoleDefinition = {
    id: "builder",
    name: "Builder",
    description: "Implements changes.",
    provider: "codex",
    model: "test-model",
    timeoutSec: 180,
  };
  const reviewer: RoleDefinition = {
    id: "reviewer",
    name: "Code reviewer",
    description: "Reviews\r\nchanges\x07in scope.",
    provider: "claude",
    model: "test-reviewer",
    timeoutSec: 60,
    readOnly: true,
  };
  const [header, first, second] = formatRolesList([builder, reviewer]).trimEnd().split("\n");
  const descriptionStart = header.indexOf("Description");
  assert.deepEqual(first.split(/ {2,}/), [
    "builder", "Builder", "codex/test-model", "180s", "Read/write", "Implements changes.",
  ]);
  assert.deepEqual(second.split(/ {2,}/), [
    "reviewer", "Code reviewer", "claude/test-reviewer", "60s", "[READ ONLY]", "Reviews changes in scope.",
  ]);
  assert.equal(first.slice(descriptionStart), "Implements changes.");
  assert.equal(second.slice(descriptionStart), "Reviews changes in scope.");
});
