import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { AiSdkRunner } from '../src/runners/ai-sdk.ts';
import type { StageRequest } from '../src/runners/types.ts';

const Schema = z.object({ verdict: z.string() });

type MessagesBody = {
  system?: Array<{ type: string; text?: string; cache_control?: { type: string; ttl?: string } }>;
  cache_control?: { type: string; ttl?: string };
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
    effort: 'high',
    maxSteps: 4,
  } as StageRequest<z.infer<typeof Schema>>;
}

function userText(body: MessagesBody, index: number): string {
  const turns = body.messages.filter((m) => m.role === 'user');
  return turns[index]!.content.map((c) => c.text).join('');
}

describe('AiSdkRunner against the Anthropic Messages API', () => {
  test('asks for the schema in the user prompt and sends no output format', async () => {
    replies.push('{"verdict":"ok"}');

    const res = await new AiSdkRunner().run(request());

    expect(res.output).toEqual({ verdict: 'ok' });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.output_config).toEqual({ effort: 'high' });
    expect(requests[0]!.tools!.map((t) => t.name)).not.toContain('json');
    expect(userText(requests[0]!, 0)).toStartWith('USER PROMPT');
    expect(userText(requests[0]!, 0)).toContain('"verdict"');
  });

  test('two stages with different schemas send the same tools and output settings', async () => {
    replies.push('{"verdict":"ok"}', '{"other":1}');

    await new AiSdkRunner().run(request());
    await new AiSdkRunner().run(request(z.object({ other: z.number() })));

    expect(requests[1]!.tools).toEqual(requests[0]!.tools);
    expect(requests[1]!.output_config).toEqual(requests[0]!.output_config);
  });

  test('sets ephemeral cache breakpoints on sharedPrefix, systemPrompt, and top-level with sorted tools', async () => {
    replies.push('{"verdict":"ok"}');

    await new AiSdkRunner().run(request());

    const body = requests[0]!;
    expect(body.cache_control).toEqual({ type: 'ephemeral' });
    expect(body.system).toHaveLength(2);
    expect(body.system![0]).toMatchObject({
      type: 'text',
      text: 'SHARED PREFIX',
      cache_control: { type: 'ephemeral' },
    });
    expect(body.system![1]).toMatchObject({
      type: 'text',
      text: 'SYSTEM PROMPT',
      cache_control: { type: 'ephemeral' },
    });
    const toolNames = (body.tools ?? []).map((t) => t.name);
    expect(toolNames).toEqual(toolNames.toSorted());
  });

  test('a reply wrapped in prose is accepted without a second request', async () => {
    replies.push('Here it is:\n```json\n{"verdict":"ok"}\n```');

    const res = await new AiSdkRunner().run(request());

    expect(res.output).toEqual({ verdict: 'ok' });
    expect(requests).toHaveLength(1);
  });

  test('a reply that misses the schema is asked for once more, and both requests are counted', async () => {
    replies.push('{"verdict":7}', '{"verdict":"ok"}');

    const res = await new AiSdkRunner().run(request());

    expect(res.output).toEqual({ verdict: 'ok' });
    expect(requests).toHaveLength(2);
    expect(userText(requests[1]!, 1)).toContain('not a JSON object conforming to the JSON Schema');
    expect(requests[0]!.output_config?.format).toBeUndefined();
    expect(requests[1]!.output_config?.format).toBeDefined();
    expect(requests[1]!.tool_choice).toEqual({ type: 'none' });
    expect(res.usage).toMatchObject({
      outputTokens: 10,
      cachedInputTokens: 200,
      cacheWriteInputTokens: 40,
      steps: 2,
    });
    expect(res.usage!.stepUsage).toHaveLength(2);
  });

  test('an empty reply after a stage spent its steps on tools is asked for with the output format', async () => {
    replies.push('', '{"verdict":"ok"}');

    const res = await new AiSdkRunner().run(request());

    expect(res.output).toEqual({ verdict: 'ok' });
    expect(requests[1]!.output_config?.format).toBeDefined();
  });

  test('a second reply that misses the schema fails the stage', async () => {
    replies.push('not json', 'still not json');

    await expect(new AiSdkRunner().run(request())).rejects.toThrow(
      /Stage "triage" .* produced no structured output after 2\/4 step\(s\)/,
    );
    expect(requests).toHaveLength(2);
  });
});
