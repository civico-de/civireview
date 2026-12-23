import { z } from 'zod';
import { ModelSpecSchema, type ModelProvider } from '../config/schema.ts';
import { AiSdkRunner } from './ai-sdk.ts';
import { ClaudeCliRunner } from './claude-cli.ts';
import { CodexCliRunner } from './codex-cli.ts';
import { OpenCodeCliRunner } from './opencode-cli.ts';
import {
  API_KEY_ENVS,
  configuredApiKey,
  isApiProvider,
  parseModelSpec,
  StageProviderError,
  StageRefusedError,
  type StageRequest,
  type StageResult,
  type StageRunner,
} from './types.ts';

export type RunnerRegistry = Map<ModelProvider, StageRunner>;

const fallbackPlanSchema = z.partialRecord(
  z.enum(Object.keys(API_KEY_ENVS) as Array<keyof typeof API_KEY_ENVS>),
  z.array(
    z
      .object({
        model: ModelSpecSchema.optional(),
        apiKeyEnv: z
          .string()
          .regex(/^[A-Z][A-Z0-9_]*$/)
          .optional(),
      })
      .strict()
      .refine((attempt) => attempt.model || attempt.apiKeyEnv),
  ),
);

function modelFallbacks(model: string) {
  const { provider } = parseModelSpec(model);
  const raw = process.env.CIVIREVIEW_MODEL_FALLBACKS?.trim();
  if (!raw || !isApiProvider(provider)) return [];

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('CIVIREVIEW_MODEL_FALLBACKS must be a JSON object');
  }
  const plan = fallbackPlanSchema.safeParse(value);
  if (!plan.success) throw new Error('Invalid CIVIREVIEW_MODEL_FALLBACKS configuration');

  return (plan.data[provider] ?? []).map((attempt) => {
    const target = parseModelSpec(attempt.model ?? model);
    if (!isApiProvider(target.provider)) {
      throw new Error('CIVIREVIEW_MODEL_FALLBACKS requires API models');
    }
    if (
      attempt.apiKeyEnv &&
      !API_KEY_ENVS[target.provider].some(
        (name) => attempt.apiKeyEnv === name || attempt.apiKeyEnv?.startsWith(`${name}_`),
      )
    ) {
      throw new Error(`Fallback key variable must use the ${target.provider} API key prefix`);
    }
    return { model: target.raw, apiKeyEnv: attempt.apiKeyEnv };
  });
}

export function hasConfiguredStageKey(model: string): boolean {
  const { provider } = parseModelSpec(model);
  if (!isApiProvider(provider)) return true;
  const fallbacks = modelFallbacks(model);
  return (
    Boolean(configuredApiKey(provider)) ||
    fallbacks.some((attempt) => {
      const target = parseModelSpec(attempt.model).provider;
      return isApiProvider(target) && Boolean(configuredApiKey(target, attempt.apiKeyEnv));
    })
  );
}

/**
 * Builds the provider -> StageRunner dispatch map. Pass `overrides` to inject
 * mock runners for deterministic tests.
 */
export function createRunnerRegistry(
  overrides: Partial<Record<ModelProvider, StageRunner>> = {},
): RunnerRegistry {
  const registry: RunnerRegistry = new Map();

  const defaults: StageRunner[] = [
    new AiSdkRunner(),
    new ClaudeCliRunner(),
    new CodexCliRunner(),
    new OpenCodeCliRunner(),
  ];

  for (const runner of defaults) {
    for (const provider of runner.providers) {
      registry.set(provider, runner);
    }
  }

  for (const [provider, runner] of Object.entries(overrides) as Array<
    [ModelProvider, StageRunner | undefined]
  >) {
    if (runner) {
      registry.set(provider, runner);
    }
  }

  return registry;
}

const failedStages = new WeakMap<Error, string>();

/** The stage whose model call threw `error`; provider errors and timeouts do not name it. */
export function failedStage(error: unknown): string | undefined {
  return error instanceof Error ? failedStages.get(error) : undefined;
}

/**
 * Dispatches a stage execution to the runner registered for `req.model`'s provider.
 */
export async function runStage<T>(
  req: StageRequest<T>,
  registry: RunnerRegistry = createRunnerRegistry(),
): Promise<StageResult<T>> {
  try {
    return await runWithFallbacks(req, registry);
  } catch (error) {
    if (error instanceof Error) failedStages.set(error, req.stage);
    throw error;
  }
}

async function runWithFallbacks<T>(
  req: StageRequest<T>,
  registry: RunnerRegistry,
): Promise<StageResult<T>> {
  const fallbacks = modelFallbacks(req.model);
  const started = Date.now();
  let previousFailure: StageProviderError | undefined;
  let refusal: StageRefusedError | undefined;
  for (const attempt of [{ model: req.model, apiKeyEnv: req.apiKeyEnv }, ...fallbacks]) {
    const { provider } = parseModelSpec(attempt.model);
    const runner = registry.get(provider);
    if (!runner) throw new Error(`No StageRunner registered for provider "${provider}"`);
    let timeoutMs = req.timeoutMs;
    if (previousFailure) {
      if (timeoutMs !== undefined) {
        timeoutMs -= Date.now() - started;
        if (timeoutMs <= 0) throw refusal ?? previousFailure;
      }
      const key = attempt.apiKeyEnv ? ` (${attempt.apiKeyEnv})` : '';
      console.warn(
        `[civireview:warn] ${req.stage}: ${previousFailure.message}; trying ${attempt.model}${key}`,
      );
    }
    try {
      return await runner.run({ ...req, ...attempt, timeoutMs });
    } catch (error) {
      if (!(error instanceof StageProviderError) || !error.canRetry) throw error;
      previousFailure = error;
      if (error instanceof StageRefusedError) refusal = error;
      // A fallback that may work later is worth another attempt at the whole stage.
      else if (error.transient) refusal = undefined;
    }
  }
  throw refusal ?? previousFailure;
}
