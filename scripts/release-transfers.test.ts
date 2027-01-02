import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { RELEASE_TARGETS, releaseArtifactNames } from './release-artifacts';
import { extractReleaseTransfer, restoreReleaseBinary } from './release-check';

type Step = {
  id?: string;
  name?: string;
  run?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
};
const workflow = Bun.YAML.parse(
  readFileSync(resolve(import.meta.dir, '../.github/workflows/release.yml'), 'utf8'),
) as { jobs: Record<string, { steps: Step[]; outputs?: Record<string, string> }> };
const steps = (job: string) => workflow.jobs[job].steps;
function script(job: string, name: string): string {
  const run = steps(job).find((step) => step.name === name)?.run;
  if (!run) throw new Error(`missing workflow step: ${name}`);
  return run;
}

const workspaces: string[] = [];
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'skillsmith-release-transfer-'));
  workspaces.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of workspaces.splice(0)) rmSync(dir, { force: true, recursive: true });
});
const version = '2.3.4';
const tag = `v${version}`;
const sha = 'a'.repeat(40);
const files = releaseArtifactNames(version);
const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

function shell(cwd: string, command: string, extra: Record<string, string> = {}, success = true) {
  const result = Bun.spawnSync(['bash', '-e', '-c', command], {
    cwd,
    env: {
      PATH: '/usr/bin:/bin:/sbin:/usr/sbin:/opt/homebrew/bin:/usr/local/bin',
      HOME: cwd,
      COPYFILE_DISABLE: '1',
      GITHUB_OUTPUT: join(cwd, 'outputs'),
      RUNNER_TEMP: cwd,
      RELEASE_TAG: tag,
      RELEASE_SHA: sha,
      GITHUB_REPOSITORY: 'example/skillsmith',
      ...extra,
    },
  });
  expect(result.exitCode === 0, result.stderr.toString()).toBe(success);
  return result.stdout.toString().trim();
}

function fixture() {
  const dir = workspace();
  const root = join(dir, 'dist/release');
  for (const path of ['npm', 'homebrew/Casks', 'raw'])
    mkdirSync(join(root, path), { recursive: true });
  for (const path of [files.metadata, files.artifacts, files.cask, 'raw/skillsmith'])
    writeFileSync(join(root, path), 'fixture');
  writeFileSync(join(root, 'npm', files.npmTarballs.launcher), 'launcher');
  const sums = [];
  for (const { id } of RELEASE_TARGETS) {
    writeFileSync(join(dir, 'skillsmith'), id);
    shell(dir, `tar -czf dist/release/${files.archives[id]} skillsmith`);
    writeFileSync(join(root, 'npm', files.npmTarballs[id]), id);
    sums.push(`${hash(join(root, files.archives[id]))}  ${files.archives[id]}`);
  }
  writeFileSync(join(root, files.checksums), `${sums.join('\n')}\n`);
  shell(dir, script('candidate', 'Bundle the validated build'));
  const bundle = join(dir, 'candidate-bundle.tar');
  const source = workspace();
  mkdirSync(join(source, 'source'));
  writeFileSync(
    join(source, 'source/candidate-identity.json'),
    JSON.stringify({
      candidateArtifactId: 'fixture',
      candidateBundleSha256: hash(bundle),
      candidateMetadataSha256: hash(join(root, files.metadata)),
      sha,
      tag,
      version,
    }),
  );
  shell(source, 'tar -xf "$BUNDLE"', { BUNDLE: bundle });
  expect(existsSync(join(source, 'dist/release/raw/skillsmith'))).toBe(false);
  shell(source, script('candidate-source', 'Split verified candidate by consumer'));
  const digests = Object.fromEntries(
    readFileSync(join(source, 'outputs'), 'utf8')
      .trim()
      .split('\n')
      .map((s) => s.split('=')),
  );
  return { source, digests };
}

