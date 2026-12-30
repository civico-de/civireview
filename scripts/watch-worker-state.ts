import { readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import {
  loadSeenState,
  makeCommentKey,
  saveSeenState,
  type SeenState,
} from '../src/github/watcher-auth.ts';
import { plainReason } from './watch-alerts.ts';

const target = z.object({
  repoFullName: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  prNumber: z.number().int().positive(),
  commentId: z.number().int().positive(),
  headSha: z.string().min(1).optional(),
});
type Target = z.infer<typeof target>;

/** Only the addressed comment and its PR's CI attempts cross the worker boundary. */
export function projectWorkerState(state: SeenState, item: Target): SeenState {
  const key = makeCommentKey(item.repoFullName, item.commentId);
  const pr = item.repoFullName.toLowerCase() + '#' + item.prNumber + '@';
  const headKey = item.headSha && pr + item.headSha;
  const actions = Object.entries(state.ciActions ?? {}).filter(([actionKey]) =>
    headKey ? actionKey === headKey : actionKey.startsWith(pr),
  );
  const queued = state.ciQueue?.[key];
  return {
    seenCommentKeys: state.seenCommentKeys.includes(key) ? [key] : [],
    ciQueue:
      queued &&
      queued.repoFullName.toLowerCase() === item.repoFullName.toLowerCase() &&
      queued.prNumber === item.prNumber &&
      queued.commentId === item.commentId
        ? { [key]: queued }
        : {},
    ciActions: Object.fromEntries(actions),
    failedAttempts: state.failedAttempts?.[key] ? { [key]: state.failedAttempts[key] } : {},
    ...(state.retryKeys?.includes(key) && { retryKeys: [key] }),
  };
}

export function prepareWorkerState(
  state: SeenState,
  item: Target,
  bootstrap?: SeenState,
): SeenState {
  if (!bootstrap) return state;
  const seed = projectWorkerState(bootstrap, item);
  const key = makeCommentKey(item.repoFullName, item.commentId);
  // An operator retry overrides the worker's own record of a given-up mention.
  const retried = seed.retryKeys?.includes(key);
  const own = retried
    ? {
        ...state,
        seenCommentKeys: state.seenCommentKeys.filter((seen) => seen !== key),
        failedAttempts: Object.fromEntries(
          Object.entries(state.failedAttempts ?? {}).filter(([k]) => k !== key),
        ),
      }
    : state;
  const ciActions = { ...own.ciActions };
  for (const [head, acknowledged] of Object.entries(seed.ciActions ?? {})) {
    const local = ciActions[head];
    // Preserve a submitted retry even when its worker finished without a receipt.
    ciActions[head] =
      local?.retryUnconfirmed || (local?.retried && !acknowledged.retried) ? local : acknowledged;
  }
  const failedAttempts: Record<string, number> = { ...own.failedAttempts };
  for (const [k, count] of Object.entries(seed.failedAttempts ?? {})) {
    failedAttempts[k] = Math.max(failedAttempts[k] ?? 0, count);
  }
  return {
    ...own,
    seenCommentKeys: [...new Set([...seed.seenCommentKeys, ...own.seenCommentKeys])],
    ciQueue: { ...seed.ciQueue, ...own.ciQueue },
    ciActions,
    failedAttempts,
    retryKeys: retried ? [key] : undefined,
  };
}

const resultSchema = z.object({
  estimatedUsd: z.number().finite().nonnegative(),
  drained: z.boolean(),
  failure: z.object({ reason: z.string(), givenUp: z.boolean() }).optional(),
  runs: z.array(
    z
      .object({
        at: z.iso.datetime(),
        repo: z.string(),
        prNumber: z.number(),
        commentId: z.number(),
        kind: z.enum(['triage', 'review', 'reply']),
        estimatedUsd: z.number().finite().nonnegative().optional(),
      })
      .passthrough(),
  ),
});

export function makeWorkerReceipt(state: SeenState, item: Target, rawResult: unknown) {
  const { estimatedUsd, runs, drained, failure } = resultSchema.parse(rawResult);
  if (
    runs.some(
      (run) =>
        run.repo.toLowerCase() !== item.repoFullName.toLowerCase() ||
        run.prNumber !== item.prNumber ||
        run.commentId !== item.commentId,
    )
  ) {
    throw new Error('Worker result contains a run for a different request');
  }
  return {
    usd: estimatedUsd,
    drained,
    runs,
    state: projectWorkerState(state, item),
    ...(failure && { failure }),
  };
}

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error('Missing ' + name);
  return value;
}

if (import.meta.main) {
  const input = JSON.parse(required('ITEM'));
  const item = target.parse(input);
  const path = required('STATE_PATH');
  const state = loadSeenState(path);
  switch (process.argv[2]) {
    case 'prepare':
      saveSeenState(path, prepareWorkerState(state, item, input.bootstrap));
      break;
    case 'receipt': {
      const result = JSON.parse(readFileSync(required('RESULT_PATH'), 'utf8'));
      const receipt = makeWorkerReceipt(state, item, result);
      writeFileSync(required('RECEIPT_PATH'), JSON.stringify(receipt));
      if (receipt.failure) {
        const { reason, givenUp } = receipt.failure;
        const title = givenUp ? 'Review given up' : 'Review attempt failed';
        console.log(`::error title=${title}::${plainReason(reason).replace(/%/g, '%25')}`);
      }
      break;
    }
    default:
      throw new Error('Expected prepare or receipt');
  }
}
