import { Octokit } from '@octokit/rest';
import type { ReviewEvent } from '../config/schema.ts';
import { hasBlockingIssue } from '../engine/findings.ts';
import type { FinalReview } from '../engine/schemas.ts';
import {
  extractAllReviewedMarkers,
  fetchAllPages,
  resolveGitHubToken,
} from '../evidence/github.ts';
import type { EvidenceBundle } from '../evidence/types.ts';
import {
  formatReviewMarkdown,
  MAX_GITHUB_BODY_CHARS,
  truncateForGitHub,
  type GitHubReviewCommentInput,
} from './formatter.ts';

export interface PublisherOctokit {
  /** Edits earlier reviews; REST `PUT …/reviews/{id}` answers 404 to a non-member's token. */
  graphql?(query: string, variables: Record<string, unknown>): Promise<unknown>;
  rest: {
    pulls: {
      createReview(params: {
        owner: string;
        repo: string;
        pull_number: number;
        commit_id: string;
        event: 'COMMENT' | 'REQUEST_CHANGES' | 'APPROVE';
        body: string;
        comments?: GitHubReviewCommentInput[];
      }): Promise<{
        data: {
          id: number;
          html_url?: string;
          submitted_at?: string;
          user?: { login?: string } | null;
        };
      }>;
      listReviews(params: {
        owner: string;
        repo: string;
        pull_number: number;
        per_page?: number;
        page?: number;
      }): Promise<{
        data: Array<{
          id: number;
          node_id?: string;
          html_url?: string;
          body?: string | null;
          user?: { login?: string } | null;
          submitted_at?: string;
        }>;
      }>;
      createReplyForReviewComment(params: {
        owner: string;
        repo: string;
        pull_number: number;
        comment_id: number;
        body: string;
      }): Promise<{ data: { id: number; html_url?: string } }>;
    };
    issues?: {
      createComment(params: {
        owner: string;
        repo: string;
        issue_number: number;
        body: string;
      }): Promise<unknown>;
    };
    reactions?: {
      createForIssueComment(params: {
        owner: string;
        repo: string;
        comment_id: number;
        content: '+1' | '-1' | 'laugh' | 'confused' | 'heart' | 'hooray' | 'rocket' | 'eyes';
      }): Promise<unknown>;
      createForPullRequestReviewComment?(params: {
        owner: string;
        repo: string;
        comment_id: number;
        content: '+1' | '-1' | 'laugh' | 'confused' | 'heart' | 'hooray' | 'rocket' | 'eyes';
      }): Promise<unknown>;
    };
  };
}

export interface PublishReviewOptions {
  browserMediaUrl?: string;
  owner: string;
  repo: string;
  prNumber: number;
  review: FinalReview;
  bundle: EvidenceBundle;
  token?: string;
  dryRun?: boolean;
  force?: boolean;
  commentId?: number;
  octokit?: PublisherOctokit;
  preset?: string;
  maxInlineComments?: number;
  reviewEvent?: ReviewEvent;
  mentionUsers?: boolean;
  logger?: { warn?(msg: string): void };
}

export interface PublishReviewResult {
  posted: boolean;
  skippedDuplicate?: boolean;
  fallbackUsed: boolean;
  reviewId?: number;
  htmlUrl?: string;
  summaryBody: string;
  inlineComments: GitHubReviewCommentInput[];
  collapsedReviewIds?: number[];
  resolvedThreadIds?: string[];
}

function resolveReviewEvent(review: FinalReview, configured: ReviewEvent = 'COMMENT'): ReviewEvent {
  if (configured === 'REQUEST_CHANGES') {
    return hasBlockingIssue(review.findings, review.verificationMatrix)
      ? 'REQUEST_CHANGES'
      : 'COMMENT';
  }
  if (configured === 'APPROVE') {
    return review.verdict === 'NO_ISSUES_FOUND' ? 'APPROVE' : 'COMMENT';
  }
  return 'COMMENT';
}

