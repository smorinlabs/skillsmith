import { join } from 'node:path';
import type { Scope } from '../../config/types.ts';
import type { PlatformPaths } from '../../ports/types.ts';
import type { SkillRootsCtx } from '../adapter-types.ts';

export const getSkillRoots = (
  env: PlatformPaths,
  scope: Scope,
  ctx: SkillRootsCtx,
): readonly string[] => {
  switch (scope) {
    case 'user':
      return [join(env.homeDir, '.borg1', 'skills'), join(env.homeDir, '.agents', 'skills')];
    case 'project':
      return [join(ctx.cwd, '.borg1', 'skills'), join(ctx.cwd, '.agents', 'skills')];
    case 'system':
      return [];
    case 'managed':
      return [];
  }
};
