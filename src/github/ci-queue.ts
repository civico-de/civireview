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

/** Lets a mention waiting for CI run triage again on a failure already recorded for its PR. */
export function requestTriageRetry(state: SeenState, target: string): string {
  const match = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(target);
  if (!match) throw new Error('--retry-triage expects owner/repo#commentId');
  const key = makeCommentKey(match[1]!, Number(match[2]));
  const queued = state.ciQueue?.[key];
  if (!queued) throw new Error(`${target} is not a mention waiting for CI`);
  const prefix = `${queued.repoFullName.toLowerCase()}#${queued.prNumber}@`;
  const heads = Object.entries(state.ciActions ?? {}).filter(([head]) => head.startsWith(prefix));
  if (!heads.length) throw new Error(`No CI triage is recorded for ${target}`);
  for (const [, action] of heads) action.retryTriage = true;
  if (state.failedAttempts) delete state.failedAttempts[key];
  return key;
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
