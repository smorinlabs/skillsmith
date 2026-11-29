import { describe, expect, test } from 'bun:test';
import { getSkillRoots } from '../../../src/agents/borg1/skill-roots.ts';
import { resolveRuntimeConfiguration } from '../../../src/config/runtime.ts';
import type { PlatformPaths } from '../../../src/ports/types.ts';

const paths: PlatformPaths = {
  homeDir: '/home/u',
  executableSearchPath: [],
  platform: 'linux',
  xdg: {
    config: '/home/u/.config',
    data: '/home/u/.local/share',
    cache: '/home/u/.cache',
  },
};
const ctx = { cwd: '/work/proj', configuration: resolveRuntimeConfiguration({}) };

describe('borg1 getSkillRoots', () => {
  test('user returns native ~/.borg1/skills ahead of compat ~/.agents/skills', () => {
    expect(getSkillRoots(paths, 'user', ctx)).toEqual([
      '/home/u/.borg1/skills',
      '/home/u/.agents/skills',
    ]);
  });

  test('project returns native .borg1/skills ahead of compat .agents/skills', () => {
    expect(getSkillRoots(paths, 'project', ctx)).toEqual([
      '/work/proj/.borg1/skills',
      '/work/proj/.agents/skills',
    ]);
  });

  test('system and managed return empty', () => {
    expect(getSkillRoots(paths, 'system', ctx)).toEqual([]);
    expect(getSkillRoots(paths, 'managed', ctx)).toEqual([]);
  });
});
