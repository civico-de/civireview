import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { resolveModels } from '../src/config/loader.ts';
import { AiSdkRunner } from '../src/runners/ai-sdk.ts';
import { lookupModelPricing } from '../src/runners/pricing.ts';
import type { StageRequest } from '../src/runners/types.ts';

const Schema = z.object({ verdict: z.string(), note: z.string().optional() });

type ResponsesBody = {
  model: string;
  prompt_cache_key?: string;
  prompt_cache_retention?: string;
  prompt_cache_options?: { ttl?: string; mode?: string };
  reasoning?: { effort?: string };
  text?: { format?: { type?: string; strict?: boolean } };
  tools?: Array<{ name?: string }>;
};

let server: ReturnType<typeof Bun.serve>;
let requests: ResponsesBody[] = [];
let replies: string[] = [];
let repo = '';
const savedEnv = { base: process.env.OPENAI_BASE_URL, key: process.env.OPENAI_API_KEY };

beforeEach(() => {
  requests = [];
  replies = [];
  repo = mkdtempSync(join(tmpdir(), 'civireview-openai-'));
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as ResponsesBody;
      requests.push(body);
      const text = replies.shift();
      if (text === undefined) return new Response('no canned reply left', { status: 500 });
      return Response.json({
        id: 'resp_1',
        object: 'response',
        created_at: 1700000000,
        status: 'completed',
        model: body.model,
        output: [
          {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text, annotations: [] }],
          },
        ],
        usage: {
          input_tokens: 1000,
          input_tokens_details: { cached_tokens: 800 },
          output_tokens: 100,
          output_tokens_details: { reasoning_tokens: 20 },
          total_tokens: 1100,
        },
      });
    },
  });
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${server.port}/v1`;
  process.env.OPENAI_API_KEY = 'test-key';
});

afterEach(async () => {
  await server.stop(true);
  for (const [name, value] of [
    ['OPENAI_BASE_URL', savedEnv.base],
    ['OPENAI_API_KEY', savedEnv.key],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(repo, { recursive: true, force: true });
});

function request(overrides: Partial<StageRequest<z.infer<typeof Schema>>> = {}) {
  return {
    stage: 'triage',
    model: 'openai:gpt-6.1-terra',
    cwd: repo,
    systemPrompt: 'SYSTEM PROMPT',
    sharedPrefix: 'SHARED PREFIX',
    userPrompt: 'USER PROMPT',
    schema: Schema,
    effort: 'max',
    maxSteps: 4,
    ...overrides,
  } as StageRequest<z.infer<typeof Schema>>;
}

describe('OpenAI presets, pricing, and prompt caching', () => {
  test('terra and sol presets pin gpt-6.1-terra and gpt-6.2-sol across all stages', () => {
    expect(resolveModels('terra')).toEqual({
      triage: 'openai:gpt-6.1-terra',
      specialists: {
        correctness: 'openai:gpt-6.1-terra',
        security: 'openai:gpt-6.1-terra',
        tests: 'openai:gpt-6.1-terra',
        ui: 'openai:gpt-6.1-terra',
      },
      verifier: 'openai:gpt-6.1-terra',
      threadReply: 'openai:gpt-6.1-terra',
    });
    expect(resolveModels('sol')).toEqual({
      triage: 'openai:gpt-6.2-sol',
      specialists: {
        correctness: 'openai:gpt-6.2-sol',
        security: 'openai:gpt-6.2-sol',
        tests: 'openai:gpt-6.2-sol',
        ui: 'openai:gpt-6.2-sol',
      },
      verifier: 'openai:gpt-6.2-sol',
      threadReply: 'openai:gpt-6.2-sol',
    });
  });

  test('pricing distinguishes gpt-6.1-terra, gpt-6.2-sol, and gpt-6-luna', () => {
    expect(lookupModelPricing('openai:gpt-6.1-terra')).toMatchObject({
      inputPerMillion: 1.0,
      outputPerMillion: 5.0,
      cacheReadPerMillion: 0.05,
    });
    expect(lookupModelPricing('openai:gpt-6.2-sol')).toMatchObject({
      inputPerMillion: 2.0,
      outputPerMillion: 10.0,
      cacheReadPerMillion: 0.1,
    });
    expect(lookupModelPricing('openai:gpt-6-luna')).toMatchObject({
      inputPerMillion: 0.1,
      outputPerMillion: 0.5,
      cacheReadPerMillion: 0.01,
    });
  });

  test('sends stable prompt_cache_key, GPT-6 prompt_cache_options, xhigh effort, sorted tools, and no text.format on main call', async () => {
    replies.push('{"verdict":"ok"}', '{"other":1}');

    const first = await new AiSdkRunner().run(request());
    const second = await new AiSdkRunner().run(
      request({
        stage: 'specialist:correctness',
        systemPrompt: 'OTHER SYSTEM',
        schema: z.object({ other: z.number() }) as unknown as typeof Schema,
      }),
    );

    expect(first.output).toEqual({ verdict: 'ok' });
    expect(second.output).toEqual({ other: 1 } as unknown as z.infer<typeof Schema>);
    expect(requests).toHaveLength(2);

    const [r0, r1] = requests as [ResponsesBody, ResponsesBody];
    expect(r0.prompt_cache_key).toMatch(/^civireview-[0-9a-f]{16}$/);
    expect(r1.prompt_cache_key).toBe(r0.prompt_cache_key);
    expect(r0.prompt_cache_options).toEqual({ ttl: '30m' });
    expect(r0.prompt_cache_retention).toBeUndefined();
    expect(r0.reasoning?.effort).toBe('xhigh');
    expect(r0.text?.format).toBeUndefined();
    expect(r1.text?.format).toBeUndefined();
    expect(r1.tools).toEqual(r0.tools);

    const toolNames = (r0.tools ?? []).map((t) => t.name ?? '');
    expect(toolNames).toEqual(toolNames.toSorted());

    expect(first.usage).toMatchObject({
      inputTokens: 200,
      cachedInputTokens: 800,
      outputTokens: 100,
    });
    expect(first.usage?.estimatedUsd).toBeGreaterThan(0);
  });

  test('falls back to non-strict native text.format on a repair turn when JSON reply misses schema', async () => {
    replies.push('not json', '{"verdict":"repaired"}');

    const res = await new AiSdkRunner().run(request());

    expect(res.output).toEqual({ verdict: 'repaired' });
    expect(requests).toHaveLength(2);
    expect(requests[0]!.text?.format).toBeUndefined();
    expect(requests[1]!.text?.format?.strict).toBe(false);
  });
});
