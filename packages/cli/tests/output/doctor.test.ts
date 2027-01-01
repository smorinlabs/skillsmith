import { describe, expect, test } from 'bun:test';
import type { CheckRunResult, DoctorRunResult, Finding } from '@skillsmith/core';
import { toHealthV2Dto } from '@skillsmith/core/contracts/v2';
import { renderDoctorHuman } from '../../src/output/doctor-human.ts';
import { DoctorJsonSchema, renderDoctorJson } from '../../src/output/doctor-json.ts';

const finding: Finding = {
  checkId: 'scope-writable',
  severity: 'info',
  title: 'skill root not writable',
  message: 'codex/system root /etc/codex/skills: permission denied',
  remediation: 'select --scope=system only when intentionally managing this privileged scope',
  tool: 'codex',
  scope: 'system',
  path: '/etc/codex/skills',
  operation: 'access("/etc", W_OK | X_OK) as uid 501',
  reason: 'checks whether SkillSmith can install or update skills in this scope',
  scopeInUse: false,
};

const result: CheckRunResult = {
  findings: [finding],
  counts: { ok: 1, warning: 0, error: 0 },
};

describe('doctor output', () => {
  test('human output preserves structured scope-writability context', () => {
    const output = renderDoctorHuman(result);

    expect(output).toContain('scope: codex/system');
    expect(output).toContain('path: /etc/codex/skills');
    expect(output).toContain('operation: access("/etc", W_OK | X_OK) as uid 501');
    expect(output).toContain(
      'reason: checks whether SkillSmith can install or update skills in this scope',
    );
    expect(output).toContain('scope in use: no');
  });

  test('JSON output exposes and validates the same structured context', () => {
    const parsed = DoctorJsonSchema.parse(JSON.parse(renderDoctorJson(result)));

    expect(parsed.findings[0]).toEqual(expect.objectContaining(finding));
  });

  test('fallback finding identities ignore unrelated findings and count structural twins', () => {
    const unrelated: Finding = {
      checkId: 'unrelated',
      severity: 'warning',
      title: 'unrelated finding',
      message: 'does not participate in the target identity',
    };
    const render = (findings: Finding[]) =>
      DoctorJsonSchema.parse(
        JSON.parse(
          renderDoctorJson({
            findings,
            counts: { ok: 0, warning: 0, error: 0 },
          }),
        ),
      ).findings;
    const baseline = render([finding, finding]);
    const insertedBetween = render([finding, unrelated, finding]);
    const insertedBefore = render([unrelated, finding, finding]);
    const targetIds = (findings: typeof baseline) =>
      findings
        .filter((candidate) => candidate.checkId === finding.checkId)
        .map((candidate) => candidate.findingId);

    expect(targetIds(insertedBefore)).toEqual(targetIds(baseline));
    expect(targetIds(insertedBetween)).toEqual(targetIds(baseline));
    expect(new Set(targetIds(baseline)).size).toBe(2);
  });

  test('the public health@2 mapper canonically redacts sensitive finding values', () => {
    const canary = 'sk-doctor-review-canary';
    const identified: DoctorRunResult = {
      findings: [
        {
          ...finding,
          findingId: `finding:v1:${'a'.repeat(64)}`,
          message: `authorization: Bearer ${canary}`,
          remediation: `token=${canary}`,
        },
      ],
      counts: { ok: 1, warning: 0, error: 0 },
      repair: { mode: 'not-requested', operations: [], results: [] },
      mutation: { kind: 'none', planned: 0, changed: 0, unchanged: 0, failed: 0 },
    };

    const dto = toHealthV2Dto(identified);
    expect(JSON.stringify(dto)).not.toContain(canary);
    expect(dto.findings[0]).toMatchObject({
      message: 'authorization: [REDACTED]',
      remediation: 'token=[REDACTED]',
    });
  });

  test('the public health@2 mapper keeps and redacts every finding in a large report', () => {
    const canary = 'sk-doctor-review-canary';
    const count = 1_000;
    const dto = toHealthV2Dto({
      findings: Array.from({ length: count }, (_, index) => ({
        ...finding,
        findingId: `finding:v1:${index.toString(16).padStart(64, '0')}`,
        message: `token=${canary}`,
      })),
      counts: { ok: count, warning: 0, error: 0 },
      repair: { mode: 'not-requested', operations: [], results: [] },
      mutation: { kind: 'none', planned: 0, changed: 0, unchanged: 0, failed: 0 },
    });

    expect(dto.findings).toHaveLength(count);
    expect(dto.findings.at(-1)?.message).toBe('token=[REDACTED]');
    expect(JSON.stringify(dto)).not.toContain(canary);
  });
});
