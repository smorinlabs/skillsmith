#!/usr/bin/env bun

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statfsSync,
} from 'node:fs';
import { availableParallelism, devNull, tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { isAtLeastVersion } from './tool-versions';

const repositoryRoot = resolve(import.meta.dir, '..');
const bunTestFilePattern = /(?:^|\/)[^/]+(?:\.(?:test|spec)|_(?:test|spec))\.(?:js|jsx|ts|tsx)$/;
// Git hooks (the pre-push gate) set GIT_EXEC_PATH and prepend that directory to PATH. Stripping
// GIT_* alone leaves the exec path first on PATH, so fixtures that resolve `git` from PATH get
// the git-core copy, which cannot find its helpers (git-upload-pack) once linked elsewhere.
export function childTestEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const child = Object.fromEntries(
    Object.entries(environment).filter(([key]) => !key.startsWith('GIT_')),
  );
  const execPath = environment.GIT_EXEC_PATH;
  const entries = (child.PATH ?? '').split(delimiter);
  if (execPath && entries[0] === execPath) child.PATH = entries.slice(1).join(delimiter);
  return child;
}

const gitEnvironment = childTestEnvironment(process.env);
export const MINIMUM_BUN_VERSION = '1.3.14';
const EXPECTED_ALLOWED_SKIP_FILES = 8;
const EXPECTED_ALLOWED_SKIPS = 49;

export const ALLOWED_LIVE_E2E_SKIPS: ReadonlyMap<string, number> = new Map([
  ['packages/core/tests/verify/live-e2e.test.ts', 18],
  ['packages/core/tests/acquire/copy-replacement-recovery.test.ts', 5],
  ['packages/cli/tests/commands/install-live.test.ts', 3],
  ['packages/cli/tests/commands/verify-live.test.ts', 3],
  ['packages/cli/tests/commands/flip-live.test.ts', 2],
  ['packages/cli/tests/commands/install-remote-live.test.ts', 4],
  ['packages/cli/tests/commands/dev-source-live.test.ts', 8],
  ['packages/cli/tests/commands/acquire-journal-guidance.test.ts', 6],
]);

// Frozen environment-gated skip entries. Unlike the live-E2E allowlist above, these files'
// skip counts depend on the machine running the gate: each entry contributes its frozen
// magnitude when its gate is closed (tests skip) and 0 when its gate is open (tests run).
// The resolved total is therefore 49 + 0..12, computed at startup by resolveAllowedSkips().
export const ENV_STRACE_SKIP_FILE = 'packages/cli/tests/commands/install-root-permission.test.ts';
export const ENV_STRACE_SKIP_COUNT = 5;
export const ENV_NATIVE_SKIP_FILE = 'packages/cli/tests/commands/install-preserved-backup.test.ts';
export const ENV_NATIVE_SKIP_COUNT = 1;
export const ENV_EWP_SKIP_FILE = 'tests/ergonomics/phase/EWP-P6-TS03.test.ts';
export const ENV_EWP_SKIP_COUNT = 1;
export const ENV_GORELEASER_SKIP_FILE = 'tests/ergonomics/phase/EWP-P6-TS01.test.ts';
export const ENV_GORELEASER_SKIP_COUNT = 5;
// CI sets this so a missing goreleaser fails the candidate-build families instead of skipping.
export const REQUIRE_GORELEASER_ENV = 'SKILLSMITH_REQUIRE_GORELEASER';
export const NATIVE_MIN_FREE_BYTES = 300 * 1024 * 1024;
const EXPECTED_ENV_SKIP_FILES = 4;

export type EnvSkipProbes = {
  platform?: string;
  which?: (command: string) => string | null;
  statfs?: (path: string) => { bavail: number; bsize: number };
  scratchDirectory?: () => string;
  goreleaser?: () => string | null;
  env?: Readonly<Record<string, string | undefined>>;
};