function isHttp422(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: number; response?: { status?: number }; message?: string };
  if (e.status === 422 || e.response?.status === 422) return true;
  if (typeof e.message === 'string' && /\b422\b|unprocessable/i.test(e.message)) {
    return true;
  }
  return false;
}

export const MOVED_TO_SUMMARY_HEADING = '### Inline Findings (Moved to Summary)';

export function appendFallbackCommentsToSummary(
  summaryBody: string,
  comments: GitHubReviewCommentInput[],
): string {
  if (comments.length === 0) return summaryBody;
  const fullBlock =
    `${MOVED_TO_SUMMARY_HEADING}\n\n` +
    comments
      .map((c) => {
        const range = c.start_line ? `${c.start_line}-${c.line}` : `${c.line}`;
        return `#### \`${c.path}:${range}\` (${c.side})\n\n${c.body}`;
      })
      .join('\n\n---\n\n');
  const movedBlock = truncateForGitHub(
    fullBlock,
    Math.max(0, MAX_GITHUB_BODY_CHARS - summaryBody.length - 100),
  );

  const markerIdx = summaryBody.lastIndexOf('<!-- civireview:v1');
  if (markerIdx !== -1) {
    return (
      summaryBody.slice(0, markerIdx).trimEnd() +
      '\n\n' +
      movedBlock +
      '\n\n' +
      summaryBody.slice(markerIdx)
    );
  }
  return `${summaryBody}\n\n${movedBlock}`;
}

async function addCompletionReaction(
  octokit: PublisherOctokit,
  owner: string,
  repo: string,
  commentId: number,
  verdict: FinalReview['verdict'],
): Promise<void> {
  if (!octokit.rest.reactions) return;
  // Eyes mark a running review, so the result never uses them.
  const content = verdict === 'NO_ISSUES_FOUND' ? '+1' : 'confused';

  try {
    await octokit.rest.reactions.createForIssueComment({
      owner,
      repo,
      comment_id: commentId,
      content,
    });
  } catch {
    if (octokit.rest.reactions.createForPullRequestReviewComment) {
      try {
        await octokit.rest.reactions.createForPullRequestReviewComment({
          owner,
          repo,
          comment_id: commentId,
          content,
        });
      } catch {
        // Ignore reaction failures
      }
    }
  }
}

export async function getOctokit(
  injected?: PublisherOctokit,
  token?: string,
): Promise<PublisherOctokit> {
  if (injected) return injected;
  const resolvedToken = await resolveGitHubToken(token);
  if (!resolvedToken) {
    throw new Error(
      'GitHub token required to publish review (set GITHUB_TOKEN or pass --token, or use --dry-run).',
    );
  }
  return new Octokit({ auth: resolvedToken }) as unknown as PublisherOctokit;
}

const COLLAPSED_MARKER = '<!-- civireview:collapsed -->';
export const COLLAPSED_RE = /^<!-- civireview:collapsed -->[ \t\r]*$/m;
// Format 1 headers name the score "Confidence:", formats 2 and 3 show it bare, later ones not at all.
const HEADER_RE =
  /^## CiviReview: (\S+) \*\*([^*\n]+)\*\*(?: · (?:Confidence: )?\*\*([1-5])\/5\*\*)?/m;

function defaultWarn(msg: string): void {
  console.error(`[civireview:warn] ${msg}`);
}

/**
 * Wraps an earlier review body under a one-line summary that links the newer review.
 * The old body stays verbatim, so its civireview:v1 marker remains on its own line.
 */
export function collapseReviewBody(oldBody: string, newReviewUrl: string, newDate: string): string {
  const header = HEADER_RE.exec(oldBody);
  const parts = [`Superseded by [the review of ${newDate}](${newReviewUrl})`];
  if (header) parts.push(`${header[1]} ${header[2]}`, ...(header[3] ? [`${header[3]}/5`] : []));
  return (
    `${parts.join(' · ')}\n\n<details><summary>Earlier review</summary>\n\n` +
    `${oldBody.trimEnd()}\n\n</details>\n${COLLAPSED_MARKER}`
  );
}

