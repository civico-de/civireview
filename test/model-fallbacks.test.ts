import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { hasConfiguredStageKey, runStage } from '../src/runners/registry.ts';
import { StageRefusedError } from '../src/runners/types.ts';

const schema = z.object({ verdict: z.string() });
const primary = 'anthropic:claude-sonnet-5-5';
const fallback = 'openai:gpt-6.1-terra';
const keyOrder = {
  anthropic: [
    { apiKeyEnv: 'ANTHROPIC_API_KEY_BACKUP' },
    { model: fallback },
    { model: fallback, apiKeyEnv: 'OPENAI_API_KEY_BACKUP' },
  ],
};

const envNames = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_API_KEY_BACKUP',
  'OPENAI_BASE_URL',
  'OPENAI_API_KEY',
  'OPENAI_API_KEY_BACKUP',
  'CIVIREVIEW_MODEL_FALLBACKS',
];

type MockRequest = { endpoint: string; key: string | null; body: Record<string, unknown> };
let requests: MockRequest[];
let reply: (req: MockRequest) => Response;
let savedEnv: Array<[string, string | undefined]>;
let repo: string;
let server: ReturnType<typeof Bun.serve>;

function rejected(status = 401, message = 'Rejected test key') {
  return Response.json(
    { type: 'error', error: { type: 'invalid_request_error', message } },
    { status, headers: { 'retry-after-ms': '1' } },
  );
}

function anthropicResponse({ toolCall = false, text = '{"verdict":"ok"}' } = {}) {
  return Response.json({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-5-5',
    content: toolCall
      ? [{ type: 'tool_use', id: 'tool_1', name: 'read_file', input: { path: 'example.txt' } }]
      : [{ type: 'text', text }],
    stop_reason: toolCall ? 'tool_use' : 'end_turn',
    usage: { input_tokens: 10, output_tokens: 5 },
  });
}

function openAiResponse(model: unknown) {
  return Response.json({
    id: 'resp_1',
    object: 'response',
    created_at: 1700000000,
    status: 'completed',
    model,
    output: [
      {
        id: 'output_1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: '{"verdict":"ok"}', annotations: [] }],
      },
    ],
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
  });
}

beforeEach(() => {
  savedEnv = envNames.map((name) => [name, process.env[name]]);
  repo = mkdtempSync(join(tmpdir(), 'civireview-fallback-'));
  writeFileSync(join(repo, 'example.txt'), 'fixture tool result');
  requests = [];
  reply = () => rejected();
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const entry = {
        endpoint: new URL(req.url).pathname,
        key: req.headers.get('x-api-key') ?? req.headers.get('authorization'),
        body: (await req.json()) as Record<string, unknown>,
      };
      requests.push(entry);
      return reply(entry);
    },
  });
  const baseUrl = `http://127.0.0.1:${server.port}/v1`;
  process.env.ANTHROPIC_BASE_URL = baseUrl;
  process.env.OPENAI_BASE_URL = baseUrl;
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-primary';
  process.env.ANTHROPIC_API_KEY_BACKUP = 'test-anthropic-backup';
  process.env.OPENAI_API_KEY = 'test-openai-primary';
  process.env.OPENAI_API_KEY_BACKUP = 'test-openai-backup';
  process.env.CIVIREVIEW_MODEL_FALLBACKS = JSON.stringify(keyOrder);
});

