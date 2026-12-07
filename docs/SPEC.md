# agent-crew — Architecture & Worker Contract

`agent-crew` is a zero-runtime-dependency, cross-platform (Windows + macOS + Linux) TypeScript CLI for orchestrating specialist coding agents across Claude, Codex, and Gemini with isolated git worktrees, hard timeout watchdogs, mandatory cross-provider code review, and Cloudroom-compatible `*.status.json` receipts.

## Core Design Rules

1. **Zero runtime dependencies:** Use Node 22+ built-ins only (`node:child_process`, `node:fs`, `node:path`, `node:os`, `node:crypto`, `node:util`, `node:test`, `node:assert/strict`).
2. **True cross-platform execution:** Zero `tmux`, zero POSIX-only shell assumptions. Clean process-tree teardown on both Windows (`taskkill /PID <pid> /T /F`) and POSIX (`SIGTERM` → `SIGKILL` process group).
3. **Cross-provider review enforcement:** Never let the same model family grade its own code unless `--allow-same-provider` is explicitly passed.
4. **Cloudroom ecosystem compatibility:** Emit `<id>.status.json` (with `schemaVersion: 1`, `id`, `title`, `state`, `updatedAt`, `role`, `name`, `provider`, `model`, `cwd`, `summary`, `durationMs`, optional `threadId`/`projectId`) plus sibling `<id>.md` and `<id>.diff` files readable directly by `jordnlvr/cloudroom-plugins` (`thread-activity` `json-folder` mode).
5. **Real subprocess tests:** Integration tests spawn real Node worker scripts (fast success, nonzero exit failure, timeout watchdog kill, real `git worktree` diff capture, cross-provider review gate).
6. **ESM `.js` extensions:** All relative TypeScript imports must use `.js` extensions (`moduleResolution: NodeNext`).

## Module Ownership

- `src/types.ts` — Shared immutable contract (already on `main`).
- `src/config.ts` — Load/validate `agent-crew.json` (plus default built-in starter roles & `agent-crew init` scaffolding), load role markdown prompt files, resolve provider command templates (`claude`, `codex`, `gemini`, `custom`).
- `src/worktree.ts` — Safe isolated `git worktree` creation, diff capture (`git diff`), and clean worktree/branch teardown.
- `src/runner.ts` — Subprocess launcher with streaming capture, hard timeout watchdog, cross-platform process-tree kill, atomic status receipt writes (`<id>.status.json`, `<id>.md`, `<id>.diff`), and `selectCrossProviderReviewer` + `runReview` enforcement.
- `src/cli.ts` — Executable CLI (`#!/usr/bin/env node`): `init`, `roles`, `run`, `review`, `status`, `list`, `inspect` with `--json`, `--worktree`, `--timeout`, `--runs-dir`, `--allow-same-provider`, `--help`, `--version`.
- `src/index.ts` — Public library exports.
- `src/format.ts` — Crisp terminal/Markdown formatting helpers for run tables, single-run status summaries, and review verdicts (`formatRunSummary`, `formatRunsTable`, `formatRolesList`).
- `roles/*.md` — Default starter specialist role contracts (`builder.md`, `reviewer.md`, `architect.md`, `tester.md`).
- `skills/agent-crew/SKILL.md` — Drop-in Agent Skill for Claude Code, Codex, Gemini, and Cloudroom.
- `README.md` — Sharp, engineering-first open-source README.
