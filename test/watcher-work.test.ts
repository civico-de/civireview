import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { loadConfig } from '../src/config/loader.ts';
import { createRunnerRegistry, runStage } from '../src/runners/registry.ts';
import {
  loadSeenState,
  runWatcherOnce,
  saveSeenState,
  type WatcherOctokit,
  type WatcherOptions,
} from '../src/github/watcher.ts';
import { parseWorkItem, summarizeWatchPass, type WatchWorkItem } from '../src/github/watch-work.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'civireview-work-'));
  dirs.push(dir);
  const poll = join(dir, 'poll.json');
  const worker = join(dir, 'worker.json');
  const repoFullName = 'example/repo';
  const workItem: WatchWorkItem = {
    repoFullName,
    prNumber: 12,
    commentId: 12,
    commentKind: 'issue_comment',
    kind: 'review',
    headSha: 'head12',
    threadId: '112',
  };
  const calls: string[] = [];
  let author = 'maint';
  let changedState: 'success' | 'failure' | undefined;
  let changedHead = false;
  const comment = (id: number) => ({
    id,
    body: '@civireview',
    user: { login: author },
    html_url: `https://github.com/${repoFullName}/pull/${id}#issuecomment-${id}`,
  });
  const api = {
    activity: {
      async listNotificationsForAuthenticatedUser({
        headers,
      }: {
        headers?: Record<string, string>;
      }) {
        calls.push('notifications');
        if (headers?.['If-Modified-Since'] === 'last') return { status: 304, data: [] };
        return {
          status: 200,
          headers: { 'last-modified': 'last' },
          data: [10, 11, 12].map((id) => ({
            id: String(100 + id),
            reason: 'mention',
            repository: { full_name: repoFullName },
            subject: {
              type: 'PullRequest',
              url: `https://api.github.com/repos/example/repo/pulls/${id}`,
            },
          })),
        };
      },
      async markThreadAsRead({ thread_id }: { thread_id: string }) {
        calls.push('read:' + thread_id);
      },
    },
    issues: {
      async listComments({ issue_number }: { issue_number: number }) {
        calls.push('pr:' + issue_number);
        return { data: [comment(issue_number)] };
      },
      async getComment({ comment_id }: { comment_id: number }) {
        return { data: comment(comment_id) };
      },
      async createComment() {
        calls.push('notice');
      },
    },
    pulls: {
      async listReviewComments() {
        return { data: [] };
      },
    },
  };
  const options: WatcherOptions = {
    mode: 'notifications' as const,
    repos: [repoFullName],
    allowedAuthors: ['maint'],
    repoRoot: dir,
    config: loadConfig(dir),
    statePath: poll,
    waitForCi: true,
    octokit: { rest: api } as unknown as WatcherOctokit,
    deps: {
      readHeadCi: async (_: unknown, { prNumber }: { prNumber: number }) => ({
        headSha: changedHead ? 'new' : 'head' + prNumber,
        state:
          changedState ?? (prNumber === 10 ? 'waiting' : prNumber === 11 ? 'failure' : 'success'),
        failureId: prNumber === 11 || changedState === 'failure' ? 'fail' : undefined,
        statuses: [],
      }),
    },
    onProcessMention: async ({ commentId }: { commentId: number }) => {
      calls.push('review:' + commentId);
      return { estimatedUsd: 0.42 };
    },
  };
  return {
    options,
    workItem,
    poll,
    worker,
    calls,
    setAuthor: (v: string) => {
      author = v;
    },
    setState: (v: 'success' | 'failure') => {
      changedState = v;
    },
    newHead: () => {
      changedHead = true;
    },
  };
}

test('planning stores the queue and cursor, restores notification identities on 304 and separates ready PRs', async () => {
  const s = setup();
  await runWatcherOnce({ ...s.options, planWork: true, dryRun: true });
  expect(existsSync(s.poll)).toBe(false);
  const first = await runWatcherOnce({ ...s.options, planWork: true });
  expect(first.work.map(({ prNumber, kind, threadId }) => [prNumber, kind, threadId])).toEqual([
    [11, 'triage', '111'],
    [12, 'review', '112'],
  ]);
  expect(first.waitingForCi.map((m) => m.prNumber)).toEqual([10]);
  const stored = loadSeenState(s.poll);
  expect(Object.keys(stored.ciQueue!)).toHaveLength(3);
  expect(stored.lastModified).toBe('last');
  stored.ciActions = { 'example/repo#11@head11': { failureId: 'fail', retried: true } };
  saveSeenState(s.poll, stored);
  const second = await runWatcherOnce({ ...s.options, planWork: true });
  expect(second.work).toEqual([s.workItem]);
  expect(second.waitingForCi).toHaveLength(2);
  expect(s.calls).not.toContain('review:12');
  const throttled = await runWatcherOnce({ ...s.options, planWork: true, maxReviewsPerHour: 0 });
  expect(throttled.throttled).toHaveLength(1);
  expect(Object.keys(loadSeenState(s.poll).ciQueue!)).toHaveLength(3);
});

