import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config/loader.ts';
import type { CiStatusReport } from '../src/evidence/types.ts';
import type { HeadCi } from '../src/github/ci-status.ts';
import {
  GIVE_UP_NOTICE,
  loadSeenState,
  runWatcherOnce,
  type WatcherOctokit,
  type WatcherOptions,
} from '../src/github/watcher.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const failureReason = 'ContactTest::testLookup failed while exercising the changed lookup.';
const firstHead = '1'.repeat(40);
const nextHead = '2'.repeat(40);

function setup(classification: 'relevant' | 'unknown' | 'flaky', initialCommand = '@civireview') {
  const dir = mkdtempSync(join(tmpdir(), 'civireview-ci-triage-'));
  dirs.push(dir);
  const notices: string[] = [];
  const edits: number[] = [];
  const comments: Array<{
    id: number;
    body: string;
    user: { login: string };
    html_url?: string;
  }> = [
    {
      id: 100,
      body: initialCommand,
      user: { login: 'maint' },
      html_url: 'https://github.com/civicrm/civicrm-core/pull/123#issuecomment-100',
    },
  ];
  const retried: string[] = [];
  const triaged: string[] = [];
  const reviews: string[] = [];
  let headSha = firstHead;
  let build = 1;
  let state: HeadCi['state'] = 'failure';
  let silent = false;
  let retryFailure: 'refused' | 'unconfirmed' | undefined;
  let retryAvailable = true;
  let triageUnavailable = false;
  let reviewUnavailable = false;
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
        async getComment({ comment_id }) {
          const comment = comments.find((c) => c.id === comment_id);
          if (!comment) throw Object.assign(new Error('Comment missing'), { status: 404 });
          return { data: comment };
        },
        async listComments() {
          return {
            data: [
              ...comments,
              ...notices.map((body, index) => ({
                id: index + 101,
                body,
                user: { login: 'civireview' },
              })),
            ],
          };
        },
        async updateComment({ comment_id, body }: { comment_id: number; body: string }) {
          edits.push(comment_id);
          notices[comment_id - 101] = body;
          return {};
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
  const pass = (
    options: Pick<
      WatcherOptions,
      'checkOnly' | 'dryRun' | 'planWork' | 'workItem' | 'now' | 'retry'
    > = {},
  ) =>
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
        if (reviewUnavailable) throw new Error('Model unavailable');
        reviews.push(headSha);
      },
      deps: {
        readHeadCi: async () =>
          silent
            ? { headSha, state: 'waiting' as const, statuses: [], silent: true }
            : {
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
              },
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
    disableReview(value = true) {
      reviewUnavailable = value;
    },
    notices,
    edits,
    comments,
    setClassification(value: typeof classification) {
      classification = value;
    },
    retried,
    triaged,
    reviews,
    reactions: () => reactions,
    markedRead: () => markedRead,
    persisted: () => loadSeenState(statePath),
    setState(value: HeadCi['state']) {
      state = value;
    },
    setSilent(value: boolean) {
      silent = value;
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

test('--retry runs a given-up triage once more and keeps the review waiting', async () => {
  const run = setup('relevant');
  run.disableTriage();
  for (let attempt = 0; attempt < 3; attempt++) await run.pass();
  expect((await run.pass()).waitingForCi).toHaveLength(1);
  expect(run.triaged).toHaveLength(3);

  run.disableTriage(false);
  await run.pass({ retry: 'civicrm/civicrm-core#100' });
  expect(run.triaged).toHaveLength(4);
  expect(run.notices).toHaveLength(1);
  expect(run.notices[0]).toContain(failureReason);
  expect(Object.values(run.persisted().ciActions ?? {})[0]?.retryTriage).toBeUndefined();

  expect((await run.pass()).waitingForCi).toHaveLength(1);
  expect(run.triaged).toHaveLength(4);
  run.setState('success');
  await run.pass();
  expect(run.reviews).toEqual([firstHead]);
});

test('--retry gives up a retried triage again after three more failures instead of looping', async () => {
  const run = setup('relevant');
  run.disableTriage();
  for (let attempt = 0; attempt < 3; attempt++) await run.pass();
  await run.pass({ retry: 'civicrm/civicrm-core#100' });
  for (let attempt = 0; attempt < 4; attempt++) await run.pass();
  expect(run.triaged).toHaveLength(6);
  expect(run.persisted().failedAttempts).toEqual({});
});

test('--retry rejects an unknown comment and a malformed target', async () => {
  const run = setup('relevant');
  await expect(run.pass({ retry: 'civicrm/civicrm-core#999' })).rejects.toThrow(
    'is neither waiting for CI nor processed',
  );
  await expect(run.pass({ retry: 'civicrm-core#100' })).rejects.toThrow(
    '--retry expects owner/repo#commentId',
  );
});

test('--retry resets the attempts of a failed review that is still queued', async () => {
  const run = setup('relevant');
  run.setState('success');
  run.disableReview();
  for (let attempt = 0; attempt < 2; attempt++) expect((await run.pass()).failed).toHaveLength(1);

  expect((await run.pass({ retry: 'civicrm/civicrm-core#100' })).failed).toHaveLength(1);
  expect((await run.pass()).failed).toHaveLength(1);
  expect(run.persisted().seenCommentKeys).not.toContain('civicrm/civicrm-core#100');

  run.disableReview(false);
  await run.pass();
  expect(run.reviews).toEqual([firstHead]);
});

test('--retry queues a given-up review again, which then runs once', async () => {
  const run = setup('relevant');
  run.setState('success');
  run.disableReview();
  for (let attempt = 0; attempt < 3; attempt++) expect((await run.pass()).failed).toHaveLength(1);
  expect(run.persisted().seenCommentKeys).toContain('civicrm/civicrm-core#100');
  await run.pass();
  expect(run.reviews).toEqual([]);

  run.disableReview(false);
  await run.pass({ retry: 'civicrm/civicrm-core#100' });
  expect(run.reviews).toEqual([firstHead]);
  await run.pass();
  expect(run.reviews).toEqual([firstHead]);
  expect(run.persisted().seenCommentKeys).toContain('civicrm/civicrm-core#100');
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

test('retriage edits the existing assessment once and leaves the original review waiting for green', async () => {
  const run = setup('unknown');
  await run.pass();
  expect(run.notices[0]).toContain('do not establish');

  // A copied marker has no authority over the bot's own assessment.
  run.comments.push({ id: 190, body: run.notices[0]!, user: { login: 'someone' } });
  run.comments.push({ id: 200, body: '@civireview retriage', user: { login: 'maint' } });
  run.setClassification('flaky');
  const plan = await run.pass({ planWork: true });
  expect(plan.work.map(({ kind, commentId }) => [kind, commentId])).toEqual([['triage', 200]]);
  const worker = await run.pass({ workItem: plan.work[0]! });
  expect(worker.outcome?.drained).toBe(true);
  await run.pass();
  expect(run.triaged).toHaveLength(2);
  expect(run.edits).toEqual([101]);
  expect(run.notices).toHaveLength(1);
  expect(run.notices[0]).toContain('intermittent');
  expect(run.retried).toEqual([]);
  expect(run.reviews).toEqual([]);

  run.setState('success');
  await run.pass();
  expect(run.reviews).toEqual([firstHead]);
});

test('a standalone retriage request on green CI posts a short notice once and never starts a full review', async () => {
  const run = setup('relevant', '@civireview retriage');
  run.setState('success');
  await run.pass();
  await run.pass();
  expect(run.reviews).toEqual([]);
  expect(run.triaged).toEqual([]);
  expect(run.retried).toEqual([]);
  expect(run.notices).toHaveLength(1);
  expect(run.notices[0]).toContain('CI is green on `1111111`');
  expect(run.notices[0]).toContain('without `retriage`');
  expect(run.notices[0]).not.toContain('@civireview');

  // Local state loss must not duplicate the notice.
  run.forgetWorkerState();
  await run.pass();
  expect(run.notices).toHaveLength(1);
});

test('a retriage request queued while CI runs replies once CI turns green in planWork mode', async () => {
  const run = setup('relevant', '@civireview retriage');
  run.setState('waiting');
  const waitingPlan = await run.pass({ planWork: true });
  expect(waitingPlan.waitingForCi).toHaveLength(1);
  expect(waitingPlan.work).toEqual([]);
  expect(run.notices).toEqual([]);

  run.setState('success');
  const greenPlan = await run.pass({ planWork: true });
  expect(greenPlan.work).toEqual([]);
  expect(greenPlan.processed).toHaveLength(1);
  expect(run.notices).toHaveLength(1);
  expect(run.notices[0]).toContain('CI is green on `1111111`');
  expect(run.reviews).toEqual([]);
});

test('a retriage worker recovers its completed edit from the PR after local state loss', async () => {
  const run = setup('unknown');
  await run.pass();
  run.comments.push({ id: 200, body: '@civireview retriage', user: { login: 'maint' } });
  run.setClassification('relevant');
  const [workItem] = (await run.pass({ planWork: true })).work;
  expect(workItem?.kind).toBe('triage');
  await run.pass({ workItem: workItem! });
  run.forgetWorkerState();
  const recovered = await run.pass({ workItem: workItem! });
  expect(recovered.outcome?.drained).toBe(true);
  expect(run.edits).toEqual([101]);
  expect(run.triaged).toHaveLength(2);
  expect(run.notices).toHaveLength(1);
});

test('three retriage errors drain only that request and preserve the ordinary CI queue', async () => {
  const run = setup('unknown');
  await run.pass();
  run.comments.push({ id: 200, body: '@civireview retriage', user: { login: 'maint' } });
  const [workItem] = (await run.pass({ planWork: true })).work;
  expect(workItem?.kind).toBe('triage');
  run.disableTriage();
  for (let attempt = 1; attempt <= 3; attempt++) {
    const result = await run.pass({ workItem: workItem! });
    expect(result.failed).toHaveLength(1);
    expect(result.outcome?.drained).toBe(attempt === 3);
  }
  expect((await run.pass({ planWork: true })).work).toEqual([]);
  expect(run.notices).toHaveLength(2);
  expect(run.notices[1]).toBe(GIVE_UP_NOTICE);
  expect(run.edits).toEqual([]);
  expect(run.retried).toEqual([]);
  run.setState('success');
  await run.pass();
  expect(run.reviews).toEqual([firstHead]);
});

test('retriage updates an unconfirmed retry notice after its pending flag was cleared', async () => {
  const run = setup('flaky');
  run.timeoutPost();
  expect((await run.pass()).failed).toHaveLength(1);
  await run.pass();
  expect(run.notices[0]).toContain('could not confirm');
  expect(run.persisted().ciActions?.['civicrm/civicrm-core#123@' + firstHead]).toEqual({
    failureId: 'failure-1',
    retried: true,
  });

  run.comments.push({ id: 200, body: '@civireview retriage', user: { login: 'maint' } });
  const [workItem] = (await run.pass({ planWork: true })).work;
  expect(workItem?.kind).toBe('triage');
  expect((await run.pass({ workItem: workItem! })).outcome?.drained).toBe(true);
  await run.pass();
  expect(run.triaged).toHaveLength(2);
  expect(run.edits).toEqual([101]);
  expect(run.notices).toHaveLength(1);
  expect(run.notices[0]).toContain('intermittent');
  expect(run.retried).toEqual([]);
});

test('a head that stays without any CI result for 60 minutes gets one notice', async () => {
  const run = setup('unknown');
  const t0 = Date.parse('2026-01-01T12:00:00Z');
  const at = (minutes: number) => () => t0 + minutes * 60_000;
  run.setSilent(true);
  run.setState('waiting');
  await run.pass({ now: at(0) });
  await run.pass({ now: at(59) });
  await run.pass({ now: at(61), dryRun: true });
  expect(run.notices).toEqual([]);
  await run.pass({ now: at(61) });
  await run.pass({ now: at(70), planWork: true });
  expect(run.notices).toHaveLength(1);
  expect(run.notices[0]).toContain('`CiviCRM-PR` tests have not reported on `1111111`');
  expect(run.notices[0]).toEndWith(`<!-- civireview:ci-silent ${firstHead} -->`);
  run.setHead(nextHead);
  await run.pass({ now: at(75) });
  expect(run.notices).toHaveLength(1);
  await run.pass({ now: at(136) });
  expect(run.notices).toHaveLength(2);
  expect(run.reviews).toEqual([]);
  run.setSilent(false);
  run.setState('success');
  await run.pass({ now: at(140) });
  expect(run.reviews).toEqual([nextHead]);
});

test('a running CI build posts no waiting notice', async () => {
  const run = setup('unknown');
  const t0 = Date.parse('2026-01-01T12:00:00Z');
  run.setState('waiting');
  await run.pass({ now: () => t0 });
  await run.pass({ now: () => t0 + 120 * 60_000 });
  expect(run.notices).toEqual([]);
});

test('two waiting mentions on one PR share a single notice in the same pass', async () => {
  const run = setup('unknown');
  const t0 = Date.parse('2026-01-01T12:00:00Z');
  run.comments.push({ id: 50, body: '@civireview', user: { login: 'maint' } });
  run.setSilent(true);
  run.setState('waiting');
  await run.pass({ now: () => t0, planWork: true });
  await run.pass({ now: () => t0 + 61 * 60_000, planWork: true });
  expect(run.notices).toHaveLength(1);
});
