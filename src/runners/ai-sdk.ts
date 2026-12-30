import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import {
  APICallError,
  generateText,
  NoObjectGeneratedError,
  Output,
  RetryError,
  stepCountIs,
  type ImagePart,
  type LanguageModel,
  type LanguageModelUsage,
  type SystemModelMessage,
  type TextPart,
  type ToolSet,
  type UserModelMessage,
} from 'ai';
import { connectMcpClient, connectStdioMcpClient, type ConnectedMcpHandle } from '../mcp/client.ts';
import { extractJsonFromCliText } from './claude-cli.ts';
import { estimateStageCostUsd } from './pricing.ts';
import { createRepoTools } from './repo-tools.ts';
import {
  API_KEY_ENVS,
  configuredApiKey,
  isApiProvider,
  parseModelSpec,
  StageProviderError,
  StageRefusedError,
  type ParsedModelSpec,
  type StageImageInput,
  type StageRequest,
  type StageResult,
  type StageRunner,
  type StageUsage,
} from './types.ts';
import { liveProbeTool } from './live-prove.ts';

const MAX_IMAGES_PER_STAGE = 6;
const MAX_TOTAL_IMAGE_BYTES = 4 * 1024 * 1024;
const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);
// Backoff of 2+4+8+16+32 s outlasts a per-minute token window; the stage deadline still caps it.
const SDK_MAX_RETRIES = 5;
const BILLING_CODES = new Set([
  'insufficient_quota',
  'credit_balance_exhausted',
  'api_key_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'organization_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
]);
const apiErrorBody = z.object({
  error: z.object({
    code: z.string().nullish(),
    type: z.string().nullish(),
    message: z.string().nullish(),
  }),
});

function providerFailure(
  error: unknown,
  provider: ParsedModelSpec['provider'],
  context: string,
  canRetry: boolean,
): StageProviderError | undefined {
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  if (
    provider === 'openai' &&
    cause instanceof Error &&
    /\bflagged for possible cybersecurity risk\b/i.test(cause.message)
  ) {
    return new StageRefusedError(
      `Provider content filter declined the request ${context}`,
      canRetry,
    );
  }
  const failure = providerFailureReason(cause, error, provider);
  return (
    failure && new StageProviderError(`${failure.reason} ${context}`, canRetry, failure.transient)
  );
}

function providerFailureReason(
  cause: unknown,
  error: unknown,
  provider: ParsedModelSpec['provider'],
): { reason: string; transient?: boolean } | undefined {
  if (!APICallError.isInstance(cause) || cause.statusCode === undefined) return;

  const status = cause.statusCode;
  if (status === 401) return { reason: 'API key rejected (HTTP 401)' };
  const body = apiErrorBody.safeParse(cause.data).data?.error;
  const billing =
    status === 402 ||
    (status === 429 &&
      [body?.code, body?.type].some((code) => code != null && BILLING_CODES.has(code))) ||
    (provider === 'anthropic' &&
      status === 400 &&
      /^(Your credit balance is too low|You have reached your specified API usage limits)\b/i.test(
        cause.message,
      ));
  if (billing) return { reason: `Provider credit or spend limit reached (HTTP ${status})` };
  if (status === 429) {
    const attempts = RetryError.isInstance(error) ? `, ${error.errors.length} attempts` : '';
    const detail = (body?.message ?? cause.message).replace(/\borg-\w+/g, 'org-…').slice(0, 240);
    return {
      reason: `Provider rate limited the request (HTTP 429${attempts}: ${detail})`,
      transient: true,
    };
  }
  if (TRANSIENT_STATUSES.has(status))
    return { reason: `Temporary provider failure (HTTP ${status})`, transient: true };
}

