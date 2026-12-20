import { rmSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveRuntimeConfiguration } from '../../../src/config/runtime.ts';
import { defaultRuntimePorts } from '../../../src/ports/default.ts';
import type { ResolvedRuntimeConfiguration, RuntimePorts } from '../../../src/ports/types.ts';
import { runGit } from '../git-env.ts';
import { buildInTemporaryRoot } from '../temporary-root.ts';

export interface FixtureFleet {
  base: string; // mkdtemp root; everything lives under it
  home: string; // <base>/home — fake $HOME
  data: string; // <base>/data — $SKILLSMITH_DATA (store + ledger land here)
  checkout: string; // <base>/checkout — a REAL git repo (init + commit at build time)
  alphaSrc: string; // <checkout>/plugins/fh/skills/alpha
  betaSrc: string; // <checkout>/plugins/fh/skills/beta
  gammaSrc: string; // <base>/loose/gamma — non-git skill source
  headSha: string; // full 40-hex HEAD SHA of the checkout
  env: RuntimePorts; // default runtime ports with homeDir overridden to <home>
  envVars: Record<string, string | undefined>; // { SKILLSMITH_HOME: <data> }
  configuration: ResolvedRuntimeConfiguration;
  makeCheckoutDirty(): Promise<void>; // appends a line to alpha's SKILL.md (unstaged change)
  project: string; // <base>/project — a REAL git repo (init + one commit); the project-scope root
  projectReal: string; // realpath of <base>/project (macOS /var → /private/var)
}

interface FixtureFleetTemplate {
  readonly base: string;
  readonly headSha: string;
}

const populateFixtureFleetTemplate = async (base: string): Promise<FixtureFleetTemplate> => {
  const home = join(base, 'home');
  const data = join(base, 'data');
  const checkout = join(base, 'checkout');
  const alphaSrc = join(checkout, 'plugins', 'fh', 'skills', 'alpha');
  const betaSrc = join(checkout, 'plugins', 'fh', 'skills', 'beta');
  const gammaSrc = join(base, 'loose', 'gamma');
  const project = join(base, 'project');

  await Promise.all([
    mkdir(join(checkout, 'plugins', 'fh', 'skills', 'alpha', 'bin'), { recursive: true }),
    mkdir(join(checkout, 'plugins', 'fh', 'skills', 'beta'), { recursive: true }),
    mkdir(join(base, 'loose', 'gamma'), { recursive: true }),
    mkdir(join(home, '.claude', 'skills', '.system'), { recursive: true }),
    mkdir(join(home, '.claude', 'skills', 'copied'), { recursive: true }),
    mkdir(join(home, '.agents', 'skills', 'dup'), { recursive: true }),
    mkdir(join(home, '.codex', 'skills', 'dup'), { recursive: true }),
    mkdir(data, { recursive: true }),
    mkdir(project, { recursive: true }),
  ]);

  await Promise.all([
    writeFile(
      join(alphaSrc, 'SKILL.md'),
      `---
name: alpha
description: Fixture skill alpha.
---

# alpha
`,
    ),
    writeFile(
      join(alphaSrc, 'bin', 'run.sh'),
      `#!/bin/sh
echo alpha
`,
    ),
    symlink('SKILL.md', join(alphaSrc, 'link.md')),
    writeFile(
      join(betaSrc, 'SKILL.md'),
      `---
name: beta
description: Fixture skill beta.
---
`,
    ),
    writeFile(
      join(gammaSrc, 'SKILL.md'),
      `---
name: gamma
description: Non-git fixture skill.
---
`,
    ),
    writeFile(
      join(home, '.claude', 'skills', 'copied', 'SKILL.md'),
      `---
name: copied
---
`,
    ),
    writeFile(join(home, '.claude', 'skills', '.system', 'keep'), 'content'),
    writeFile(
      join(home, '.agents', 'skills', 'dup', 'SKILL.md'),
      `---
name: dup
---
`,
    ),
    writeFile(
      join(home, '.codex', 'skills', 'dup', 'SKILL.md'),
      `---
name: dup
---
`,
    ),
    writeFile(join(project, 'README.md'), '# project fixture\n'),
  ]);
  await chmod(join(alphaSrc, 'bin', 'run.sh'), 0o755);

  runGit(checkout, ['init', '-q', '-b', 'main']);
  runGit(checkout, [
    '-c',
    'user.email=fixture@skillsmith.test',
    '-c',
    'user.name=fixture',
    '-c',
    'commit.gpgsign=false',
    'add',
    '-A',
  ]);
  runGit(checkout, [
    '-c',
    'user.email=fixture@skillsmith.test',
    '-c',
    'user.name=fixture',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'fixture: initial',
  ]);
  runGit(checkout, ['remote', 'add', 'origin', 'git@github.com:smorinlabs/fixture-harness.git']);

  const headSha = runGit(checkout, ['rev-parse', 'HEAD']).trim();
  if (!/^[0-9a-f]{40}$/.test(headSha)) {
    throw new Error(`Invalid HEAD SHA: ${headSha}`);
  }

  runGit(project, ['init', '-q', '-b', 'main']);
  runGit(project, [
    '-c',
    'user.email=fixture@skillsmith.test',
    '-c',
    'user.name=fixture',
    '-c',
    'commit.gpgsign=false',
    'add',
    '-A',
  ]);
  runGit(project, [
    '-c',
    'user.email=fixture@skillsmith.test',
    '-c',
    'user.name=fixture',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'fixture: project',
  ]);

  return { base, headSha };
};

