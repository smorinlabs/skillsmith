import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { analyzeBorg1List, verifyBorg1 } from '../../../src/agents/borg1/verify.ts';
import type { ExecOptions, ExecResult, ScanEnv } from '../../../src/env/types.ts';
import type { VerifyPorts } from '../../../src/verify/types.ts';
import { runtimePorts } from '../../fixtures/runtime-ports.ts';

const FIXTURES = join(import.meta.dir, '..', '..', 'fixtures', 'verify');
const PINNED_VERSION = 'borg1 2.2.0';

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
  exec: async () => ({ code: 0, stdout: '', stderr: '', timedOut: false }),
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

describe('analyzeBorg1List', () => {
  test('passes when all expected skills appear in the requested scope', () => {
    const stdout = JSON.stringify({
      trusted: true,
      skills: [{ name: 'good', scope: 'user', path: '/tmp/u/.borg1/skills/good/SKILL.md' }],
      diagnostics: [],
    });
    expect(
      analyzeBorg1List(
        stdout,
        [{ doc: '/tmp/u/.borg1/skills/good/SKILL.md', file: 'skills/good/SKILL.md' }],
        { scope: 'user', privatePaths: ['/tmp/u'] },
      ),
    ).toEqual({ findings: [], complete: true });
  });

  test('fails when project probe reports trusted=false', () => {
    const stdout = JSON.stringify({ trusted: false, skills: [], diagnostics: [] });
    expect(analyzeBorg1List(stdout, [], { scope: 'project', privatePaths: [] })).toEqual({
      error: 'project skills reported untrusted despite --trust',
    });
  });

  test('reports loader diagnostics as error findings and missing entries as presence warnings', () => {
    const stdout = JSON.stringify({
      trusted: true,
      skills: [{ name: 'ok', scope: 'project', path: '/p/.agents/skills/ok/SKILL.md' }],
      diagnostics: [
        { path: '/p/.agents/skills/bad/SKILL.md', message: 'broken at /p/.agents/skills/bad' },
      ],
    });
    const result = analyzeBorg1List(
      stdout,
      [
        { doc: '/p/.agents/skills/ok/SKILL.md', file: 'skills/ok/SKILL.md' },
        { doc: '/p/.agents/skills/bad/SKILL.md', file: 'skills/bad/SKILL.md' },
        { doc: '/p/.agents/skills/missing/SKILL.md', file: 'skills/missing/SKILL.md' },
      ],
      { scope: 'project', privatePaths: ['/p'] },
    );
    expect('error' in result).toBe(false);
    if ('error' in result) return;
    expect(result.complete).toBe(false);
    expect(result.findings).toHaveLength(2);
    expect(result.findings[0]).toMatchObject({
      checkId: 'borg1.skill-diagnostic',
      normalizedSeverity: 'error',
      file: 'skills/bad/SKILL.md',
      message: 'broken at <tmp>/.agents/skills/bad',
    });
    expect(result.findings[1]).toMatchObject({
      checkId: 'borg1.skill-presence',
      normalizedSeverity: 'warning',
      file: 'skills/missing/SKILL.md',
    });
  });

  test('rejects malformed JSON and invalid entry shapes', () => {
    expect('error' in analyzeBorg1List('not-json', [], { scope: 'user', privatePaths: [] })).toBe(
      true,
    );
    expect('error' in analyzeBorg1List('{}', [], { scope: 'user', privatePaths: [] })).toBe(true);
    expect(
      'error' in
        analyzeBorg1List(JSON.stringify({ skills: [{ bad: true }] }), [], {
          scope: 'user',
          privatePaths: [],
        }),
    ).toBe(true);
  });
});

describe('verifyBorg1 deep mode', () => {
  test('probes isolated user and trusted project homes and cleans up all temp dirs', async () => {
    const invocations: { args: readonly string[]; cwd: string | undefined }[] = [];
    const removed: string[] = [];
    const env = fakeInstalled({
      exec: async (_bin, args, opts?: ExecOptions): Promise<ExecResult> => {
        invocations.push({ args, cwd: opts?.cwd });
        const home = args[1] ?? '';
        const isProject = args.includes('--trust');
        const names = ['bad-nodesc', 'bad-noframe', 'bad-yaml', 'good-skill'];
        if (!isProject) {
          return {
            code: 0,
            stdout: JSON.stringify({
              trusted: false,
              skills: names.map((name) => ({
                name,
                scope: 'user',
                path: join(home, '.borg1', 'skills', name, 'SKILL.md'),
              })),
              diagnostics: [],
            }),
            stderr: '',
            timedOut: false,
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            trusted: true,
            skills: names.map((name) => ({
              name,
              scope: 'project',
              path: join(opts?.cwd ?? '', '.agents', 'skills', name, 'SKILL.md'),
            })),
            diagnostics: [],
          }),
          stderr: '',
          timedOut: false,
        };
      },
      removeTree: async (p) => {
        removed.push(p);
      },
    });

    const r = await verifyBorg1(env, {
      path: join(FIXTURES, 'dummytest'),
      modes: ['deep'],
      strict: false,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(invocations).toHaveLength(2);
    expect(invocations[0]?.args.slice(2)).toEqual(['skills', 'list', '--json']);
    expect(invocations[1]?.args.slice(2)).toEqual(['--trust', 'skills', 'list', '--json']);
    expect(removed).toHaveLength(4);
    expect(r.value.modes[0]).toMatchObject({
      mode: 'deep',
      status: 'ran',
      verdict: 'pass',
      coverage: { manifest: false, skills: true },
      findings: [],
    });
  });

  test('returns exec-error when loader exits non-zero without skill diagnostics', async () => {
    const env = fakeInstalled({
      exec: async (): Promise<ExecResult> => ({
        code: 1,
        stdout: '',
        stderr: 'boom',
        timedOut: false,
      }),
    });
    const r = await verifyBorg1(env, {
      path: join(FIXTURES, 'dummytest'),
      modes: ['deep'],
      strict: false,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.modes[0]).toMatchObject({
      mode: 'deep',
      status: 'error',
      skipReason: 'exec-error',
      verdict: null,
    });
  });

  test('attempts cleanup of all four temp roots even when one removeTree fails and returns Result err', async () => {
    const attempted: string[] = [];
    const env = fakeInstalled({
      exec: async (): Promise<ExecResult> => ({
        code: 1,
        stdout: '',
        stderr: 'boom',
        timedOut: false,
      }),
      removeTree: async (p) => {
        attempted.push(p);
        if (attempted.length === 1) throw new Error('EACCES removing first temp dir');
      },
    });
    const r = await verifyBorg1(env, {
      path: join(FIXTURES, 'dummytest'),
      modes: ['deep'],
      strict: false,
    });
    expect(attempted).toHaveLength(4);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe('generic');
    if (r.error.code !== 'generic') return;
    expect(r.error.message).toContain('EACCES removing first temp dir');
  });

  test('preserves abort rejection when cleanup also fails', async () => {
    const controller = new AbortController();
    const attempted: string[] = [];
    const env = fakeInstalled({
      exec: async (): Promise<ExecResult> => {
        controller.abort(new Error('cancelled-by-caller'));
        throw new Error('aborted-exec');
      },
      removeTree: async (p) => {
        attempted.push(p);
        throw new Error('cleanup-should-not-mask-abort');
      },
    });
    await expect(
      verifyBorg1(env, {
        path: join(FIXTURES, 'dummytest'),
        modes: ['deep'],
        strict: false,
        signal: controller.signal,
      }),
    ).rejects.toThrow('aborted-exec');
    expect(attempted).toHaveLength(4);
  });
});
