import { Octokit } from '@octokit/rest';
import type { SeenState, WatcherMention, WatcherOctokit } from './watcher-auth.ts';
import { fetchPagedIssueComments } from './watcher-sources.ts';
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

export function findCiComment(
  comments:
    | Array<{ id: number; body?: string | null; user?: { login?: string } | null }>
    | undefined,
  login: string | undefined,
  marker: string,
  alternate?: string,
) {
  if (!login) return;
  for (const suffix of [marker, alternate]) {
    if (!suffix) continue;
    const comment = comments?.find(
      (c) =>
        c.user?.login?.toLowerCase() === login.toLowerCase() && c.body?.trimEnd().endsWith(suffix),
    );
    if (comment) return comment;
  }
}

export function retriageBody(
  body: string,
  existing: string | null | undefined,
  request: string,
  marker: string,
) {
  const end = existing?.trimEnd().split('\n').at(-1) ?? marker;
  return body.slice(0, body.lastIndexOf('<!-- civireview:ci ')) + request + '\n' + end;
}

export function hasRetriaged(body: string | null | undefined, commentId: number) {
  const receipt = body?.match(
    /<!-- civireview:retriage (\d+) -->\n<!-- civireview:ci(?:-retry)? [^\n]+ -->\s*$/,
  );
  return Boolean(receipt && Number(receipt[1]) >= commentId);
}

export function retriageGreenBody(headSha: string | undefined, commentId: number): string {
  const sha = headSha ? ` on \`${headSha.slice(0, 7)}\`` : '';
  return `CI is green${sha}, so there is nothing to retriage. Mention civireview without \`retriage\` to review the latest changes.\n\n<!-- civireview:retriage-green ${commentId} -->`;
}

export function hasRetriageGreenNotice(
  comments:
    | Array<{ id: number; body?: string | null; user?: { login?: string } | null }>
    | undefined,
  login: string | undefined,
  commentId: number,
): boolean {
  if (!login) return false;
  const marker = `<!-- civireview:retriage-green ${commentId} -->`;
  return Boolean(
    comments?.some(
      (c) =>
        c.user?.login?.toLowerCase() === login.toLowerCase() && c.body?.trimEnd().endsWith(marker),
    ),
  );
}

export async function postRetriageGreenNotice({
  octokit,
  mention,
  headSha,
  botLogin,
  comments,
}: {
  octokit: WatcherOctokit;
  mention: WatcherMention;
  headSha: string | undefined;
  botLogin: string | undefined;
  comments?: Array<{ id: number; body?: string | null; user?: { login?: string } | null }>;
}): Promise<void> {
  const list =
    comments ??
    (await fetchPagedIssueComments(octokit, mention.owner, mention.repo, mention.prNumber));
  if (hasRetriageGreenNotice(list, botLogin, mention.commentId)) return;
  await octokit.rest.issues.createComment({
    owner: mention.owner,
    repo: mention.repo,
    issue_number: mention.prNumber,
    body: retriageGreenBody(headSha, mention.commentId),
  });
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
  updateCommentId,
  body,
  mention,
  octokit,
  save,
}: {
  state: SeenState;
  ciKey: string;
  failureId: string;
  retry?: () => Promise<void>;
  updateCommentId?: number;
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
    else if (updateCommentId !== undefined) {
      if (!octokit.rest.issues.updateComment) throw new Error('Cannot update the CI comment');
      await octokit.rest.issues.updateComment({
        owner: mention.owner,
        repo: mention.repo,
        comment_id: updateCommentId,
        body,
      });
    } else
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
  remember(Boolean(previous?.retryUnconfirmed && !retry));
}
