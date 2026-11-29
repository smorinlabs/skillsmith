import { join } from 'node:path';
import { errorMessage, genericError } from '../../errors.ts';
import { err, ok } from '../../result.ts';
import { DEEP_TIMEOUT_MS, STATIC_TIMEOUT_MS } from '../../verify/constants.ts';
import { extractVersionToken, modeVerdictFor, toolVerdictFor } from '../../verify/normalize.ts';
import type {
  ModeResult,
  ToolVerifier,
  ToolVerifyOptions,
  VerifyFinding,
  VerifyMode,
  VerifyPorts,
} from '../../verify/types.ts';
import { BORG1_VERIFIED_AGAINST } from './descriptor.ts';
import { detect } from './detect.ts';

// borg1 ships no user-installable plugin manifest format; verification validates
// Agent Skills directories directly via `borg1 skills validate` and
// `borg1 skills list`. The manifest name is descriptive metadata only.
export const BORG1_TARGET_MANIFEST = '.borg1-plugin/plugin.json';

const isolatedEnv = (home: string): Record<string, string> => ({
  HOME: home,
  XDG_CONFIG_HOME: join(home, '.config'),
  XDG_DATA_HOME: join(home, '.local', 'share'),
  XDG_CACHE_HOME: join(home, '.cache'),
  XDG_STATE_HOME: join(home, '.local', 'state'),
});

const sanitizeDiagnostic = (value: string, privatePaths: readonly string[]): string => {
  let text = value;
  for (const path of privatePaths) {
    if (path.length > 0) text = text.replaceAll(path, '<tmp>');
  }
  return Array.from(text, (character) => (character.charCodeAt(0) < 32 ? ' ' : character))
    .join('')
    .slice(0, 2048);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const fileLabel = (name: string, kind: 'plugin' | 'skill'): string =>
  kind === 'skill' ? 'SKILL.md' : `skills/${name}/SKILL.md`;

const errorResult = (
  mode: VerifyMode,
  coverage: ModeResult['coverage'],
  command: string,
  skipReason: 'timeout' | 'exec-error',
): ModeResult => ({
  mode,
  status: 'error',
  skipReason,
  coverage,
  verdict: null,
  command,
  findings: [],
});

type ValidateParse = { findings: VerifyFinding[] } | { execError: true };

/**
 * Pure. Parses one `borg1 skills validate <dir> --json` document.
 */
export const parseBorg1ValidateOutput = (
  stdout: string,
  file: string,
  privatePaths: readonly string[] = [],
): ValidateParse => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { execError: true };
  }
  if (!isRecord(parsed) || typeof parsed.valid !== 'boolean') return { execError: true };
  const rawDiagnostics = Array.isArray(parsed.diagnostics) ? parsed.diagnostics : [];
  const findings: VerifyFinding[] = [];
  for (const entry of rawDiagnostics) {
    if (!isRecord(entry)) continue;
    const message =
      typeof entry.message === 'string'
        ? sanitizeDiagnostic(entry.message, privatePaths)
        : 'borg1 skill validation failed';
    findings.push({
      checkId: 'borg1.skill-diagnostic',
      toolSeverity: 'error',
      normalizedSeverity: 'error',
      message,
      file,
      subject: 'skill',
      raw: sanitizeDiagnostic(JSON.stringify(entry), privatePaths),
    });
  }
  if (!parsed.valid && findings.length === 0) {
    findings.push({
      checkId: 'borg1.invalid',
      toolSeverity: null,
      normalizedSeverity: 'error',
      message: 'borg1 skill validation failed',
      file,
      subject: 'skill',
    });
  }
  return { findings };
};

const enumerateSkills = async (env: VerifyPorts, path: string): Promise<string[]> => {
  const skillsDir = join(path, 'skills');
  if (!(await env.fileExists(skillsDir))) return [];
  const names: string[] = [];
  for (const name of await env.listDir(skillsDir)) {
    if (name.startsWith('.')) continue;
    if (!(await env.fileExists(join(skillsDir, name, 'SKILL.md')))) continue;
    names.push(name);
  }
  return names.sort();
};

