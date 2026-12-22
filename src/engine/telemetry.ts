import { estimateStageCostUsd, formatUsd, roundUsd } from '../runners/pricing.ts';
import type { StageUsage } from '../runners/types.ts';
import type { EffortLevel, ModelSpec } from '../config/schema.ts';
import type { TokenUsageTotals } from './schemas.ts';

/** ` (read_file:5, live_probe_ab:2)`, or nothing without named calls. */
function formatToolCounts(toolUses: StageUsage['toolUses']): string {
  if (!toolUses?.length) return '';
  const counts = new Map<string, number>();
  for (const u of toolUses) counts.set(u.tool, (counts.get(u.tool) ?? 0) + 1);
  return ` (${[...counts].map(([tool, n]) => `${tool}:${n}`).join(', ')})`;
}

/** One log line per stage: model, steps, named tool calls, duration, tokens and cost. */
export function formatStageTelemetry(params: {
  stage: string;
  model: ModelSpec;
  effort?: string;
  maxSteps?: number;
  durationMs: number;
  usage?: StageUsage;
  stageCost?: number;
}): string {
  const { stage, model, effort, maxSteps, durationMs, usage, stageCost } = params;
  const durStr = `${(durationMs / 1000).toFixed(1)}s`;
  const effortStr = effort ? ` effort=${effort}` : '';
  if (!usage) {
    return `[stage] ${stage} model=${model}${effortStr} dur=${durStr} usage=n/a`;
  }
  const stepsStr =
    usage.steps !== undefined
      ? ` steps=${usage.steps}${maxSteps !== undefined ? `/${maxSteps}` : ''}${usage.toolCalls !== undefined ? ` tools=${usage.toolCalls}${formatToolCounts(usage.toolUses)}` : ''}`
      : '';
  const cacheWrite = usage.cacheWriteInputTokens ?? 0;
  const cacheRead = usage.cachedInputTokens ?? 0;
  const totalIn = usage.inputTokens + cacheWrite + cacheRead;
  const hitPct = totalIn > 0 ? Math.round((cacheRead / totalIn) * 100) : 0;
  const costStr = stageCost !== undefined ? ` cost=${formatUsd(stageCost)}` : '';
  const first = usage.stepUsage?.[0];
  const firstStr = first
    ? ` first_step=read ${first.cacheRead.toLocaleString('en-US')}/write ${first.cacheWrite.toLocaleString('en-US')}`
    : '';
  return (
    `[stage] ${stage} model=${model}${effortStr}${stepsStr} dur=${durStr}` +
    ` in=${usage.inputTokens.toLocaleString('en-US')}` +
    ` cache_write=${cacheWrite.toLocaleString('en-US')}` +
    ` cache_read=${cacheRead.toLocaleString('en-US')} (${hitPct}% hit)${firstStr}` +
    ` out=${usage.outputTokens.toLocaleString('en-US')}${costStr}`
  );
}

export function formatTotalTelemetry(totals: TokenUsageTotals, totalDurationMs: number): string {
  const cacheWrite = totals.cacheWriteInputTokens ?? 0;
  const cacheRead = totals.cachedInputTokens ?? 0;
  const totalIn = totals.inputTokens + cacheWrite + cacheRead;
  const hitPct = totalIn > 0 ? Math.round((cacheRead / totalIn) * 100) : 0;
  const stages = totals.byStage?.length ?? 0;
  const costStr =
    totals.estimatedUsd !== undefined ? ` cost=${formatUsd(totals.estimatedUsd)}` : '';
  return (
    `[telemetry] total stages=${stages} dur=${(totalDurationMs / 1000).toFixed(1)}s` +
    ` in=${totals.inputTokens.toLocaleString('en-US')}` +
    ` cache_write=${cacheWrite.toLocaleString('en-US')}` +
    ` cache_read=${cacheRead.toLocaleString('en-US')} (${hitPct}% hit)` +
    ` out=${totals.outputTokens.toLocaleString('en-US')}${costStr}`
  );
}

export function accumulateUsage(
  totals: TokenUsageTotals,
  stage: string,
  model: ModelSpec,
  usage: StageUsage | undefined,
  effort: EffortLevel,
): { recorded: boolean; stageCost?: number } {
  if (!usage) return { recorded: false };
  totals.inputTokens += usage.inputTokens;
  totals.outputTokens += usage.outputTokens;
  totals.totalTokens += usage.totalTokens;
  if (usage.cachedInputTokens !== undefined) {
    totals.cachedInputTokens = (totals.cachedInputTokens ?? 0) + usage.cachedInputTokens;
  }
  if (usage.cacheWriteInputTokens !== undefined) {
    totals.cacheWriteInputTokens =
      (totals.cacheWriteInputTokens ?? 0) + usage.cacheWriteInputTokens;
  }
  const stageCost = estimateStageCostUsd(model, usage);
  if (stageCost !== undefined) {
    totals.estimatedUsd = roundUsd((totals.estimatedUsd ?? 0) + stageCost);
  }
  if (!totals.byStage) {
    totals.byStage = [];
  }
  totals.byStage.push({
    stage,
    model,
    effort,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.cachedInputTokens !== undefined
      ? { cachedInputTokens: usage.cachedInputTokens }
      : {}),
    ...(usage.cacheWriteInputTokens !== undefined
      ? { cacheWriteInputTokens: usage.cacheWriteInputTokens }
      : {}),
    totalTokens: usage.totalTokens,
    ...(stageCost !== undefined ? { estimatedUsd: stageCost } : {}),
    ...(usage.steps !== undefined ? { steps: usage.steps } : {}),
    ...(usage.toolCalls !== undefined ? { toolCalls: usage.toolCalls } : {}),
    ...(usage.toolUses?.length ? { toolUses: usage.toolUses } : {}),
    ...(usage.stepUsage?.length ? { stepUsage: usage.stepUsage } : {}),
    ...(usage.promptChars ? { promptChars: usage.promptChars } : {}),
  });
  return { recorded: true, stageCost };
}
