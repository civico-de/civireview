import { expect, test } from 'bun:test';
import { noticeSilentCi } from '../src/github/ci-comment.ts';
import type { SeenState, WatcherMention, WatcherOctokit } from '../src/github/watcher-auth.ts';

const mention = {
  repoFullName: 'example/repo',
  owner: 'example',
  repo: 'repo',
  prNumber: 7,
  commentId: 1,
} as WatcherMention;
const silent = { headSha: 'a'.repeat(40), state: 'waiting' as const, statuses: [], silent: true };

function harness() {
  const posted: string[] = [];
  const octokit = {
    rest: {
      issues: {
        listComments: async () => ({ data: [] }),
        createComment: async ({ body }: { body: string }) => {
          posted.push(body);
          return {};
        },
      },
    },
  } as unknown as WatcherOctokit;
  const state: SeenState = {
    seenCommentKeys: [],
    silentSince: { [`example/repo#7@${silent.headSha}`]: '2026-01-01T12:00:00Z' },
  };
  const nowMs = Date.parse('2026-01-01T13:00:00Z');
  return { posted, octokit, state, nowMs };
}

test('without a bot login the notice cannot be deduplicated and is not posted', async () => {
  const { posted, octokit, state, nowMs } = harness();
  await noticeSilentCi(
    octokit,
    mention,
    silent,
    undefined,
    { issueComments: [] },
    { state, nowMs },
  );
  expect(posted).toEqual([]);
  await noticeSilentCi(octokit, mention, silent, 'bot', { issueComments: [] }, { state, nowMs });
  expect(posted).toHaveLength(1);
  expect(posted[0]).toContain('no CI results have been reported on `aaaaaaa`');
});

test('a failed post is logged and leaves the mention waiting', async () => {
  const { octokit, state, nowMs } = harness();
  octokit.rest.issues.createComment = async () => {
    throw new Error('403');
  };
  const warnings: string[] = [];
  await noticeSilentCi(
    octokit,
    mention,
    silent,
    'bot',
    { issueComments: [] },
    {
      state,
      nowMs,
      logger: { warn: (msg) => warnings.push(msg) },
    },
  );
  expect(warnings).toEqual(['Could not post the waiting-for-CI notice on example/repo#7: 403']);
});
