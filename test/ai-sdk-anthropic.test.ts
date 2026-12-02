import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { StageOutputEnvelopeSchema } from '../src/engine/schemas.ts';
import { AiSdkRunner } from '../src/runners/ai-sdk.ts';
import type { StageRequest } from '../src/runners/types.ts';

const Schema = z.object({ verdict: z.string() });
const OtherSchema = z.object({ other: z.number() });
const Envelope = z.object({ result: z.union([Schema, OtherSchema]) });

type MessagesBody = {
  messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
  tools?: Array<{ name: string }>;
  tool_choice?: unknown;
  output_config?: { format?: unknown; effort?: string };
};

let server: ReturnType<typeof Bun.serve>;
let requests: MessagesBody[] = [];
let replies: string[] = [];
let repo = '';
const savedEnv = { base: process.env.ANTHROPIC_BASE_URL, key: process.env.ANTHROPIC_API_KEY };

beforeEach(() => {
  requests = [];
  replies = [];
  repo = mkdtempSync(join(tmpdir(), 'civireview-anthropic-'));
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      requests.push((await req.json()) as MessagesBody);
      const text = replies.shift();
      if (text === undefined) return new Response('no canned reply left', { status: 500 });
      return Response.json({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text }],
        stop_reason: 'end_turn',
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 20,
        },
      });
    },
  });
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.port}/v1`;
  process.env.ANTHROPIC_API_KEY = 'test-key';
});

afterEach(async () => {
  await server.stop(true);
  for (const [name, value] of [
    ['ANTHROPIC_BASE_URL', savedEnv.base],
    ['ANTHROPIC_API_KEY', savedEnv.key],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(repo, { recursive: true, force: true });
});

function request(schema: z.ZodType = Schema) {
  return {
    stage: 'triage',
    model: 'anthropic:claude-sonnet-5-5',
    cwd: repo,
    systemPrompt: 'SYSTEM PROMPT',
    sharedPrefix: 'SHARED PREFIX',
    userPrompt: 'USER PROMPT',
    schema,
    outputEnvelope: Envelope,
    effort: 'high',
    maxSteps: 4,
  } as StageRequest<z.infer<typeof Schema>>;
}

function userText(body: MessagesBody, index: number): string {
  const turns = body.messages.filter((m) => m.role === 'user');
  return turns[index]!.content.map((c) => c.text).join('');
}

describe('AiSdkRunner against the Anthropic Messages API', () => {
  test('sends the envelope as output format and returns the stage output inside it', async () => {
    replies.push('{"result":{"verdict":"ok"}}');

    const res = await new AiSdkRunner().run(request());

    expect(res.output).toEqual({ verdict: 'ok' });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests[0]!.output_config?.format)).toContain('"other"');
    expect(userText(requests[0]!, 0)).toStartWith('USER PROMPT');
    expect(userText(requests[0]!, 0)).toEndWith('required keys are: verdict.');
  });

  test('two stages with different schemas send the same tools and output settings', async () => {
    replies.push('{"result":{"verdict":"ok"}}', '{"result":{"other":1}}');

    await new AiSdkRunner().run(request());
    const res = await new AiSdkRunner().run(request(OtherSchema));

    expect(res.output).toEqual({ other: 1 } as never);
    expect(requests[1]!.tools).toEqual(requests[0]!.tools);
    expect(requests[1]!.output_config).toEqual(requests[0]!.output_config);
    expect(userText(requests[1]!, 0)).toEndWith('required keys are: other.');
  });

  test('the review envelope stays inside the documented limits of the output format', async () => {
    replies.push('{}');
    await new AiSdkRunner()
      .run({ ...request(), outputEnvelope: StageOutputEnvelopeSchema })
      .catch(() => undefined);

    let optional = 0;
    let unions = 0;
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== 'object') return;
      const n = node as {
        properties?: object;
        required?: string[];
        anyOf?: unknown;
        type?: unknown;
      };
      if (n.anyOf || Array.isArray(n.type)) unions++;
      if (n.properties) optional += Object.keys(n.properties).length - (n.required?.length ?? 0);
      Object.values(node).forEach(walk);
    };
    walk(requests[0]!.output_config?.format);

    expect(requests[0]!.tools!.map((t) => t.name)).not.toContain('json');
    expect(optional).toBeGreaterThan(0);
    expect(optional).toBeLessThanOrEqual(24);
    expect(unions).toBeGreaterThan(0);
    expect(unions).toBeLessThanOrEqual(16);
  });

  test('a stage without an envelope sends its own schema as output format', async () => {
    replies.push('{"verdict":"ok"}');

    const res = await new AiSdkRunner().run({ ...request(), outputEnvelope: undefined });

    expect(res.output).toEqual({ verdict: 'ok' });
    expect(JSON.stringify(requests[0]!.output_config?.format)).not.toContain('"other"');
    expect(userText(requests[0]!, 0)).toBe('USER PROMPT');
  });

  test("an envelope holding another stage's shape is asked for once more, and both requests are counted", async () => {
    replies.push('{"result":{"other":1}}', '{"result":{"verdict":"ok"}}');

    const res = await new AiSdkRunner().run(request());

    expect(res.output).toEqual({ verdict: 'ok' });
    expect(requests).toHaveLength(2);
    expect(userText(requests[1]!, 1)).toContain(
      'does not conform to the JSON Schema of this stage',
    );
    expect(requests[1]!.output_config).toEqual(requests[0]!.output_config);
    expect(requests[1]!.tools).toEqual(requests[0]!.tools);
    expect(requests[1]!.tool_choice).toEqual({ type: 'none' });
    expect(res.usage).toMatchObject({
      outputTokens: 10,
      cachedInputTokens: 200,
      cacheWriteInputTokens: 40,
      steps: 2,
    });
    expect(res.usage!.stepUsage).toHaveLength(2);
  });

  test('a second envelope with the wrong shape fails the stage', async () => {
    replies.push('{"result":{"other":1}}', '{"result":{"other":2}}');

    await expect(new AiSdkRunner().run(request())).rejects.toThrow(
      /Stage "triage" .* produced no structured output after 2\/4 step\(s\)/,
    );
    expect(requests).toHaveLength(2);
  });

  test('a reply that is no envelope fails the stage without a second request', async () => {
    replies.push('');

    await expect(new AiSdkRunner().run(request())).rejects.toThrow(
      /Stage "triage" .* produced no structured output \(finishReason=stop, textLen=0\)/,
    );
    expect(requests).toHaveLength(1);
  });
});
