import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseBorg1ValidateOutput, verifyBorg1 } from '../../../src/agents/borg1/verify.ts';
import type { ExecResult, ScanEnv } from '../../../src/env/types.ts';
import type { VerifyPorts } from '../../../src/verify/types.ts';
import { runtimePorts } from '../../fixtures/runtime-ports.ts';

const FIXTURES = join(import.meta.dir, '..', '..', 'fixtures', 'verify');
const PINNED_VERSION = 'borg1 2.2.0';

const VALIDATE_OK = (name = 'good-skill'): string =>
  JSON.stringify({
    valid: true,
    path: `/tmp/${name}/SKILL.md`,
    skill: { name, description: 'valid skill', path: `/tmp/${name}/SKILL.md` },
    diagnostics: [],
  });

const VALIDATE_ERR = (path: string, message: string): string =>
  JSON.stringify({
    valid: false,
    path,
    diagnostics: [{ path, message }],
  });

const fileExistsFake = (p: string): boolean => {
  if (p === '/fake/borg1') return true;
  if (p.startsWith(FIXTURES)) return existsSync(p);
  return false;
};

const scanEnvFixture = (): ScanEnv => ({
  homeDir: '/h',
  path: [],
  platform: 'linux',
  xdg: { config: '/h/.config', data: '/h/.local/share', cache: '/h/.cache' },
  fileExists: async (p) => fileExistsFake(p),
  realpath: async (p) => p,
  listDir: async (p) => readdir(p),
  readText: async () => '',
  runVersion: async () => 'unknown',
  exec: async () => ({ code: 0, stdout: VALIDATE_OK(), stderr: '', timedOut: false }),
  pathKind: async () => 'absent' as const,
  isExecutable: async () => false,
  readBytes: async () => new Uint8Array(),
  readLink: async () => '',
  makeSymlink: async () => {},
  rename: async () => {},
  copyTree: async () => {},
  removeTree: async () => {},
  makeDir: async () => {},
  writeTextFile: async () => {},
  fsyncFile: async () => {},
  fsyncDir: async () => {},
  modifiedAt: async () => null,
  withFileLock: (_p, fn) => fn(),
});

const fakeInstalled = (overrides: Partial<ScanEnv> = {}): VerifyPorts => {
  const base = runtimePorts({
    ...scanEnvFixture(),
    path: ['/fake'],
    runVersion: async () => PINNED_VERSION,
    ...overrides,
  });
  return {
    ...base,
    ...(overrides.removeTree
      ? {
          removeTree: async (p) => {
            await overrides.removeTree?.(p);
            await base.removeTree(p);
          },
        }
      : {}),
  };
};

describe('parseBorg1ValidateOutput', () => {
  test('returns empty findings for a valid skill document', () => {
    expect(parseBorg1ValidateOutput(VALIDATE_OK(), 'skills/good-skill/SKILL.md')).toEqual({
      findings: [],
    });
  });

  test('maps diagnostics to borg1.skill-diagnostic errors and scrubs private paths', () => {
    const parsed = parseBorg1ValidateOutput(
      VALIDATE_ERR('/secret/tmp/skills/bad-yaml/SKILL.md', 'bad yaml at /secret/tmp/x'),
      'skills/bad-yaml/SKILL.md',
      ['/secret/tmp'],
    );
    expect(parsed).toEqual({
      findings: [
        {
          checkId: 'borg1.skill-diagnostic',
          toolSeverity: 'error',
          normalizedSeverity: 'error',
          message: 'bad yaml at <tmp>/x',
          file: 'skills/bad-yaml/SKILL.md',
          subject: 'skill',
          raw: JSON.stringify({
            path: '<tmp>/skills/bad-yaml/SKILL.md',
            message: 'bad yaml at <tmp>/x',
          }),
        },
      ],
    });
  });

  test('synthesizes borg1.invalid when valid is false with empty diagnostics', () => {
    const parsed = parseBorg1ValidateOutput(
      JSON.stringify({ valid: false, path: '/x', diagnostics: [] }),
      'SKILL.md',
    );
    expect(parsed).toEqual({
      findings: [
        {
          checkId: 'borg1.invalid',
          toolSeverity: null,
          normalizedSeverity: 'error',
          message: 'borg1 skill validation failed',
          file: 'SKILL.md',
          subject: 'skill',
        },
      ],
    });
  });

  test('returns execError on malformed JSON or missing valid boolean', () => {
    expect(parseBorg1ValidateOutput('not-json', 'SKILL.md')).toEqual({ execError: true });
    expect(parseBorg1ValidateOutput('{}', 'SKILL.md')).toEqual({ execError: true });
  });
});

