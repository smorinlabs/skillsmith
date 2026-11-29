import type { InventoryBundle, InventoryIdentitySurface, ToolAdapter } from '../adapter-types.ts';
import { getCommandRoots } from './command-roots.ts';
import { BORG1_VERIFIED_AGAINST, borg1Descriptor } from './descriptor.ts';
import { detect } from './detect.ts';
import { installHint } from './install-hint.ts';
import { borg1PlacementBundle } from './placement.ts';
import { getPluginCommandDir, getPluginSkillDir } from './plugin-paths.ts';
import { getSkillRoots } from './skill-roots.ts';
import { BORG1_TARGET_MANIFEST, verifyBorg1 } from './verify.ts';

// Verified borg1 precedence (first claimant wins):
// 1. ~/.borg1/skills/ (user native)
// 2. ~/.agents/skills/ (user compatibility)
// 3. <repo>/.borg1/skills/ (project native)
// 4. <cwd..repo>/.agents/skills/ (project compatibility)
const precedenceKey = (candidate: InventoryIdentitySurface): readonly [number, number] => {
  const root = candidate.root.replaceAll('\\', '/');
  const native = /(?:^|\/)\.borg1\/skills\/?$/.test(root);
  if (candidate.scope === 'user' && native) return [0, candidate.rootOrdinal];
  if (candidate.scope === 'user') return [1, candidate.rootOrdinal];
  if (candidate.scope === 'project' && native) return [2, candidate.rootOrdinal];
  if (candidate.scope === 'project') return [3, candidate.rootOrdinal];
  return [4, candidate.rootOrdinal];
};

const resolveInventoryCollision = (
  candidates: readonly InventoryIdentitySurface[],
): string | null => {
  const ordered = [...candidates].sort((a, b) => {
    const [rankA, ordA] = precedenceKey(a);
    const [rankB, ordB] = precedenceKey(b);
    return rankA - rankB || ordA - ordB;
  });
  return ordered[0]?.path ?? null;
};

export const borg1Agent: InventoryBundle<'borg1'> = {
  tool: 'borg1',
  installHint,
  detect,
  getSkillRoots,
  getCommandRoots,
  getPluginSkillDir,
  getPluginCommandDir,
  resolveInventoryCollision,
};

export const borg1Adapter = {
  descriptor: borg1Descriptor,
  inventory: borg1Agent,
  verification: {
    verifiedAgainst: BORG1_VERIFIED_AGAINST,
    modes: ['static', 'deep'],
    verify: verifyBorg1,
    gatePolicy: { installDeep: true, promote: 'static+deep', update: 'static+deep' },
    targetManifests: [BORG1_TARGET_MANIFEST],
    renderedFacts: {
      deepSkillCoverageSuffix: null,
      installStaticNotice: null,
    },
  },
  placement: borg1PlacementBundle,
} satisfies ToolAdapter<'borg1'>;
