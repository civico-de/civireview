import {
  makeCommentKey,
  type AuthorAuthPolicy,
  type SeenState,
  type WatcherMention,
  type WatcherOctokit,
} from './watcher-auth.ts';
import {
  matchWatcherComment,
  splitOwnerRepo,
  type PrCommentsCacheEntry,
} from './watcher-sources.ts';

export function completeCiRequest(state: SeenState, key: string, seenKeys: Set<string>) {
  seenKeys.add(key);
  state.seenCommentKeys.push(key);
  if (state.ciQueue) delete state.ciQueue[key];
  if (state.failedAttempts) delete state.failedAttempts[key];
}

/**
 * Lets an operator process a mention again: a waiting mention gets its recorded CI triage
 * once more, a given-up one returns to the queue.
 */
export async function requestRetry(
  state: SeenState,
  target: string,
  octokit: WatcherOctokit,
): Promise<{ key: string; kind: 'triage' | 'mention' }> {
  const match = /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(target);
  if (!match) throw new Error('--retry expects owner/repo#commentId');
  const [, owner, repo, id] = match as unknown as [string, string, string, string];
  const repoFullName = `${owner}/${repo}`;
  const commentId = Number(id);
  const key = makeCommentKey(repoFullName, commentId);
  if (state.failedAttempts) delete state.failedAttempts[key];

  const queued = state.ciQueue?.[key];
  if (queued) {
    const prefix = `${queued.repoFullName.toLowerCase()}#${queued.prNumber}@`;
    const heads = Object.entries(state.ciActions ?? {}).filter(([head]) => head.startsWith(prefix));
    // A queued mention without a triage record is a review with attempts reset.
    if (!heads.length) return { key, kind: 'mention' };
    for (const [, action] of heads) action.retryTriage = true;
    return { key, kind: 'triage' };
  }
  if (!state.seenCommentKeys.includes(key)) {
    throw new Error(`${target} is neither waiting for CI nor processed`);
  }

  const comment = await readPrComment(octokit, owner, repo, commentId);
  state.seenCommentKeys = state.seenCommentKeys.filter((seen) => seen !== key);
  state.ciQueue = {
    ...state.ciQueue,
    [key]: { repoFullName, prNumber: comment.prNumber, commentId, commentKind: comment.kind },
  };
  state.retryKeys = [...new Set([...(state.retryKeys ?? []), key])];
  return { key, kind: 'mention' };
}

async function readPrComment(
  octokit: WatcherOctokit,
  owner: string,
  repo: string,
  commentId: number,
): Promise<{ prNumber: number; kind: WatcherMention['commentKind'] }> {
  const readers = [
    ['issue_comment', octokit.rest.issues.getComment],
    ['review_comment', octokit.rest.pulls.getReviewComment],
  ] as const;
  for (const [kind, read] of readers) {
    if (!read) continue;
    try {
      const { data } = await read({ owner, repo, comment_id: commentId });
      const pr = data.html_url?.match(/\/pull\/(\d+)(?:[#/?]|$)/i)?.[1];
      if (!pr) throw new Error(`Comment ${commentId} is not on a pull request`);
      return { prNumber: Number(pr), kind };
    } catch (error) {
      if ((error as { status?: number }).status !== 404) throw error;
    }
  }
  throw new Error(`Comment ${commentId} not found in ${owner}/${repo}`);
}

export function rememberCiMention(
  state: SeenState,
  mention: Pick<
    WatcherMention,
    'repoFullName' | 'prNumber' | 'commentId' | 'commentKind' | 'threadId'
  >,
): void {
  const { repoFullName, prNumber, commentId, commentKind, threadId } = mention;
  state.ciQueue ??= {};
  state.ciQueue[makeCommentKey(repoFullName, commentId)] = {
    repoFullName,
    prNumber,
    commentId,
    commentKind,
    ...(threadId && { threadId }),
  };
}

interface RestoreOptions {
  state: SeenState;
  mentions: WatcherMention[];
  octokit: WatcherOctokit;
  repos: string[];
  trigger: string;
  policy: AuthorAuthPolicy;
  seenKeys: Set<string>;
  includeClosedPrs?: boolean;
  orgMembershipCache?: Map<string, boolean>;
  prCommentsCache?: Map<string, PrCommentsCacheEntry>;
  requirePrLink?: boolean;
  logger?: { warn(msg: string): void };
}

export async function restoreCiQueue(options: RestoreOptions): Promise<WatcherMention[]> {
  const {
    state,
    mentions,
    repos,
    octokit,
    trigger,
    policy,
    seenKeys,
    prCommentsCache,
    orgMembershipCache,
  } = options;
  if (!state.ciQueue) return mentions;
  const found = new Map(mentions.map((m) => [makeCommentKey(m.repoFullName, m.commentId), m]));
  const allowed = new Set(repos.map((r) => r.toLowerCase()));
  for (const [key, queued] of Object.entries(state.ciQueue)) {
    const { repoFullName, prNumber, commentId, commentKind } = queued;
    const split = splitOwnerRepo(repoFullName);
    if (!split || seenKeys.has(key) || (allowed.size && !allowed.has(repoFullName.toLowerCase()))) {
      delete state.ciQueue[key];
      found.delete(key);
      continue;
    }
    const { owner, repo } = split;
    try {
      if (options.includeClosedPrs === false) {
        const pr = await octokit.rest.pulls.get?.({ owner, repo, pull_number: prNumber });
        if (!pr?.data.state) throw new Error('Cannot read pull request state');
        if (pr.data.state !== 'open') {
          delete state.ciQueue[key];
          found.delete(key);
          continue;
        }
      }
      if (found.has(key)) continue;
      const cacheKey = repoFullName.toLowerCase() + '#' + prNumber;
      const list = commentKind === 'issue_comment' ? 'issueComments' : 'reviewComments';
      let comment = prCommentsCache?.get(cacheKey)?.[list].find((item) => item.id === commentId);
      if (!comment) {
        const get =
          commentKind === 'issue_comment'
            ? octokit.rest.issues.getComment
            : octokit.rest.pulls.getReviewComment;
        if (!get) throw new Error('Cannot read queued comment');
        comment = (await get({ owner, repo, comment_id: commentId })).data;
        if (
          options.requirePrLink &&
          comment.html_url?.split('#')[0]?.toLowerCase() !==
            `https://github.com/${repoFullName}/pull/${prNumber}`.toLowerCase()
        ) {
          delete state.ciQueue[key];
          continue;
        }
      }
      const match = await matchWatcherComment(
        {
          octokit,
          repoFullName,
          owner,
          repo,
          prNumber,
          trigger,
          policy,
          seenKeys,
          threadId: queued.threadId,
          orgMembershipCache,
        },
        { ...comment, kind: commentKind },
      );
      if (match) found.set(key, match);
      else delete state.ciQueue[key];
    } catch (error) {
      found.delete(key);
      if ((error as { status?: number })?.status === 404) delete state.ciQueue[key];
      else
        options.logger?.warn(
          `Could not recheck queued comment ${key}: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
  }
  return [...found.values()];
}
