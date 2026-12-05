import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config/loader.ts';
import type { CiStatusReport } from '../src/evidence/types.ts';
import type { HeadCi } from '../src/github/ci-status.ts';
import { loadSeenState, runWatcherOnce, type WatcherOctokit } from '../src/github/watcher.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const failureReason = 'ContactTest::testLookup failed while exercising the changed lookup.';
const firstHead = '1'.repeat(40);
const nextHead = '2'.repeat(40);

function setup(classification: 'relevant' | 'unknown' | 'flaky') {
  const dir = mkdtempSync(join(tmpdir(), 'civireview-ci-triage-'));
  dirs.push(dir);
  const notices: string[] = [];
  const retried: string[] = [];
  const triaged: string[] = [];
  const reviews: string[] = [];
  let headSha = firstHead;
  let build = 1;
  let state: HeadCi['state'] = 'failure';
  let retryFailure: 'refused' | 'unconfirmed' | undefined;
  let retryAvailable = true;
  let triageUnavailable = false;
  let reactions = 0;
  let markedRead = 0;
  const lastModified = 'Thu, 01 Jan 2026 12:00:00 GMT';
  const statePath = join(dir, 'seen.json');
  const octokit: WatcherOctokit = {
    rest: {
      search: {
        async issuesAndPullRequests() {
          return { data: { items: [{ number: 123 }] } };
        },
      },
      issues: {
        async listCommentsForRepo() {
          return { data: [] };
        },
        async listComments() {
          return {
            data: [
              { id: 100, body: '@civireview', user: { login: 'maint' } },
              ...notices.map((body, index) => ({
                id: index + 101,
                body,
                user: { login: 'civireview' },
              })),
            ],
          };
        },
        async createComment({ body }) {
          notices.push(body);
          return {};
        },
      },
      pulls: {
        async get() {
          return { data: { head: { sha: headSha } } };
        },
        async listReviews() {
          return { data: [] };
        },
        async listReviewCommentsForRepo() {
          return { data: [] };
        },
        async listReviewComments() {
          return { data: [] };
        },
        async createReview() {
          throw new Error('Unexpected published review');
        },
        async createReplyForReviewComment() {
          throw new Error('Unexpected inline reply');
        },
      },
      reactions: {
        async createForIssueComment() {
          reactions++;
        },
      },
      activity: {
        async listNotificationsForAuthenticatedUser({ headers }) {
          if (headers?.['If-Modified-Since'] === lastModified) return { status: 304, data: [] };
          return {
            status: 200,
            headers: { 'last-modified': lastModified },
            data: [
              {
                id: '10',
                reason: 'mention',
                repository: { full_name: 'civicrm/civicrm-core' },
                subject: {
                  type: 'PullRequest',
                  url: 'https://api.github.com/repos/civicrm/civicrm-core/pulls/123',
                },
              },
            ],
          };
        },
        async markThreadAsRead() {
          markedRead++;
        },
      },
    },
  };
  const pass = (options: { checkOnly?: boolean; dryRun?: boolean } = {}) =>
    runWatcherOnce({
      mode: 'notifications',
      repos: ['civicrm/civicrm-core'],
      allowedAuthors: ['maint'],
      statePath,
      config: { ...loadConfig(dir), botLogin: 'civireview' },
      repoRoot: dir,
      octokit,
      waitForCi: true,
      onProcessMention: async () => {
        reviews.push(headSha);
      },
      deps: {
        readHeadCi: async () => ({
          headSha,
          state,
          failureId: state === 'failure' ? 'failure-' + build : undefined,
          statuses: [
            {
              source: 'status',
              context: 'CiviCRM-PR',
              state: state === 'waiting' ? 'pending' : state,
              targetUrl: `https://test.civicrm.org/duderino/batch/CiviCRM-PR/${build}`,
            },
          ],
        }),
        fetchCiPatch: async () => 'diff --git a/CRM/Contact.php b/CRM/Contact.php',
        fetchJenkinsStatus: async ({ onRetryAvailable }): Promise<CiStatusReport> => {
          if (retryAvailable)
            onRetryAvailable?.(async () => {
              if (retryFailure) {
                const definitelyRefused = retryFailure === 'refused';
                retryFailure = undefined;
                throw Object.assign(new Error('Retry failed'), { definitelyRefused });
              }
              retried.push(headSha);
            });
          return {
            failureEvidenceComplete: true,
            overallState: 'failure',
            checks: [{ name: 'CiviCRM-PR', state: 'failure' }],
            jenkinsFailedTests: ['ContactTest::testLookup'],
            summary: 'One failed test',
          };
        },
        triageCiFailure: async ({ report }) => {
          triaged.push(...report.jenkinsFailedTests);
          if (triageUnavailable) throw new Error('Model unavailable');
          return { classification, reason: failureReason, estimatedUsd: 0.001 };
        },
      },
      ...options,
    });
  return {
    pass,
    forgetWorkerState() {
      rmSync(statePath, { force: true });
    },
    rejectPost() {
      retryFailure = 'refused';
    },
    timeoutPost() {
      retryFailure = 'unconfirmed';
    },
    noTaskAction() {
      retryAvailable = false;
    },
    disableTriage(value = true) {
      triageUnavailable = value;
    },
    notices,
    retried,
    triaged,
    reviews,
    reactions: () => reactions,
    markedRead: () => markedRead,
    persisted: () => loadSeenState(statePath),
    setState(value: HeadCi['state']) {
      state = value;
    },
    setBuild(value: number) {
      build = value;
    },
    setHead(value: string) {
      headSha = value;
    },
  };
}

