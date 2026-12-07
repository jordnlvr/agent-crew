# agent-crew

[![CI](https://github.com/jordnlvr/agent-crew/actions/workflows/ci.yml/badge.svg)](https://github.com/jordnlvr/agent-crew/actions/workflows/ci.yml)
[![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node 22+](https://img.shields.io/badge/node-22%2B-339933.svg)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/runtime%20dependencies-0-brightgreen.svg)](package.json)

A single-model build-and-review loop grades its own work. The same model can repeat the assumptions that caused the bug. A tmux-only orchestrator ties worker management to a terminal multiplexer and leaves native Windows teams without a common workflow.

`agent-crew` dispatches specialist roles to Claude Code, Codex, and Gemini on Windows, macOS, and Linux. It can isolate changes in Git worktrees, terminate timed-out process trees, and require a different provider family for code review.

## Quickstart

Install Node.js 22 or newer and Git. Install and authenticate the provider CLIs used by your roles, and make them available on `PATH`. Run these commands from a Git repository.

```sh
npx agent-crew init
npx agent-crew roles
npx agent-crew run builder --worktree --task "Handle missing input files and test the exit code"
npx agent-crew review --builder-provider codex
```

Use the builder's actual provider from its receipt for `--builder-provider`. Ensure the review receives the proposed diff, especially if the builder ran in a separate worktree. Use `npx agent-crew review --help` to see the review input options, then read the reviewer report for its verdict.

The starter roles cover [implementation](roles/builder.md), [code review](roles/reviewer.md), [architecture](roles/architect.md), and [integration testing](roles/tester.md). The [Agent Skill](skills/agent-crew/SKILL.md) gives Claude Code, Codex, Gemini, and Cloudroom agents a repeatable dispatch and review workflow.

## Architecture

- **Zero runtime dependencies.** The orchestrator uses Node.js built-ins. Git and the configured provider CLIs run as external tools.
- **Cross-provider review.** With enforcement enabled, `review` requires a reviewer from a different provider family. `--allow-same-provider` explicitly bypasses that check.
- **Isolated Git worktrees.** `--worktree` gives the worker its own checkout and branch. Use the captured diff to inspect or transfer the proposed changes.
- **Hard process-tree timeout.** The watchdog uses `taskkill /T /F` on Windows and escalates from `SIGTERM` to `SIGKILL` for the worker process group on macOS and Linux.
- **Run artifacts.** A versioned `<id>.status.json` receipt carries state, worker identity, timing, and metadata. The sibling `<id>.md` holds the worker report. Changes captured as a diff are written to `<id>.diff`.

### Cloudroom Live Sidebar Integration

In the [Cloudroom plugins repository](https://github.com/jordnlvr/cloudroom-plugins), the [`thread-activity` plugin](https://github.com/jordnlvr/cloudroom-plugins/tree/main/room-plugin-thread-activity#external-worker-settings) can show runs under **Subagents & Loops**. Set **External worker feed** (`externalMode`) to `json-folder`. Set **External runs folder** (`externalRunsDir`) to the absolute path on the Cloudroom server host that contains the files from `runsDir`. For a worker running elsewhere, the server needs access to those files.

Keep each receipt, report, and diff in the same folder and give them the same ID stem. The plugin matches a run to its thread ID first, then uses its project ID or working directory for project matching.

## Configuration

`agent-crew init` scaffolds `agent-crew.json`. This example shows a Codex builder and a Claude reviewer. Use model IDs or aliases accepted by your installed provider CLIs. Keep each `promptFile` pointed at the corresponding role contract.

```json
{
  "schemaVersion": 1,
  "runsDir": ".agent-crew/runs",
  "defaultTimeoutSec": 600,
  "enforceCrossProviderReview": true,
  "roles": {
    "builder": {
      "id": "builder",
      "name": "Builder",
      "description": "Implement and verify a scoped change.",
      "provider": "codex",
      "model": "gpt-5.2-codex",
      "timeoutSec": 600,
      "promptFile": "roles/builder.md"
    },
    "reviewer": {
      "id": "reviewer",
      "name": "Reviewer",
      "description": "Review the proposed diff and issue a verdict.",
      "provider": "claude",
      "model": "sonnet",
      "timeoutSec": 300,
      "readOnly": true,
      "promptFile": "roles/reviewer.md"
    }
  }
}
```

## CLI reference

Prefix each command with `npx agent-crew`.

- `init` scaffolds project configuration and starter roles.
- `roles` shows role IDs, provider/model, timeouts, and access.
- `run <role> --task "<brief>"` dispatches a role. Add `--worktree` for an isolated checkout or `--timeout <seconds>` to override the time limit.
- `review --builder-provider <provider>` dispatches an independent reviewer. Supply the actual builder provider to enforce cross-provider review.
- `status <id>` shows the current status for one run.
- `list` lists recorded runs.
- `inspect <id>` shows details for a recorded run and its artifacts.

Use `--runs-dir <path>` to override the configured receipt directory and `--json` where supported for structured output. Use `--help` to see available flags and `--version` to see the installed version.
