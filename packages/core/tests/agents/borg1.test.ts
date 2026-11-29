import { describe, expect, test } from 'bun:test';
import type { InventoryIdentitySurface } from '../../src/agents/adapter-types.ts';
import { borg1Descriptor } from '../../src/agents/borg1/descriptor.ts';
import { borg1Adapter, borg1Agent } from '../../src/agents/borg1/index.ts';
import type { DetectionPorts } from '../../src/ports/types.ts';

const env = (
  existing: string[],
  runVersion: DetectionPorts['runVersion'] = async () => 'borg1 2.2.0',
): DetectionPorts => ({
  homeDir: '/Users/u',
  executableSearchPath: ['/usr/bin'],
  platform: 'darwin',
  xdg: { config: '/c', data: '/d', cache: '/k' },
  fileExists: async (p) => existing.includes(p),
  realpath: async (p) => p,
  listDir: async () => [],
  readText: async () => '',
  runVersion,
  pathKind: async () => 'absent' as const,
  isExecutable: async () => false,
  readBytes: async () => new Uint8Array(),
  readLink: async () => '',
  modifiedAt: async () => null,
});

const surface = (
  overrides: Partial<InventoryIdentitySurface> & { scope: InventoryIdentitySurface['scope'] },
): InventoryIdentitySurface => ({
  name: 'dup',
  origin: { kind: 'standalone' },
  rootOrdinal: 0,
  root: '/h/.agents/skills',
  path: '/h/.agents/skills/dup',
  realpath: '/h/.agents/skills/dup',
  ...overrides,
});

describe('borg1Agent', () => {
  test('tool identity + installHint', () => {
    expect(borg1Agent.tool).toBe('borg1');
    expect(borg1Agent.installHint).toContain(
      'cargo install --path <borg1-checkout>/crates/borg1-cli',
    );
  });

  test('descriptor is user+custom lifecycle at order 70', () => {
    expect(borg1Descriptor.id).toBe('borg1');
    expect(borg1Descriptor.order).toBe(70);
    expect(borg1Descriptor.capabilityVersion).toBe(2);
    expect(borg1Descriptor.operations['inventory-skills'].supported).toBeTrue();
    expect(borg1Descriptor.operations.diagnostics.supported).toBeTrue();
    for (const op of [
      'install',
      'uninstall',
      'dev',
      'promote',
      'undo',
      'plan',
      'apply',
      'sync',
      'update',
    ] as const) {
      expect(borg1Descriptor.operations[op].supported).toBeTrue();
      expect(borg1Descriptor.operations[op].scopes).toEqual(['user', 'custom']);
    }
    expect(borg1Descriptor.operations['verify-static'].supported).toBeTrue();
    expect(borg1Descriptor.operations['verify-static'].scopes).toEqual(['artifact']);
    expect(borg1Descriptor.operations['verify-deep'].supported).toBeTrue();
    expect(borg1Descriptor.operations['verify-deep'].scopes).toEqual(['artifact']);
    expect(borg1Descriptor.operations.adapt.supported).toBeFalse();
    expect(borg1Adapter.verification.gatePolicy).toEqual({
      installDeep: true,
      promote: 'static+deep',
      update: 'static+deep',
    });
  });

  test('detects the `borg1` binary in ~/.cargo/bin', async () => {
    const r = await borg1Agent.detect(env(['/Users/u/.cargo/bin/borg1']));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value[0]?.path).toBe('/Users/u/.cargo/bin/borg1');
      expect(r.value[0]?.version).toBe('borg1 2.2.0');
    }
  });

  test('no standalone command roots or plugin mapping in v1', () => {
    const paths = {
      homeDir: '/h',
      executableSearchPath: [],
      platform: 'linux' as const,
      xdg: { config: '/h/.config', data: '/h/.local/share', cache: '/h/.cache' },
    };
    const ctx = { cwd: '/p', configuration: {} as never };
    expect(borg1Agent.getCommandRoots(paths, 'user', ctx)).toEqual([]);
    expect(borg1Agent.getPluginSkillDir('/x')).toBeNull();
    expect(borg1Agent.getPluginCommandDir('/x')).toBeNull();
  });

  test('collisions resolve user-native > user-compat > project-native > project-compat', () => {
    const resolve = borg1Agent.resolveInventoryCollision;
    if (!resolve) throw new Error('borg1 collision resolver is missing');
    const userNative = surface({
      scope: 'user',
      rootOrdinal: 0,
      root: '/h/.borg1/skills',
      path: '/h/.borg1/skills/dup',
      realpath: '/h/.borg1/skills/dup',
    });
    const userCompat = surface({
      scope: 'user',
      rootOrdinal: 1,
      root: '/h/.agents/skills',
      path: '/h/.agents/skills/dup',
      realpath: '/h/.agents/skills/dup',
    });
    const projectNative = surface({
      scope: 'project',
      rootOrdinal: 0,
      root: '/p/.borg1/skills',
      path: '/p/.borg1/skills/dup',
      realpath: '/p/.borg1/skills/dup',
    });
    const projectCompat = surface({
      scope: 'project',
      rootOrdinal: 1,
      root: '/p/.agents/skills',
      path: '/p/.agents/skills/dup',
      realpath: '/p/.agents/skills/dup',
    });
    expect(resolve([projectCompat, projectNative, userCompat, userNative])).toBe(userNative.path);
    expect(resolve([projectCompat, projectNative, userCompat])).toBe(userCompat.path);
    expect(resolve([projectCompat, projectNative])).toBe(projectNative.path);
    expect(resolve([projectCompat])).toBe(projectCompat.path);
    expect(resolve([])).toBeNull();
  });
});
