import { describe, expect, test } from 'bun:test';
import { loadConfig } from '../src/config/loader.ts';
import { assertBudgetEnforceable, assertWithinBudget } from '../src/engine/budget.ts';
import { runReviewPipeline } from '../src/engine/pipeline.ts';
import { createRunnerRegistry } from '../src/runners/registry.ts';
import type { StageRunner } from '../src/runners/types.ts';
import { makeBundle, SAMPLE_PATCH } from './helpers/bundle.ts';

/** Runs the pipeline with every stage costing `usdPerStage`; returns the stages that ran. */
async function runWithBudget(
  maxBudgetUsd: number | undefined,
  usdPerStage: number | undefined,
  opts: { withCandidate?: boolean; withFollowUp?: boolean; differentTriageModel?: boolean } = {},
) {
  const config = loadConfig('/tmp/nonexistent-cfg-dir', {
    preset: 'sonnet',
    ...(opts.differentTriageModel ? { models: { triage: 'anthropic:claude-haiku-5-5' } } : {}),
    review: {
      maxFollowUpRounds: opts.withFollowUp ? 1 : 0,
      ...(maxBudgetUsd === undefined ? {} : { maxBudgetUsd }),
    },
  });
  const stages: string[] = [];
  const runner: StageRunner = {
    providers: ['anthropic'],
    async run(req) {
      stages.push(req.stage);
      const usage = {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        ...(usdPerStage === undefined ? {} : { estimatedUsd: usdPerStage }),
      };
      const base = { model: req.model, provider: 'anthropic' as const, durationMs: 1, usage };
      if (req.stage === 'triage') {
        return {
          ...base,
          output: req.schema.parse({
            prKind: 'core-bugfix',
            intent: 'bugfix',
            riskLevel: 'medium',
            activeLenses: ['correctness', 'security'],
            summaryBullets: [],
            recommendedAbTests: [],
          }),
        };
      }
      if (req.stage.startsWith('specialist:')) {
        const lens = req.stage.split(':')[1];
        const findings =
          opts.withCandidate && lens === 'correctness'
            ? [
                {
                  id: 'F1',
                  lens: 'correctness',
                  severity: 'high',
                  path: 'CRM/Contact/BAO/Contact.php',
                  startLine: 11,
                  endLine: 12,
                  side: 'RIGHT',
                  title: 'SQL injection',
                  issue: 'Unescaped id in SQL.',
                  failureScenario: 'Crafted $id executes arbitrary SQL.',
                  suggestedFix: 'Use typed query parameters.',
                  evidence: 'Line 11 concatenates $id.',
                  mcpCitations: [],
                  confidence: 92,
                },
              ]
            : [];
        return {
          ...base,
          output: req.schema.parse({
            lens,
            summary: 'Checked.',
            findings,
            checkedWithoutFindings: [],
          }),
        };
      }
      const verifiedFindings = opts.withCandidate
        ? [
            {
              id: 'F1',
              lens: 'correctness',
              severity: 'high',
              path: 'CRM/Contact/BAO/Contact.php',
              startLine: 11,
              endLine: 12,
              side: 'RIGHT',
              title: 'SQL injection',
              issue: 'Unescaped id in SQL.',
              failureScenario: 'Crafted $id executes arbitrary SQL.',
              suggestedFix: 'Use typed query parameters.',
              verdict: 'CONFIRMED',
              reassessedSeverity: 'high',
              confidence: 92,
              evidence: 'Line 11 concatenates $id.',
              verificationEvidence: 'Verified in diff.',
              mcpCitations: [],
            },
          ]
        : [];
      const followUpLeads = opts.withFollowUp
        ? [
            {
              lens: 'security',
              question: 'Check callers',
              reason: 'Other callers may pass unvalidated input',
              targetPaths: ['CRM/Contact/BAO/Contact.php'],
            },
          ]
        : [];
      return {
        ...base,
        output: req.schema.parse({ notes: 'n', verifiedFindings, followUpLeads }),
      };
    },
  };
  const result = await runReviewPipeline({
    bundle: makeBundle(),
    filteredPatch: SAMPLE_PATCH,
    config,
    cwd: process.cwd(),
    registry: createRunnerRegistry({ anthropic: runner }),
  });
  return { result, stages };
}