/**
 * Wraps an earlier inline comment body when GitHub denies ResolveReviewThread
 * (e.g. bot account without triage/write access on the repository).
 */
export function collapseInlineCommentBody(
  oldBody: string,
  newReviewUrl: string,
  newDate: string,
): string {
  return (
    `Superseded by [the review of ${newDate}](${newReviewUrl})\n\n` +
    `<details><summary>Earlier comment</summary>\n\n` +
    `${oldBody.trimEnd()}\n\n</details>\n${COLLAPSED_MARKER}`
  );
}

/**
 * Collapses the poster's earlier civireview reviews on the PR. Cosmetic step after posting:
 * every failure is logged and never fails the run.
 */
export const UPDATE_REVIEW_MUTATION = `mutation ($id: ID!, $body: String!) {
  updatePullRequestReview(input: { pullRequestReviewId: $id, body: $body }) {
    pullRequestReview { id }
  }
}`;

export const UPDATE_REVIEW_COMMENT_MUTATION = `mutation ($id: ID!, $body: String!) {
  updatePullRequestReviewComment(input: { pullRequestReviewCommentId: $id, body: $body }) {
    pullRequestReviewComment { id }
  }
}`;

export const LIST_REVIEW_THREADS_QUERY = `query ($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          comments(first: 1) {
            nodes {
              id
              body
              author { login }
              pullRequestReview { databaseId }
            }
          }
        }
      }
    }
  }
}`;

export const RESOLVE_REVIEW_THREAD_MUTATION = `mutation ($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}`;

interface ReviewThreadNode {
  id: string;
  isResolved: boolean;
  isOutdated?: boolean;
  comments?: {
    nodes?: Array<{
      id?: string | null;
      body?: string | null;
      author?: { login?: string | null } | null;
      pullRequestReview?: { databaseId?: number | null } | null;
    } | null>;
  } | null;
}

interface ReviewThreadsPage {
  repository?: {
    pullRequest?: {
      reviewThreads?: {
        pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null;
        nodes?: Array<ReviewThreadNode | null> | null;
      } | null;
    } | null;
  } | null;
}

function isResolvePermissionError(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  return status === 403 || /does not have the correct permissions|forbidden/i.test(String(err));
}

/** Repositories whose PR commands resolve the commenter's own outdated review threads. */
export const RESOLVE_OUTDATED_REPOS = new Set(['civicrm/civicrm-core']);
export const RESOLVE_OUTDATED_COMMAND = '/resolve-outdated';

/** Asks the repository's PR commands to resolve the poster's outdated threads; true once posted. */
async function requestResolveOutdated(
  octokit: PublisherOctokit,
  pr: { owner: string; repo: string; prNumber: number },
  warn: (msg: string) => void,
): Promise<boolean> {
  const fullName = `${pr.owner}/${pr.repo}`.toLowerCase();
  if (!RESOLVE_OUTDATED_REPOS.has(fullName) || !octokit.rest.issues) return false;
  try {
    await octokit.rest.issues.createComment({
      owner: pr.owner,
      repo: pr.repo,
      issue_number: pr.prNumber,
      body: RESOLVE_OUTDATED_COMMAND,
    });
    return true;
  } catch (err) {
    warn(`Could not post ${RESOLVE_OUTDATED_COMMAND}: ${String(err)}${permissionHeaders(err)}`);
    return false;
  }
}

