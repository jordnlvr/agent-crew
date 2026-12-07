---
name: agent-crew
description: Dispatch scoped coding tasks to specialist roles, review diffs across provider families, and inspect agent-crew receipts from Claude Code, Codex, Gemini, or Cloudroom.
---

# agent-crew

Use this skill from the project root. The selected provider CLIs must be installed and authenticated in the environment where the worker runs. In Cloudroom, check the thread environment because a cloud worker uses its own filesystem and tools.

## Dispatch

Run `agent-crew init` in a new project and `agent-crew roles` to see the configured providers, models, and timeouts. Start with a brief that names the scope, allowed files, expected output, and acceptance checks.

- **Architect** reviews the plan before code changes. Run `agent-crew run architect --task "Review the proposed module boundaries and specify acceptance checks"`.
- **Builder** implements a scoped change. Run `agent-crew run builder --worktree --task "Handle missing input files and verify the exit code"`. Identify the required base commit in the brief when it matters.
- **Tester** exercises the changed behavior. Run `agent-crew run tester --worktree --task "Add a subprocess regression test for missing input files"` from a checkout containing the change under test.

Use `npx agent-crew` if the executable is installed locally. Use `--timeout` to bound the run and `--runs-dir` to direct its artifacts to a shared receipt directory.

## Review and receipts

1. Read the builder receipt for the actual provider and capture the proposed diff. Run `agent-crew review --builder-provider codex` for a Codex-built change. Verify the review input includes the builder's changes if they were made in a separate worktree. See `agent-crew review --help` for the supported inputs.
2. Keep `enforceCrossProviderReview` enabled. If no eligible reviewer is configured, select a different provider family. Accept the reviewer report only when its explicit verdict is `PASS`. A successful worker process alone proves execution.
3. Use `agent-crew list`, `agent-crew status <id>`, and `agent-crew inspect <id>` to find the run, read its status, and inspect its artifacts. Use `--json` for structured output. Open `<id>.status.json` for state, provider, model, timing, and artifact paths. Read sibling `<id>.md` for the report and `<id>.diff` when a diff is available.

## Cloudroom live sidebar

Set `runsDir` in `agent-crew.json` to a directory the Cloudroom server host can read. In the installed **Subagents & Loops** panel settings, set **External worker feed** (`externalMode`) to `json-folder` and **External runs folder** (`externalRunsDir`) to that directory's absolute path on the server host. If the worker runs on a separate host, make the receipt directory available there and point the server setting to the host-visible copy. Keep the receipt and its artifact files together. Use **This thread** or **Project** to see matching workers. [Cloudroom thread-activity plugin](https://github.com/jordnlvr/cloudroom-plugins/tree/main/room-plugin-thread-activity#external-worker-settings)
