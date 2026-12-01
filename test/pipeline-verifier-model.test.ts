import { describe, expect, test } from 'bun:test';
import { loadConfig, resolveModels } from '../src/config/loader.ts';
import { runReviewPipeline } from '../src/engine/pipeline.ts';
import type { CandidateFinding } from '../src/engine/schemas.ts';
import { createRunnerRegistry } from '../src/runners/registry.ts';
import type { StageRunner } from '../src/runners/types.ts';
import { makeBundle, SAMPLE_PATCH } from './helpers/bundle.ts';

const OPUS = 'anthropic:claude-opus-5-5';
const SONNET = 'anthropic:claude-sonnet-5-5';

const CANDIDATE: CandidateFinding = {
  id: 'corr-1',
  lens: 'correctness',
  title: 'Wrong contact returned',
  severity: 'medium',
  path: 'CRM/Contact/BAO/Contact.php',
  startLine: 11,
  endLine: 12,
  side: 'RIGHT',
  issue: 'The returned contact_id belongs to another account.',
  failureScenario: 'A second account acts as the first contact.',
  evidence: 'Line 11 returns the other match.',
  suggestedFix: 'Return the own contact.',
  mcpCitations: [],
};

const verdict = (c: CandidateFinding) => ({
  ...c,
  verdict: 'CONFIRMED',
  confidence: 90,
  reassessedSeverity: c.severity,
  verificationEvidence: 'Read the line.',
});
const specialist = (findings: CandidateFinding[]) => ({
  lens: 'correctness',
  summary: 's',
  findings,
  checkedWithoutFindings: [],
});

/** Runs a `sonnet-opus` review and returns the model of each verifier call by stage. */
async function verifierModels(opts: { first: CandidateFinding[]; followUp?: CandidateFinding[] }) {
  const config = loadConfig('/tmp/nonexistent-cfg-dir', {
    preset: 'sonnet-opus',
    review: { maxFollowUpRounds: opts.followUp ? 1 : 0 },
  });
  const models: Record<string, string> = {};
  const runner: StageRunner = {
    providers: ['anthropic'],
    async run(req) {
      const base = { model: req.model, provider: 'anthropic' as const, durationMs: 1 };
      if (req.stage === 'triage') {
        return {
          ...base,
          output: req.schema.parse({
            prKind: 'core-bugfix',
            intent: 'bugfix',
            riskLevel: 'low',
            activeLenses: ['correctness'],
            summaryBullets: [],
            recommendedAbTests: [],
          }),
        };
      }
      if (req.stage === 'specialist:correctness') {
        return { ...base, output: req.schema.parse(specialist(opts.first)) };
      }
      if (req.stage === 'specialist:correctness:followup-1') {
        return { ...base, output: req.schema.parse(specialist(opts.followUp ?? [])) };
      }
      if (req.stage === 'verifier') {
        models[req.stage] = req.model;
        const followUpLeads = opts.followUp
          ? [{ lens: 'correctness', question: 'q', reason: 'r', targetPaths: [] }]
          : [];
        return {
          ...base,
          output: req.schema.parse({
            notes: 'n',
            verifiedFindings: opts.first.map(verdict),
            followUpLeads,
          }),
        };
      }
      if (req.stage === 'verifier:followup-1') {
        models[req.stage] = req.model;
        return {
          ...base,
          output: req.schema.parse({
            notes: 'n',
            verifiedFindings: (opts.followUp ?? []).map(verdict),
          }),
        };
      }
      throw new Error(`Unexpected stage ${req.stage}`);
    },
  };
  await runReviewPipeline({
    bundle: makeBundle(),
    filteredPatch: SAMPLE_PATCH,
    config,
    cwd: process.cwd(),
    registry: createRunnerRegistry({ anthropic: runner }),
  });
  return models;
}

describe('verifier model without candidates', () => {
  test('sonnet-opus verifies an empty candidate list with the specialists model', async () => {
    expect(await verifierModels({ first: [] })).toEqual({ verifier: SONNET });
  });

  test('a candidate brings the verifier model back', async () => {
    expect(await verifierModels({ first: [CANDIDATE] })).toEqual({ verifier: OPUS });
  });

  test('candidates of a follow-up round are judged by the verifier model', async () => {
    expect(await verifierModels({ first: [], followUp: [CANDIDATE] })).toEqual({
      verifier: SONNET,
      'verifier:followup-1': OPUS,
    });
  });

  test('a verifier named on its own also runs without candidates', () => {
    expect(resolveModels('sonnet-opus').verifierNoCandidates).toBe(SONNET);
    expect(resolveModels('sonnet').verifierNoCandidates).toBeUndefined();
    const named = resolveModels('sonnet-opus', { verifier: 'openai:gpt-5.2' });
    expect(named.verifierNoCandidates).toBeUndefined();
    const both = resolveModels('sonnet', { verifier: OPUS, verifierNoCandidates: SONNET });
    expect(both.verifierNoCandidates).toBe(SONNET);
  });
});
