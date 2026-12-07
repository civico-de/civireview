import type { ResolvedCiviReviewConfig } from '../config/schema.ts';
import { formatUsd } from '../runners/pricing.ts';

/** A review stopped by `review.maxBudgetUsd`; running it again would spend the same amount. */
export class BudgetExceededError extends Error {
  constructor(
    readonly estimatedUsd: number,
    maxBudgetUsd: number,
    nextStage: string,
  ) {
    super(
      `Review stopped before ${nextStage}: estimated cost ${formatUsd(estimatedUsd)} reached review.maxBudgetUsd ${formatUsd(maxBudgetUsd)}`,
    );
    this.name = 'BudgetExceededError';
  }
}

/** Returns true when estimated cost so far has reached `maxBudgetUsd`. */
export function isOverBudget(
  estimatedUsd: number | undefined,
  maxBudgetUsd: number | undefined,
): boolean {
  return maxBudgetUsd !== undefined && (estimatedUsd ?? 0) >= maxBudgetUsd;
}

/** Formats a `notVerified` note explaining why a stage was skipped at the soft budget cap. */
export function formatBudgetSkipNote(
  what: string,
  estimatedUsd: number | undefined,
  maxBudgetUsd: number,
): string {
  return `${what} skipped: estimated cost ${formatUsd(estimatedUsd ?? 0)} reached review.maxBudgetUsd ${formatUsd(maxBudgetUsd)}.`;
}

/** Throws before `nextStage` when the estimated cost so far has reached `maxBudgetUsd`. */
export function assertWithinBudget(
  estimatedUsd: number | undefined,
  maxBudgetUsd: number | undefined,
  nextStage: string,
): void {
  if (isOverBudget(estimatedUsd, maxBudgetUsd)) {
    throw new BudgetExceededError(estimatedUsd ?? 0, maxBudgetUsd!, nextStage);
  }
}

// These runners report no token usage, so their cost cannot be estimated.
const UNMETERED_PROVIDERS = new Set(['codex-cli', 'opencode-cli']);

/** Rejects `review.maxBudgetUsd` together with a model whose cost the cap could not see. */
export function assertBudgetEnforceable(config: ResolvedCiviReviewConfig): void {
  if (config.review.maxBudgetUsd === undefined) return;
  const { triage, verifier, verifierNoCandidates, specialists } = config.models;
  const all = [triage, verifier, verifierNoCandidates ?? verifier, ...Object.values(specialists)];
  const unmetered = all.filter((spec) => UNMETERED_PROVIDERS.has(spec.split(':')[0] ?? ''));
  if (unmetered.length > 0) {
    throw new Error(
      `review.maxBudgetUsd cannot be enforced for ${[...new Set(unmetered)].join(', ')}: the runner reports no token usage. Remove the cap or use a metered provider.`,
    );
  }
}
