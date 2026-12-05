import { Octokit } from '@octokit/rest';
import type { SeenState, WatcherMention, WatcherOctokit } from './watcher-auth.ts';
import type { triageCiFailure } from './ci-triage.ts';

export async function fetchCiPatch(mention: WatcherMention, token?: string): Promise<string> {
  const { data } = await new Octokit({ auth: token }).rest.pulls.get({
    owner: mention.owner,
    repo: mention.repo,
    pull_number: mention.prNumber,
    mediaType: { format: 'diff' },
  });
  if (typeof data !== 'string') throw new Error('Expected a pull request diff from GitHub.');
  return data;
}

export function ciMarker(head: string, failure: string, unconfirmed = false) {
  return `<!-- civireview:${unconfirmed ? 'ci-retry' : 'ci'} ${head} ${failure} -->`;
}

export function hasCiMarker(
  comments: Array<{ body?: string | null; user?: { login?: string } | null }> | undefined,
  login: string | undefined,
  marker: string,
) {
  return Boolean(
    login &&
    comments?.some(
      (comment) =>
        comment.user?.login?.toLowerCase() === login.toLowerCase() &&
        comment.body?.trimEnd().endsWith(marker),
    ),
  );
}

export function ciCommentBody(
  decision: Awaited<ReturnType<typeof triageCiFailure>>,
  headSha: string,
  failureId: string,
): string {
  const note =
    decision.classification === 'relevant'
      ? 'The failing check looks related to this change.'
      : decision.classification === 'flaky'
        ? 'The CI failure looks intermittent.'
        : 'The available CI results do not establish whether the failure is related to this change.';
  const reason = decision.reason
    .replace(/\s+/gu, ' ')
    .replace(/@/gu, '@\u200b')
    .replace(/jenkins/giu, 'CI')
    .replace(/[<>`]/gu, '')
    .slice(0, 400);
  return `${note} ${reason} Full review will wait for green CI.

${ciMarker(headSha, failureId)}`;
}

export async function applyCiAction({
  state,
  ciKey,
  failureId,
  retry,
  body,
  mention,
  octokit,
  save,
}: {
  state: SeenState;
  ciKey: string;
  failureId: string;
  retry?: () => Promise<void>;
  body: string;
  mention: WatcherMention;
  octokit: WatcherOctokit;
  save: () => void;
}) {
  const previous = state.ciActions?.[ciKey];
  const remember = (retryUnconfirmed = false) => {
    state.ciActions ??= {};
    state.ciActions[ciKey] = {
      failureId,
      retried: Boolean(retry) || Boolean(previous?.retried),
      ...(retryUnconfirmed && { retryUnconfirmed }),
    };
    save();
  };
  // A timed-out POST may already have queued the task.
  if (retry) remember(true);
  try {
    if (retry) await retry();
    else
      await octokit.rest.issues.createComment({
        owner: mention.owner,
        repo: mention.repo,
        issue_number: mention.prNumber,
        body,
      });
  } catch (error) {
    const refused = (error as { definitelyRefused?: boolean })?.definitelyRefused;
    if (retry && state.ciActions && refused) {
      if (previous) state.ciActions[ciKey] = previous;
      else delete state.ciActions[ciKey];
    }
    throw error;
  }
  remember();
}