async function resolveEarlierReviewThreads(
  octokit: PublisherOctokit,
  pr: { owner: string; repo: string; prNumber: number },
  earlierReviewIds: Set<number>,
  login: string,
  newReviewUrl: string,
  date: string,
  warn: (msg: string) => void,
): Promise<string[]> {
  const { graphql } = octokit;
  if (!graphql || earlierReviewIds.size === 0) return [];

  const threads: ReviewThreadNode[] = [];
  let cursor: string | null = null;
  try {
    while (true) {
      const page = (await graphql.call(octokit, LIST_REVIEW_THREADS_QUERY, {
        owner: pr.owner,
        repo: pr.repo,
        number: pr.prNumber,
        cursor,
      })) as ReviewThreadsPage;
      const conn = page?.repository?.pullRequest?.reviewThreads;
      for (const node of conn?.nodes ?? []) {
        if (node) threads.push(node);
      }
      if (!conn?.pageInfo?.hasNextPage || !conn.pageInfo.endCursor) break;
      cursor = conn.pageInfo.endCursor;
    }
  } catch (err) {
    warn(
      `Could not list review threads to resolve earlier ones: ${String(err)}${permissionHeaders(err)}`,
    );
    return [];
  }

  const resolved: string[] = [];
  const unresolvable: ReviewThreadNode[] = [];
  let resolveForbidden = false;
  for (const thread of threads) {
    // Leave resolved threads untouched and keep still-active (non-outdated) threads open.
    if (thread.isResolved || !thread.isOutdated) continue;
    const root = thread.comments?.nodes?.[0];
    const reviewId = root?.pullRequestReview?.databaseId;
    if (
      reviewId == null ||
      !earlierReviewIds.has(reviewId) ||
      root?.author?.login?.toLowerCase() !== login
    ) {
      continue;
    }
    if (resolveForbidden) {
      unresolvable.push(thread);
      continue;
    }
    try {
      await graphql.call(octokit, RESOLVE_REVIEW_THREAD_MUTATION, { threadId: thread.id });
      resolved.push(thread.id);
    } catch (err) {
      if (isResolvePermissionError(err)) {
        resolveForbidden = true;
        unresolvable.push(thread);
        warn(`No permission to resolve review threads: ${String(err)}${permissionHeaders(err)}`);
      } else {
        warn(
          `Could not resolve earlier review thread ${thread.id}: ${String(err)}${permissionHeaders(err)}`,
        );
      }
    }
  }
  if (unresolvable.length === 0) return resolved;
  if (await requestResolveOutdated(octokit, pr, warn)) return resolved;

  warn('Collapsing earlier inline comments instead.');
  for (const thread of unresolvable) {
    const root = thread.comments?.nodes?.[0];
    if (!root?.id || !root.body || COLLAPSED_RE.test(root.body)) continue;
    try {
      await graphql.call(octokit, UPDATE_REVIEW_COMMENT_MUTATION, {
        id: root.id,
        body: collapseInlineCommentBody(root.body, newReviewUrl, date),
      });
    } catch (err) {
      warn(
        `Could not collapse earlier inline comment ${root.id}: ${String(err)}${permissionHeaders(err)}`,
      );
    }
  }
  return resolved;
}