test('each release transfer contains only its approved files, pinned to the verified source', async () => {
  const { source, digests } = fixture();
  const common = ['artifacts.json', 'metadata.json'];
  const contents: Record<string, string[]> = {
    common: [...common, files.archives['linux-x64']],
    preflight: [files.checksums],
    publish: [files.checksums, ...Object.values(files.archives)],
  };
  for (const { id } of RELEASE_TARGETS) {
    contents[`native-${id}`] = [
      ...common,
      files.archives[id],
      `npm/${files.npmTarballs[id]}`,
      `npm/${files.npmTarballs.launcher}`,
    ];
  }
  expect(Object.keys(digests).sort()).toEqual(Object.keys(contents).sort());
  for (const [lane, paths] of Object.entries(contents)) {
    const archive = join(source, `${lane}.tar`);
    expect(hash(archive)).toBe(digests[lane]);
    expect(workflow.jobs['candidate-source'].outputs?.[lane]).toBe(
      `\${{ steps.transfers.outputs.${lane} }}`,
    );
    const upload = steps('candidate-source').find((s) => s.with?.path === `${lane}.tar`);
    expect(upload?.with?.name).toBe(`transfer-${lane}-\${{ github.run_id }}`);
    const list = shell(source, 'tar -tf "$ARCHIVE"', { ARCHIVE: archive }).split('\n').sort();
    expect(list).toEqual(
      ['transferred/candidate-identity.json', ...paths.map((p) => `dist/release/${p}`)].sort(),
    );
  }
  const runner = workspace();
  const archive = join(source, 'common.tar');
  await expect(extractReleaseTransfer(archive, digests.publish, runner)).rejects.toThrow(
    'SHA-256 mismatch',
  );
  expect(existsSync(join(runner, 'dist'))).toBe(false);
  await extractReleaseTransfer(archive, digests.common, runner);
  const binary = join(runner, 'dist/release/out/skillsmith');
  await restoreReleaseBinary(join(runner, 'dist/release', files.archives['linux-x64']), binary);
  expect(readFileSync(binary, 'utf8')).toBe('linux-x64');
  for (const [job, lane] of [
    ['common', 'common'],
    ['native', '${{ matrix.lane }}'],
    ['github-preflight', 'preflight'],
    ['github-publish', 'publish'],
  ]) {
    const downloads = steps(job).filter((s) => s.with?.path === 'transferred');
    expect(downloads.map((s) => s.with?.name)).toEqual([`transfer-${lane}-\${{ github.run_id }}`]);
    if (job === 'common' || job === 'native') {
      const env = steps(job).find((step) => step.run?.includes('just release-check'))?.env;
      expect(env?.SKILLSMITH_RELEASE_BUNDLE_SHA256).toBe(
        '${{ needs.candidate-source.outputs.bundle-sha256 }}',
      );
      expect(env?.SKILLSMITH_RELEASE_TRANSFER_SHA256).toBe(
        job === 'native'
          ? '${{ needs.candidate-source.outputs[matrix.lane] }}'
          : '${{ needs.candidate-source.outputs.common }}',
      );
    }
  }
});

test('publication verifies the exact transfer before exposing any archive', () => {
  const { source, digests } = fixture();
  const dir = workspace();
  mkdirSync(join(dir, 'transferred'));
  const target = join(dir, 'transferred/publish.tar');
  const verify = script('github-publish', 'Verify and extract the publish transfer');
  writeFileSync(target, readFileSync(join(source, 'preflight.tar')));
  shell(dir, verify, { EXPECTED_SHA256: digests.publish }, false);
  expect(existsSync(join(dir, 'dist'))).toBe(false);
  writeFileSync(target, readFileSync(join(source, 'publish.tar')));
  shell(dir, verify, { EXPECTED_SHA256: digests.publish });
  for (const name of [...Object.values(files.archives), files.checksums]) {
    expect(hash(join(dir, 'dist/release', name))).toBe(hash(join(source, 'dist/release', name)));
  }
});