const runStaticMode = async (
  env: VerifyPorts,
  binary: string,
  opts: ToolVerifyOptions,
): Promise<ModeResult> => {
  const names = await enumerateSkills(env, opts.path);
  const coverage = { manifest: false, skills: true };
  if (names.length === 0) {
    return {
      mode: 'static',
      status: 'ran',
      skipReason: null,
      coverage: { manifest: false, skills: false },
      verdict: 'pass',
      command: '(skipped: no skills to validate)',
      findings: [
        {
          checkId: 'borg1.no-skills',
          toolSeverity: null,
          normalizedSeverity: 'info',
          message: 'no skills found; borg1 skill validation not applicable',
          file: null,
          subject: 'skill',
        },
      ],
    };
  }
  const command = `borg1 skills validate ${names.length} skill dir(s) --json`;
  const home = join(env.xdg.cache, 'skillsmith', 'verify', env.nextId('borg1-home'));
  const findings: VerifyFinding[] = [];
  try {
    await env.makeDir(home);
    const kind = opts.kind ?? 'plugin';
    for (const name of names) {
      const skillDir = join(opts.path, 'skills', name);
      const file = fileLabel(name, kind);
      const result = await env.exec(binary, ['skills', 'validate', skillDir, '--json'], {
        env: isolatedEnv(home),
        timeoutMs: STATIC_TIMEOUT_MS,
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      });
      if (result.timedOut) return errorResult('static', coverage, command, 'timeout');
      opts.signal?.throwIfAborted();
      const parsed = parseBorg1ValidateOutput(result.stdout, file, [opts.path, home]);
      if ('execError' in parsed) return errorResult('static', coverage, command, 'exec-error');
      findings.push(...parsed.findings);
    }
    return {
      mode: 'static',
      status: 'ran',
      skipReason: null,
      coverage,
      verdict: modeVerdictFor(findings, opts.strict),
      command,
      findings,
    };
  } finally {
    await env.removeTree(home);
  }
};

const DEEP_COMMAND =
  'borg1 --home <user-home> skills list --json && borg1 --home <proj-home> --trust skills list --json';

const deepErrorResult = (
  skipReason: 'timeout' | 'exec-error',
  message: string,
  findings: VerifyFinding[] = [],
): ModeResult => ({
  mode: 'deep',
  status: 'error',
  skipReason,
  coverage: { manifest: false, skills: false },
  verdict: null,
  command: DEEP_COMMAND,
  findings: [
    ...findings,
    {
      checkId: 'borg1.deep-probe',
      toolSeverity: null,
      normalizedSeverity: 'info',
      message,
      file: null,
      subject: 'plugin',
    },
  ],
});

export interface ExpectedBorg1Skill {
  doc: string;
  file: string;
}

interface ListSkillEntry {
  path: string;
  scope: string;
}

interface ListDiagnosticEntry {
  path: string;
  message: string;
}

const isListSkill = (entry: unknown): entry is ListSkillEntry =>
  isRecord(entry) && typeof entry.path === 'string' && typeof entry.scope === 'string';

const isListDiagnostic = (entry: unknown): entry is ListDiagnosticEntry =>
  isRecord(entry) && typeof entry.path === 'string' && typeof entry.message === 'string';

const normalizePath = (p: string): string => p.replaceAll('\\', '/');

const matchesDocPath = (reportedPath: string, expectedDoc: string): boolean => {
  const left = normalizePath(reportedPath);
  const right = normalizePath(expectedDoc);
  return (
    left === right ||
    left.endsWith(`/${right}`) ||
    right.endsWith(`/${left}`) ||
    left.endsWith(right)
  );
};

type ListParse = { findings: VerifyFinding[]; complete: boolean } | { error: string };

/**
 * Pure. Matches one `borg1 skills list --json` document against staged skills by
 * (scope, document path) and joins loader diagnostics by path.
 */
