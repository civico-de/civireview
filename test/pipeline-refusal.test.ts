import { expect, test } from 'bun:test';
import { loadConfig } from '../src/config/loader.ts';
import { declinedPartsRow } from '../src/engine/findings.ts';
import { runReviewPipeline } from '../src/engine/pipeline.ts';
import { formatReviewMarkdown } from '../src/github/formatter.ts';
import { createRunnerRegistry } from '../src/runners/registry.ts';
import { StageRefusedError, type StageRunner } from '../src/runners/types.ts';
import { makeBundle, SAMPLE_PATCH } from './helpers/bundle.ts';
import { makeSampleBundle, makeSampleReview } from './helpers/review-fixtures.ts';

const finding = {
  id: 'COR-1',
  lens: 'correctness',
  title: 'Unescaped id',
  severity: 'medium',
  category: 'correctness',
  path: 'CRM/Contact/BAO/Contact.php',
  startLine: 11,
  endLine: 11,
  side: 'RIGHT',
  issue: 'The id reaches the query.',
  evidence: 'Line 11 concatenates the id.',
  failureScenario: 'A wrong id breaks the query.',
  suggestedFix: 'Validate the id.',
  mcpCitations: [],
  confidence: 90,
};

function review(
  refused: string[],
  findings: unknown[] = [],
  leads: unknown[] = [],
  late: unknown[] = [],
) {
  const runner: StageRunner = {
    providers: ['anthropic'],
    async run(req) {
      if (refused.includes(req.stage)) throw new StageRefusedError('declined', false);
      const output =
        req.stage === 'triage'
          ? {
              prKind: 'core-bugfix',
              intent: 'bugfix',
              riskLevel: 'medium',
              activeLenses: ['correctness', 'security', 'tests'],
              summaryBullets: [],
              recommendedAbTests: [],
            }
          : req.stage.startsWith('verifier')
            ? { verifiedFindings: [], notes: 'ok', followUpLeads: leads }
            : {
                lens: req.stage.split(':')[1],
                summary: 'ok',
                findings:
                  req.stage === 'specialist:correctness'
                    ? findings
                    : req.stage.includes('followup')
                      ? late
                      : [],
                checkedWithoutFindings: [],
              };
      return {
        output: req.schema.parse(output),
        model: req.model,
        provider: 'anthropic',
        durationMs: 1,
      };
    },
  };
  return runReviewPipeline({
    bundle: makeBundle(),
    filteredPatch: SAMPLE_PATCH,
    config: loadConfig('/tmp/nonexistent-cfg-dir', { preset: 'sonnet' }),
    cwd: process.cwd(),
    registry: createRunnerRegistry({ anthropic: runner }),
  });
}

const declined = (result: Awaited<ReturnType<typeof review>>) =>
  result.verificationMatrix.find((r) => r.check === 'Code review')?.detail;

test('a declined specialist is named and keeps the review from reading as clean', async () => {
  const result = await review(['specialist:security']);
  const row = result.verificationMatrix.find((r) => r.check === 'Code review');
  expect(row).toMatchObject({ status: 'NOT_VERIFIED' });
  expect(row?.detail).toContain('security');
  expect(result.verdict).toBe('NOT_VERIFIED');
  expect(result.score).toBeLessThanOrEqual(3);
  expect(result.modelsUsed).toHaveProperty('specialist:tests');
});

test('a complete review has no such row', async () => {
  const result = await review([]);
  expect(result.verificationMatrix.map((r) => r.check)).not.toContain('Code review');
});

test('the audit without candidates may be declined, the verdict on candidates may not', async () => {
  const result = await review(['verifier']);
  expect(declined(result)).toContain('final audit');
  expect(result.verdict).toBe('NOT_VERIFIED');
  await expect(review(['verifier'], [finding])).rejects.toThrow('declined');
});

test('a declined follow-up check is named and the review completes', async () => {
  const lead = {
    lens: 'security',
    question: 'Is the id trusted?',
    reason: 'It reaches a query.',
    targetPaths: [],
  };
  const result = await review(['specialist:security:followup-1'], [], [lead]);
  expect(declined(result)).toContain('security follow-up');

  const unverified = await review(['verifier:followup-1'], [], [lead], [finding]);
  expect(declined(unverified)).toContain('verification of 1 candidate finding(s)');
  expect(unverified.verdict).toBe('NOT_VERIFIED');
});

test('fails when triage or every specialist is declined', async () => {
  await expect(review(['triage'])).rejects.toThrow('declined');
  await expect(
    review(['specialist:correctness', 'specialist:security', 'specialist:tests']),
  ).rejects.toThrow('No specialist finished');
});

test('the posted review names a missing part, not a runtime check that ran', () => {
  const sample = makeSampleReview();
  const ran = sample.verificationMatrix.filter((row) => row.status !== 'NOT_VERIFIED');
  const { summaryBody } = formatReviewMarkdown(
    {
      ...sample,
      findings: [],
      verdict: 'NOT_VERIFIED',
      verificationMatrix: [...ran, declinedPartsRow(['security'])],
    },
    makeSampleBundle(),
  );
  expect(summaryBody).toContain(
    'No findings above the confidence gate, but part of the code was not reviewed.',
  );
});