// Mirrors `lane2StraceOk` in install-root-permission.test.ts. Duplicated deliberately: no
// scripts<->tests import precedent exists, and the gate itself is the drift detector — if the
// test gate changes without this mirror, the per-file skip check fails closed and loud.
export function straceLaneEnabled(probes: EnvSkipProbes = {}): boolean {
  try {
    const platform = probes.platform ?? process.platform;
    const which = probes.which ?? ((command: string) => Bun.which(command));
    return platform === 'linux' && which('strace') !== null;
  } catch {
    return false;
  }
}

// Mirrors `nativeCompileSupported` in install-preserved-backup.test.ts (same duplication
// rationale). The runner probes its own TMPDIR; children run with TMPDIR set to a runRoot on
// the same filesystem, so both sides observe the same free-space gate verdict.
export function nativeCompileEnabled(probes: EnvSkipProbes = {}): boolean {
  try {
    const statfs = probes.statfs ?? statfsSync;
    const directory = probes.scratchDirectory?.() ?? tmpdir();
    const stats = statfs(directory);
    return stats.bavail * stats.bsize >= NATIVE_MIN_FREE_BYTES;
  } catch {
    return false;
  }
}

// Mirrors the `test.skipIf(process.platform !== 'linux')` gate on the family-2 PTY test
// in EWP-P6-TS03.test.ts (same duplication rationale as above).
export function ewpPtyEnabled(probes: EnvSkipProbes = {}): boolean {
  try {
    return (probes.platform ?? process.platform) === 'linux';
  } catch {
    return false;
  }
}

// Mirrors `CANDIDATE_BUILD_ENABLED` in EWP-P6-TS01.test.ts (same duplication rationale). The
// families run when goreleaser is on PATH, or when CI requires it; a required but missing
// goreleaser makes them run and fail rather than skip.
export function goreleaserCandidateBuildEnabled(probes: EnvSkipProbes = {}): boolean {
  const env = probes.env ?? process.env;
  if (env[REQUIRE_GORELEASER_ENV] === '1') return true;
  try {
    const which = probes.goreleaser ?? (() => Bun.which('goreleaser'));
    return which() !== null;
  } catch {
    return false;
  }
}

export function resolveAllowedSkips(probes: EnvSkipProbes = {}): ReadonlyMap<string, number> {
  const resolved = new Map(ALLOWED_LIVE_E2E_SKIPS);
  resolved.set(ENV_STRACE_SKIP_FILE, straceLaneEnabled(probes) ? 0 : ENV_STRACE_SKIP_COUNT);
  resolved.set(ENV_NATIVE_SKIP_FILE, nativeCompileEnabled(probes) ? 0 : ENV_NATIVE_SKIP_COUNT);
  resolved.set(ENV_EWP_SKIP_FILE, ewpPtyEnabled(probes) ? 0 : ENV_EWP_SKIP_COUNT);
  resolved.set(
    ENV_GORELEASER_SKIP_FILE,
    goreleaserCandidateBuildEnabled(probes) ? 0 : ENV_GORELEASER_SKIP_COUNT,
  );
  return resolved;
}

// Sharded CI pins every environment-gated capability (ci.yml "Pin environment-gated test
// capabilities"), so shards and the aggregate expect these skips instead of probing the machine
// that happens to validate them.
export const PINNED_CAPABILITY_SKIPS: ReadonlyMap<string, number> = new Map([
  ...ALLOWED_LIVE_E2E_SKIPS,
  [ENV_STRACE_SKIP_FILE, 0],
  [ENV_NATIVE_SKIP_FILE, 0],
  [ENV_EWP_SKIP_FILE, 0],
  [ENV_GORELEASER_SKIP_FILE, 0],
]);

export type JUnitSummary = {
  assertions: number;
  failures: number;
  skipped: number;
  tests: number;
};

export type SerialFileOutcome = {
  exitCode: number;
  junit: string;
};

