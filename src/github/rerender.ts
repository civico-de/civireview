import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { computeFinalVerdict } from '../engine/findings.ts';
import { FinalReviewSchema, type FinalReview } from '../engine/schemas.ts';
import { extractAllReviewedMarkers, fetchAllPages } from '../evidence/github.ts';
import { EvidenceBundleSchema, type EvidenceBundle } from '../evidence/types.ts';
import type { WatcherMention } from './watcher-auth.ts';
import {
  formatReviewMarkdown,
  type FormatReviewOptions,
  type GitHubReviewCommentInput,
} from './formatter.ts';
import {
  appendFallbackCommentsToSummary,
  COLLAPSED_RE,
  MOVED_TO_SUMMARY_HEADING,
  UPDATE_REVIEW_MUTATION,
  type PublisherOctokit,
} from './publisher.ts';

/**
 * Writes the review, its evidence and the options it is rendered with to
 * `<outDir>/<owner>-<repo>-<pr>-<commentId>/`: `review.json`, `evidence.json`, `render.json`.
 * Only for a repository known to be public: the directory may be published.
 */
export function saveReviewJson(
  options: { outDir?: string; logger?: { info?(message: string): void } },
  mention: WatcherMention,
  review: unknown,
  bundle: EvidenceBundle,
  render: FormatReviewOptions & { format: number },
): void {
  const isPrivateRepo = bundle.pr.isPrivateRepo;
  if (!options.outDir) return;
  if (isPrivateRepo !== false) {
    options.logger?.info?.(
      `review.json not written for ${mention.repoFullName}#${mention.prNumber}: the repository is not public`,
    );
    return;
  }
  const dir = join(
    options.outDir,
    `${mention.owner}-${mention.repo}-${mention.prNumber}-${mention.commentId}`,
  );
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'review.json'), JSON.stringify(review, null, 2), 'utf8');
  writeFileSync(join(dir, 'evidence.json'), JSON.stringify(bundle, null, 2), 'utf8');
  writeFileSync(join(dir, 'render.json'), JSON.stringify(render, null, 2), 'utf8');
}

/** The render options the watcher saves beside a review as `render.json`. */
export const RenderOptionsSchema = z.object({
  format: z.number().int(),
  preset: z.string().optional(),
  maxInlineComments: z.number().int().optional(),
  triggerCommentId: z.number().int().optional(),
  mentionUsers: z.boolean().optional(),
  browserMediaUrl: z.string().optional(),
});
export type RenderOptions = z.infer<typeof RenderOptionsSchema>;

export interface SavedReview {
  review: FinalReview;
  bundle: EvidenceBundle;
  render: RenderOptions;
}

/** Reads `review.json`, `evidence.json` and `render.json`; all three are required. */
export function loadSavedReview(dir: string): SavedReview {
  const files = ['review.json', 'evidence.json', 'render.json'];
  const missing = files.filter((f) => !existsSync(join(dir, f)));
  if (missing.length > 0) {
    throw new Error(`${dir} lacks ${missing.join(', ')}; nothing to rerender.`);
  }
  const read = (f: string): unknown => JSON.parse(readFileSync(join(dir, f), 'utf8'));
  const review = FinalReviewSchema.parse(read('review.json'));
  return {
    // The verdict is derived: it follows the saved findings and checks by the current rules.
    review: {
      ...review,
      verdict: computeFinalVerdict(review.findings, review.verificationMatrix, review.prKind),
    },
    bundle: EvidenceBundleSchema.parse(read('evidence.json')),
    render: RenderOptionsSchema.parse(read('render.json')),
  };
}

export interface RerenderOctokit {
  graphql(query: string, variables: Record<string, unknown>): Promise<unknown>;
  rest: {
    pulls: {
      listReviews: PublisherOctokit['rest']['pulls']['listReviews'];
      listReviewComments(params: {
        owner: string;
        repo: string;
        pull_number: number;
        per_page?: number;
        page?: number;
      }): Promise<{
        data: Array<{
          id: number;
          node_id: string;
          pull_request_review_id?: number | null;
          path: string;
          line?: number | null;
          original_line?: number | null;
          start_line?: number | null;
          original_start_line?: number | null;
          side?: string | null;
          body: string;
        }>;
      }>;
    };
  };
}

export interface RerenderPlan {
  reviewId: number;
  reviewNodeId: string;
  reviewUrl?: string;
  body: string;
  bodyChanged: boolean;
  /** Inline comments whose body changes, with the GraphQL id to update. */
  comments: Array<{ id: number; nodeId: string; path: string; line: number; body: string }>;
  unchangedComments: number;
  inlineMovedToSummary: boolean;
}

const UPDATE_COMMENT_MUTATION = `mutation ($id: ID!, $body: String!) {
  updatePullRequestReviewComment(input: { pullRequestReviewCommentId: $id, body: $body }) {
    pullRequestReviewComment { id }
  }
}`;

const commentKey = (c: { path: string; line: number; start_line?: number; side: string }) =>
  `${c.path}:${c.start_line ? `${c.start_line}-` : ''}${c.line}:${c.side}`;

const heading = (body: string) => body.split('\n', 1)[0];

/** The positions `of` holds more comments at than `than`, once per extra comment. */
function surplus(label: string, of: Map<string, unknown[]>, than: Map<string, unknown[]>) {
  return [...of].flatMap(([key, { length }]) =>
    Array<string>(Math.max(0, length - (than.get(key)?.length ?? 0))).fill(`${label} ${key}`),
  );
}

