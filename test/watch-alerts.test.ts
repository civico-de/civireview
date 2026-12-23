import { expect, spyOn, test } from 'bun:test';
import { alertBody, postAlerts, type WatchAlert } from '../scripts/watch-alerts.ts';

const alert = (runId: number, reason = 'verifier: The operation timed out.'): WatchAlert => ({
  key: `run-${runId}`,
  repoFullName: 'example/project',
  prNumber: 7,
  runId,
  reason,
});
const target = { repo: 'example/reviewer', issue: 5, mention: 'operator' };

function github(state: 'open' | 'closed', failPostAfter = Infinity) {
  const comments: Array<{ body: string; user: { login: string } }> = [];
  const calls: string[] = [];
  const requests: string[][] = [];
  const api = (args: string[], body?: unknown) => {
    requests.push(args);
    if (args.includes('--paginate')) return JSON.stringify([comments]);
    if (args.includes('PATCH')) {
      calls.push('reopen');
      state = (body as { state: 'open' }).state;
    } else if (args.includes('POST')) {
      if (comments.length >= failPostAfter) throw new Error('HTTP 503');
      calls.push('comment');
      comments.push({ ...(body as { body: string }), user: { login: 'github-actions[bot]' } });
    } else return JSON.stringify({ state });
    return '{}';
  };
  return { api, calls, comments, requests };
}

test('without alerts GitHub is not contacted', () => {
  const { api, requests } = github('open');
  expect(postAlerts([], target, api)).toEqual([]);
  expect(requests).toEqual([]);
});

test('alerts share one issue, reopen it once and are never posted twice', () => {
  const { api, calls, comments } = github('closed');
  expect(postAlerts([alert(1), alert(2)], target, api)).toEqual([]);
  expect(calls).toEqual(['reopen', 'comment', 'comment']);
  expect(comments[0]!.body).toContain('@operator No review for [example/project#7]');
  expect(comments[0]!.body).toContain('https://github.com/example/reviewer/actions/runs/1');
  expect(postAlerts([alert(1)], target, api)).toEqual([]);
  expect(comments).toHaveLength(2);
});

test("someone else's comment with the marker does not suppress an alert", () => {
  const { api, comments } = github('open');
  comments.push({ body: alertBody(alert(1), target.repo), user: { login: 'visitor' } });
  postAlerts([alert(1)], target, api);
  expect(comments).toHaveLength(2);
});

test('an alert GitHub did not take is kept for the next poll', () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const { api } = github('open', 1);
    expect(postAlerts([alert(1), alert(2)], target, api)).toEqual([alert(2)]);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
  }
});

test('error text stays inside one code span', () => {
  const body = alertBody(alert(1, 'bad `x`\n@someone <!-- y -->'), target.repo);
  expect(body).toContain("Reason: `bad 'x' @someone <!-- y -->`\n");
  expect(body.startsWith('No review for')).toBe(true);
});