export type SerialReceipt = {
  assertions: number;
  discovered: number;
  duplicates: number;
  executed: number;
  passed: number;
  skipped: number;
  tests: number;
};

function fail(message: string): never {
  throw new Error(message);
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function git(root: string, arguments_: string[]): string {
  const result = Bun.spawnSync(['git', '-c', 'core.fsmonitor=false', ...arguments_], {
    cwd: root,
    env: {
      ...gitEnvironment,
      GIT_OPTIONAL_LOCKS: '0',
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_SYSTEM: devNull,
    },
    stderr: 'pipe',
    stdout: 'pipe',
  });
  if (result.exitCode !== 0) {
    fail(`git ${arguments_.join(' ')} failed in ${root}: ${decode(result.stderr).trim()}`);
  }
  return decode(result.stdout);
}

function isHiddenOrDependencyPath(path: string): boolean {
  return path.split('/').some((segment) => segment.startsWith('.') || segment === 'node_modules');
}

export function discoverTestFiles(root: string): string[] {
  const files = git(root, ['ls-files', '-z'])
    .split('\0')
    .filter(Boolean)
    .filter((path) => bunTestFilePattern.test(path) && !isHiddenOrDependencyPath(path))
    .sort();

  if (files.length === 0) fail('discovered zero tracked Bun test files');
  const duplicate = files.find((path, index) => files.indexOf(path) !== index);
  if (duplicate) fail(`duplicate test file ${duplicate}`);
  return files;
}

export function manifestDigest(files: readonly string[]): string {
  return createHash('sha256')
    .update(`${files.join('\n')}\n`)
    .digest('hex');
}

export function buildBunTestCommand(
  file: string,
  reportPath: string,
  bunExecutable = process.execPath,
): string[] {
  return [
    bunExecutable,
    'test',
    `./${file}`,
    '--timeout=60000',
    '--max-concurrency=1',
    '--no-orphans',
    '--retry=0',
    '--reporter=junit',
    `--reporter-outfile=${reportPath}`,
  ];
}

function attributes(fragment: string): Map<string, string> {
  return new Map(
    Array.from(fragment.matchAll(/\b([A-Za-z][\w-]*)="([^"]*)"/g), (match) => [
      match[1] ?? '',
      match[2] ?? '',
    ]),
  );
}

function numericAttribute(values: Map<string, string>, name: string): number {
  const value = values.get(name);
  if (!value || !/^\d+$/.test(value)) fail(`missing numeric JUnit attributes: ${name}`);
  return Number.parseInt(value, 10);
}