for (const classification of ['relevant', 'unknown'] as const) {
  test(`${classification} failure posts one indication and waits for green on the same mention`, async () => {
    const run = setup(classification);
    await run.pass();
    await run.pass();
    expect(run.notices).toHaveLength(1);
    expect(run.notices[0]).toContain(failureReason);
    expect(run.retried).toEqual([]);
    expect(run.markedRead()).toBe(0);
    expect(run.persisted().lastModified).toBeUndefined();
    expect(run.triaged).toEqual(['ContactTest::testLookup']);
    expect(run.reviews).toEqual([]);
    run.setState('success');
    await run.pass();
    await run.pass();
    expect(run.reviews).toEqual([firstHead]);
    expect(run.markedRead()).toBe(1);
    expect(run.persisted().lastModified).toBeDefined();
  });
}

test('retries once per head even when the new build also fails, then reviews only after green', async () => {
  const run = setup('flaky');
  await run.pass();
  await run.pass();
  expect(run.retried).toHaveLength(1);
  expect(run.triaged).toHaveLength(1);

  run.setState('waiting');
  await run.pass();
  run.setBuild(2);
  run.setState('failure');
  await run.pass();
  await run.pass();
  expect(run.retried).toHaveLength(1);
  expect(run.reviews).toEqual([]);

  run.setHead(nextHead);
  run.setBuild(3);
  await run.pass();
  await run.pass();
  expect(run.retried).toHaveLength(2);
  run.setState('success');
  await run.pass();
  expect(run.reviews).toEqual([nextHead]);
});

test('preview and dry-run leave the real flaky retry available', async () => {
  const run = setup('flaky');
  expect((await run.pass({ checkOnly: true })).pending).toHaveLength(1);
  expect(run.triaged).toHaveLength(0);
  await run.pass({ dryRun: true });
  expect(run.notices).toEqual([]);
  expect(run.reactions()).toBe(0);
  expect(run.retried).toEqual([]);
  expect(run.reviews).toEqual([]);
  await run.pass();
  expect(run.retried).toHaveLength(1);
});

test('a definite refusal of the task retry leaves the retry available', async () => {
  const run = setup('flaky');
  run.rejectPost();
  expect((await run.pass()).failed).toHaveLength(1);
  await run.pass();
  await run.pass();
  expect(run.notices).toEqual([]);
  expect(run.retried).toEqual([firstHead]);
});

test('exhausting triage attempts preserves the full review request until green', async () => {
  const run = setup('relevant');
  run.disableTriage();
  for (let attempt = 0; attempt < 3; attempt++) expect((await run.pass()).failed).toHaveLength(1);
  expect((await run.pass()).waitingForCi).toHaveLength(1);
  run.setState('success');
  await run.pass();
  expect(run.reviews).toEqual([firstHead]);
});

test('an unconfirmed submission consumes the head retry and still allows review after green', async () => {
  const run = setup('flaky');
  run.timeoutPost();
  expect((await run.pass()).failed).toHaveLength(1);
  await run.pass();
  expect(run.triaged).toHaveLength(1);
  expect(run.retried).toEqual([]);
  await run.pass();
  expect(run.notices).toHaveLength(1);
  expect(run.notices[0]).toContain('could not confirm');
  run.setState('success');
  await run.pass();
  expect(run.reviews).toEqual([firstHead]);
});

test('missing task actions produce an assessment and preserve the queued review', async () => {
  const run = setup('flaky');
  run.noTaskAction();
  await run.pass();
  expect(run.retried).toEqual([]);
  expect(run.notices[0]).toContain('intermittent');
  expect(run.reviews).toEqual([]);
});

test('the last triage attempt preserves an unconfirmed retry across a new status', async () => {
  const run = setup('flaky');
  run.disableTriage();
  await run.pass();
  await run.pass();
  run.disableTriage(false);
  run.timeoutPost();
  expect((await run.pass()).failed).toHaveLength(1);
  run.setBuild(2);
  await run.pass();
  expect(run.notices).toHaveLength(1);
  expect(run.notices[0]).toContain('could not confirm');
  expect(run.retried).toEqual([]);
  run.setState('success');
  await run.pass();
  expect(run.reviews).toEqual([firstHead]);
});

test('a posted assessment survives loss of the local state without repeating the model call or comment', async () => {
  const run = setup('relevant');
  await run.pass();
  run.forgetWorkerState();
  await run.pass();
  expect(run.notices).toHaveLength(1);
  expect(run.triaged).toHaveLength(1);
  run.setState('success');
  await run.pass();
  expect(run.reviews).toEqual([firstHead]);
});
