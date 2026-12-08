# agent-crew

Dispatch coding tasks across Claude, Codex, Gemini, or custom commands. Requires Node 22+ and has zero runtime npm dependencies.

## Install and check readiness

```sh
npx --yes --package=@jordnlvr/agent-crew@0.2.0 -- agent-crew doctor --json
npm install -g @jordnlvr/agent-crew
agent-crew init
agent-crew roles
```

`doctor [--cwd <dir>] [--json] [--strict]` checks Git and each configured provider executable with a bounded `--version` probe. It checks executable availability and version, without making model calls or checking sign-in. With `--strict`, any failed probe returns exit code 1.

Edit `agent-crew.json` to set role models, timeouts, and custom commands such as `["my-runner", "--model", "{{model}}"]` for the `custom` provider.

## Run and review

```sh
agent-crew run builder --worktree --task "Handle empty config files and add regression tests"
agent-crew review --builder-provider codex --diff-file path/to/builder.diff
```

`--worktree` runs the worker in an isolated checkout. `--verify <command>` runs an explicit shell command in the worker's checkout after a successful worker exit, within the same timeout. Failure fails the run. Verification output and timing are recorded in the run's artifacts.

Cross-provider review is enforced by default. Start reviewer output with `PASS`, `FAIL`, or `COMMENT` to issue an explicit verdict. A successful review process can still report requested changes or an inconclusive verdict. Inspect `reviewVerdict` in the run status.

Use `list`, `status <runId>`, or `inspect <runId>` to find the report and any captured diff. The `<runId>.status.json` format stays at schema version 1 for Cloudroom's [thread-activity feed](https://github.com/jordnlvr/cloudroom-plugins/tree/main/room-plugin-thread-activity#external-worker-settings).

## Verify receipts against a PR commit

From the committed PR checkout, use a role that leaves the checkout intact. Put the receipt directory outside the checkout or in a Git-ignored path. Save this policy as `proof-policy.json`.

```json
{
  "schemaVersion": 1,
  "requiredChecks": [{ "name": "test" }],
  "requireReview": { "enabled": true, "requireDistinctProviderFrom": "codex" },
  "trustedProducers": ["agent-crew"]
}
```

```sh
agent-crew run tester --task "Inspect the test setup without editing files" --verify "npm test" --check-name test --proof-out ../receipts
agent-crew review --builder-provider codex --diff-file ../pr.diff --proof-out ../receipts
npx --yes @jordnlvr/pr-proof-gate@0.1.0 verify --head HEAD --policy ./proof-policy.json --receipts ../receipts
```

`--proof-out <dir>` writes a v1 check or review receipt. A check defaults to the name `verify` with `--verify` and to the role ID otherwise. Without `--verify`, it reports the worker run outcome.

Use `agent-crew proof-export <runId> --out <dir>` to regenerate a receipt from a completed run. It accepts `--runs-dir`, `--check-name`, `--head-sha`, and `--json`. If no Git HEAD was recorded, supply the full SHA of the commit the evidence applies to with `--head-sha`. For commit-bound evidence, run checks and review the matching diff on the committed PR checkout.
