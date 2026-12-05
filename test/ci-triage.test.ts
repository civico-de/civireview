import { expect, test } from 'bun:test';
import { createAnthropic } from '@ai-sdk/anthropic';
import { triageCiFailure } from '../src/github/ci-triage.ts';
import type { CiStatusReport } from '../src/evidence/types.ts';

const report: CiStatusReport = {
  checks: [{ name: 'PHPUnit', state: 'failure' }],
  jenkinsFailedTests: ['ParserTest::parse'],
  jenkinsFailureDetails: ['ParserTest::parse — worker lost connection to the test executor'],
  overallState: 'failure',
  failureEvidenceComplete: true,
  summary: '1 failed',
};
const patch = '-parse(null)\n+parse(input)';

function fixture(classification: string, evidenceQuote: string) {
  const calls: Array<{ tools?: unknown; max_tokens: number; messages: unknown[] }> = [];
  const reason = 'ParserTest::parse exercises the changed input handling.';
  const client = createAnthropic({
    apiKey: 'fixture',
    fetch: Object.assign(
      async (_url: URL | RequestInfo, init?: RequestInit) => {
        calls.push(JSON.parse(String(init?.body)));
        return Response.json({
          id: 'test',
          type: 'message',
          role: 'assistant',
          model: 'test',
          content: [
            { type: 'text', text: JSON.stringify({ classification, reason, evidenceQuote }) },
          ],
          stop_reason: 'end_turn',
          usage: { input_tokens: 100, output_tokens: 50 },
        });
      },
      { preconnect: fetch.preconnect },
    ),
  });
  return { model: client('claude-sonnet-5-5'), calls };
}

test('relevant test reaches one bounded tool-free stage with the patch and failed report', async () => {
  const { model, calls } = fixture('relevant', 'ParserTest::parse');
  const result = await triageCiFailure({ report, patch }, model);
  expect(result.classification).toBe('relevant');
  expect(result.estimatedUsd).toBeGreaterThan(0);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.max_tokens).toBe(450);
  expect(calls[0]?.tools ?? []).toEqual([]);
  expect(JSON.stringify(calls[0]?.messages)).toContain('parse(input)');
  expect(JSON.stringify(calls[0]?.messages)).toContain('lost connection');
});

test('accepts a flaky verdict citing actual failure evidence', async () => {
  const { model } = fixture('flaky', 'worker lost connection to the test executor');
  expect((await triageCiFailure({ report, patch }, model)).classification).toBe('flaky');
});

test('rejects a flaky verdict with invented evidence or incomplete patch', async () => {
  for (const [quote, input] of [
    ['historically intermittent', patch],
    ['worker lost connection', patch.repeat(2000)],
  ]) {
    const { model } = fixture('flaky', quote!);
    expect((await triageCiFailure({ report, patch: input! }, model)).classification).toBe(
      'unknown',
    );
  }
});

test('no stage runs without a failed CI signal and a patch', async () => {
  const { model, calls } = fixture('flaky', 'worker lost connection');
  expect(
    (await triageCiFailure({ report: { ...report, overallState: 'success' }, patch }, model))
      .classification,
  ).toBe('unknown');
  expect((await triageCiFailure({ report, patch: '' }, model)).classification).toBe('unknown');
  expect(calls).toHaveLength(0);
});

test('partial and legacy CI reports cannot trigger a retry', async () => {
  for (const complete of [false, undefined]) {
    const { model } = fixture('flaky', 'worker lost connection');
    const result = await triageCiFailure(
      { report: { ...report, failureEvidenceComplete: complete }, patch },
      model,
    );
    expect(result.classification).toBe('unknown');
  }
});

test('only an added line in the same file directly establishes style relevance', async () => {
  const diff =
    'diff --git a/test.js b/test.js\n--- a/test.js\n+++ b/test.js\n@@ -16,2 +16,2 @@\n context\n-old\n+new\n';
  for (const [file, line, expected] of [
    ['test.js', 17, 'relevant'],
    ['test.js', 16, 'unknown'],
    ['other.js', 17, 'unknown'],
  ] as const) {
    const { model, calls } = fixture('unknown', '');
    const result = await triageCiFailure(
      {
        report: {
          ...report,
          styleDiagnostics: [{ file, line, message: 'Expected an identifier. (E030)' }],
        },
        patch: diff,
      },
      model,
    );
    expect(result.classification).toBe(expected);
    expect(calls.length).toBe(expected === 'relevant' ? 0 : 1);
    if (expected === 'relevant') expect(result.reason).toContain('JSHint E030');
  }
});
