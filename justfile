# Run the canonical ordinary PR gate.
default: check

# Install workspace dependencies with bun
install:
    bun install

# Run the CLI in dev mode (forwards extra args to the CLI)
dev *args:
    bun run dev {{args}}

# Run the test suite (forwards extra args to `bun test`)
test *args:
    bun test {{args}}

# Typecheck the workspace with tsc --noEmit
typecheck:
    bun run typecheck

# Lint with Biome (no writes)
lint:
    bun run lint

# Enforce import-boundary rules via ESLint
lint-boundaries:
    bun run lint:boundaries

# Format and auto-fix with Biome
fmt:
    bun run fmt

# Lint GitHub Actions workflows with actionlint
actions-lint:
    bun run actions-lint

# Validate the P17 execution package and PR-openable checklist
p17-check:
    bun run check:p17

# Check generated command/capability/version references without writing.
generated-check:
    bun scripts/generate-command-reference.ts --check

# Run every tracked Bun test file exactly once in a fresh serial process.
test-terminal:
    bun scripts/run-test-files-serial.ts

# Run one sharded slice of the serial test-file terminal.
test-shard index total="6":
    bun scripts/run-test-files-shard.ts --shard-index={{index}} --shard-total={{total}}

# Every canonical check gate except the test terminal (CI shards run the tests).
check-gates:
    just secrets
    bun run lint
    bun run lint:boundaries
    bun run typecheck
    bun scripts/generate-command-reference.ts --check
    bun run actions-lint
    just p17-check

# Run the ordered canonical ordinary PR gate exactly once.
check:
    just secrets
    bun run lint
    bun run lint:boundaries
    bun run typecheck
    bun scripts/generate-command-reference.ts --check
    bun run actions-lint
    just p17-check
    just test-terminal

# Run one closed release-validation lane against a transferred candidate.
release-check lane:
    bun scripts/release-check.ts --lane {{lane}}

# Build the CLI to dist/skillsmith (compiled bun binary)
build:
    bun run build

# Format, then run full check pipeline
all: fmt check

# Install gitleaks (used by the pre-commit and pre-push secret scan)
install-gitleaks:
    ./scripts/install-gitleaks.sh

# Install exact checksum-verified actionlint.
install-actionlint:
    ./scripts/install-actionlint.sh

# Scan current tracked contents with both credential scanners.
secrets:
    bun scripts/secret-scan.ts files

# Scan all fetched refs, or commits in an explicit base/head range.
secrets-history base="" head="":
    if [ -n {{quote(base)}} ] || [ -n {{quote(head)}} ]; then bun scripts/secret-scan.ts history {{quote(base)}} {{quote(head)}}; else bun scripts/secret-scan.ts history; fi

# Install exact checksum-verified TruffleHog.
install-trufflehog:
    ./scripts/install-trufflehog.sh

# Install fail-closed git hook wrappers (recovery: CONTRIBUTING "Hook recovery").
install-hooks:
    ./scripts/install-hooks.sh

# Verify installed git hooks, the lefthook binary, and lefthook.yml.
verify-hooks:
    ./scripts/verify-hooks.sh

# Host-native binary build and CLI capability smoke check (matches ci.yml native-receipt)
native-receipt:
    #!/usr/bin/env bash
    set -euo pipefail
    command -v bun >/dev/null || { echo "missing required tool: bun (https://bun.sh)" >&2; exit 1; }
    bun run build
    expected_ver="$(bun -p "import('./package.json').then(p => p.default.version)")"
    actual_ver="$(./dist/skillsmith version)"
    if [ "$actual_ver" != "$expected_ver" ]; then
        echo "native-receipt version mismatch: expected '$expected_ver', got '$actual_ver'" >&2
        exit 1
    fi
    ./dist/skillsmith agents --capabilities --format json >/dev/null