describe('review.maxBudgetUsd', () => {
  test('skips remaining specialists and 0-candidate verifier at cap without throwing away the review', async () => {
    const { result, stages } = await runWithBudget(1, 0.5, { differentTriageModel: true });
    expect(stages).toEqual(['triage', 'specialist:correctness']);
    expect(
      result.notVerified.some((n) => n.includes('Specialist lens(es) (security) skipped')),
    ).toBe(true);
    expect(
      result.notVerified.some((n) => n.includes('Zero-candidate verifier audit skipped')),
    ).toBe(true);
  });

  test('still verifies already-collected candidates when cap is hit mid-specialists', async () => {
    const { result, stages } = await runWithBudget(1, 0.5, {
      withCandidate: true,
      differentTriageModel: true,
    });
    expect(stages).toEqual(['triage', 'specialist:correctness', 'verifier']);
    expect(result.findings).toHaveLength(1);
    expect(
      result.notVerified.some((n) => n.includes('Specialist lens(es) (security) skipped')),
    ).toBe(true);
  });

  test('skips follow-up rounds when cap is hit after Stage 2 verifier and keeps verified findings', async () => {
    const { result, stages } = await runWithBudget(2, 0.5, {
      withCandidate: true,
      withFollowUp: true,
    });
    expect(stages).toEqual(['triage', 'specialist:correctness', 'specialist:security', 'verifier']);
    expect(result.findings).toHaveLength(1);
    expect(result.notVerified.some((n) => n.includes('Follow-up round 1 (security) skipped'))).toBe(
      true,
    );
  });

  test('a review under the cap runs every stage', async () => {
    const { result, stages } = await runWithBudget(5, 0.5);
    expect(result.notVerified).toEqual([]);
    expect(stages).toEqual(['triage', 'specialist:correctness', 'specialist:security', 'verifier']);
  });

  test('without a cap no cost stops the review', async () => {
    const { result, stages } = await runWithBudget(undefined, 500);
    expect(result.notVerified).toEqual([]);
    expect(stages).toHaveLength(4);
  });

  test('stages without a cost estimate are not capped', async () => {
    const { result } = await runWithBudget(0.01, undefined);
    expect(result.notVerified).toEqual([]);
  });

  test('assertWithinBudget throws when cost reaches the cap', () => {
    expect(() => assertWithinBudget(2, 2, 'verifier')).toThrow(/before verifier/);
    expect(() => assertWithinBudget(1.99, 2, 'verifier')).not.toThrow();
  });
});

const withVerifier = (maxBudgetUsd?: number) =>
  loadConfig('/tmp/nonexistent-cfg-dir', {
    preset: 'sonnet',
    models: { verifier: 'codex-cli:some-model' },
    ...(maxBudgetUsd === undefined ? {} : { review: { maxBudgetUsd } }),
  });

describe('assertBudgetEnforceable', () => {
  test('a cap with a runner that reports no usage is rejected', () => {
    expect(() => assertBudgetEnforceable(withVerifier(5))).toThrow(
      /cannot be enforced for codex-cli:some-model/,
    );
  });

  test('no cap, or a cap with metered runners only, is accepted', () => {
    expect(() => assertBudgetEnforceable(withVerifier())).not.toThrow();
    expect(() =>
      assertBudgetEnforceable(
        loadConfig('/tmp/nonexistent-cfg-dir', { preset: 'sonnet', review: { maxBudgetUsd: 5 } }),
      ),
    ).not.toThrow();
  });
});