function decodeXml(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

export function parseJUnitSummary(xml: string, expectedFile: string): JUnitSummary {
  const root = xml.match(/<testsuites\b([^>]*)>/);
  const suites = Array.from(xml.matchAll(/<testsuite\b([^>]*)>/g));
  if (!root || suites.length === 0) fail(`missing JUnit suite evidence for ${expectedFile}`);

  const rootAttributes = attributes(root[1] ?? '');
  const suiteAttributeSets = suites.map((suite) => attributes(suite[1] ?? ''));
  for (const suiteAttributes of suiteAttributeSets) {
    const reportedFile = decodeXml(suiteAttributes.get('file') ?? '');
    if (reportedFile !== expectedFile) {
      fail(`${expectedFile} JUnit evidence reported ${reportedFile || 'no file'}`);
    }
  }

  const summary = {
    assertions: numericAttribute(rootAttributes, 'assertions'),
    failures: numericAttribute(rootAttributes, 'failures'),
    skipped: numericAttribute(rootAttributes, 'skipped'),
    tests: numericAttribute(rootAttributes, 'tests'),
  };
  if (summary.tests === 0) fail(`${expectedFile} reported zero tests`);
  const outerSummary = {
    assertions: numericAttribute(suiteAttributeSets[0] ?? new Map(), 'assertions'),
    failures: numericAttribute(suiteAttributeSets[0] ?? new Map(), 'failures'),
    skipped: numericAttribute(suiteAttributeSets[0] ?? new Map(), 'skipped'),
    tests: numericAttribute(suiteAttributeSets[0] ?? new Map(), 'tests'),
  };
  if (JSON.stringify(outerSummary) !== JSON.stringify(summary)) {
    fail(`${expectedFile} JUnit root and outer-suite metrics disagree`);
  }
  return summary;
}

export function validateTerminalManifest(
  files: readonly string[],
  allowedSkips: ReadonlyMap<string, number> = resolveAllowedSkips(),
): number {
  const expectedFiles = EXPECTED_ALLOWED_SKIP_FILES + EXPECTED_ENV_SKIP_FILES;
  if (allowedSkips.size !== expectedFiles) {
    fail(`test-file skip allowlist has ${allowedSkips.size} files; expected ${expectedFiles}`);
  }
  const frozenTotal = [...ALLOWED_LIVE_E2E_SKIPS.values()].reduce((sum, count) => sum + count, 0);
  if (frozenTotal !== EXPECTED_ALLOWED_SKIPS) {
    fail(`live-E2E skip allowlist totals ${frozenTotal}; expected ${EXPECTED_ALLOWED_SKIPS}`);
  }
  for (const [file, count] of ALLOWED_LIVE_E2E_SKIPS) {
    if (allowedSkips.get(file) !== count) {
      fail(
        `live-E2E skip allowlist drifted for ${file}: ${allowedSkips.get(file) ?? 'missing'}; expected ${count}`,
      );
    }
  }
  for (const [file, count] of [
    [ENV_STRACE_SKIP_FILE, ENV_STRACE_SKIP_COUNT],
    [ENV_NATIVE_SKIP_FILE, ENV_NATIVE_SKIP_COUNT],
    [ENV_EWP_SKIP_FILE, ENV_EWP_SKIP_COUNT],
    [ENV_GORELEASER_SKIP_FILE, ENV_GORELEASER_SKIP_COUNT],
  ] as const) {
    const actual = allowedSkips.get(file);
    if (actual !== 0 && actual !== count) {
      fail(
        `environment-gated skip entry drifted for ${file}: ${actual ?? 'missing'}; expected 0 or ${count}`,
      );
    }
  }
  const expectedSkips = [...allowedSkips.values()].reduce((sum, count) => sum + count, 0);
  const fileSet = new Set(files);
  const missing = [...allowedSkips.keys()].filter((file) => !fileSet.has(file));
  if (missing.length > 0) fail(`test-file manifest is missing allowlisted file ${missing[0]}`);
  return expectedSkips;
}

export async function runFilesSerially(
  files: readonly string[],
  runFile: (file: string, index: number, total: number) => Promise<SerialFileOutcome>,
  allowedSkips: ReadonlyMap<string, number> = resolveAllowedSkips(),
): Promise<SerialReceipt> {
  if (files.length === 0) fail('cannot run an empty test-file manifest');
  const duplicate = files.find((file, index) => files.indexOf(file) !== index);
  if (duplicate) fail(`duplicate test file ${duplicate}`);
  const expectedTotalSkips = validateTerminalManifest(files, allowedSkips);
  const seen = new Set<string>();
  let assertions = 0;
  let executed = 0;
  let passed = 0;
  let skipped = 0;
  let tests = 0;

  for (const [index, file] of files.entries()) {
    seen.add(file);
    executed += 1;

    const outcome = await runFile(file, index, files.length);
    if (outcome.exitCode !== 0) {
      fail(`${file} exited ${outcome.exitCode} after ${executed}/${files.length} files`);
    }

    const summary = parseJUnitSummary(outcome.junit, file);
    if (summary.failures !== 0) {
      fail(`${file} reported ${summary.failures} JUnit failures after exit 0`);
    }
    const expectedSkips = allowedSkips.get(file) ?? 0;
    if (summary.skipped !== expectedSkips) {
      fail(`${file} reported ${summary.skipped} skipped tests; expected ${expectedSkips}`);
    }

    assertions += summary.assertions;
    passed += 1;
    skipped += summary.skipped;
    tests += summary.tests;
  }

  if (skipped !== expectedTotalSkips) {
    fail(
      `serial test-file receipt totals ${skipped} skipped tests; expected ${expectedTotalSkips}`,
    );
  }

  return {
    assertions,
    discovered: files.length,
    duplicates: files.length - seen.size,
    executed,
    passed,
    skipped,
    tests,
  };
}

export function resolveTestConcurrency(
  raw: string | null | undefined = process.env.SKILLSMITH_TEST_CONCURRENCY ?? null,
  fallback = Math.max(1, Math.min(6, availableParallelism())),
): number {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (!/^[1-9]\d*$/.test(raw)) {
    fail(`SKILLSMITH_TEST_CONCURRENCY must be a positive integer: ${raw}`);
  }
  return Number.parseInt(raw, 10);
}

export function loadOptionalSchedulingWeights(
  path = join(import.meta.dir, 'test-shard-weights.json'),
): ReadonlyMap<string, number> {
  if (!existsSync(path)) return new Map();
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as {
      seconds?: Record<string, unknown>;
    };
    const weights = new Map<string, number>();
    if (raw.seconds && typeof raw.seconds === 'object') {
      for (const [file, value] of Object.entries(raw.seconds)) {
        if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
          weights.set(file, value);
        }
      }
    }
    return weights;
  } catch {
    return new Map();
  }
}

