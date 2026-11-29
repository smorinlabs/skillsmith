import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { access, chmod, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CHECK_EXIT_CODE_DEPRECATION,
  CURRENT_READ_APPLICATIONS,
  type CurrentReadApplicationRegistry,
  runAgentsApplication,
  runCheckApplication,
  runCommandsApplication,
  runConfigGetApplication,
  runConfigListApplication,
  runConfigSetApplication,
  runConfigUnsetApplication,
  runCrossToolNamesApplication,
  runDoctorApplication,
  runListApplication,
  runStatusApplication,
  runVerifyApplication,
} from '../../src/application/read-services.ts';
import type {
  CurrentApplicationContext,
  CurrentCommandRequest,
  InteractionPort,
} from '../../src/application/types.ts';
import { resolveRuntimeConfiguration } from '../../src/config/runtime.ts';
import type { EffectiveConfig } from '../../src/config/types.ts';
import type { ProjectContext } from '../../src/context/types.ts';
import type { ScanEnv } from '../../src/env/types.ts';
import {
  createObservationEmitter,
  createOperationContext,
  noopObserver,
} from '../../src/observation/index.ts';
import { runtimePorts } from '../fixtures/runtime-ports.ts';
import { confineArtifactCoordination } from '../fixtures/test-coordination.ts';

// `config set` saves through the production coordinator factory; confine it to this file.
const coordinationRoot = mkdtempSync(join(tmpdir(), 'skillsmith-read-services-coordination-'));
confineArtifactCoordination(coordinationRoot);
afterAll(async () => {
  await rm(coordinationRoot, { recursive: true, force: true });
});

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((path) => rm(path, { recursive: true })));
});

const env = (root = '/h', overrides: Partial<ScanEnv> = {}): ScanEnv => ({
  homeDir: root,
  path: [],
  platform: 'linux',
  xdg: {
    config: join(root, '.config'),
    data: join(root, '.local', 'share'),
    cache: join(root, '.cache'),
  },
  fileExists: async () => false,
  realpath: async (path) => path,
  listDir: async () => [],
  readText: async () => '',
  runVersion: async () => 'unknown',
  exec: async () => ({ code: 1, stdout: '', stderr: '', timedOut: false }),
  pathKind: async () => 'absent',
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
  withFileLock: (_path, operation) => operation(),
  modifiedAt: async () => null,
  ...overrides,
});

const projectContext = (cwd = '/project'): ProjectContext => ({
  invocationCwd: cwd,
  effectiveCwd: cwd,
  projectRoot: cwd,
  projectIdentity: cwd,
  projectKind: 'git',
  discoveredConfigPath: null,
  explicitConfigPath: null,
});

const effectiveConfig = (value: EffectiveConfig['value'] = {}): EffectiveConfig => ({
  value,
  sources: value.tool === undefined ? {} : { tool: 'user' },
  layers: {
    defaults: {},
    system: {},
    user: value,
    project: {},
    'explicit-file': {},
    env: {},
    cli: {},
  },
  paths: {},
});

const interaction: InteractionPort = {
  mode: 'noninteractive',
  choose: async () => ({ status: 'refused', reason: 'not used by read services' }),
  confirm: async () => ({ status: 'refused', reason: 'not used by read services' }),
};

const observation = Object.freeze({
  context: createOperationContext({
    command: 'skillsmith test',
    workflow: 'test',
    clock: {
      wallNowIso: () => '2026-01-01T00:00:00.000Z',
      monotonicMilliseconds: () => 0,
    },
    id: { nextId: () => 'test-operation' },
  }),
  emitter: createObservationEmitter({
    observer: noopObserver,
    toolIds: ['claude-code', 'codex', 'kilo-code', 'opencode'],
  }),
});

const context = (
  scanEnv = env(),
  config: EffectiveConfig = effectiveConfig(),
  project: ProjectContext = projectContext(),
): CurrentApplicationContext => ({
  observation,
  ports: runtimePorts(scanEnv),
  artifactCoordinator: {} as CurrentApplicationContext['artifactCoordinator'],
  configuration: resolveRuntimeConfiguration({}),
  interaction,
  invocationCwd: project.invocationCwd,
  globalOptions: {},
  projectContext: project,
  effectiveConfig: config,
});

const request = (
  arguments_: readonly unknown[] = [],
  options: Readonly<Record<string, unknown>> = {},
): CurrentCommandRequest => ({ arguments: arguments_, options });

const poisonedContext = (): CurrentApplicationContext =>
  new Proxy({} as CurrentApplicationContext, {
    get: (_target, property) => {
      throw new Error(`unexpected context access: ${String(property)}`);
    },
  });