# Run agent-environments discovery (absent mode) and P4A fixture independence tests (CI also runs present mode via install-ci-agent-tools.ts)
agent-environments:
    #!/usr/bin/env bash
    set -euo pipefail
    command -v bun >/dev/null || { echo "missing required tool: bun (https://bun.sh)" >&2; exit 1; }
    real_tmp="$(bun -e 'import {realpathSync} from "node:fs"; import {tmpdir} from "node:os"; console.log(realpathSync(tmpdir()))')"
    TMPDIR="$real_tmp" bun test ./packages/cli/tests/commands/agent-environments.test.ts --timeout=60000 --max-concurrency=1 --no-orphans --retry=0
    TMPDIR="$real_tmp" bun test ./tests/ergonomics/phase/EWP-P4A-TS01.test.ts --timeout=60000 --max-concurrency=1 --no-orphans --retry=0

# Lint commits ahead of origin/main against Conventional Commits (skipped if 0 commits ahead; fails if base ref missing)
verify-commits:
    #!/usr/bin/env bash
    set -euo pipefail
    base_ref=""
    for candidate in origin/main upstream/main "@{upstream}"; do
        if git rev-parse --verify --quiet "${candidate}^{commit}" >/dev/null 2>&1; then
            base_ref="$candidate"
            break
        fi
    done
    if [ -z "$base_ref" ]; then
        echo "[verify-commits] ERROR: missing base ref 'origin/main' (run: git fetch origin main)" >&2
        exit 1
    fi
    ahead="$(git rev-list --count "${base_ref}..HEAD" 2>/dev/null || echo 0)"
    if [ "$ahead" -eq 0 ]; then
        echo "[verify-commits] SKIP: 0 commits ahead of ${base_ref}"
        exit 0
    fi
    bunx commitlint --from "$base_ref" --to HEAD

# Run local CI parity checks for the current OS (override via LOCAL_CI_OS_OVERRIDE=Linux|Darwin; pass --dry-run to preview)
[group('workflow')]
[positional-arguments]
ci-local *args:
    #!/usr/bin/env bash
    set -euo pipefail
    dry_run=0
    for arg in "$@"; do
        case "$arg" in
            --dry-run) dry_run=1 ;;
            *) echo "Unknown option for ci-local: $arg (supported: --dry-run)" >&2; exit 2 ;;
        esac
    done
    raw_os="${LOCAL_CI_OS_OVERRIDE:-$(uname -s)}"
    case "$raw_os" in
        Darwin|darwin|macOS|macos) target_os="macos" ;;
        Linux|linux)               target_os="linux" ;;
        *) echo "Unsupported OS for ci-local: ${raw_os}" >&2; exit 1 ;;
    esac
    echo "[ci-local] target_os=${target_os} (portable CI parity; read-only just check + commitlint + native-receipt + agent-environments)"
    if [ "$dry_run" -eq 1 ]; then
        echo "[ci-local] Dry run — planned steps:"
        echo "  - just check"
        echo "  - just verify-commits"
        echo "  - just native-receipt"
        echo "  - just agent-environments"
        exit 0
    fi
    missing=0
    if ! command -v bun >/dev/null 2>&1; then
        echo "[ci-local] ERROR: missing required tool 'bun' (https://bun.sh)" >&2
        missing=1
    fi
    if [ ! -d node_modules ]; then
        echo "[ci-local] ERROR: missing node_modules (run: bun install --frozen-lockfile --ignore-scripts)" >&2
        missing=1
    fi
    if ! command -v actionlint >/dev/null 2>&1; then
        echo "[ci-local] ERROR: missing required tool 'actionlint' (run: just install-actionlint)" >&2
        missing=1
    fi
    if ! command -v gitleaks >/dev/null 2>&1; then
        echo "[ci-local] ERROR: missing required tool 'gitleaks' 8.30.1 (run: just install-gitleaks)" >&2
        missing=1
    fi
    if ! command -v trufflehog >/dev/null 2>&1; then
        echo "[ci-local] ERROR: missing required tool 'trufflehog' 3.97.5 (run: just install-trufflehog)" >&2
        missing=1
    fi
    if [ "$target_os" = "linux" ] && ! command -v strace >/dev/null 2>&1; then
        echo "[ci-local] NOTE: 'strace' not found; lane-2 strace tests in test-terminal will skip unless strace is installed"
    fi
    if [ "$missing" -ne 0 ]; then
        exit 1
    fi
    just check
    just verify-commits
    just native-receipt
    just agent-environments