test('preflight verifies occupied assets against the retained checksums without the archives', () => {
  const { source, digests } = fixture();
  const dir = workspace();
  mkdirSync(join(dir, 'transferred'));
  mkdirSync(join(dir, 'validation'));
  const transfer = join(dir, 'transferred/preflight.tar');
  writeFileSync(transfer, readFileSync(join(source, 'preflight.tar')));
  const verify = script('github-preflight', 'Verify and extract the preflight transfer');
  shell(dir, verify, { EXPECTED_SHA256: digests.publish }, false);
  expect(existsSync(join(dir, 'dist'))).toBe(false);
  shell(dir, verify, { EXPECTED_SHA256: digests.preflight });
  const identity = JSON.parse(
    readFileSync(join(dir, 'transferred/candidate-identity.json'), 'utf8'),
  );
  writeFileSync(
    join(dir, 'validation/validation-aggregate.json'),
    JSON.stringify({ ...identity, receiptCount: 5, status: 'passed' }),
  );
  const archive = files.archives['darwin-arm64'];
  writeFileSync(
    join(dir, 'fixture.json'),
    JSON.stringify({
      tag_name: tag,
      prerelease: false,
      draft: true,
      assets: [{ name: archive, id: 1 }],
    }),
  );
  const preflight = `gh(){ case "$2" in */assets/1) cat asset ;; */releases/2) cat fixture.json ;; *) return 1 ;; esac; }\n${script('github-preflight', 'Preflight exact draft/public release')}`;
  writeFileSync(join(dir, 'asset'), readFileSync(join(source, 'dist/release', archive)));
  shell(dir, preflight, { RELEASE_ID: '2' });
  expect(JSON.parse(readFileSync(join(dir, 'github-preflight.json'), 'utf8')).state).toBe(
    'draft-exact',
  );
  writeFileSync(join(dir, 'asset'), 'changed');
  shell(dir, preflight, { RELEASE_ID: '2' }, false);
});

test('only successful main push CI for the exact tagged source can supply the test reports', () => {
  const dir = workspace();
  const good = {
    head_sha: sha,
    head_branch: 'main',
    head_repository: { full_name: 'example/skillsmith' },
    event: 'push',
    path: '.github/workflows/ci.yml',
    status: 'completed',
    conclusion: 'success',
    id: 421,
  };
  const lookup = `gh(){ cat runs.json; }\nsleep(){ :; }\n${script('common', 'Locate parallel CI for the tagged commit')}`;
  const input = (runs: unknown[]) =>
    writeFileSync(join(dir, 'runs.json'), JSON.stringify({ workflow_runs: runs }));
  input([
    { ...good, head_sha: 'b'.repeat(40) },
    { ...good, event: 'pull_request' },
    { ...good, head_branch: 'other' },
    { ...good, path: '.github/workflows/other.yml' },
    { ...good, head_repository: { full_name: 'another/repo' } },
  ]);
  expect(shell(dir, lookup)).toContain('Running the full check');
  expect(existsSync(join(dir, 'outputs'))).toBe(false);
  input([{ ...good, conclusion: 'failure' }]);
  shell(dir, lookup, {}, false);
  input([good, good]);
  shell(dir, lookup, {}, false);
  input([good]);
  shell(dir, lookup);
  expect(readFileSync(join(dir, 'outputs'), 'utf8')).toBe(
    `run_id=421\nevidence=${dir}/shard-evidence\n`,
  );
  const download = steps('common').find(
    (s) => s.with?.['run-id'] === '${{ steps.ci.outputs.run_id }}',
  );
  expect(download?.with?.pattern).toBe('test-shard-*-${{ steps.ci.outputs.run_id }}');
  expect(download?.with?.path).toBe('${{ runner.temp }}/shard-evidence');
  expect(
    steps('common').find((s) => s.run?.includes('just release-check common'))?.env
      ?.SKILLSMITH_RELEASE_SHARD_EVIDENCE,
  ).toBe('${{ steps.ci.outputs.evidence }}');
});
