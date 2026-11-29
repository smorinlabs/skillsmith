import { type ToolDescriptor, fullLifecycleOperations } from '../adapter-types.ts';

export const BORG1_VERIFIED_AGAINST = '2.2.0';

const USER_CUSTOM_FACT: ToolDescriptor['operations']['install'] = {
  supported: true,
  scopes: ['user', 'custom'],
  remediation: null,
};

// borg1 lifecycle is user+custom scoped: project mutations are deferred
// (D-scope; `<project>/.agents/skills` collides with Codex — see issue #99), so
// project stays inventory/diagnostics/verify while capability selection refuses
// mutations.
export const borg1Descriptor: ToolDescriptor<'borg1'> = {
  id: 'borg1',
  order: 70,
  capabilityVersion: 2,
  operations: {
    ...fullLifecycleOperations('borg1'),
    install: USER_CUSTOM_FACT,
    uninstall: USER_CUSTOM_FACT,
    dev: USER_CUSTOM_FACT,
    promote: USER_CUSTOM_FACT,
    undo: USER_CUSTOM_FACT,
    plan: USER_CUSTOM_FACT,
    apply: USER_CUSTOM_FACT,
    sync: USER_CUSTOM_FACT,
    update: USER_CUSTOM_FACT,
  },
};
