import { describe, expect, test } from 'bun:test';
import { pollSearchMentions } from '../src/github/watcher-sources.ts';
import type { RepoCommentsParams, WatcherOctokit } from '../src/github/watcher-auth.ts';

const NOW = Date.parse('2026-12-02T10:00:00Z');

function client(opts: { prState?: string } = {}) {
  const calls: { repoLists: RepoCommentsParams[]; stateReads: number[] } = {
    repoLists: [],
    stateReads: [],
  };
  const octokit: WatcherOctokit = {
    rest: {
      search: {
        // The index knows PR 10 only; PR 20, 30 and issue 40 were mentioned after it was built.
        async issuesAndPullRequests() {
          return { data: { items: [{ number: 10 }] } };
        },
      },
      issues: {
        async createComment() {
          return {};
        },
        async listCommentsForRepo(params) {
          calls.repoLists.push(params);
          return {
            data: [
              {
                id: 1,
                body: '@CiviReview',
                html_url: 'https://github.com/o/r/pull/20#issuecomment-1',
              },
              { id: 2, body: 'thanks', html_url: 'https://github.com/o/r/pull/21#issuecomment-2' },
              {
                id: 3,
                body: '@civireview',
                html_url: 'https://github.com/o/r/issues/40#issuecomment-3',
              },
            ],
          };
        },
        async listComments({ issue_number }) {
          return {
            data: [{ id: issue_number * 10, user: { login: 'alice' }, body: '@civireview' }],
          };
        },
      },
      pulls: {
        async listReviewCommentsForRepo(params) {
          calls.repoLists.push(params);
          return {
            data: [
              {
                id: 4,
                body: '@civireview why?',
                html_url: 'https://github.com/o/r/pull/30#discussion_r4',
              },
            ],
          };
        },
        async listReviewComments() {
          return { data: [] };
        },
        async get({ pull_number }) {
          calls.stateReads.push(pull_number);
          return { data: { state: opts.prState ?? 'open' } };
        },
        async listReviews() {
          return { data: [] };
        },
        async createReview() {
          return { data: { id: 1 } };
        },
        async createReplyForReviewComment() {
          return { data: { id: 2 } };
        },
      },
      activity: {
        async listNotificationsForAuthenticatedUser() {
          return { status: 200, data: [] };
        },
        async markThreadAsRead() {},
      },
    },
  };
  return { octokit, calls };
}

const poll = (octokit: WatcherOctokit, extra: object = {}) =>
  pollSearchMentions({
    octokit,
    repos: ['o/r'],
    trigger: '@civireview',
    allowedAuthors: ['alice'],
    seenKeys: new Set(),
    nowMs: NOW,
    ...extra,
  });

describe('search mode reads the repository comment lists', () => {
  test('a mention on a pull request the search does not return is found', async () => {
    const { octokit, calls } = client();

    const mentions = await poll(octokit, { maxCommentAgeMinutes: 1440 });

    expect(mentions.map((m) => m.prNumber).toSorted()).toEqual([10, 20, 30]);
    expect(calls.repoLists).toHaveLength(2);
    expect(calls.repoLists[0]).toMatchObject({
      owner: 'o',
      repo: 'r',
      since: '2026-12-01T10:00:00.000Z',
      sort: 'created',
      direction: 'desc',
    });
    expect(calls.stateReads).toEqual([]);
  });

  test('without a maximum age only the search is used', async () => {
    const { octokit, calls } = client();

    const mentions = await poll(octokit);

    expect(mentions.map((m) => m.prNumber)).toEqual([10]);
    expect(calls.repoLists).toEqual([]);
  });

  test('--open-only leaves out a closed pull request from the comment lists', async () => {
    const { octokit, calls } = client({ prState: 'closed' });

    const mentions = await poll(octokit, { maxCommentAgeMinutes: 1440, includeClosedPrs: false });

    expect(mentions.map((m) => m.prNumber)).toEqual([10]);
    expect(calls.stateReads.toSorted()).toEqual([20, 30]);
  });

  test('retries transient 502s and skips a PR that keeps returning 502 without aborting the poll', async () => {
    const { octokit } = client();
    const warnings: string[] = [];
    let pr20Attempts = 0;
    const origListReviewComments = octokit.rest.pulls.listReviewComments;
    octokit.rest.pulls.listReviewComments = async (params) => {
      if (params.pull_number === 20) {
        pr20Attempts++;
        if (pr20Attempts === 1) throw Object.assign(new Error('Bad Gateway'), { status: 502 });
      }
      if (params.pull_number === 30) {
        throw Object.assign(new Error('Bad Gateway'), { status: 502 });
      }
      return origListReviewComments(params);
    };

    const mentions = await poll(octokit, {
      maxCommentAgeMinutes: 1440,
      logger: { warn: (msg: string) => warnings.push(msg) },
    });

    expect(pr20Attempts).toBe(2);
    expect(mentions.map((m) => m.prNumber).toSorted()).toEqual([10, 20]);
    expect(warnings).toEqual(['Skipping o/r#30 after GitHub server error: Bad Gateway']);
  });
});
