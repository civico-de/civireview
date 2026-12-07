import type { AuthorAssociation } from '../config/schema.ts';
import { parseMentionCommand } from './commands.ts';
import {
  isAuthorAuthorized,
  makeCommentKey,
  type AuthorAuthPolicy,
  type RepoCommentsParams,
  type WatcherCommentItem,
  type WatcherMention,
  type WatcherOctokit,
} from './watcher-auth.ts';

export function splitOwnerRepo(fullName: string): { owner: string; repo: string } | null {
  const parts = fullName.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return { owner: parts[0], repo: parts[1] };
}

const MAX_COMMENT_PAGES = 5;

function isServerError(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  return typeof status === 'number' && status >= 500 && status < 600;
}

async function withServerErrorRetry<T>(
  fn: () => Promise<T>,
  maxRetries = 2,
  delayMs = 200,
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (!isServerError(err) || attempt >= maxRetries) throw err;
      attempt++;
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
    }
  }
}

export async function fetchPagedIssueComments(
  octokit: WatcherOctokit,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<WatcherCommentItem[]> {
  const all: WatcherCommentItem[] = [];
  for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
    const res = await withServerErrorRetry(() =>
      octokit.rest.issues.listComments({
        owner,
        repo,
        issue_number: prNumber,
        per_page: 100,
        ...(page > 1 ? { page } : {}),
      }),
    );
    all.push(...res.data);
    if (res.data.length < 100) break;
  }
  return all;
}

export async function fetchPagedReviewComments(
  octokit: WatcherOctokit,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<WatcherCommentItem[]> {
  const all: WatcherCommentItem[] = [];
  for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
    const res = await withServerErrorRetry(() =>
      octokit.rest.pulls.listReviewComments({
        owner,
        repo,
        pull_number: prNumber,
        per_page: 100,
        ...(page > 1 ? { page } : {}),
      }),
    );
    all.push(...res.data);
    if (res.data.length < 100) break;
  }
  return all;
}

export interface PrCommentsCacheEntry {
  issueComments: WatcherCommentItem[];
  reviewComments: WatcherCommentItem[];
}

interface MatchCommentsOptions {
  octokit: WatcherOctokit;
  repoFullName: string;
  owner: string;
  repo: string;
  prNumber: number;
  trigger: string;
  policy: AuthorAuthPolicy;
  maxCommentAgeMinutes?: number;
  nowMs?: number;
  seenKeys: Set<string>;
  orgMembershipCache?: Map<string, boolean>;
  prCommentsCache?: Map<string, PrCommentsCacheEntry>;
  threadId?: string;
}

export async function collectMatchingCommentsForPr(
  params: MatchCommentsOptions,
): Promise<WatcherMention[]> {
  const { octokit, repoFullName, owner, repo, prNumber, prCommentsCache } = params;
  const prCacheKey = `${repoFullName.toLowerCase()}#${prNumber}`;
  let cached = prCommentsCache?.get(prCacheKey);
  if (!cached) {
    const [issueComments, reviewComments] = await Promise.all([
      fetchPagedIssueComments(octokit, owner, repo, prNumber),
      fetchPagedReviewComments(octokit, owner, repo, prNumber),
    ]);
    cached = { issueComments, reviewComments };
    prCommentsCache?.set(prCacheKey, cached);
  }

  const combined = [
    ...cached.issueComments.map((c) => ({
      ...c,
      kind: 'issue_comment' as const,
    })),
    ...cached.reviewComments.map((c) => ({
      ...c,
      kind: 'review_comment' as const,
    })),
  ];

  const mentions: WatcherMention[] = [];
  for (const comment of combined) {
    const mention = await matchWatcherComment(params, comment);
    if (mention) mentions.push(mention);
  }
  return mentions;
}

