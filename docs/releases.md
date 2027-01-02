# Release process

Skillsmith prepares releases with Release Please and promotes one validated candidate. Starting at
`v1.0.0` (and extended to post-`1.0.0` stable releases on 2026-11-29), releases ship as GitHub
Releases only, with ad-hoc signed (not notarized) macOS binaries
([ADR 0011](adr/0011-github-only-v1-release.md), amending [ADR 0010](adr/0010-release-validation-and-publication.md)).
npm, Homebrew, and Apple signing start at the first signed release.

## Responsibilities

- Release Please is the only version, changelog, tag, and draft-release authority. With
  `force-tag-creation`, merging a release PR creates the `v<version>` tag at the merge commit and then
  an exact draft release.
- GoReleaser builds the four targets with Bun (Linux x64/arm64, macOS x64/arm64), the archives, and
  `SHA256SUMS`. `release.yml` uses Bun 1.5.0 and GoReleaser v2.18.2, the versions per-PR CI tests.
  GitHub-only builds require macOS and Bun 1.4.1 or newer. Bun can leave an invalid signature
  on the Intel executable. A GoReleaser post-build hook runs `codesign` on both Mac binaries
  before GoReleaser creates the archives and computes their checksums. Snapshots and Developer ID
  builds skip this hook.
- Local `just check` runs each tracked test file once in a fresh Bun process, with up to six
  processes by default. [Product CI](ci.md) splits the same files across twelve parallel jobs
  and validates their combined results before `CI result` can succeed.
- `just release-check <lane>` validates a transferred candidate in one common lane, four native lanes,
  and a credential-free aggregate.

## Scope of v1.0.0

The owner resumed publication for this scope only
([#53 decision](https://github.com/smorinlabs/skillsmith/issues/53#issuecomment-7148336499)). P17 and the
PUB issues stay open. Release qualification (`.github/workflows/release-qualification.yml`, dispatch
only) remains the Homebrew qualification path for the signed release.

## Preparation

Every push to `main` runs `.github/workflows/release-please.yml`. A protected `release-please`
environment mints a short-lived GitHub App token; there is no token fallback. The workflow opens or
updates a release PR.

A second App-authenticated job checks out the exact same-repository release branch, runs
`bun install --ignore-scripts`, syncs the two `bun.lock` workspace versions
(`scripts/release-identity.ts --sync-lock`), and regenerates command references. It refuses changes
outside `bun.lock`, `README.md`, and `docs/commands.md`, and fails if the release identity disagrees.

Before merging the release PR:

1. Confirm its diff is `CHANGELOG.md` and derived files only, with exactly one section for the
   version, and that CI is green on its head.
2. Complete the owner setup below.
3. Merge it with a merge commit. Release Please creates the tag and the draft. From then until
   publication, merge nothing else to `main`.

Do not hand-edit a release version, create the tag manually, or publish the draft manually.

## Candidate validation and publication

The tag starts `.github/workflows/release.yml`:

1. `guard` (read-only) binds the tag, commit, protected-main ancestry, versions, lockfile, and
   generated docs.
2. `release-lookup` finds the one release with the exact tag by listing releases, retrying six times
   ten seconds apart, and passes its ID on. It reads drafts with `contents: write` and runs no
   repository code and no mutation.
3. The `candidate` job runs on `macos-15` after approval in the `release-candidate` environment.
   It builds and scans all four targets, then verifies the ad hoc signatures inside both Mac
   archives before retaining the bundle for 90 days. The build verifies the raw, archived and
   npm executables are identical, so the recovery bundle omits the raw copies.
4. `candidate-source` verifies the whole bundle and produces a separate tar file for each job.
   Each job checks its tar file against a digest supplied through the source job's outputs
   before extraction. Each native runner gets its archive, matching npm package, launcher and
   metadata. The common runner gets the Linux x64 archive and metadata. All five results name
   the same original bundle and must have zero required skips.
5. `github-preflight` (environment `github-release`) checks the draft and any existing assets.
   `publication-ready` binds the five owner variables to the tag commit.
6. `github-publish` (environment `github-release`) uploads missing assets, attests them, publishes
   the draft as latest, and asserts that the published release is immutable.
7. `public-validation` downloads the public assets on all four runners and proves checksum,
   attestation, orientation, the command roster, the agent fleet matrix, and a clean direct
   uninstall. `public-aggregate` accepts the four receipts.

The common job runs the seven local non-test checks and the live Claude Code and Codex tests.
For a tag push it also checks the twelve parallel CI reports from the same repository's
`main` push at the exact tag commit. It independently discovers the test files and rechecks
every JUnit result. A failed CI run, multiple matching runs, or incomplete reports stop the
release. If no run completes within ten minutes, or the release is manually dispatched, the
common job runs the full local `just check` instead of depending on stored CI reports.

The draft check uses the verified `SHA256SUMS` and candidate identity to compare any existing
assets. Only the publication job receives all four archives together after validation. The
original recovery bundle remains the source of every transfer.

If an outage interrupts publication, rerun with the original candidate:

```sh
gh workflow run release.yml --ref v1.0.0 -f exact_tag=v1.0.0 -f candidate_run_id=<run> -f candidate_artifact_id=<id> -f candidate_bundle_sha256=<sha256> -f candidate_artifact_digest=sha256:<digest>
```

Exact existing state is accepted and missing state resumes. A mismatch or an expired candidate fails
closed; recovery never rebuilds. If the run fails before publication, delete the tag and the draft
and recut the same version.

## Owner setup

Before merging the release PR:

- Enable immutable releases for the repository.
- Create the `release-candidate` and `github-release` environments with a required reviewer.
- Delete stray draft releases for the version, so exactly one draft exists after tagging.
- Confirm Actions billing permits `ubuntu-24.04`, `ubuntu-24.04-arm`, `macos-15`, and `macos-15-intel`.
- Complete the public-exposure audit.

After the merge, read the merge commit SHA (also the tag commit) and set these repository variables
to it before approving `release-candidate`:

| Variable | Attests |
|---|---|
| `ENVIRONMENTS_READY_SHA` | the environments exist with reviewers and immutable releases are on |
| `RUNNER_MATRIX_READY_SHA` | the four runner labels are available |
| `BILLING_READY_SHA` | billing does not block the run |
| `PUBLIC_AUDIT_APPROVED_SHA` | the public-exposure audit is approved for this source |
| `PUBLIC_VISIBILITY_AUTHORIZED_SHA` | the owner authorizes this release to be public |

Then approve `release-candidate`, and `github-release` twice: the preflight, then the publish.

## Install after `v1.0.0` is public

Download the archive for your OS and architecture, and verify it against `SHA256SUMS`:

```sh
gh release download v1.0.0 --repo smorinlabs/skillsmith
shasum -a 256 --check --ignore-missing SHA256SUMS
```

macOS binaries are ad-hoc signed, not notarized. A browser-downloaded archive is quarantined, and
Gatekeeper blocks it until the quarantine attribute is cleared. `gh release download` does not set
that attribute.

## After 1.0

`.github/workflows/release.yml`, `scripts/release-check.ts`, and `scripts/release-gates.ts` accept
any stable `vX.Y.Z` (`>= v1.0.0`) tag under the GitHub-only unsigned-macOS flow (ADR 0011, extended
on 2026-11-29). For each new release, update the five owner attestation repository variables to the
new release PR's merge commit SHA and approve `release-candidate` and `github-release` (preflight
and publish). npm and Homebrew return with Apple signing by restoring the jobs that ADR 0011 links.