test('one worker targets just its requested comment and reports invocation costs once', async () => {
  const s = setup();
  saveSeenState(s.worker, {
    seenCommentKeys: [],
    ciQueue: { 'example/repo#11': { ...s.workItem, prNumber: 11, commentId: 11 } },
  });
  const options = { ...s.options, statePath: s.worker, workItem: s.workItem };
  const dry = summarizeWatchPass(await runWatcherOnce({ ...options, dryRun: true }));
  expect(dry.estimatedUsd).toBe(0.42);
  expect(loadSeenState(s.worker).recentRuns).toEqual([]);
  const result = summarizeWatchPass(await runWatcherOnce(options));
  expect(result).toMatchObject({
    processedCount: 1,
    failedCount: 0,
    drained: true,
    estimatedUsd: 0.42,
  });
  expect(result.runs).toHaveLength(1);
  expect(s.calls).toEqual(['pr:12', 'review:12', 'pr:12', 'review:12', 'read:112']);
  expect(Object.keys(loadSeenState(s.worker).ciQueue!)).toEqual(['example/repo#11']);
  const duplicate = summarizeWatchPass(await runWatcherOnce(options));
  expect(duplicate).toMatchObject({ drained: true, estimatedUsd: 0, runs: [] });
});

test('worker reauthorizes the target, rejects mismatched PR and defers when phase or head changes', async () => {
  const s = setup();
  const pass = (workItem: WatchWorkItem) =>
    runWatcherOnce({ ...s.options, workItem, statePath: s.worker });
  s.setAuthor('other');
  expect((await pass(s.workItem)).outcome?.drained).toBe(true);
  s.setAuthor('maint');
  expect((await pass({ ...s.workItem, prNumber: 13 })).outcome?.drained).toBe(true);
  expect((await pass({ ...s.workItem, kind: 'triage' })).waitingForCi).toHaveLength(1);
  s.setState('failure');
  expect((await pass(s.workItem)).waitingForCi).toHaveLength(1);
  s.setState('success');
  s.newHead();
  expect((await pass(s.workItem)).outcome?.drained).toBe(false);
  expect(s.calls.some((c) => c.startsWith('review:'))).toBe(false);
  expect(s.calls).not.toContain('notifications');
  expect(() => parseWorkItem(JSON.stringify({ ...s.workItem, prNumber: -1 }))).toThrow();
});

test('a worker failure returns its accounting entry and preserves the request for another poll', async () => {
  const s = setup();
  const result = summarizeWatchPass(
    await runWatcherOnce({
      ...s.options,
      statePath: s.worker,
      workItem: s.workItem,
      onProcessMention: async () => {
        throw new Error('test failure');
      },
    }),
  );
  expect(result).toMatchObject({
    failedCount: 1,
    drained: false,
    failedAttempts: 1,
    processedCount: 0,
  });
  expect(result.runs).toHaveLength(1);
});

test('a worker reports why its attempt failed and when it gave the mention up', async () => {
  const s = setup();
  const provider = {
    providers: ['anthropic' as const],
    run: async () => {
      throw new Error('The operation timed out.');
    },
  };
  const options = {
    ...s.options,
    statePath: s.worker,
    workItem: s.workItem,
    onProcessMention: async () => {
      await runStage(
        {
          stage: 'verifier',
          model: 'anthropic:claude-sonnet-5-5',
          cwd: s.options.repoRoot,
          systemPrompt: '',
          userPrompt: '',
          schema: z.object({}),
        },
        createRunnerRegistry({ anthropic: provider }),
      );
    },
  };
  const failures = [];
  for (let attempt = 0; attempt < 3; attempt++)
    failures.push(summarizeWatchPass(await runWatcherOnce(options)).failure);
  const reason = 'verifier: The operation timed out.';
  expect(failures).toEqual([
    { reason, givenUp: false },
    { reason, givenUp: false },
    { reason, givenUp: true },
  ]);
  const later = summarizeWatchPass(await runWatcherOnce(options));
  expect(later.failure).toBeUndefined();
});