describe('current read application registry', () => {
  test('closes every assigned command spec over typed services', () => {
    const registry: CurrentReadApplicationRegistry = CURRENT_READ_APPLICATIONS;
    expect(Object.keys(registry)).toEqual([
      'agents',
      'configGet',
      'configSet',
      'configList',
      'configUnset',
      'list',
      'commands',
      'crossToolNames',
      'doctor',
      'check',
      'verify',
      'status',
    ]);
    expect(Object.isFrozen(registry)).toBeTrue();
    expect(registry.agents).toBe(runAgentsApplication);
    expect(registry.configGet).toBe(runConfigGetApplication);
    expect(registry.configSet).toBe(runConfigSetApplication);
    expect(registry.configList).toBe(runConfigListApplication);
    expect(registry.configUnset).toBe(runConfigUnsetApplication);
    expect(registry.list).toBe(runListApplication);
    expect(registry.commands).toBe(runCommandsApplication);
    expect(registry.crossToolNames).toBe(runCrossToolNamesApplication);
    expect(registry.check).toBe(runCheckApplication);
    expect(registry.verify).toBe(runVerifyApplication);
    expect(registry.status).toBe(runStatusApplication);
  });

  test('source has no CLI runtime or environment construction dependency', async () => {
    const source = await readFile(
      join(import.meta.dir, '../../src/application/read-services.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/@skillsmith\/cli|commander|defaultScanEnv|\bprocess\b/);
    expect(source).not.toMatch(/render[A-Z]|stdout|stderr|stdin|exitCode\s*:/);
  });
});

describe('validation happens before discovery or effects', () => {
  test('unknown agents tool is a semantic usage/capability outcome', async () => {
    const outcome = await runAgentsApplication(
      request([], { tool: ['future-tool'] }),
      poisonedContext(),
    );
    expect(outcome.exitClass).toBe('usage');
    expect(outcome.diagnostics[0]?.code).toBe('invalid-enum');
  });

  test('config validation does not resolve project state', async () => {
    const get = await runConfigGetApplication(request(['future.key']), poisonedContext());
    const set = await runConfigSetApplication(request(['tool', 'future-tool']), poisonedContext());
    expect(get.exitClass).toBe('usage');
    expect(get.diagnostics[0]?.message).toContain('unknown config key');
    expect(set.exitClass).toBe('usage');
    expect(set.diagnostics[0]?.message).toContain('invalid value');
  });

  test('all config operations reject conflicting scope shorthand before project discovery', async () => {
    const outcomes = await Promise.all([
      runConfigGetApplication(
        request(['tool'], { scope: 'project', user: true }),
        poisonedContext(),
      ),
      runConfigSetApplication(
        request(['tool', 'codex'], { scope: 'project', user: true }),
        poisonedContext(),
      ),
      runConfigListApplication(request([], { scope: 'project', user: true }), poisonedContext()),
      runConfigUnsetApplication(
        request(['tool'], { scope: 'project', user: true }),
        poisonedContext(),
      ),
    ]);
    expect(outcomes.map((outcome) => outcome.exitClass)).toEqual([
      'usage',
      'usage',
      'usage',
      'usage',
    ]);
    expect(outcomes.every((outcome) => outcome.diagnostics[0]?.message.includes('conflicts'))).toBe(
      true,
    );
  });

  test('cross-option relations fail before environment access', async () => {
    const list = await runListApplication(
      request([], { enabled: true, disabled: true }),
      poisonedContext(),
    );
    const check = await runCheckApplication(
      request([], { reportOnly: true, exitCode: true }),
      poisonedContext(),
    );
    const verify = await runVerifyApplication(
      request(['/plugin'], { static: true, deep: true }),
      poisonedContext(),
    );
    const doctor = await runDoctorApplication(request([], { scope: 'managed' }), poisonedContext());
    const status = await runStatusApplication(
      request([], { lockfile: 'skillsmith.lock' }),
      poisonedContext(),
    );
    expect([
      list.exitClass,
      check.exitClass,
      verify.exitClass,
      doctor.exitClass,
      status.exitClass,
    ]).toEqual(['usage', 'usage', 'usage', 'capability', 'usage']);
    expect(status.diagnostics[0]?.message).toBe('--lockfile requires --file');
  });
});

describe('read and config outcomes', () => {
  test('status preserves cancellation during project placement and artifact-pair selection', async () => {
    const nonGit = projectContext('/workspace');
    const explicitProject = {
      ...nonGit,
      projectRoot: null,
      projectIdentity: null,
      projectKind: 'non-git' as const,
    };
    const placementCancelled = await runStatusApplication(
      request([], { scope: 'project' }),
      context(
        env('/workspace', {
          realpath: async () => {
            throw { code: 'ABORT_ERR' };
          },
        }),
        effectiveConfig(),
        explicitProject,
      ),
    );
    expect(placementCancelled).toMatchObject({
      exitClass: 'cancelled',
      diagnostics: [{ code: 'cancelled' }],
    });

    const artifactCancelled = await runStatusApplication(
      request(),
      context(
        env('/project', {
          realpath: async (path) => path,
          pathKind: async (path) => {
            if (path === '/project/skillsmith.toml') throw { code: 'ABORT_ERR' };
            return 'absent';
          },
        }),
      ),
    );
    expect(artifactCancelled).toMatchObject({
      exitClass: 'cancelled',
      diagnostics: [{ code: 'cancelled' }],
    });
  });

  test('status cancellation dominates racing project and configuration preflight outcomes', async () => {
    const projectController = new AbortController();
    const projectBase = context(
      env('/workspace', {
        realpath: async () => {
          projectController.abort();
          throw new Error('ordinary project preflight failure');
        },
      }),
    );
    const { projectContext: _projectContext, ...projectWithoutContext } = projectBase;
    const projectRace: CurrentApplicationContext = {
      ...projectWithoutContext,
      signal: projectController.signal,
    };
    const projectCancelled = await runStatusApplication(request(), projectRace);

    const translatedProjectBase = context(
      env('/workspace', {
        realpath: async () => {
          throw { code: 'ABORT_ERR' };
        },
      }),
    );
    const { projectContext: _translatedProjectContext, ...translatedProjectWithoutContext } =
      translatedProjectBase;
    const translatedProjectCancelled = await runStatusApplication(request(), {
      ...translatedProjectWithoutContext,
    });

    const rejectedProjectController = new AbortController();
    const rejectedProjectBase = context(
      env('/workspace', {
        pathKind: async () => 'dir',
      }),
    );
    const { projectContext: _rejectedProjectContext, ...rejectedProjectWithoutContext } =
      rejectedProjectBase;
    const rejectedProjectCancelled = await runStatusApplication(request(), {
      ...rejectedProjectWithoutContext,
      ports: {
        ...rejectedProjectWithoutContext.ports,
        git: {
          ...rejectedProjectWithoutContext.ports.git,
          findRepositoryRoot: async () => {
            rejectedProjectController.abort();
            throw Object.assign(new Error('ordinary rejected project preflight'), {
              code: 'EACCES',
            });
          },
        },
      },
      signal: rejectedProjectController.signal,
    });

    const placementController = new AbortController();
    const placementCancelled = await runStatusApplication(request([], { scope: 'project' }), {
      ...context(
        env('/workspace', {
          realpath: async (path) => {
            placementController.abort();
            return path;
          },
        }),
      ),
      signal: placementController.signal,
    });

    const configController = new AbortController();
    const projectConfigPath = '/workspace/skillsmith.toml';
    const configBase = context(
      env('/workspace', {
        fileExists: async (path) => path === projectConfigPath,
        readText: async () => {
          configController.abort();
          throw new Error('ordinary configuration preflight failure');
        },
      }),
      effectiveConfig(),
      { ...projectContext('/workspace'), discoveredConfigPath: projectConfigPath },
    );
    const { effectiveConfig: _effectiveConfig, ...configWithoutEffective } = configBase;
    const configRace: CurrentApplicationContext = {
      ...configWithoutEffective,
      signal: configController.signal,
    };
    const configCancelled = await runStatusApplication(request(), configRace);

    const translatedConfigPath = '/workspace/translated.toml';
    const translatedConfigBase = context(
      env('/workspace', {
        fileExists: async (path) => path === translatedConfigPath,
        readText: async () => {
          throw { code: 'ABORT_ERR' };
        },
      }),
      effectiveConfig(),
      { ...projectContext('/workspace'), discoveredConfigPath: translatedConfigPath },
    );
    const { effectiveConfig: _translatedEffectiveConfig, ...translatedConfigWithoutEffective } =
      translatedConfigBase;
    const translatedConfigCancelled = await runStatusApplication(request(), {
      ...translatedConfigWithoutEffective,
    });

    const rejectedConfigController = new AbortController();
    const rejectedConfigBase = context(env('/workspace'), effectiveConfig());
    const { effectiveConfig: _rejectedEffectiveConfig, ...rejectedConfigWithoutEffective } =
      rejectedConfigBase;
    const rejectedConfigCancelled = await runStatusApplication(request(), {
      ...rejectedConfigWithoutEffective,
      ports: {
        ...rejectedConfigWithoutEffective.ports,
        fileExists: async () => {
          rejectedConfigController.abort();
          throw new Error('rejected configuration preflight');
        },
      },
      signal: rejectedConfigController.signal,
    });

    for (const outcome of [
      projectCancelled,
      translatedProjectCancelled,
      rejectedProjectCancelled,
      placementCancelled,
      configCancelled,
      translatedConfigCancelled,
      rejectedConfigCancelled,
    ]) {
      expect(outcome).toMatchObject({
        exitClass: 'cancelled',
        diagnostics: [{ code: 'cancelled', message: 'status read was cancelled' }],
      });
    }
  });

  test('agents, list, and commands return structured no-mutation reports', async () => {
    const current = context(env(), effectiveConfig({ tool: 'codex' }));
    const [agents, skills, commands] = await Promise.all([
      runAgentsApplication(request([], { detectedOnly: true }), current),
      runListApplication(request([[]], { long: true }), current),
      runCommandsApplication(request([[]]), current),
    ]);
    expect(agents.exitClass).toBe('success');
    expect(agents.report.detectedOnly).toBeTrue();
    expect([...agents.report.detections.keys()]).toEqual([
      'claude-code',
      'codex',
      'kilo-code',
      'opencode',
      'muse',
      'antigravity',
      'borg1',
    ]);
    expect(skills.report).toEqual({
      entries: [],
      collisionGroups: [],
      long: true,
      selection: {
        source: 'bounded-default',
        tools: ['codex'],
        scopes: ['system', 'user', 'project', 'managed'],
        filters: {
          names: [],
          mode: null,
          source: null,
          revision: null,
          description: null,
          verification: null,
          enabled: null,
          duplicates: false,
        },
        outcome: 'selected',
      },
    });
    expect(commands.report).toEqual({
      entries: [],
      long: false,
      selection: {
        source: 'bounded-default',
        tools: ['codex'],
        scopes: ['user', 'project'],
        filters: { names: [], enabled: null },
        outcome: 'selected',
      },
    });
    expect([agents.mutation.kind, skills.mutation.kind, commands.mutation.kind]).toEqual([
      'none',
      'none',
      'none',
    ]);
  });

  test('agents returns a deeply immutable detection product without changing ReadonlyMap shape', async () => {
    const outcome = await runAgentsApplication(
      request([], { tool: ['codex'] }),
      context(
        env('/h', {
          path: ['/tools'],
          fileExists: async (path) => path === '/tools/codex',
          runVersion: async () => '1.2.3',
        }),
      ),
    );
    const records = outcome.report.detections.get('codex') ?? [];

    expect(outcome.exitClass).toBe('success');
    expect(outcome.report.detections).toBeInstanceOf(Map);
    expect([...outcome.report.detections.keys()]).toEqual(['codex']);
    expect(records).toEqual([{ path: '/tools/codex', version: '1.2.3', installMethod: 'unknown' }]);
    expect(Object.isFrozen(outcome.report)).toBeTrue();
    expect(Object.isFrozen(outcome.report.detections)).toBeTrue();
    expect(Object.isFrozen(records)).toBeTrue();
    expect(Object.isFrozen(records[0])).toBeTrue();
    expect(Object.isFrozen(outcome.report.capabilities)).toBeTrue();
    expect(Object.isFrozen(outcome.report.capabilities?.tools)).toBeTrue();
    expect(() =>
      (outcome.report.detections as unknown as Map<string, readonly unknown[]>).set('codex', []),
    ).toThrow('agents detection inventory is immutable');
    expect(() => Map.prototype.set.call(outcome.report.detections, 'codex', [])).toThrow();
  });

  test('config get/list preserve effective values, sources, and notices', async () => {
    const config: EffectiveConfig = {
      ...effectiveConfig({ tool: 'codex' }),
      notices: [
        {
          code: 'legacy-project-config',
          path: '/project/skillsmith.toml',
          migrationPending: true,
          migrationPhase: 2,
        },
      ],
    };
    const current = context(env(), config);
    const get = await runConfigGetApplication(request(['tool']), current);
    const list = await runConfigListApplication(request(), current);
    expect(get.report).toEqual({
      key: 'tool',
      value: 'codex',
      source: 'user',
      notices: config.notices ?? [],
    });
    expect(get.diagnostics[0]?.code).toBe('legacy-project-config');
    expect(list.report.effective).toEqual({ tool: 'codex' });
    expect(list.report.sources).toEqual({ tool: 'user' });
    expect(list.report.notices).toEqual(config.notices);
  });

  test('config set and unset report applied mutations and the touched file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skillsmith-read-services-'));
    temporaryRoots.push(root);
    const current = context(env(root), effectiveConfig(), projectContext(root));
    const set = await runConfigSetApplication(
      request(['tool', 'codex'], { scope: 'user' }),
      current,
    );
    expect(set.exitClass).toBe('success');
    expect(set.report.file).toBe(join(root, '.config', 'skillsmith', 'config.toml'));
    expect(set.mutation).toEqual({
      kind: 'applied',
      planned: 1,
      changed: 1,
      unchanged: 0,
      failed: 0,
    });
    expect(await readFile(set.report.file as string, 'utf8')).toContain('tool = "codex"');

    const unset = await runConfigUnsetApplication(request(['tool'], { scope: 'user' }), current);
    expect(unset.exitClass).toBe('success');
    expect(unset.report.file).toBe(set.report.file);
    expect(unset.mutation.kind).toBe('applied');
    expect(await readFile(unset.report.file as string, 'utf8')).not.toContain('tool');
  });

  test('get, set, list, and unset honor every shorthand with an injected system path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skillsmith-read-scopes-'));
    temporaryRoots.push(root);
    const projectFile = join(root, 'skillsmith.toml');
    const systemFile = join(root, 'system', 'config.toml');
    const userFile = join(root, '.config', 'skillsmith', 'config.toml');
    const project = { ...projectContext(root), discoveredConfigPath: projectFile };
    const base = context(env(root), effectiveConfig(), project);
    const current: CurrentApplicationContext = {
      observation: base.observation,
      artifactCoordinator: base.artifactCoordinator,
      configuration: base.configuration,
      interaction: base.interaction,
      invocationCwd: base.invocationCwd,
      globalOptions: base.globalOptions,
      projectContext: project,
      ports: {
        ...base.ports,
        systemConfigPath: systemFile,
        fileExists: async (path) =>
          access(path)
            .then(() => true)
            .catch(() => false),
      },
    };
    const scopes = [
      { scope: 'system', file: systemFile },
      { scope: 'user', file: userFile },
      { scope: 'project', file: projectFile },
    ] as const;

    for (const selected of scopes) {
      const set = await runConfigSetApplication(
        request(['tool', 'codex'], { [selected.scope]: true }),
        current,
      );
      expect(set).toMatchObject({
        exitClass: 'success',
        report: { key: 'tool', value: 'codex', scope: selected.scope, file: selected.file },
      });
    }
    for (const selected of scopes) {
      const get = await runConfigGetApplication(
        request(['tool'], { [selected.scope]: true }),
        current,
      );
      expect(get).toMatchObject({
        exitClass: 'success',
        report: { key: 'tool', value: 'codex', scope: selected.scope },
      });
      const list = await runConfigListApplication(request([], { [selected.scope]: true }), current);
      expect(list).toMatchObject({
        exitClass: 'success',
        report: { scope: selected.scope, layers: { [selected.scope]: expect.any(Object) } },
      });
      const unset = await runConfigUnsetApplication(
        request(['tool'], { [selected.scope]: true }),
        current,
      );
      expect(unset).toMatchObject({
        exitClass: 'success',
        report: { key: 'tool', scope: selected.scope, file: selected.file },
      });
      expect(await readFile(selected.file, 'utf8')).not.toContain('codex');
    }
  });

  test('permission failures remain semantic exit-class outcomes with no staged residue', async () => {
    const root = await mkdtemp(join(tmpdir(), 'skillsmith-read-permission-'));
    temporaryRoots.push(root);
    const current = context(env(root), effectiveConfig(), projectContext(root));
    const directory = join(root, '.config', 'skillsmith');
    await chmod(root, 0o500);
    let outcome: Awaited<ReturnType<typeof runConfigSetApplication>>;
    try {
      outcome = await runConfigSetApplication(request(['tool', 'codex'], { user: true }), current);
    } finally {
      await chmod(root, 0o700);
    }
    expect(outcome.exitClass).toBe('permission');
    expect(outcome.diagnostics[0]?.code).toBe('permission-denied');
    expect(await readFile(join(directory, 'config.toml'), 'utf8').catch(() => null)).toBeNull();
  });

  test('check deprecation remains semantic metadata', () => {
    expect(CHECK_EXIT_CODE_DEPRECATION).toEqual({
      spelling: '--exit-code',
      replacement: 'default check behavior',
      removalVersion: '2.0',
      message: '--exit-code is deprecated; check already fails on errors by default',
    });
    expect(Object.isFrozen(CHECK_EXIT_CODE_DEPRECATION)).toBeTrue();
  });
});