export function orderFilesLongestFirst(
  files: readonly string[],
  weights: ReadonlyMap<string, number>,
): number[] {
  const weight = (index: number): number => weights.get(files[index] ?? '') ?? 1;
  return Array.from({ length: files.length }, (_, index) => index).toSorted(
    (left, right) => weight(right) - weight(left) || left - right,
  );
}

export async function runFilesBounded(
  files: readonly string[],
  runFile: (file: string, index: number, total: number) => Promise<SerialFileOutcome>,
  allowedSkips: ReadonlyMap<string, number> = resolveAllowedSkips(),
  options: Readonly<{
    concurrency?: number;
    weights?: ReadonlyMap<string, number>;
  }> = {},
): Promise<SerialReceipt> {
  const concurrency = options.concurrency ?? 1;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    fail(`invalid test runner concurrency: ${concurrency}`);
  }
  if (concurrency === 1 && (options.weights === undefined || options.weights.size === 0)) {
    return runFilesSerially(files, runFile, allowedSkips);
  }
  if (files.length === 0) fail('cannot run an empty test-file manifest');
  const duplicate = files.find((file, index) => files.indexOf(file) !== index);
  if (duplicate) fail(`duplicate test file ${duplicate}`);
  const expectedTotalSkips = validateTerminalManifest(files, allowedSkips);
  const schedule = orderFilesLongestFirst(files, options.weights ?? new Map());
  const seen = new Set<string>();
  let assertions = 0;
  let executed = 0;
  let passed = 0;
  let skipped = 0;
  let tests = 0;
  let cursor = 0;
  let firstError: unknown = null;

  const worker = async (): Promise<void> => {
    while (firstError === null) {
      const slot = cursor;
      cursor += 1;
      const index = schedule[slot];
      if (index === undefined) return;
      const file = files[index] as string;
      seen.add(file);
      executed += 1;
      try {
        const outcome = await runFile(file, index, files.length);
        if (outcome.exitCode !== 0) {
          throw new Error(
            `${file} exited ${outcome.exitCode} after ${executed}/${files.length} files`,
          );
        }
        const summary = parseJUnitSummary(outcome.junit, file);
        if (summary.failures !== 0) {
          throw new Error(`${file} reported ${summary.failures} JUnit failures after exit 0`);
        }
        const expectedSkips = allowedSkips.get(file) ?? 0;
        if (summary.skipped !== expectedSkips) {
          throw new Error(
            `${file} reported ${summary.skipped} skipped tests; expected ${expectedSkips}`,
          );
        }
        assertions += summary.assertions;
        passed += 1;
        skipped += summary.skipped;
        tests += summary.tests;
      } catch (error) {
        if (firstError === null) firstError = error;
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, () => worker()));

  if (firstError !== null) throw firstError;

  if (skipped !== expectedTotalSkips) {
    fail(
      `serial test-file receipt totals ${skipped} skipped tests; expected ${expectedTotalSkips}`,
    );
  }

  return {
    assertions,
    discovered: files.length,
    duplicates: files.length - seen.size,
    executed,
    passed,
    skipped,
    tests,
  };
}

