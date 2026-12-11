import { afterEach, beforeEach, expect, test } from 'bun:test';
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
const reason = 'ParserTest::parse exercises the changed input handling.';

type Call = {
  endpoint: string;
  model?: string;
  tools?: unknown;
  max_tokens?: number;
  messages?: unknown[];
  input?: unknown;
};
const envNames = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_API_KEY',
  'CIVIREVIEW_MODEL_FALLBACKS',
];
let savedEnv: Array<[string, string | undefined]>;
let server: ReturnType<typeof Bun.serve>;
let calls: Call[];
let reply: (call: Call) => Response;

beforeEach(() => {
  savedEnv = envNames.map((name) => [name, process.env[name]]);
  calls = [];
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const call = { endpoint: new URL(req.url).pathname, ...((await req.json()) as object) };
      calls.push(call);
      return reply(call);
    },
  });
  const baseUrl = `http://127.0.0.1:${server.port}/v1`;
  process.env.ANTHROPIC_BASE_URL = baseUrl;
  process.env.OPENAI_BASE_URL = baseUrl;
  process.env.ANTHROPIC_API_KEY = 'fixture';
  process.env.OPENAI_API_KEY = 'fixture';
  delete process.env.CIVIREVIEW_MODEL_FALLBACKS;
});

afterEach(async () => {
  await server.stop(true);
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function verdictText(classification: string, evidenceQuote: string) {
  return JSON.stringify({ classification, reason, evidenceQuote });
}

function fixture(classification: string, evidenceQuote: string) {
  calls = [];
  reply = () =>
    Response.json({
      id: 'test',
      type: 'message',
      role: 'assistant',
      model: 'test',
      content: [{ type: 'text', text: verdictText(classification, evidenceQuote) }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 100, output_tokens: 50 },
    });
}

test('relevant test reaches one bounded tool-free stage with the patch and failed report', async () => {
  fixture('relevant', 'ParserTest::parse');
  const result = await triageCiFailure({ report, patch });
  expect(result.classification).toBe('relevant');
  expect(result.estimatedUsd).toBeGreaterThan(0);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.endpoint).toBe('/v1/messages');
  expect(calls[0]?.max_tokens).toBe(450);
  expect(calls[0]?.tools ?? []).toEqual([]);
  expect(JSON.stringify(calls[0]?.messages)).toContain('parse(input)');
  expect(JSON.stringify(calls[0]?.messages)).toContain('lost connection');
});

test('accepts a flaky verdict citing actual failure evidence', async () => {
  fixture('flaky', 'worker lost connection to the test executor');
  expect((await triageCiFailure({ report, patch })).classification).toBe('flaky');
});

test('rejects a flaky verdict with invented evidence or incomplete patch', async () => {
  for (const [quote, input] of [
    ['historically intermittent', patch],
    ['worker lost connection', patch.repeat(2000)],
  ]) {
    fixture('flaky', quote!);
    expect((await triageCiFailure({ report, patch: input! })).classification).toBe(
      'unknown',
    );
  }
});

test('no stage runs without a failed CI signal and a patch', async () => {
  fixture('flaky', 'worker lost connection');
  expect(
    (await triageCiFailure({ report: { ...report, overallState: 'success' }, patch }))
      .classification,
  ).toBe('unknown');
  expect((await triageCiFailure({ report, patch: '' })).classification).toBe('unknown');
  expect(calls).toHaveLength(0);
});

test('partial and legacy CI reports cannot trigger a retry', async () => {
  for (const complete of [false, undefined]) {
    fixture('flaky', 'worker lost connection');
    const result = await triageCiFailure(
      { report: { ...report, failureEvidenceComplete: complete }, patch }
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
    fixture('unknown', '');
    const result = await triageCiFailure(
      {
        report: {
          ...report,
          styleDiagnostics: [{ file, line, message: 'Expected an identifier. (E030)' }],
        },
        patch: diff,
      }
    );
    expect(result.classification).toBe(expected);
    expect(calls.length).toBe(expected === 'relevant' ? 0 : 1);
    if (expected === 'relevant') expect(result.reason).toContain('JSHint E030');
  }
});

test('a reached Anthropic usage limit hands triage to the configured fallback model', async () => {
  process.env.CIVIREVIEW_MODEL_FALLBACKS = JSON.stringify({
    anthropic: [{ model: 'openai:gpt-6.1-terra' }],
  });
  reply = (call) =>
    call.endpoint === '/v1/messages'
      ? Response.json(
          {
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: 'You have reached your specified API usage limits.',
            },
          },
          { status: 400 },
        )
      : Response.json({
          id: 'resp_1',
          object: 'response',
          created_at: 1700000000,
          status: 'completed',
          model: call.model,
          output: [
            {
              id: 'output_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: verdictText('relevant', 'ParserTest::parse'),
                  annotations: [],
                },
              ],
            },
          ],
          usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
        });

  const result = await triageCiFailure({ report, patch });
  expect(result.classification).toBe('relevant');
  expect(calls.map((call) => call.endpoint)).toEqual(['/v1/messages', '/v1/responses']);
  expect(calls[1]?.model).toBe('gpt-6.1-terra');
  expect(calls[1]?.tools ?? []).toEqual([]);
});