export async function matchWatcherComment(
  options: MatchCommentsOptions,
  c: WatcherCommentItem & { kind: WatcherMention['commentKind'] },
): Promise<WatcherMention | undefined> {
  const {
    octokit,
    owner,
    repo,
    repoFullName,
    prNumber,
    trigger,
    policy,
    seenKeys,
    orgMembershipCache,
    maxCommentAgeMinutes,
    nowMs = Date.now(),
    threadId,
  } = options;
  const ageCutoffMs =
    maxCommentAgeMinutes !== undefined ? nowMs - maxCommentAgeMinutes * 60_000 : undefined;
  const key = makeCommentKey(repoFullName, c.id);
  if (seenKeys.has(key)) return;

  const body = c.body ?? '';
  // Never trigger on civireview's own comments/reviews
  if (body.includes('<!-- civireview:')) return;

  if (ageCutoffMs !== undefined && c.created_at) {
    const createdMs = Date.parse(c.created_at);
    if (Number.isFinite(createdMs) && createdMs < ageCutoffMs) {
      return;
    }
  }

  let parsed;
  try {
    parsed = parseMentionCommand(body, trigger);
  } catch {
    // Invalid command flags in comment; skip cleanly
    return;
  }
  if (!parsed.triggered) return;

  const author = c.user?.login ?? '';
  const authorized = await isAuthorAuthorized({
    author,
    authorType: c.user?.type,
    authorAssociation: c.author_association,
    repoOwner: owner,
    policy,
    octokit,
    orgMembershipCache,
  });
  if (!authorized) return;

  return {
    repoFullName,
    owner,
    repo,
    prNumber,
    commentId: c.id,
    commentKind: c.kind,
    author,
    authorAssociation: c.author_association,
    createdAt: c.created_at,
    body,
    flags: parsed.flags,
    question: parsed.question,
    threadId,
  };
}

export interface PollSearchOptions {
  octokit: WatcherOctokit;
  repos: string[];
  trigger: string;
  allowedAuthors?: string[];
  allowedOrgs?: string[];
  allowedAssociations?: AuthorAssociation[];
  allowAnyAuthor?: boolean;
  includeClosedPrs?: boolean;
  maxCommentAgeMinutes?: number;
  nowMs?: number;
  seenKeys: Set<string>;
  orgMembershipCache?: Map<string, boolean>;
  prCommentsCache?: Map<string, PrCommentsCacheEntry>;
  logger?: { warn(message: string): void };
}

/**
 * Pull requests with a comment naming the trigger since `sinceMs`, read from the repository's
 * comment lists. The search index can miss a pull request for hours; these lists do not.
 */
async function prsWithRecentTrigger(
  octokit: WatcherOctokit,
  owner: string,
  repo: string,
  trigger: string,
  sinceMs: number,
): Promise<number[]> {
  const since = new Date(sinceMs).toISOString();
  const needle = trigger.toLowerCase();
  const numbers = new Set<number>();
  const lists = [
    (params: RepoCommentsParams) => octokit.rest.issues.listCommentsForRepo(params),
    (params: RepoCommentsParams) => octokit.rest.pulls.listReviewCommentsForRepo(params),
  ];
  for (const list of lists) {
    for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
      const res = await list({
        owner,
        repo,
        since,
        sort: 'created',
        direction: 'desc',
        per_page: 100,
        ...(page > 1 ? { page } : {}),
      });
      for (const comment of res.data) {
        const pr = /\/pull\/(\d+)/.exec(comment.html_url ?? '')?.[1];
        if (pr && (comment.body ?? '').toLowerCase().includes(needle)) numbers.add(Number(pr));
      }
      if (res.data.length < 100) break;
    }
  }
  return [...numbers];
}

/**
 * Polls GitHub issue/PR search API for PRs containing the trigger mention.
 * By default `includeClosedPrs` is `true` so `@civireview` works on closed/merged PRs too.
 * Zero dedicated bot account required — works with any personal or CI GitHub token.
 */