async function collapseEarlierReviews(
  octokit: PublisherOctokit,
  pr: { owner: string; repo: string; prNumber: number },
  posted: {
    id: number;
    html_url?: string;
    submitted_at?: string;
    user?: { login?: string } | null;
  },
  warn: (msg: string) => void,
): Promise<{ collapsedReviewIds: number[]; resolvedThreadIds: string[] }> {
  const { owner, repo, prNumber } = pr;
  let reviews: Awaited<ReturnType<PublisherOctokit['rest']['pulls']['listReviews']>>['data'];
  try {
    reviews = await fetchAllPages((page) =>
      octokit.rest.pulls
        .listReviews({ owner, repo, pull_number: prNumber, per_page: 100, page })
        .then((r) => r.data),
    );
  } catch (err) {
    warn(`Could not list reviews to collapse earlier ones: ${String(err)}`);
    return { collapsedReviewIds: [], resolvedThreadIds: [] };
  }
  const earlierMarked = reviews.filter(
    (r) =>
      // Review ids grow, so a review posted concurrently after this one is never collapsed by it.
      r.id < posted.id && extractAllReviewedMarkers([{ body: r.body }]).length > 0,
  );
  if (earlierMarked.length === 0) return { collapsedReviewIds: [], resolvedThreadIds: [] };
  const login = posted.user?.login?.toLowerCase();
  if (!login || !posted.html_url) {
    warn(
      `Review ${posted.id} has no author or URL in the response; earlier reviews not collapsed.`,
    );
    return { collapsedReviewIds: [], resolvedThreadIds: [] };
  }
  const earlierOwn = earlierMarked.filter((r) => r.user?.login?.toLowerCase() === login);
  if (earlierOwn.length === 0) return { collapsedReviewIds: [], resolvedThreadIds: [] };
  const { graphql } = octokit;
  if (!graphql) {
    warn('The GitHub client has no GraphQL support; earlier reviews not collapsed.');
    return { collapsedReviewIds: [], resolvedThreadIds: [] };
  }
  const date = (posted.submitted_at ?? new Date().toISOString()).slice(0, 10);
  const collapsedReviewIds: number[] = [];
  for (const r of earlierOwn) {
    if (COLLAPSED_RE.test(r.body ?? '')) continue;
    if (!r.node_id) {
      warn(`Could not collapse earlier review ${r.id}: the response has no node_id.`);
      continue;
    }
    try {
      await graphql.call(octokit, UPDATE_REVIEW_MUTATION, {
        id: r.node_id,
        body: collapseReviewBody(r.body ?? '', posted.html_url, date),
      });
      collapsedReviewIds.push(r.id);
    } catch (err) {
      warn(`Could not collapse earlier review ${r.id}: ${String(err)}${permissionHeaders(err)}`);
    }
  }
  const resolvedThreadIds = await resolveEarlierReviewThreads(
    octokit,
    pr,
    new Set(earlierOwn.map((r) => r.id)),
    login,
    posted.html_url,
    date,
    warn,
  );
  return { collapsedReviewIds, resolvedThreadIds };
}

/** The headers by which GitHub tells a token's scopes from the ones an endpoint accepts. */
function permissionHeaders(err: unknown): string {
  const headers = (err as { response?: { headers?: Record<string, string | undefined> } }).response
    ?.headers;
  if (!headers) return '';
  const names = [
    'x-oauth-scopes',
    'x-accepted-oauth-scopes',
    'x-accepted-github-permissions',
    'x-github-sso',
  ];
  const found = names
    .filter((n) => headers[n] !== undefined)
    .map((n) => `${n}: ${headers[n] || '(empty)'}`);
  return found.length
    ? ` (${found.join('; ')})`
    : ' (no scope headers: a fine-grained token or a GitHub App)';
}

/**
 * Formats and posts a complete PR review (summary + batched inline comments) in a
 * single `pulls.createReview` API call, with automatic HTTP 422 fallback.
 */
