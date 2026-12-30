import { expect, test } from 'bun:test';
import {
  makeWorkerReceipt,
  prepareWorkerState,
  projectWorkerState,
} from '../scripts/watch-worker-state.ts';

const item = {
  repoFullName: 'CiviCRM/civicrm-core',
  prNumber: 1,
  headSha: 'head',
  commentId: 42,
  commentKind: 'issue_comment' as const,
};
const key = 'civicrm/civicrm-core#42';
const pr = 'civicrm/civicrm-core#1@head';
const state = {
  seenCommentKeys: [key, 'other/repo#42'],
  ciActions: {
    [pr]: { failureId: 'f', retried: true },
    'civicrm/civicrm-core#11@head': { failureId: 'other', retried: false },
  },
  ciQueue: { [key]: item },
  failedAttempts: { [key]: 1, 'other/repo#42': 2 },
};

test('only the targeted comment and PR history travel between poll and worker', () => {
  expect(projectWorkerState(state, item)).toEqual({
    seenCommentKeys: [key],
    ciActions: { [pr]: state.ciActions[pr] },
    ciQueue: { [key]: item },
    failedAttempts: { [key]: 1 },
  });
  expect(
    prepareWorkerState({ seenCommentKeys: [], failedAttempts: { [key]: 2 } }, item, state)
      .failedAttempts,
  ).toEqual({ [key]: 2 });
});
test('stale worker counts cannot lower coordinator failure counts', () => {
  const restored = prepareWorkerState(state, item, {
    seenCommentKeys: [],
    failedAttempts: { [key]: 3 },
  });
  expect(restored.failedAttempts).toEqual({ [key]: 3, 'other/repo#42': 2 });
});
test("an operator retry clears the worker's own record of a given-up mention", () => {
  const given = { seenCommentKeys: [key, 'other/repo#7'], failedAttempts: { [key]: 2 } };
  const restored = prepareWorkerState(given, item, { seenCommentKeys: [], retryKeys: [key] });
  expect(restored.seenCommentKeys).toEqual(['other/repo#7']);
  expect(restored.failedAttempts).toEqual({});
  expect(restored.retryKeys).toEqual([key]);
  const plain = prepareWorkerState({ ...given, retryKeys: [key] }, item, { seenCommentKeys: [] });
  expect(plain.seenCommentKeys).toContain(key);
  expect(plain.retryKeys).toBeUndefined();
});

test("a triage retry requested by the poller replaces the worker's given-up record", () => {
  const local = { failureId: 'f', retried: false };
  const requested = { ...local, retryTriage: true };
  const restored = prepareWorkerState({ seenCommentKeys: [], ciActions: { [pr]: local } }, item, {
    seenCommentKeys: [],
    ciActions: { [pr]: requested },
  });
  expect(restored.ciActions?.[pr]).toEqual(requested);
});

test('receipts preserve a zero-cost recheck and reject incomplete or unrelated results', () => {
  const result = { estimatedUsd: 0, runs: [], drained: false };
  expect(makeWorkerReceipt(state, item, result)).toEqual({
    usd: 0,
    runs: [],
    drained: false,
    state: projectWorkerState(state, item),
  });
  expect(() => makeWorkerReceipt(state, item, {})).toThrow();
  expect(() =>
    makeWorkerReceipt(state, item, {
      ...result,
      runs: [
        {
          at: new Date().toISOString(),
          kind: 'review',
          repo: 'another/repo',
          prNumber: 1,
          commentId: 42,
        },
      ],
    }),
  ).toThrow('different request');
});

test('a stale PR cache cannot drop an acknowledged CI retry, and a lost receipt preserves the local reservation', () => {
  const submitted = { failureId: 'new', retried: true };
  const old = { failureId: 'old', retried: false };
  for (const [local, known] of [
    [submitted, old],
    [old, submitted],
  ] as const) {
    const restored = prepareWorkerState({ seenCommentKeys: [], ciActions: { [pr]: local } }, item, {
      seenCommentKeys: [],
      ciActions: { [pr]: known },
    });
    expect(restored.ciActions?.[pr]).toEqual(submitted);
  }
});

test('a pending local confirmation survives an earlier acknowledged head retry', () => {
  const local = { failureId: 'new', retried: true, retryUnconfirmed: true };
  const known = { failureId: 'old', retried: true };
  const restored = prepareWorkerState({ seenCommentKeys: [], ciActions: { [pr]: local } }, item, {
    seenCommentKeys: [],
    ciActions: { [pr]: known },
  });
  expect(restored.ciActions?.[pr]).toEqual(local);
});
