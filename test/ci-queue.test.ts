import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rememberCiMention, restoreCiQueue } from '../src/github/ci-queue.ts';
import {
  loadSeenState,
  saveSeenState,
  type SeenState,
  type WatcherMention,
  type WatcherOctokit,
} from '../src/github/watcher-auth.ts';

const mention = {
  repoFullName: 'example/repo',
  owner: 'example',
  repo: 'repo',
  prNumber: 8,
  commentId: 7,
  commentKind: 'issue_comment',
} as WatcherMention;
const key = 'example/repo#7';
const comment = {
  id: 7,
  user: { login: 'author' },
  body: '@civireview --full',
  created_at: '2020-01-01T00:00:00Z',
};
function setup() {
  const state: SeenState = { seenCommentKeys: [] };
  rememberCiMention(state, mention);
  const api = {
    rest: {
      issues: { getComment: async () => ({ data: { ...comment } }) },
      pulls: { get: async () => ({ data: { state: 'open' } }) },
    },
  };
  return {
    api,
    opts: {
      state,
      mentions: [] as WatcherMention[],
      octokit: api as unknown as WatcherOctokit,
      repos: ['example/repo'],
      trigger: '@civireview',
      policy: { allowedAuthors: ['author'] },
      seenKeys: new Set<string>(),
      includeClosedPrs: false,
    },
  };
}
test('reloads old deferred requests and removes the persisted job after completion', async () => {
  const { opts } = setup();
  const dir = mkdtempSync(join(tmpdir(), 'queue-'));
  const file = join(dir, 'state.json');
  try {
    saveSeenState(file, opts.state);
    opts.state = loadSeenState(file);
    const [restored] = await restoreCiQueue(opts);
    expect(restored?.flags.full).toBe(true);
    expect(restored?.commentId).toBe(7);
    opts.state.seenCommentKeys.push(key);
    saveSeenState(file, opts.state);
    expect(loadSeenState(file).ciQueue).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true });
  }
});
test('removes withdrawn, unauthorized, closed or filtered requests', async () => {
  for (const reason of ['edited', 'author', 'closed', 'repo', 'deleted']) {
    const { api, opts } = setup();
    if (reason === 'edited')
      api.rest.issues.getComment = async () => ({ data: { ...comment, body: 'cancelled' } });
    if (reason === 'author') opts.policy.allowedAuthors = ['other'];
    if (reason === 'closed') api.rest.pulls.get = async () => ({ data: { state: 'closed' } });
    if (reason === 'repo') opts.repos = ['other/repo'];
    if (reason === 'deleted')
      api.rest.issues.getComment = async () => {
        throw Object.assign(new Error('missing'), { status: 404 });
      };
    expect(await restoreCiQueue(opts)).toEqual([]);
    expect(Object.keys(opts.state.ciQueue ?? {})).toHaveLength(0);
  }
});
test('retains the job after a transient GitHub error and avoids duplicate discovered mentions', async () => {
  const { api, opts } = setup();
  api.rest.issues.getComment = async () => {
    throw new Error('Network failed');
  };
  expect(await restoreCiQueue(opts)).toEqual([]);
  expect(opts.state.ciQueue?.[key]).toBeDefined();
  opts.mentions = [mention];
  expect(await restoreCiQueue(opts)).toEqual([mention]);
});