export async function publishReview(options: PublishReviewOptions): Promise<PublishReviewResult> {
  const { owner, repo, prNumber, review, bundle, dryRun, force, commentId } = options;

  const formatted = formatReviewMarkdown(review, bundle, {
    preset: options.preset,
    maxInlineComments: options.maxInlineComments,
    triggerCommentId: commentId,
    mentionUsers: options.mentionUsers,
    browserMediaUrl: options.browserMediaUrl,
  });

  if (dryRun) {
    return {
      posted: false,
      fallbackUsed: false,
      summaryBody: formatted.summaryBody,
      inlineComments: formatted.inlineComments,
    };
  }

  // Prevent duplicate reviews for the exact same head SHA unless `--full` / `force: true` is requested.
  if (!force && bundle.pr.lastReviewedHeadSha && bundle.pr.lastReviewedHeadSha === review.headSha) {
    return {
      posted: false,
      skippedDuplicate: true,
      fallbackUsed: false,
      summaryBody: formatted.summaryBody,
      inlineComments: formatted.inlineComments,
    };
  }

  const octokit = await getOctokit(options.octokit, options.token);
  // Closed/merged PRs only accept COMMENT reviews (GitHub returns 422 for REQUEST_CHANGES/APPROVE)
  const isClosedOrMerged = bundle.pr.state === 'closed' || Boolean(bundle.pr.merged);
  const event = isClosedOrMerged ? 'COMMENT' : resolveReviewEvent(review, options.reviewEvent);

  // 422 fallbacks, most to least faithful: a plain COMMENT review (e.g. REQUEST_CHANGES or
  // APPROVE is refused on one's own PR), then the inline comments folded into the summary.
  const attempts: Array<{ event: ReviewEvent; moveInline: boolean }> = [
    { event, moveInline: false },
    ...(event !== 'COMMENT' ? [{ event: 'COMMENT' as const, moveInline: false }] : []),
    ...(formatted.inlineComments.length > 0
      ? [{ event: 'COMMENT' as const, moveInline: true }]
      : []),
  ];

  let fallbackUsed = false;
  let finalSummary = formatted.summaryBody;
  let finalComments = formatted.inlineComments;
  let responseData: { id: number; html_url?: string } | undefined;

  for (const [index, attempt] of attempts.entries()) {
    finalSummary = attempt.moveInline
      ? appendFallbackCommentsToSummary(formatted.summaryBody, formatted.inlineComments)
      : formatted.summaryBody;
    finalComments = attempt.moveInline ? [] : formatted.inlineComments;
    try {
      const res = await octokit.rest.pulls.createReview({
        owner,
        repo,
        pull_number: prNumber,
        commit_id: review.headSha,
        event: attempt.event,
        body: finalSummary,
        comments: finalComments,
      });
      responseData = res.data;
      fallbackUsed = attempt.moveInline;
      break;
    } catch (err) {
      if (!isHttp422(err) || index === attempts.length - 1) throw err;
    }
  }
  if (!responseData) throw new Error('Review was not posted.');

  if (commentId !== undefined) {
    await addCompletionReaction(octokit, owner, repo, commentId, review.verdict);
  }

  const { collapsedReviewIds, resolvedThreadIds } = await collapseEarlierReviews(
    octokit,
    { owner, repo, prNumber },
    responseData,
    (msg) => (options.logger?.warn ?? defaultWarn)(msg),
  );

  return {
    posted: true,
    fallbackUsed,
    collapsedReviewIds,
    resolvedThreadIds,
    reviewId: responseData.id,
    htmlUrl: responseData.html_url,
    summaryBody: finalSummary,
    inlineComments: finalComments,
  };
}

export interface PublishThreadReplyOptions {
  owner: string;
  repo: string;
  prNumber: number;
  commentId: number;
  replyBody: string;
  token?: string;
  dryRun?: boolean;
  octokit?: PublisherOctokit;
}

/**
 * Posts a reply to an existing inline PR review comment thread.
 */
export async function publishThreadReply(
  options: PublishThreadReplyOptions,
): Promise<{ posted: boolean; commentId?: number; htmlUrl?: string; body: string }> {
  if (options.dryRun) {
    return {
      posted: false,
      body: options.replyBody,
    };
  }

  const octokit = await getOctokit(options.octokit, options.token);
  const res = await octokit.rest.pulls.createReplyForReviewComment({
    owner: options.owner,
    repo: options.repo,
    pull_number: options.prNumber,
    comment_id: options.commentId,
    body: options.replyBody,
  });

  if (octokit.rest.reactions?.createForPullRequestReviewComment) {
    try {
      await octokit.rest.reactions.createForPullRequestReviewComment({
        owner: options.owner,
        repo: options.repo,
        comment_id: options.commentId,
        content: '+1',
      });
    } catch {
      // Ignore reaction errors
    }
  }

  return {
    posted: true,
    commentId: res.data.id,
    htmlUrl: res.data.html_url,
    body: options.replyBody,
  };
}
