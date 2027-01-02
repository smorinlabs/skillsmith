# CI checks and sharded tests

Product CI runs the test terminal in twelve jobs. Each test file still runs in a
fresh Bun process with the serial runner's flags, timeout, and skip policy.
`scripts/test-shard-weights.json` assigns files deterministically using recorded
durations. New files receive the default weight. Each shard runs up to four files
at once. During partitioning, `shardSlots` multiplies the measured seconds for
suites that start parallel work or slow down under contention. For example,
the update contract has a rounded median of 80 seconds. Counting it as
four slots gives it a weight of 320 seconds, enough to occupy a shard by
itself with this manifest. The order within a shard uses the original durations.

To refresh the weights, group the shard receipts' `files[].durationMs` by file
path. Use the median of the successful observations for each file, divide by
1,000 and round up to whole seconds with a minimum of one. Record the run IDs
and attempts in `source`. Keep `shardSlots` separate so it can be tuned without
changing the timing data.

Use `just test-shard 1` through `just test-shard 12` to reproduce individual
partitions on a host with the CI prerequisites. `just ci-local` runs the same
manifest through `just check` in one local invocation.

`Test shard aggregate` independently discovers the test manifest and verifies all
twelve receipts and their JUnit reports. Every file must appear exactly once, and
the global allowlist must still contain 49 skips across eight files. Missing,
duplicate, failed, or inconsistent evidence fails the check.

`CI result` waits for every product CI job, including the shard matrix, aggregate,
the three fast-check jobs, ordinary environment prerequisites, native build
smoke, agent environments, and PR-title lint. Every result must succeed.
Only PR-title lint is allowed to skip, and only for a push
to `main`. The overall job uses `always()` so failed or skipped prerequisites do
not prevent it from reporting failure. It requires no checkout or network call.

Local `just check` uses up to six test-file processes by default. Set
`SKILLSMITH_TEST_CONCURRENCY=1` for serial execution. The [release workflow](releases.md)
rechecks the twelve reports for the tagged commit before it accepts the parallel results.
CI runs the seven non-test checks exactly once across three parallel
jobs, alongside the twelve test shards:

| CI job | Commands |
|---|---|
| `fast-lint` | `bun run lint`, `bun run lint:boundaries` |
| `fast-typecheck` | `bun run typecheck`, `bun scripts/generate-command-reference.ts --check` |
| `fast-static` | `just secrets`, `bun run actions-lint`, `just p17-check` |

`ordinary-check` retains the pinned tool-version and agent-environment checks
that preceded the old canonical gate. It does not repeat the seven fast checks
or run a second test terminal. `just check-gates` remains available locally.

## Rerunning CI

**Re-run failed jobs** works (#128). Each shard uploads its evidence as
`test-shard-<shard>-<run id>` with `overwrite: true`, so a re-run shard replaces
only its own earlier artifact. `Test shard aggregate` downloads
`test-shard-*-<run id>`: the latest evidence of all twelve shards, from whichever
attempt produced each. Every attempt of a run checks out the same commit
(`GITHUB_SHA` does not change on re-run), and the aggregate still fails closed
when a receipt's manifest digest disagrees with its own discovery. A cancelled
run cannot produce a successful overall result; start a new attempt.

## Required-check rollout

The workflow adds the stable check name `CI result`. Making it a merge
requirement is a separate repository configuration change after the adoption PR
passes review and CI. Keep the existing required `Scan Git History for
Credentials` check. Add `CI result` from GitHub Actions to the same required
status-check rule; preserve its other settings and all other rulesets.

Before applying that configuration, refresh the ruleset and check-run records.
Confirm that `CI result` refers to the reviewed workflow and its GitHub Actions
app. This PR does not modify repository rules or make individual shard names
required. The separate credential-history workflow remains required independently.