const fleetTemplates = new Map<string, Promise<FixtureFleetTemplate>>();
const createdFleetTemplateDirs = new Set<string>();
let fleetExitHookRegistered = false;

const registerFleetTemplateCleanup = (dir: string): void => {
  createdFleetTemplateDirs.add(dir);
  if (!fleetExitHookRegistered) {
    fleetExitHookRegistered = true;
    process.on('exit', () => {
      for (const path of createdFleetTemplateDirs) {
        try {
          rmSync(path, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup on process exit.
        }
      }
    });
  }
};

const getFixtureFleetTemplate = (): Promise<FixtureFleetTemplate> => {
  const dir = tmpdir();
  let cached = fleetTemplates.get(dir);
  if (cached === undefined) {
    cached = (async () => {
      const templateBase = await mkdtemp(join(dir, 'skillsmith-fleet-template-'));
      registerFleetTemplateCleanup(templateBase);
      try {
        return await populateFixtureFleetTemplate(templateBase);
      } catch (error) {
        fleetTemplates.delete(dir);
        createdFleetTemplateDirs.delete(templateBase);
        await rm(templateBase, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    })();
    fleetTemplates.set(dir, cached);
  }
  return cached;
};

const materializeFixtureFleet = async (
  base: string,
  template: FixtureFleetTemplate,
): Promise<FixtureFleet> => {
  await cp(template.base, base, { recursive: true, verbatimSymlinks: true });

  const home = join(base, 'home');
  const data = join(base, 'data');
  const checkout = join(base, 'checkout');
  const alphaSrc = join(checkout, 'plugins', 'fh', 'skills', 'alpha');
  const betaSrc = join(checkout, 'plugins', 'fh', 'skills', 'beta');
  const gammaSrc = join(base, 'loose', 'gamma');
  const project = join(base, 'project');

  await Promise.all([
    symlink(resolve(alphaSrc), join(home, '.claude', 'skills', 'alpha')),
    symlink(
      join(checkout, 'plugins', 'fh', 'skills', 'deleted'),
      join(home, '.claude', 'skills', 'dangler'),
    ),
    symlink(resolve(betaSrc), join(home, '.agents', 'skills', 'beta')),
    symlink(resolve(alphaSrc), join(home, '.codex', 'skills', 'legacy-only')),
    symlink(resolve(gammaSrc), join(home, '.codex', 'skills', 'gamma')),
  ]);

  const [projectReal, defaultEnv] = await Promise.all([realpath(project), defaultRuntimePorts()]);
  const env: RuntimePorts = {
    ...defaultEnv,
    homeDir: home,
    xdg: {
      config: join(home, '.config'),
      data: join(home, '.local', 'share'),
      cache: join(home, '.cache'),
    },
  };

  return {
    base,
    home,
    data,
    checkout,
    alphaSrc,
    betaSrc,
    gammaSrc,
    headSha: template.headSha,
    env,
    envVars: { SKILLSMITH_HOME: data },
    configuration: resolveRuntimeConfiguration({ SKILLSMITH_HOME: data }),
    makeCheckoutDirty: async () => {
      const skillPath = join(alphaSrc, 'SKILL.md');
      const content = await Bun.file(skillPath).text();
      await writeFile(skillPath, content + '\ndirty edit\n');
    },
    project,
    projectReal,
  };
};

export const buildFixtureFleet = async (): Promise<FixtureFleet> => {
  const template = await getFixtureFleetTemplate();
  return buildInTemporaryRoot('skillsmith-fleet-', (base) =>
    materializeFixtureFleet(base, template),
  );
};

export const destroyFixtureFleet = async (f: FixtureFleet): Promise<void> => {
  await rm(f.base, { recursive: true, force: true });
};