export const analyzeBorg1List = (
  stdout: string,
  expected: readonly ExpectedBorg1Skill[],
  loader: { scope: 'user' | 'project'; privatePaths: readonly string[] },
): ListParse => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { error: 'malformed skills list JSON' };
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.skills)) {
    return { error: 'missing skills list entries' };
  }
  if (loader.scope === 'project' && parsed.trusted !== true) {
    return { error: 'project skills reported untrusted despite --trust' };
  }
  const skills = parsed.skills.filter(isListSkill);
  if (skills.length !== parsed.skills.length) {
    return { error: 'invalid skills list entries' };
  }
  const rawDiagnostics = Array.isArray(parsed.diagnostics) ? parsed.diagnostics : [];
  const diagnostics = rawDiagnostics.filter(isListDiagnostic);
  if (diagnostics.length !== rawDiagnostics.length) {
    return { error: 'invalid skills list diagnostics' };
  }
  const findings: VerifyFinding[] = [];
  let complete = true;
  for (const target of expected) {
    const failures = diagnostics.filter((diagnostic) =>
      matchesDocPath(diagnostic.path, target.doc),
    );
    if (failures.length > 0) {
      for (const failure of failures) {
        findings.push({
          checkId: 'borg1.skill-diagnostic',
          toolSeverity: 'error',
          normalizedSeverity: 'error',
          message: sanitizeDiagnostic(failure.message, loader.privatePaths),
          file: target.file,
          subject: 'skill',
          raw: sanitizeDiagnostic(JSON.stringify(failure), loader.privatePaths),
        });
      }
      continue;
    }
    const matches = skills.filter(
      (skill) => skill.scope === loader.scope && matchesDocPath(skill.path, target.doc),
    );
    if (matches.length === 1) continue;
    complete = false;
    findings.push({
      checkId: 'borg1.skill-presence',
      toolSeverity: null,
      normalizedSeverity: 'warning',
      message:
        matches.length === 0
          ? 'expected skill was not returned by the loader'
          : 'loader returned ambiguous target entries',
      file: target.file,
      subject: 'skill',
    });
  }
  return { findings, complete };
};