describe('verifyBorg1 static mode', () => {
  test('returns not-installed when borg1 binary is absent', async () => {
    const env = runtimePorts(scanEnvFixture());
    const r = await verifyBorg1(env, {
      path: join(FIXTURES, 'dummytest'),
      modes: ['static'],
      strict: false,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({
      tool: 'borg1',
      available: false,
      toolVersion: null,
      skipReason: 'not-installed',
      verdict: 'inconclusive',
      modes: [],
    });
  });

  test('runs borg1 skills validate --json for each skill and cleans up isolated home', async () => {
    const calls: string[][] = [];
    const removed: string[] = [];
    const env = fakeInstalled({
      exec: async (_bin, args): Promise<ExecResult> => {
        calls.push([...args]);
        const dir = args[2] ?? '';
        if (dir.endsWith('bad-yaml')) {
          return {
            code: 1,
            stdout: VALIDATE_ERR(`${dir}/SKILL.md`, 'invalid YAML frontmatter'),
            stderr: '',
            timedOut: false,
          };
        }
        return { code: 0, stdout: VALIDATE_OK(), stderr: '', timedOut: false };
      },
      removeTree: async (p) => {
        removed.push(p);
      },
    });

    const r = await verifyBorg1(env, {
      path: join(FIXTURES, 'dummytest'),
      modes: ['static'],
      strict: false,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.toolVersion).toBe('2.2.0');
    expect(r.value.versionDrift).toBe(false);
    expect(r.value.verdict).toBe('fail');
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c[0] === 'skills' && c[1] === 'validate' && c[3] === '--json')).toBe(
      true,
    );
    expect(removed).toHaveLength(1);
    const mode = r.value.modes[0];
    expect(mode?.status).toBe('ran');
    expect(mode?.findings).toHaveLength(1);
    expect(mode?.findings[0]).toMatchObject({
      checkId: 'borg1.skill-diagnostic',
      file: 'skills/bad-yaml/SKILL.md',
      normalizedSeverity: 'error',
    });
  });

  test('reports version drift as an info finding when version differs from pinned', async () => {
    const env = fakeInstalled({
      runVersion: async () => 'borg1 9.9.9',
    });
    const r = await verifyBorg1(env, {
      path: join(FIXTURES, 'dummytest'),
      modes: ['static'],
      strict: false,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.versionDrift).toBe(true);
    expect(r.value.modes[0]?.findings.some((f) => f.checkId === 'borg1.version-drift')).toBe(true);
  });

  test('returns timeout error mode when exec times out', async () => {
    const env = fakeInstalled({
      exec: async (): Promise<ExecResult> => ({
        code: -1,
        stdout: '',
        stderr: '',
        timedOut: true,
      }),
    });
    const r = await verifyBorg1(env, {
      path: join(FIXTURES, 'dummytest'),
      modes: ['static'],
      strict: false,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.modes[0]).toMatchObject({
      mode: 'static',
      status: 'error',
      skipReason: 'timeout',
      verdict: null,
    });
  });

  test('converts unexpected filesystem errors into a Result err instead of throwing', async () => {
    const env = fakeInstalled({
      listDir: async () => {
        throw new Error('EACCES reading skills dir');
      },
    });
    const r = await verifyBorg1(env, {
      path: join(FIXTURES, 'dummytest'),
      modes: ['static'],
      strict: false,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe('generic');
    if (r.error.code !== 'generic') return;
    expect(r.error.message).toContain('EACCES reading skills dir');
  });

  test('rethrows when aborted during static mode', async () => {
    const controller = new AbortController();
    const env = fakeInstalled({
      exec: async (): Promise<ExecResult> => {
        controller.abort(new Error('user-cancel'));
        throw new Error('exec-aborted');
      },
    });
    await expect(
      verifyBorg1(env, {
        path: join(FIXTURES, 'dummytest'),
        modes: ['static'],
        strict: false,
        signal: controller.signal,
      }),
    ).rejects.toThrow('exec-aborted');
  });
});