/**
 * Renders a saved review in the current layout and matches it to the posted review (by
 * head SHA and trigger comment) and its inline comments (by path, line and side). Any
 * mismatch is an error, so a plan is either complete or not made.
 */
export async function planRerender(
  saved: SavedReview,
  octokit: RerenderOctokit,
  botLogin?: string,
): Promise<RerenderPlan> {
  const { review, bundle, render } = saved;
  const [owner, repo] = review.repo.split('/') as [string, string];
  const pr = { owner, repo, pull_number: review.prNumber };
  const formatted = formatReviewMarkdown(review, bundle, {
    preset: render.preset,
    maxInlineComments: render.maxInlineComments,
    triggerCommentId: render.triggerCommentId,
    mentionUsers: render.mentionUsers,
    browserMediaUrl: render.browserMediaUrl,
  });

  const reviews = await fetchAllPages((page) =>
    octokit.rest.pulls.listReviews({ ...pr, per_page: 100, page }).then((r) => r.data),
  );
  const login = botLogin?.toLowerCase();
  const matches = reviews.filter((r) => {
    if (login && r.user?.login?.toLowerCase() !== login) return false;
    const marker = extractAllReviewedMarkers([{ body: r.body }]).at(-1);
    return (
      marker?.headSha === review.headSha && marker.triggerCommentId === render.triggerCommentId
    );
  });
  const where = `${review.repo}#${review.prNumber} (head ${review.headSha.slice(0, 7)}${render.triggerCommentId ? `, trigger comment ${render.triggerCommentId}` : ''})`;
  if (matches.length !== 1) {
    throw new Error(`Expected one posted review for ${where}, found ${matches.length}.`);
  }
  const target = matches[0]!;
  if (COLLAPSED_RE.test(target.body ?? '')) {
    throw new Error(
      `Review ${target.id} on ${where} is collapsed under a later review; rerender that one.`,
    );
  }
  if (!target.node_id) throw new Error(`Review ${target.id} has no node_id in the response.`);

  // GitHub's listCommentsForReview omits line/original_line/side; listReviewComments includes them.
  const allReviewComments = await fetchAllPages((page) =>
    octokit.rest.pulls.listReviewComments({ ...pr, per_page: 100, page }).then((r) => r.data),
  );
  const posted = allReviewComments.filter((c) => c.pull_request_review_id === target.id);
  // A review whose inline comments GitHub refused was posted with them in the summary.
  const inlineMovedToSummary =
    posted.length === 0 &&
    formatted.inlineComments.length > 0 &&
    (target.body ?? '').includes(MOVED_TO_SUMMARY_HEADING);
  const wanted: GitHubReviewCommentInput[] = inlineMovedToSummary ? [] : formatted.inlineComments;
  const body = inlineMovedToSummary
    ? appendFallbackCommentsToSummary(formatted.summaryBody, formatted.inlineComments)
    : formatted.summaryBody;

  const postedByKey = Map.groupBy(posted, (c) => {
    // The review's own position; `line` moves with later commits.
    const line = c.original_line ?? c.line;
    if (line == null) throw new Error(`Inline comment ${c.id} has no line; cannot match it.`);
    const start = c.original_start_line ?? c.start_line ?? undefined;
    const key = (path: string) =>
      commentKey({ path, line, start_line: start, side: c.side ?? 'RIGHT' });
    if (wanted.some((w) => commentKey(w) === key(c.path))) return key(c.path);
    // GitHub moves a comment along when a later commit renames its file; its heading tells.
    const renamed = new Set(
      wanted
        .filter((w) => commentKey(w) === key(w.path) && heading(w.body) === heading(c.body))
        .map((w) => w.path),
    );
    return key(renamed.size === 1 ? [...renamed][0]! : c.path);
  });
  const wantedByKey = Map.groupBy(wanted, commentKey);
  const unmatched = [
    ...surplus('new', wantedByKey, postedByKey),
    ...surplus('posted', postedByKey, wantedByKey),
  ];
  if (unmatched.length > 0) {
    throw new Error(
      `Inline comments of review ${target.id} do not match the saved review: ${unmatched.join(', ')}.`,
    );
  }

  const comments: RerenderPlan['comments'] = [];
  let unchangedComments = 0;
  for (const [key, group] of wantedByKey) {
    // Findings can share a position: pair equal bodies first, the rest in posting order.
    const open = postedByKey.get(key)!.toSorted((a, b) => a.id - b.id);
    const changed = group.filter((w) => {
      const same = open.findIndex((c) => c.body === w.body);
      if (same >= 0) open.splice(same, 1);
      return same < 0;
    });
    unchangedComments += group.length - changed.length;
    changed.forEach((w, index) => {
      const c = open[index]!;
      comments.push({ id: c.id, nodeId: c.node_id, path: w.path, line: w.line, body: w.body });
    });
  }
  return {
    reviewId: target.id,
    reviewNodeId: target.node_id,
    reviewUrl: target.html_url,
    body,
    bodyChanged: (target.body ?? '') !== body,
    comments,
    unchangedComments,
    inlineMovedToSummary,
  };
}

/** Writes a plan: the review body first, then each changed inline comment. */
export async function applyRerender(plan: RerenderPlan, octokit: RerenderOctokit): Promise<void> {
  if (plan.bodyChanged) {
    await octokit.graphql(UPDATE_REVIEW_MUTATION, { id: plan.reviewNodeId, body: plan.body });
  }
  for (const c of plan.comments) {
    await octokit.graphql(UPDATE_COMMENT_MUTATION, { id: c.nodeId, body: c.body });
  }
}