const runDeepMode = async (
  env: VerifyPorts,
  binary: string,
  opts: ToolVerifyOptions,
): Promise<ModeResult> => {
  const userHome = join(env.xdg.cache, 'skillsmith', 'verify', env.nextId('borg1-user-home'));
  const userProj = join(env.xdg.cache, 'skillsmith', 'verify', env.nextId('borg1-user-proj'));
  const projHome = join(env.xdg.cache, 'skillsmith', 'verify', env.nextId('borg1-proj-home'));
  const projRoot = join(env.xdg.cache, 'skillsmith', 'verify', env.nextId('borg1-project'));
  const privatePaths = [userHome, userProj, projHome, projRoot];
  const execute = async (): Promise<ModeResult> => {
    await env.makeDir(userHome);
    await env.makeDir(userProj);
    await env.makeDir(projHome);
    await env.makeDir(projRoot);
    const kind = opts.kind ?? 'plugin';
    const names = await enumerateSkills(env, opts.path);
    if (names.length > 0) {
      await env.makeDir(join(userHome, '.borg1', 'skills'));
      await env.makeDir(join(projRoot, '.agents', 'skills'));
      for (const name of names) {
        const src = join(opts.path, 'skills', name);
        await env.copyTree(src, join(userHome, '.borg1', 'skills', name));
        await env.copyTree(src, join(projRoot, '.agents', 'skills', name));
      }
    }
    const expectedUser: ExpectedBorg1Skill[] = names.map((name) => ({
      doc: join(userHome, '.borg1', 'skills', name, 'SKILL.md'),
      file: fileLabel(name, kind),
    }));
    const expectedProj: ExpectedBorg1Skill[] = names.map((name) => ({
      doc: join(projRoot, '.agents', 'skills', name, 'SKILL.md'),
      file: fileLabel(name, kind),
    }));

    const userResult = await env.exec(binary, ['--home', userHome, 'skills', 'list', '--json'], {
      cwd: userProj,
      env: isolatedEnv(userHome),
      timeoutMs: DEEP_TIMEOUT_MS,
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
    const projectResult = await env.exec(
      binary,
      ['--home', projHome, '--trust', 'skills', 'list', '--json'],
      {
        cwd: projRoot,
        env: isolatedEnv(projHome),
        timeoutMs: DEEP_TIMEOUT_MS,
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      },
    );
    opts.signal?.throwIfAborted();

    const userAnalyzed = analyzeBorg1List(userResult.stdout, expectedUser, {
      scope: 'user',
      privatePaths,
    });
    const projectAnalyzed = analyzeBorg1List(projectResult.stdout, expectedProj, {
      scope: 'project',
      privatePaths,
    });

    const executionFailed =
      userResult.timedOut ||
      projectResult.timedOut ||
      userResult.code !== 0 ||
      projectResult.code !== 0;
    if (executionFailed) {
      const diagnostic = deepErrorResult(
        userResult.timedOut || projectResult.timedOut ? 'timeout' : 'exec-error',
        sanitizeDiagnostic(
          `executable=${binary}; phase=local-loader; userExit=${userResult.code}; projectExit=${projectResult.code}; timeout=${userResult.timedOut || projectResult.timedOut}; userStderr: ${userResult.stderr}; projectStderr: ${projectResult.stderr}`,
          privatePaths,
        ),
      );
      const errorFindings = [userAnalyzed, projectAnalyzed].flatMap((analyzed) =>
        'error' in analyzed
          ? []
          : analyzed.findings.filter((finding) => finding.normalizedSeverity === 'error'),
      );
      if (errorFindings.length > 0) {
        const complete =
          !('error' in userAnalyzed) &&
          !('error' in projectAnalyzed) &&
          userAnalyzed.complete &&
          projectAnalyzed.complete;
        return {
          mode: 'deep',
          status: 'ran',
          skipReason: null,
          coverage: { manifest: false, skills: complete },
          verdict: 'fail',
          command: DEEP_COMMAND,
          findings: [...errorFindings, ...diagnostic.findings],
        };
      }
      return diagnostic;
    }
    if ('error' in userAnalyzed) return deepErrorResult('exec-error', userAnalyzed.error);
    if ('error' in projectAnalyzed) return deepErrorResult('exec-error', projectAnalyzed.error);
    const findings = [...userAnalyzed.findings, ...projectAnalyzed.findings];
    const complete = userAnalyzed.complete && projectAnalyzed.complete;
    const hasFailure = findings.some((finding) => finding.normalizedSeverity === 'error');
    if (!complete && !hasFailure) {
      return deepErrorResult(
        'exec-error',
        'local loader did not verify every expected target',
        findings,
      );
    }
    return {
      mode: 'deep',
      status: 'ran',
      skipReason: null,
      coverage: { manifest: false, skills: complete },
      verdict: modeVerdictFor(findings, opts.strict),
      command: DEEP_COMMAND,
      findings,
    };
  };

  let result: ModeResult;
  let hasCleanupError = false;
  let cleanupError: unknown;
  try {
    result = await execute();
  } catch (error) {
    if (opts.signal?.aborted) throw error;
    result = deepErrorResult('exec-error', 'local loader staging or execution failed');
  } finally {
    const cleanupResults = await Promise.allSettled([
      env.removeTree(userHome),
      env.removeTree(userProj),
      env.removeTree(projHome),
      env.removeTree(projRoot),
    ]);
    const firstFailure = cleanupResults.find(
      (item): item is PromiseRejectedResult => item.status === 'rejected',
    );
    if (firstFailure) {
      cleanupError = firstFailure.reason;
      hasCleanupError = true;
    }
  }
  if (hasCleanupError) throw cleanupError;
  return result;
};

type ModeRunner = (
  env: VerifyPorts,
  binary: string,
  opts: ToolVerifyOptions,
) => Promise<ModeResult>;

const MODE_RUNNERS: Partial<Record<VerifyMode, ModeRunner>> = {
  static: runStaticMode,
  deep: runDeepMode,
};

export const verifyBorg1: ToolVerifier<'borg1'> = async (env, opts) => {
  const detected = await detect(env, opts.signal);
  if (!detected.ok) return detected;

  const [record] = detected.value;
  if (record === undefined) {
    return ok({
      tool: 'borg1',
      available: false,
      toolVersion: null,
      versionDrift: false,
      skipReason: 'not-installed',
      verdict: 'inconclusive',
      modes: [],
    });
  }

  const binary = record.path;
  const toolVersion = extractVersionToken(record.version);
  const versionDrift = toolVersion !== null && toolVersion !== BORG1_VERIFIED_AGAINST;

  const modes: ModeResult[] = [];
  for (const mode of opts.modes) {
    const runner = MODE_RUNNERS[mode];
    if (!runner) continue;
    try {
      modes.push(await runner(env, binary, opts));
    } catch (error) {
      if (opts.signal?.aborted) throw error;
      return err(genericError(`borg1 verification failed: ${errorMessage(error)}`, error));
    }
  }

  if (versionDrift) {
    const firstRan = modes.find((m) => m.status === 'ran');
    if (firstRan) {
      firstRan.findings.push({
        checkId: 'borg1.version-drift',
        toolSeverity: null,
        normalizedSeverity: 'info',
        message: `borg1 ${toolVersion} differs from verified ${BORG1_VERIFIED_AGAINST}; parsing may be less reliable`,
        file: null,
        subject: 'plugin',
      });
    }
  }

  return ok({
    tool: 'borg1',
    available: true,
    toolVersion,
    versionDrift,
    skipReason: null,
    verdict: toolVerdictFor(modes),
    modes,
  });
};