afterEach(async () => {
  await server.stop(true);
  rmSync(repo, { recursive: true, force: true });
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function review(model = primary) {
  return runStage({
    stage: 'triage',
    model,
    cwd: repo,
    systemPrompt: 'Review the fixture.',
    userPrompt: 'Give a verdict.',
    schema,
    maxSteps: 3,
    timeoutMs: 3000,
  });
}

test('tries API key and provider fallbacks in the declared order', async () => {
  reply = (req) =>
    req.key === 'Bearer test-openai-backup' ? openAiResponse(req.body.model) : rejected();
  const result = await review();

  expect(result).toMatchObject({ model: fallback, provider: 'openai', output: { verdict: 'ok' } });
  expect(requests.map(({ endpoint, key }) => [endpoint, key])).toEqual([
    ['/v1/messages', 'test-anthropic-primary'],
    ['/v1/messages', 'test-anthropic-backup'],
    ['/v1/responses', 'Bearer test-openai-primary'],
    ['/v1/responses', 'Bearer test-openai-backup'],
  ]);
});

test('uses the next configured key when the primary key is missing', async () => {
  delete process.env.ANTHROPIC_API_KEY;
  reply = () => anthropicResponse();

  expect(hasConfiguredStageKey(primary)).toBe(true);
  expect((await review()).model).toBe(primary);
  expect(requests.map(({ key }) => key)).toEqual(['test-anthropic-backup']);
});

test('allows an OpenAI stage to fall back to another API provider', async () => {
  process.env.CIVIREVIEW_MODEL_FALLBACKS = JSON.stringify({
    openai: [{ apiKeyEnv: 'OPENAI_API_KEY_BACKUP' }, { model: primary }],
  });
  reply = (req) => (req.endpoint === '/v1/messages' ? anthropicResponse() : rejected());

  expect((await review(fallback)).model).toBe(primary);
  expect(requests.map(({ key }) => key)).toEqual([
    'Bearer test-openai-primary',
    'Bearer test-openai-backup',
    'test-anthropic-primary',
  ]);
});

test('treats an unresolved 1Password reference as a missing credential', async () => {
  process.env.ANTHROPIC_API_KEY = 'op://test/fixture/credential';
  reply = () => anthropicResponse();

  expect((await review()).model).toBe(primary);
  expect(requests.map(({ key }) => key)).toEqual(['test-anthropic-backup']);
});

test('keeps a working primary key', async () => {
  reply = () => anthropicResponse();

  expect((await review()).model).toBe(primary);
  expect(requests.map(({ key }) => key)).toEqual(['test-anthropic-primary']);
});

test.each([429, 503, 529])(
  'tries the next key after five SDK retries for HTTP %s',
  async (status) => {
    reply = (req) => (req.key === 'test-anthropic-backup' ? anthropicResponse() : rejected(status));

    expect((await review()).model).toBe(primary);
    expect(requests.map(({ key }) => key)).toEqual([
      ...Array(6).fill('test-anthropic-primary'),
      'test-anthropic-backup',
    ]);
  },
);

test.each([
  'Your credit balance is too low to access the Anthropic API.',
  'You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.',
])('switches providers on the Anthropic billing reply "%s"', async (message) => {
  process.env.CIVIREVIEW_MODEL_FALLBACKS = JSON.stringify({ anthropic: [{ model: fallback }] });
  reply = (req) =>
    req.endpoint === '/v1/messages' ? rejected(400, message) : openAiResponse(req.body.model);

  expect((await review()).model).toBe(fallback);
  expect(requests.map(({ endpoint }) => endpoint)).toEqual(['/v1/messages', '/v1/responses']);
});

const flagged =
  'This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.';

test('a declined OpenAI request tries the next model and otherwise ends as a refusal', async () => {
  process.env.CIVIREVIEW_MODEL_FALLBACKS = JSON.stringify({ openai: [{ model: primary }] });
  reply = (req) =>
    req.endpoint === '/v1/responses' ? rejected(400, flagged) : anthropicResponse();
  expect((await review(fallback)).model).toBe(primary);

  reply = (req) => rejected(req.endpoint === '/v1/responses' ? 400 : 503, flagged);
  await expect(review(fallback)).rejects.toThrow('Temporary provider failure (HTTP 503)');

  delete process.env.ANTHROPIC_API_KEY;
  await expect(review(fallback)).rejects.toBeInstanceOf(StageRefusedError);
});

test('a request declined after a tool call is a refusal and is not replayed', async () => {
  process.env.CIVIREVIEW_MODEL_FALLBACKS = JSON.stringify({ openai: [{ model: primary }] });
  reply = (req) =>
    requests.length === 1
      ? Response.json({
          id: 'resp_1',
          object: 'response',
          created_at: 1700000000,
          status: 'completed',
          model: req.body.model,
          output: [
            {
              id: 'fc_1',
              type: 'function_call',
              call_id: 'call_1',
              name: 'read_file',
              arguments: '{"path":"example.txt"}',
              status: 'completed',
            },
          ],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        })
      : rejected(400, flagged);
  await expect(review(fallback)).rejects.toBeInstanceOf(StageRefusedError);
  expect(requests.map(({ endpoint }) => endpoint)).toEqual(['/v1/responses', '/v1/responses']);
});

test('an ordinary OpenAI HTTP 400 is no refusal', async () => {
  reply = () => rejected(400);
  const failure = await review(fallback).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toBeInstanceOf(StageRefusedError);
});

test.each(['credit_balance_exhausted', 'api_key_spend_limit_exceeded', 'insufficient_quota'])(
  'classifies an OpenAI %s response as a billing limit',
  async (code) => {
    delete process.env.CIVIREVIEW_MODEL_FALLBACKS;
    reply = () =>
      Response.json(
        { error: { type: 'insufficient_quota', code, message: 'Fixture billing limit' } },
        { status: 429, headers: { 'retry-after-ms': '1' } },
      );

    await expect(review(fallback)).rejects.toThrow('Provider credit or spend limit reached');
  },
);

test('uses the next configured provider after HTTP 402', async () => {
  process.env.CIVIREVIEW_MODEL_FALLBACKS = JSON.stringify({ openai: [{ model: primary }] });
  reply = (req) => (req.endpoint === '/v1/responses' ? rejected(402) : anthropicResponse());

  expect((await review(fallback)).model).toBe(primary);
  expect(requests.map(({ endpoint }) => endpoint)).toEqual(['/v1/responses', '/v1/messages']);
});

test.each([400, 403])('stops on an ordinary HTTP %s error', async (status) => {
  reply = () => rejected(status);

  await expect(review()).rejects.toThrow('Rejected test key');
  expect(requests).toHaveLength(1);
});

test.each([401, 429])('does not replay a stage after a tool call and HTTP %s', async (status) => {
  reply = () => (requests.length === 1 ? anthropicResponse({ toolCall: true }) : rejected(status));

  await expect(review()).rejects.toThrow('after a model response');
  expect(requests.map(({ key }) => key)).toEqual(
    Array(status === 401 ? 2 : 7).fill('test-anthropic-primary'),
  );
  expect(JSON.stringify(requests[1]!.body)).toContain('fixture tool result');
});

test('a final rate limit names the limit and the attempts without the organization', async () => {
  const limit =
    'Rate limit reached for gpt-test in organization org-Ab12Cd on tokens per min (TPM): Limit 30000, Used 29000, Requested 4000.';
  reply = () =>
    requests.length === 1 ? anthropicResponse({ toolCall: true }) : rejected(429, limit);

  const failure = review();
  await expect(failure).rejects.toThrow(
    'HTTP 429, 6 attempts: Rate limit reached for gpt-test in organization org-… on tokens per min (TPM): Limit 30000',
  );
  await expect(failure).rejects.not.toThrow('Ab12Cd');
});

test('a stage outlasts three rate limits in a row after a tool call', async () => {
  reply = () =>
    requests.length === 1
      ? anthropicResponse({ toolCall: true })
      : requests.length <= 4
        ? rejected(429)
        : anthropicResponse();

  expect((await review()).output).toEqual({ verdict: 'ok' });
  expect(requests).toHaveLength(5);
});

test('does not start another stage when response repair gets an authentication error', async () => {
  reply = () => (requests.length === 1 ? anthropicResponse({ text: '{"verdict":7}' }) : rejected());

  await expect(review()).rejects.toThrow('during response repair');
  expect(requests.map(({ key }) => key)).toEqual([
    'test-anthropic-primary',
    'test-anthropic-primary',
  ]);
});

test('rejects key names belonging to other services', async () => {
  process.env.CIVIREVIEW_MODEL_FALLBACKS = JSON.stringify({
    anthropic: [{ model: fallback, apiKeyEnv: 'GITHUB_TOKEN' }],
  });

  await expect(review()).rejects.toThrow('openai API key prefix');
  expect(requests).toHaveLength(0);
});

test('does not pick another provider without a fallback order', async () => {
  delete process.env.CIVIREVIEW_MODEL_FALLBACKS;

  await expect(review()).rejects.toThrow('API key rejected');
  expect(requests).toHaveLength(1);
});

test('preflight accepts a later provider key and fails when the chain has no keys', () => {
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY_BACKUP;
  delete process.env.OPENAI_API_KEY;
  expect(hasConfiguredStageKey(primary)).toBe(true);

  delete process.env.OPENAI_API_KEY_BACKUP;
  expect(hasConfiguredStageKey(primary)).toBe(false);
  expect(requests).toHaveLength(0);
});