export function requireMinimumBunVersion(actualVersion: string): void {
  if (!isAtLeastVersion(actualVersion, MINIMUM_BUN_VERSION)) {
    fail(
      `serial test-file terminal runner requires Bun ${MINIMUM_BUN_VERSION} or newer; found ${actualVersion}`,
    );
  }
}

export function requireCleanRepository(root: string): void {
  const status = git(root, ['status', '--porcelain=v1', '--untracked-files=all']);
  if (status.length > 0) fail('serial test-file terminal runner requires a clean repository');
}

export type RepositoryIdentity = Readonly<{
  HEAD: string;
  headRef: string;
  gitDirectory: string;
  commonDirectory: string;
  indexPath: string;
  index: string | null;
  config: string | null;
  worktreeConfig: string | null;
}>;

function fileDigest(path: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

export function captureRepositoryIdentity(root: string): RepositoryIdentity {
  const gitDirectory = realpathSync(git(root, ['rev-parse', '--absolute-git-dir']).trim());
  const commonDirectory = realpathSync(
    git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim(),
  );
  const indexPath = git(root, [
    'rev-parse',
    '--path-format=absolute',
    '--git-path',
    'index',
  ]).trim();
  return {
    HEAD: git(root, ['rev-parse', '--verify', 'HEAD']).trim(),
    headRef: git(root, ['rev-parse', '--symbolic-full-name', 'HEAD']).trim(),
    gitDirectory,
    commonDirectory,
    indexPath,
    index: fileDigest(indexPath),
    config: fileDigest(join(commonDirectory, 'config')),
    worktreeConfig: fileDigest(join(gitDirectory, 'config.worktree')),
  };
}

function requireUnchangedRepository(root: string, initial: RepositoryIdentity): void {
  const final = captureRepositoryIdentity(root);
  const changes = (Object.keys(initial) as (keyof RepositoryIdentity)[])
    .filter((key) => initial[key] !== final[key])
    .map((key) => `${key}: ${initial[key] ?? 'missing'} -> ${final[key] ?? 'missing'}`);
  if (changes.length > 0)
    fail(`serial test-file repository identity changed: ${changes.join('; ')}`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function finalizeSuccessfulRun(
  root: string,
  runRoot: string,
  initial: RepositoryIdentity,
): void {
  const errors: unknown[] = [];
  for (const action of [
    () => requireUnchangedRepository(root, initial),
    () => rmSync(runRoot, { force: true, recursive: true }),
    () => requireCleanRepository(root),
  ]) {
    try {
      action();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) fail(errors.map(errorMessage).join('\n'));
}

// Resolve symlinks so children never observe a symlinked TMPDIR: macOS TMPDIR lives
// under /var (a symlink), and the artifact coordinator rejects symlinked ancestors.
export function createRunRoot(temporaryBase: string): string {
  return realpathSync(mkdtempSync(join(temporaryBase, 'skillsmith-serial-tests-')));
}

export async function main(): Promise<void> {
  if (process.argv.length !== 2) {
    fail('serial test-file terminal runner accepts no arguments');
  }
  if (process.env.SKILLSMITH_E2E !== undefined) {
    fail('serial test-file terminal runner refuses SKILLSMITH_E2E');
  }

  requireMinimumBunVersion(Bun.version);
  requireCleanRepository(repositoryRoot);
  const initial = captureRepositoryIdentity(repositoryRoot);
  const testFiles = discoverTestFiles(repositoryRoot);
  const digest = manifestDigest(testFiles);
  const allowedSkips = resolveAllowedSkips();
  const concurrency = resolveTestConcurrency();
  const schedulingWeights = loadOptionalSchedulingWeights();
  const temporaryBase = resolve(process.env.TMPDIR ?? tmpdir());
  const runRoot = createRunRoot(temporaryBase);

  console.log(
    `serial test-file manifest: ${testFiles.length} files; concurrency=${concurrency}; sha256=${digest}; bun=${Bun.version}`,
  );
  console.log(
    `serial test-file env-gated skips: ${ENV_STRACE_SKIP_FILE}=${allowedSkips.get(ENV_STRACE_SKIP_FILE)} ${ENV_NATIVE_SKIP_FILE}=${allowedSkips.get(ENV_NATIVE_SKIP_FILE)} ${ENV_EWP_SKIP_FILE}=${allowedSkips.get(ENV_EWP_SKIP_FILE)} ${ENV_GORELEASER_SKIP_FILE}=${allowedSkips.get(ENV_GORELEASER_SKIP_FILE)}`,
  );

  let receipt: SerialReceipt | undefined;
  let completed = 0;
  const errors: unknown[] = [];
  try {
    receipt = await runFilesBounded(
      testFiles,
      async (file, index, total) => {
        const tag = String(index + 1).padStart(4, '0');
        const reportPath = join(runRoot, `junit-${tag}.xml`);
        const fileTmp = join(runRoot, `tmp-${tag}`);
        mkdirSync(fileTmp, { recursive: true });
        const command = buildBunTestCommand(file, reportPath);
        const started = performance.now();
        if (concurrency === 1) {
          console.log(`[${index + 1}/${total}] ${file}`);
          const child = Bun.spawn(command, {
            cwd: repositoryRoot,
            env: { ...gitEnvironment, TMPDIR: fileTmp },
            stderr: 'inherit',
            stdout: 'inherit',
          });
          const exitCode = await child.exited;
          rmSync(fileTmp, { force: true, recursive: true });
          return {
            exitCode,
            junit: existsSync(reportPath) ? readFileSync(reportPath, 'utf8') : '',
          };
        }
        const child = Bun.spawn(command, {
          cwd: repositoryRoot,
          env: { ...gitEnvironment, TMPDIR: fileTmp },
          stderr: 'pipe',
          stdout: 'pipe',
        });
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        const elapsed = ((performance.now() - started) / 1000).toFixed(1);
        completed += 1;
        rmSync(fileTmp, { force: true, recursive: true });
        if (exitCode !== 0) {
          console.error(`[${completed}/${total}] FAIL ${file} (${elapsed}s)`);
          if (stdout.trim()) process.stdout.write(stdout);
          if (stderr.trim()) process.stderr.write(stderr);
        } else {
          console.log(`[${completed}/${total}] PASS ${file} (${elapsed}s)`);
        }
        return {
          exitCode,
          junit: existsSync(reportPath) ? readFileSync(reportPath, 'utf8') : '',
        };
      },
      allowedSkips,
      { concurrency, weights: schedulingWeights },
    );
  } catch (error) {
    errors.push(error);
  }

  try {
    finalizeSuccessfulRun(repositoryRoot, runRoot, initial);
  } catch (error) {
    errors.push(error);
  }
  if (errors.length > 0) fail(errors.map(errorMessage).join('\n'));
  console.log(
    `SERIAL_TEST_FILE_RECEIPT ${JSON.stringify({
      ...receipt,
      bun: Bun.version,
      manifestSha256: digest,
    })}`,
  );
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