export async function pollSearchMentions(options: PollSearchOptions): Promise<WatcherMention[]> {
  const {
    octokit,
    repos,
    trigger,
    allowedAuthors = [],
    allowedOrgs = [],
    allowedAssociations = [],
    allowAnyAuthor,
    includeClosedPrs = true,
    maxCommentAgeMinutes,
    nowMs,
    seenKeys,
    orgMembershipCache = new Map<string, boolean>(),
    prCommentsCache,
  } = options;
  const policy: AuthorAuthPolicy = {
    allowedAuthors,
    allowedOrgs,
    allowedAssociations,
    allowAnyAuthor,
  };
  const mentions: WatcherMention[] = [];

  for (const repoFullName of repos) {
    const split = splitOwnerRepo(repoFullName);
    if (!split) continue;

    const query = includeClosedPrs
      ? `"${trigger}" in:comments repo:${repoFullName} is:pr`
      : `"${trigger}" in:comments repo:${repoFullName} is:pr is:open`;
    const { data } = await octokit.rest.search.issuesAndPullRequests({
      q: query,
      sort: 'updated',
      per_page: 30,
    });

    const prNumbers = new Set(data.items.map((item) => item.number));
    if (maxCommentAgeMinutes !== undefined) {
      const sinceMs = (nowMs ?? Date.now()) - maxCommentAgeMinutes * 60_000;
      const recent = await prsWithRecentTrigger(octokit, split.owner, split.repo, trigger, sinceMs);
      for (const prNumber of recent) {
        if (prNumbers.has(prNumber)) continue;
        if (!includeClosedPrs) {
          if (!octokit.rest.pulls.get) {
            throw new Error('The GitHub client cannot read a pull request state for --open-only.');
          }
          const pr = await octokit.rest.pulls.get({
            owner: split.owner,
            repo: split.repo,
            pull_number: prNumber,
          });
          if (pr.data.state !== 'open') continue;
        }
        prNumbers.add(prNumber);
      }
    }

    for (const prNumber of prNumbers) {
      try {
        const found = await collectMatchingCommentsForPr({
          octokit,
          repoFullName,
          owner: split.owner,
          repo: split.repo,
          prNumber,
          trigger,
          policy,
          maxCommentAgeMinutes,
          nowMs,
          seenKeys,
          orgMembershipCache,
          prCommentsCache,
        });
        mentions.push(...found);
      } catch (err) {
        if (!isServerError(err)) throw err;
        options.logger?.warn(
          `Skipping ${repoFullName}#${prNumber} after GitHub server error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  return mentions;
}

export interface PollNotificationsOptions {
  octokit: WatcherOctokit;
  repos?: string[];
  trigger: string;
  allowedAuthors?: string[];
  allowedOrgs?: string[];
  allowedAssociations?: AuthorAssociation[];
  allowAnyAuthor?: boolean;
  maxCommentAgeMinutes?: number;
  nowMs?: number;
  seenKeys: Set<string>;
  lastModified?: string;
  orgMembershipCache?: Map<string, boolean>;
  prCommentsCache?: Map<string, PrCommentsCacheEntry>;
  logger?: { warn(message: string): void };
}

/** What one notifications poll returned, before any filter: shows why a mention was not seen. */
export interface NotificationPollSummary {
  notModified: boolean;
  /** Pull request numbers of the watched repos per notification `reason`. */
  byReason: Record<string, number[]>;
}

/**
 * Polls `GET /notifications` with `If-Modified-Since` (honoring HTTP 304 zero-cost responses)
 * for `mention` notifications on Pull Requests.
 */
export async function pollNotificationMentions(options: PollNotificationsOptions): Promise<{
  mentions: WatcherMention[];
  lastModified?: string;
  summary: NotificationPollSummary;
}> {
  const {
    octokit,
    repos,
    trigger,
    allowedAuthors = [],
    allowedOrgs = [],
    allowedAssociations = [],
    allowAnyAuthor,
    maxCommentAgeMinutes,
    nowMs,
    seenKeys,
    lastModified,
    orgMembershipCache = new Map<string, boolean>(),
    prCommentsCache,
  } = options;
  const policy: AuthorAuthPolicy = {
    allowedAuthors,
    allowedOrgs,
    allowedAssociations,
    allowAnyAuthor,
  };

  const repoFilter = repos && repos.length > 0 ? new Set(repos.map((r) => r.toLowerCase())) : null;

  let response: Awaited<
    ReturnType<WatcherOctokit['rest']['activity']['listNotificationsForAuthenticatedUser']>
  >;
  const sinceIso =
    maxCommentAgeMinutes !== undefined
      ? new Date((nowMs ?? Date.now()) - maxCommentAgeMinutes * 60_000).toISOString()
      : undefined;

  try {
    // Use `all: true` so notifications accidentally marked read by opening a PR
    // in a browser or email client while signed in as the bot are never dropped.
    // Deduplication is enforced via `seen.json` + posted `trigger_comment` markers.
    response = await octokit.rest.activity.listNotificationsForAuthenticatedUser({
      all: true,
      ...(sinceIso ? { since: sinceIso } : {}),
      per_page: 50,
      ...(lastModified ? { headers: { 'If-Modified-Since': lastModified } } : {}),
    });
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status === 304) {
      return { mentions: [], lastModified, summary: { notModified: true, byReason: {} } };
    }
    throw err;
  }

  if (response.status === 304) {
    return { mentions: [], lastModified, summary: { notModified: true, byReason: {} } };
  }

  const nextLastModified =
    response.headers?.['last-modified'] ?? response.headers?.['Last-Modified'] ?? lastModified;

  const mentions: WatcherMention[] = [];
  const byReason: Record<string, number[]> = {};

  for (const notif of response.data) {
    const watched = notif.repository?.full_name?.toLowerCase();
    const pr = notif.subject?.url?.match(/\/pulls\/(\d+)$/)?.[1];
    if (pr && watched && (!repoFilter || repoFilter.has(watched))) {
      (byReason[notif.reason] ??= []).push(Number(pr));
    }
    // Accept both direct `mention` and `comment` (GitHub may keep or switch a
    // subscribed PR thread's reason to `comment` when a follow-up @civireview
    // arrives alongside other comments). Actual triggering still requires an
    // authorized `@civireview` mention inside collectMatchingCommentsForPr.
    if (notif.reason !== 'mention' && notif.reason !== 'comment') continue;
    if (notif.subject?.type !== 'PullRequest') continue;

    const repoFullName = notif.repository?.full_name;
    if (!repoFullName) continue;
    if (repoFilter && !repoFilter.has(repoFullName.toLowerCase())) continue;

    const split = splitOwnerRepo(repoFullName);
    if (!split) continue;

    const prMatch = notif.subject.url?.match(/\/pulls\/(\d+)$/);
    if (!prMatch?.[1]) continue;
    const prNumber = Number(prMatch[1]);
    if (!Number.isInteger(prNumber) || prNumber <= 0) continue;

    const found = await collectMatchingCommentsForPr({
      octokit,
      repoFullName,
      owner: split.owner,
      repo: split.repo,
      prNumber,
      trigger,
      policy,
      maxCommentAgeMinutes,
      nowMs,
      seenKeys,
      orgMembershipCache,
      prCommentsCache,
      threadId: notif.id,
    });
    mentions.push(...found);
  }

  return {
    mentions,
    lastModified: nextLastModified,
    summary: { notModified: false, byReason },
  };
}

export async function addEyesReaction(
  octokit: WatcherOctokit,
  mention: WatcherMention,
): Promise<void> {
  if (!octokit.rest.reactions) return;
  try {
    if (
      mention.commentKind === 'review_comment' &&
      octokit.rest.reactions.createForPullRequestReviewComment
    ) {
      await octokit.rest.reactions.createForPullRequestReviewComment({
        owner: mention.owner,
        repo: mention.repo,
        comment_id: mention.commentId,
        content: 'eyes',
      });
    } else {
      await octokit.rest.reactions.createForIssueComment({
        owner: mention.owner,
        repo: mention.repo,
        comment_id: mention.commentId,
        content: 'eyes',
      });
    }
  } catch {
    // Ignore reaction errors
  }
}