function buildMultimodalUserMessage(
  userPrompt: string,
  images: StageImageInput[] | undefined,
): UserModelMessage | null {
  if (!images || images.length === 0) return null;

  const parts: Array<TextPart | ImagePart> = [{ type: 'text', text: userPrompt }];
  let totalBytes = 0;
  let attachedCount = 0;

  for (const img of images) {
    if (attachedCount >= MAX_IMAGES_PER_STAGE) break;
    if (!existsSync(img.path)) continue;
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(readFileSync(img.path));
    } catch {
      continue;
    }
    if (bytes.byteLength === 0) continue;
    if (totalBytes + bytes.byteLength > MAX_TOTAL_IMAGE_BYTES) continue;

    totalBytes += bytes.byteLength;
    attachedCount++;
    parts.push({ type: 'text', text: `[Screenshot: ${img.label}]` });
    parts.push({
      type: 'image',
      image: bytes,
      mediaType: img.mediaType,
    });
  }

  if (attachedCount === 0) return null;
  return { role: 'user', content: parts };
}

function resolveLanguageModel(parsed: ParsedModelSpec, apiKey: string): LanguageModel {
  switch (parsed.provider) {
    case 'anthropic': {
      const anthropic = createAnthropic({
        apiKey,
      });
      return anthropic(parsed.modelId);
    }
    case 'openai': {
      const openai = createOpenAI({
        apiKey,
      });
      return openai(parsed.modelId);
    }
    case 'google': {
      const google = createGoogleGenerativeAI({
        apiKey,
      });
      return google(parsed.modelId);
    }
    case 'openrouter': {
      const openrouter = createOpenAICompatible({
        name: 'openrouter',
        baseURL: process.env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1',
        apiKey,
        headers: {
          'HTTP-Referer': 'https://github.com/civico-de/civireview',
          'X-Title': 'civireview',
        },
        supportsStructuredOutputs: true,
      });
      return openrouter.chatModel(parsed.modelId);
    }
    case 'openai-compat': {
      const compat = createOpenAICompatible({
        name: 'openai-compat',
        baseURL: process.env.OPENAI_COMPAT_BASE_URL ?? 'http://127.0.0.1:11434/v1',
        apiKey,
        supportsStructuredOutputs: true,
      });
      return compat.chatModel(parsed.modelId);
    }
    default:
      throw new Error(`AiSdkRunner does not support provider "${parsed.provider}"`);
  }
}

/**
 * Structured output that accepts the object wrapped in prose or a code fence, which
 * models without a strict JSON mode produce. Strict parsing is tried first.
 */
function lenientObjectOutput<T>(schema: z.ZodType<T>, name: string) {
  const strict = Output.object<T>({ schema, name });
  return {
    ...strict,
    async parseCompleteOutput(...args: Parameters<typeof strict.parseCompleteOutput>) {
      try {
        return await strict.parseCompleteOutput(...args);
      } catch (strictErr) {
        try {
          return schema.parse(extractJsonFromCliText(args[0].text));
        } catch {
          throw strictErr;
        }
      }
    },
  };
}

/**
 * Appended to the user prompt of Anthropic/OpenAI stages in place of a native output format:
 * that format is part of the prompt-cache prefix, so stages with different schemas would
 * miss the shared prefix cache across triage, specialists, and verifier.
 */
function jsonReplyInstruction(schema: z.ZodType): string {
  return `\n\nReply with one JSON object and nothing else. It must conform to this JSON Schema:\n${JSON.stringify(z.toJSONSchema(schema))}`;
}

function parseJsonReply<T>(schema: z.ZodType<T>, text: string) {
  try {
    return schema.safeParse(extractJsonFromCliText(text));
  } catch (error) {
    return { success: false as const, error: error as Error };
  }
}

function noStructuredOutputError(
  req: { stage: string },
  parsed: ParsedModelSpec,
  details: { steps?: number; maxSteps: number; finishReason?: string; textLength: number },
  cause: unknown,
): Error {
  const msg = cause instanceof Error ? cause.message : String(cause);
  return new Error(
    `Stage "${req.stage}" (${parsed.raw}) produced no structured output${details.steps === undefined ? '' : ` after ${details.steps}/${details.maxSteps} step(s)`} (finishReason=${details.finishReason ?? 'unknown'}, textLen=${details.textLength}): ${msg}`,
    { cause },
  );
}

