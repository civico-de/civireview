import { z } from 'zod';
import type { WatcherOptions, WatcherPassResult } from './watcher.ts';
import { rememberCiMention, restoreCiQueue } from './ci-queue.ts';
import {
  makeCommentKey,
  type AuthorAuthPolicy,
  type SeenState,
  type WatcherMention,
  type WatcherOctokit,
} from './watcher-auth.ts';
import {
  pollSearchMentions,
  pollNotificationMentions,
  fetchPagedIssueComments,
  fetchPagedReviewComments,
  type NotificationPollSummary,
  type PrCommentsCacheEntry,
} from './watcher-sources.ts';
import type { HeadCi } from './ci-status.ts';

export const workItemSchema = z.object({
  repoFullName: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  prNumber: z.number().int().positive(),
  commentId: z.number().int().positive(),
  commentKind: z.enum(['issue_comment', 'review_comment']),
  threadId: z.string().regex(/^\d+$/).optional(),
  kind: z.enum(['review', 'triage']),
  headSha: z.string().min(1).optional(),
  failureId: z.string().min(1).optional(),
});
export type WatchWorkItem = z.infer<typeof workItemSchema>;
export const parseWorkItem = (json: string): WatchWorkItem =>
  workItemSchema.parse(JSON.parse(json));

export function readyWorkItem(mention: WatcherMention, ci?: HeadCi): WatchWorkItem {
  const { repoFullName, prNumber, commentId, commentKind, threadId } = mention;
  return {
    repoFullName,
    prNumber,
    commentId,
    commentKind,
    threadId,
    kind: ci?.state === 'failure' ? 'triage' : 'review',
    headSha: ci?.headSha,
    failureId: ci?.failureId,
  };
}

export function workerOutcome(
  workItem: WatchWorkItem,
  state: SeenState,
  start: number,
  seen: Set<string>,
  failure?: { reason: string; givenUp: boolean },
) {
  const key = makeCommentKey(workItem.repoFullName, workItem.commentId);
  const runs = state.recentRuns?.slice(start) ?? [];
  const prefix = workItem.repoFullName.toLowerCase() + '#' + workItem.prNumber + '@';
  return {
    workItem,
    runs,
    estimatedUsd: runs.reduce((sum, run) => sum + (run.estimatedUsd ?? 0), 0),
    drained: seen.has(key) || !state.ciQueue?.[key],
    failedAttempts: state.failedAttempts?.[key] ?? 0,
    ...(failure && { failure }),
    ciActions: Object.fromEntries(
      Object.entries(state.ciActions ?? {}).filter(([k]) => k.startsWith(prefix)),
    ),
  };
}
export type WorkOutcome = ReturnType<typeof workerOutcome>;

export async function discoverWork({
  options,
  state,
  policy,
  seenKeys,
  octokit,
  trigger,
  nowMs,
  maxCommentAgeMinutes,
  orgMembershipCache,
  prCommentsCache,
}: {
  options: WatcherOptions;
  state: SeenState;
  policy: AuthorAuthPolicy;
  seenKeys: Set<string>;
  octokit: WatcherOctokit;
  trigger: string;
  nowMs: number;
  maxCommentAgeMinutes?: number;
  orgMembershipCache: Map<string, boolean>;
  prCommentsCache: Map<string, PrCommentsCacheEntry>;
}) {
  const { allowedAuthors, allowedOrgs, allowedAssociations } = policy;
  let pendingLastModified: string | undefined;
  let notifications: NotificationPollSummary | undefined;
  let mentions: WatcherMention[] = [];
  const item = options.workItem;
  if (item) {
    if (!options.repos.some((repo) => repo.toLowerCase() === item.repoFullName.toLowerCase()))
      throw new Error('Worker repository is outside the configured watch scope');
    const key = makeCommentKey(item.repoFullName, item.commentId);
    if (!seenKeys.has(key)) {
      const [owner, repo] = item.repoFullName.split('/') as [string, string];
      const prNumber = item.prNumber;
      const [issueComments, reviewComments] = await Promise.all([
        fetchPagedIssueComments(octokit, owner, repo, prNumber),
        fetchPagedReviewComments(octokit, owner, repo, prNumber),
      ]);
      prCommentsCache.set(item.repoFullName.toLowerCase() + '#' + prNumber, {
        issueComments,
        reviewComments,
      });
    }
    const scopedState: SeenState = { seenCommentKeys: [] };
    rememberCiMention(scopedState, item);
    mentions = await restoreCiQueue({
      state: scopedState,
      mentions: [],
      octokit,
      repos: options.repos,
      trigger,
      policy,
      seenKeys,
      includeClosedPrs: options.includeClosedPrs,
      orgMembershipCache,
      prCommentsCache,
      requirePrLink: true,
      logger: options.logger,
    });
    if (scopedState.ciQueue?.[key]) {
      state.ciQueue ??= {};
      state.ciQueue[key] = scopedState.ciQueue[key];
    } else if (state.ciQueue) delete state.ciQueue[key];
    return {
      mentions,
      notifications,
      pendingLastModified,
      hadQueuedCi: Boolean(scopedState.ciQueue?.[key]),
    };
  }
  if (options.mode === 'search') {
    mentions = await pollSearchMentions({
      octokit,
      repos: options.repos,
      trigger,
      allowedAuthors,
      allowedOrgs,
      allowedAssociations,
      allowAnyAuthor: options.allowAnyAuthor,
      includeClosedPrs: options.includeClosedPrs,
      maxCommentAgeMinutes,
      nowMs,
      seenKeys,
      orgMembershipCache,
      prCommentsCache,
      logger: options.logger,
    });
  } else {
    const res = await pollNotificationMentions({
      octokit,
      repos: options.repos,
      trigger,
      allowedAuthors,
      allowedOrgs,
      allowedAssociations,
      allowAnyAuthor: options.allowAnyAuthor,
      maxCommentAgeMinutes,
      nowMs,
      seenKeys,
      lastModified: state.lastModified,
      orgMembershipCache,
      prCommentsCache,
    });
    mentions = res.mentions;
    pendingLastModified = res.lastModified;
    notifications = res.summary;
  }

  const hadQueuedCi = Object.keys(state.ciQueue ?? {}).length > 0;
  mentions = await restoreCiQueue({
    state,
    mentions,
    octokit,
    repos: options.repos,
    trigger,
    policy,
    seenKeys,
    includeClosedPrs: options.includeClosedPrs,
    orgMembershipCache,
    prCommentsCache,
    logger: options.logger,
  });

  return { mentions, pendingLastModified, notifications, hadQueuedCi };
}

export function summarizeWatchPass(passResult: WatcherPassResult) {
  return {
    ...passResult.outcome,
    work: passResult.work,
    processedCount: passResult.processed.length,
    failedCount: passResult.failed.length,
    pendingCount: passResult.pending.length,
    reviewReadyCount: passResult.reviewReadyCount,
    hadQueuedCi: passResult.hadQueuedCi,
    throttledCount: passResult.throttled.length,
    skippedDuplicateCount: passResult.skippedDuplicate.length,
    waitingForCiCount: passResult.waitingForCi.length,
    ...(passResult.notifications ? { notifications: passResult.notifications } : {}),
    pending: passResult.pending.map((m) => ({
      repo: m.repoFullName,
      prNumber: m.prNumber,
      commentId: m.commentId,
      commentKind: m.commentKind,
      author: m.author,
      authorAssociation: m.authorAssociation,
    })),
  };
}
