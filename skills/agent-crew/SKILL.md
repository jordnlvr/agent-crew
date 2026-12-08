---
name: agent-crew
description: Dispatch scoped coding tasks to specialist roles, review diffs across provider families, and inspect agent-crew receipts from Claude Code, Codex, Gemini, or Cloudroom.
---

# agent-crew

Use this skill from the project root. The selected provider CLIs must be installed and authenticated in the environment where the worker runs. In Cloudroom, check the thread environment because a cloud worker uses its own filesystem and tools.

```sh
npx --yes --package=@jordnlvr/agent-crew@0.2.0 -- agent-crew doctor --json
npm install -g @jordnlvr/agent-crew
```

Run `agent-crew doctor --strict` to require Git and the configured CLI version probes to succeed. Doctor runs no model prompts.

## Dispatch

Run `agent-crew init` in a new project and `agent-crew roles` to see the configured providers, models, and timeouts. Start with a brief that names the scope, allowed files, expected output, and acceptance checks.

- **Architect** reviews the plan before code changes. Run `agent-crew run architect --task "Review the proposed module boundaries and specify acceptance checks"`.
- **Builder** implements a scoped change. Run `agent-crew run builder --worktree --task "Handle missing input files and verify the exit code"`. Identify the required base commit in the brief when it matters.
- **Tester** exercises the changed behavior. Run `agent-crew run tester --worktree --task "Add a subprocess regression test for missing input files"` from a checkout containing the change under test.

Use `--timeout` to bound the worker and its optional `--verify <command>` shell check. Verification runs after a successful worker exit in the same checkout. Use `--runs-dir` to direct artifacts to a shared receipt directory.

## Review and receipts

1. Read the builder receipt for the actual provider and capture the proposed diff. Run `agent-crew review --builder-provider codex` for a Codex-built change. Verify the review input includes the builder's changes if they were made in a separate worktree. See `agent-crew review --help` for the supported inputs.
2. Keep `enforceCrossProviderReview` enabled. If no eligible reviewer is configured, select a different provider family. Check `reviewVerdict` for an explicit `approve`.
3. Use `agent-crew list`, `agent-crew status <id>`, and `agent-crew inspect <id>` to find the run, read its status, and inspect its artifacts. Use `--json` for structured output. Open `<id>.status.json` for state, provider, model, timing, and artifact paths. Read sibling `<id>.md` for the report and `<id>.diff` when a diff is available.

From the committed PR checkout, use a policy that requires the named check and allows producer `agent-crew`. Save proof outside the checkout or in a Git-ignored path.

```sh
agent-crew run tester --task "Inspect the test setup without editing files" --verify "npm test" --check-name test --proof-out ../receipts
agent-crew review --builder-provider codex --diff-file ../pr.diff --proof-out ../receipts
npx --yes @jordnlvr/pr-proof-gate@0.1.0 verify --head HEAD --policy ./proof-policy.json --receipts ../receipts
```

`--proof-out <dir>` writes a v1 check or review receipt. Use `agent-crew proof-export <runId> --out <dir>` for a completed run. Use `--head-sha` only to supply the full commit SHA the evidence applies to when the recorded Git HEAD is unavailable.

## Cloudroom live sidebar

Set `runsDir` in `agent-crew.json` to a directory the Cloudroom server host can read. In the installed **Subagents & Loops** panel settings, set **External worker feed** (`externalMode`) to `json-folder` and **External runs folder** (`externalRunsDir`) to that directory's absolute path on the server host. If the worker runs on a separate host, make the receipt directory available there and point the server setting to the host-visible copy. Keep the receipt and its artifact files together. Use **This thread** or **Project** to see matching workers. [Cloudroom thread-activity plugin](https://github.com/jordnlvr/cloudroom-plugins/tree/main/room-plugin-thread-activity#external-worker-settings)