export class AiSdkRunner implements StageRunner {
  readonly providers = ['anthropic', 'openai', 'google', 'openrouter', 'openai-compat'] as const;
  readonly supportsLiveStacks = true;

  async run<T>(req: StageRequest<T>): Promise<StageResult<T>> {
    const start = Date.now();
    const parsed = parseModelSpec(req.model);
    if (!isApiProvider(parsed.provider)) {
      throw new Error(`AiSdkRunner does not support provider "${parsed.provider}"`);
    }
    const keyEnvs = req.apiKeyEnv ? [req.apiKeyEnv] : API_KEY_ENVS[parsed.provider];
    const apiKey = configuredApiKey(parsed.provider, req.apiKeyEnv);
    if (!apiKey) {
      throw new StageProviderError(`Missing ${keyEnvs.join(' or ')} for ${req.model}`);
    }
    const model = resolveLanguageModel(parsed, apiKey);

    const repoTools = req.noTools ? {} : createRepoTools(req.cwd);
    const mcpHandle = req.mcpScope
      ? await connectMcpClient(req.mcpScope)
      : { client: null, tools: {} as ToolSet, close: async () => {} };

    const extraMcpHandles: ConnectedMcpHandle[] = [];
    for (const server of req.extraMcpServers ?? []) {
      extraMcpHandles.push(await connectStdioMcpClient(server));
    }

    try {
      const extraMcpTools: ToolSet = Object.assign({}, ...extraMcpHandles.map((h) => h.tools));
      const mergedTools: ToolSet = {
        ...repoTools,
        ...mcpHandle.tools,
        ...extraMcpTools,
        ...(req.liveStacks ? liveProbeTool(req.liveStacks) : {}),
      };
      // Sort tool keys deterministically so MCP tool discovery order cannot bust the prompt cache.
      const tools: ToolSet = Object.fromEntries(
        Object.keys(mergedTools)
          .toSorted()
          .map((k) => [k, mergedTools[k]!]),
      );

      // Put the shared PR evidence prefix FIRST with cacheControl so all stages
      // sharing the same model + tool definitions (e.g. sequential Stage 1 specialists)
      // hit the exact same KV cache prefix before their lens-specific system prompt.
      const instructions: SystemModelMessage[] = [];

      if (req.sharedPrefix) {
        instructions.push({
          role: 'system',
          content: req.sharedPrefix,
          ...(parsed.provider === 'anthropic'
            ? {
                providerOptions: {
                  anthropic: {
                    cacheControl: { type: 'ephemeral' as const },
                  },
                },
              }
            : {}),
        });
      }

      instructions.push({
        role: 'system',
        content: req.systemPrompt,
        ...(parsed.provider === 'anthropic'
          ? {
              providerOptions: {
                anthropic: {
                  cacheControl: { type: 'ephemeral' as const },
                },
              },
            }
          : {}),
      });

      const promptSchema = parsed.provider === 'anthropic' || parsed.provider === 'openai';
      const userPrompt = promptSchema
        ? `${req.userPrompt}${jsonReplyInstruction(req.schema)}`
        : req.userPrompt;
      const userMessage: UserModelMessage = buildMultimodalUserMessage(userPrompt, req.images) ?? {
        role: 'user',
        content: userPrompt,
      };

      let providerOptions:
        | Record<string, Record<string, string | boolean | Record<string, string>>>
        | undefined;
      if (parsed.provider === 'anthropic') {
        // Top-level automatic cacheControl caches the growing multi-turn tool-result
        // history on every step ($0.10/M cache read instead of $2.00/M uncached input).
        providerOptions = {
          anthropic: {
            cacheControl: { type: 'ephemeral' },
            ...(req.effort ? { effort: req.effort } : {}),
          },
        };
      } else if (parsed.provider === 'openai') {
        const promptCacheKey = req.sharedPrefix
          ? `civireview-${createHash('sha256').update(req.sharedPrefix).digest('hex').slice(0, 16)}`
          : undefined;
        const isGpt6OrLater = /(?:^|[/:_-])gpt-([6-9]|\d{2,})(?:\b|[.-])/i.test(parsed.modelId);
        providerOptions = {
          openai: {
            // Zod stage schemas use optional (non-nullable) fields, which OpenAI strict mode rejects.
            strictJsonSchema: false,
            ...(promptCacheKey
              ? {
                  promptCacheKey,
                  ...(isGpt6OrLater
                    ? { promptCacheOptions: { ttl: '30m' } }
                    : { promptCacheRetention: '24h' }),
                }
              : {}),
            ...(req.effort ? { reasoningEffort: req.effort === 'max' ? 'xhigh' : req.effort } : {}),
          },
        };
      }

      const maxSteps = Math.max(2, req.maxSteps ?? 15);
      const hasTools = Object.keys(tools).length > 0;

      const commonCallOptions = {
        model,
        instructions,
        tools,
        maxRetries: SDK_MAX_RETRIES,
        stopWhen: stepCountIs(maxSteps),
        // Guarantee the final step always emits the structured JSON object instead
        // of burning the last step on a tool call (which causes AI SDK to throw
        // `NoOutputGeneratedError: No output generated.`).
        ...(hasTools
          ? {
              prepareStep: ({ stepNumber }: { stepNumber: number }) => {
                if (stepNumber >= maxSteps - 1) {
                  return { toolChoice: 'none' as const };
                }
                return undefined;
              },
            }
          : {}),
        maxOutputTokens: req.maxOutputTokens,
        ...(providerOptions ? { providerOptions } : {}),
        timeout: req.timeoutMs,
        ...(promptSchema
          ? {}
          : { output: lenientObjectOutput<T>(req.schema, req.schemaName ?? req.stage) }),
      };

      const credential = req.apiKeyEnv ? ` (${req.apiKeyEnv})` : '';
      let receivedModelResponse = false;
      let result;
      try {
        result = await generateText({
          ...commonCallOptions,
          messages: [userMessage],
          onLanguageModelCallEnd: () => {
            receivedModelResponse = true;
          },
        });
      } catch (err) {
        const phase = receivedModelResponse ? ' after a model response' : '';
        const failed = providerFailure(
          err,
          parsed.provider,
          `for ${req.model}${credential}${phase}`,
          !receivedModelResponse,
        );
        if (failed) throw failed;
        if (NoObjectGeneratedError.isInstance(err)) {
          throw noStructuredOutputError(
            req,
            parsed,
            {
              maxSteps,
              finishReason: err.finishReason,
              textLength: err.text?.length ?? 0,
            },
            err,
          );
        }
        throw err;
      }

      const failure = (cause: unknown, steps: number, text: string | undefined) =>
        noStructuredOutputError(
          req,
          parsed,
          { steps, maxSteps, finishReason: result.finishReason, textLength: text?.length ?? 0 },
          cause,
        );
      let rawOutput: unknown;
      // The one request that asks for a reply matching the schema after a first that did not.
      let repair: Awaited<ReturnType<typeof generateText>> | undefined;
      if (promptSchema) {
        let reply = parseJsonReply(req.schema, result.text);
        if (!reply.success) {
          // The repair request uses the native output format: a stage that spent its
          // steps on tools can end on an empty reply, and only the format guarantees JSON.
          try {
            repair = await generateText({
              model,
              instructions,
              tools,
              maxRetries: SDK_MAX_RETRIES,
              toolChoice: 'none',
              messages: [
                userMessage,
                ...result.response.messages,
                {
                  role: 'user',
                  content: `Your last reply was not a JSON object conforming to the JSON Schema: ${reply.error.message}\nReply with the JSON object and nothing else.`,
                },
              ],
              maxOutputTokens: req.maxOutputTokens,
              ...(providerOptions ? { providerOptions } : {}),
              timeout: req.timeoutMs,
              output: lenientObjectOutput<T>(req.schema, req.schemaName ?? req.stage),
            });
            reply = { success: true, data: repair.output };
          } catch (repairErr) {
            const failed = providerFailure(
              repairErr,
              parsed.provider,
              `for ${req.model}${credential} during response repair`,
              false,
            );
            if (failed) throw failed;
            if (!NoObjectGeneratedError.isInstance(repairErr) && !repair) throw repairErr;
            throw failure(repairErr, result.steps.length + 1, repair?.text);
          }
        }
        rawOutput = reply.data;
      } else {
        try {
          rawOutput = result.output;
        } catch (outputErr) {
          throw failure(outputErr, result.steps?.length ?? 0, result.text);
        }
      }

      const validated = req.schema.parse(rawOutput);
      const steps = [...(result.steps ?? []), ...(repair?.steps ?? [])];
      const usages = [result.usage, ...(repair ? [repair.usage] : [])];
      const sum = (pick: (u: LanguageModelUsage) => number | undefined) => {
        const values = usages.map(pick).filter((v) => v !== undefined);
        return values.length > 0 ? values.reduce((a, b) => a + b, 0) : undefined;
      };
      const rawInputTokens = sum((u) => u.inputTokens) ?? 0;
      const outputTokens = sum((u) => u.outputTokens) ?? 0;
      const cachedInputTokens = sum((u) => u.inputTokenDetails?.cacheReadTokens);
      const cacheWriteInputTokens = sum((u) => u.inputTokenDetails?.cacheWriteTokens);
      const uncachedInputTokens =
        sum((u) => u.inputTokenDetails?.noCacheTokens) ??
        Math.max(0, rawInputTokens - (cachedInputTokens ?? 0) - (cacheWriteInputTokens ?? 0));

      const stepsCount = steps.length || 1;
      const toolUses = steps.flatMap((s) =>
        (s.toolCalls ?? []).map((c) => {
          const res = s.toolResults?.find((r) => r.toolCallId === c.toolCallId);
          const output = res ? (JSON.stringify(res.output) ?? '') : undefined;
          return {
            tool: c.toolName,
            input: (JSON.stringify(c.input) ?? '').slice(0, 300),
            // No result means the tool threw or never ran.
            ...(output === undefined
              ? {}
              : { output: output.slice(0, 300), outputChars: output.length }),
          };
        }),
      );

      const stepUsage = steps.map((s) => ({
        cacheRead: s.usage.inputTokenDetails?.cacheReadTokens ?? 0,
        cacheWrite: s.usage.inputTokenDetails?.cacheWriteTokens ?? 0,
        uncached:
          s.usage.inputTokenDetails?.noCacheTokens ??
          Math.max(
            0,
            (s.usage.inputTokens ?? 0) -
              (s.usage.inputTokenDetails?.cacheReadTokens ?? 0) -
              (s.usage.inputTokenDetails?.cacheWriteTokens ?? 0),
          ),
        output: s.usage.outputTokens ?? 0,
      }));
      const baseUsage: StageUsage = {
        inputTokens: uncachedInputTokens,
        outputTokens,
        cachedInputTokens,
        cacheWriteInputTokens,
        totalTokens:
          uncachedInputTokens +
          (cacheWriteInputTokens ?? 0) +
          (cachedInputTokens ?? 0) +
          outputTokens,
        steps: stepsCount,
        toolCalls: toolUses.length,
        toolUses,
        stepUsage,
        promptChars: {
          sharedPrefix: req.sharedPrefix?.length ?? 0,
          system: req.systemPrompt.length,
          user: req.userPrompt.length,
        },
      };
      const usage: StageUsage = {
        ...baseUsage,
        estimatedUsd: estimateStageCostUsd(parsed.raw, baseUsage),
      };

      return {
        output: validated,
        model: parsed.raw,
        provider: parsed.provider,
        usage,
        durationMs: Date.now() - start,
        rawText: repair?.text ?? result.text,
      };
    } finally {
      await mcpHandle.close();
      for (const h of extraMcpHandles) {
        await h.close();
      }
    }
  }
}
