import { extractAllReviewedMarkers, writtenBy, type MarkerSource } from '../evidence/github.ts';
import { hasExistingThreadReplyMarker } from './thread-reply.ts';
import type { WatcherMention, WatcherOctokit } from './watcher-auth.ts';
import type { PrCommentsCacheEntry } from './watcher-sources.ts';

type ReviewList = Array<{ id: number; body?: string | null; user?: { login?: string } | null }>;

/**
 * Zero-Docker pre-flight dedup: finds a review or reply GitHub already has for a trigger or
 * head SHA, before containers boot or rate-limit slots are spent. Caches reads per pass.
 */
export function createPreflightCheck(octokit: WatcherOctokit, botLogin: string | undefined) {
  const reviewsCache = new Map<string, ReviewList>();
  const headShaCache = new Map<string, string | undefined>();

  const readReviews = async (mention: WatcherMention, key: string): Promise<ReviewList> => {
    const cached = reviewsCache.get(key);
    if (cached) return cached;
    let reviews: ReviewList = [];
    try {
      reviews = (
        await octokit.rest.pulls.listReviews({
          owner: mention.owner,
          repo: mention.repo,
          pull_number: mention.prNumber,
          per_page: 100,
        })
      ).data;
    } catch {
      reviews = [];
    }
    reviewsCache.set(key, reviews);
    return reviews;
  };

  const readHeadSha = async (mention: WatcherMention, key: string) => {
    if (headShaCache.has(key)) return headShaCache.get(key);
    let headSha: string | undefined;
    try {
      headSha = (
        await octokit.rest.pulls.get!({
          owner: mention.owner,
          repo: mention.repo,
          pull_number: mention.prNumber,
        })
      ).data.head?.sha;
    } catch {
      headSha = undefined;
    }
    headShaCache.set(key, headSha);
    return headSha;
  };

  return async (
    mention: WatcherMention,
    {
      prCacheKey,
      cachedComments,
      isThreadReply,
      checkReviews,
    }: {
      prCacheKey: string;
      cachedComments: PrCommentsCacheEntry | undefined;
      isThreadReply: boolean;
      checkReviews: boolean;
    },
  ): Promise<string | undefined> => {
    if (isThreadReply) {
      if (
        cachedComments &&
        hasExistingThreadReplyMarker(
          writtenBy(
            cachedComments.reviewComments.map((c) => ({ body: c.body, author: c.user?.login })),
            botLogin,
          ),
          mention.commentId,
        )
      ) {
        return `thread reply for comment ${mention.commentId} already posted`;
      }
      return;
    }
    if (!checkReviews) return;
    const markerSources: MarkerSource[] = [];
    for (const c of cachedComments?.issueComments ?? []) {
      if (c.body) markerSources.push({ body: c.body, author: c.user?.login });
    }
    for (const r of await readReviews(mention, prCacheKey)) {
      if (r.body) markerSources.push({ body: r.body, author: r.user?.login });
    }
    const markers = extractAllReviewedMarkers(markerSources, botLogin);
    if (markers.some((m) => m.triggerCommentId === mention.commentId)) {
      return `comment ${mention.commentId} already triggered a posted review`;
    }
    if (!mention.flags.full && markers.length > 0 && octokit.rest.pulls.get) {
      const headSha = await readHeadSha(mention, prCacheKey);
      const latestMarker = markers[markers.length - 1];
      if (headSha && latestMarker?.headSha === headSha) {
        return `head ${headSha.slice(0, 7)} already reviewed; use --full to force re-review`;
      }
    }
  };
}
