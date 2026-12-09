import { describe, expect, test } from 'bun:test';
import { readHeadCi } from '../src/github/ci-status.ts';
import type { WatcherOctokit } from '../src/github/watcher-auth.ts';

const core = { owner: 'civicrm', repo: 'civicrm-core', prNumber: 8 };
const other = { ...core, repo: 'example' };
const green = { context: 'CiviCRM-PR', state: 'success' };
const failed = { ...green, state: 'failure', id: 2 };
type Status = { context: string; state: string; id?: number };
type Check = { name: string; status: string; conclusion?: string };
function api(statuses: Status[], runs: Check[] = [], sha = 'abc') {
  function page<T>(items: T[], params: { page: number; ref: string; per_page: number }) {
    expect(params.ref).toBe(sha);
    expect(params.per_page).toBe(100);
    return items.slice((params.page - 1) * 100, params.page * 100);
  }
  return {
    rest: {
      pulls: { get: async () => ({ data: { head: { sha } } }) },
      repos: {
        getCombinedStatusForRef: async (params: Parameters<typeof page>[1]) => ({
          data: { statuses: page(statuses, params) },
        }),
      },
      checks: {
        listForRef: async (params: Parameters<typeof page>[1] & { filter: string }) => {
          expect(params.filter).toBe('latest');
          return { data: { check_runs: page(runs, params) } };
        },
      },
    },
  } as unknown as WatcherOctokit;
}
const done = (conclusion: string): Check => ({ name: 'lint', status: 'completed', conclusion });

describe('head CI', () => {
  test('requires a current CiviCRM-PR status on core and handles check-only repositories', async () => {
    expect((await readHeadCi(api([], [done('success')]), core)).state).toBe('waiting');
    expect((await readHeadCi(api([], [done('success')]), other)).state).toBe('success');
    expect((await readHeadCi(api([], []), other)).state).toBe('waiting');
    expect((await readHeadCi(api([], [done('skipped')]), other)).state).toBe('waiting');
    expect((await readHeadCi(api([green], [done('neutral'), done('skipped')]), core)).state).toBe(
      'success',
    );
  });

  test('marks a head silent only when the required CI has reported nothing', async () => {
    expect((await readHeadCi(api([], [done('success')]), core)).silent).toBe(true);
    expect((await readHeadCi(api([], []), other)).silent).toBe(true);
    expect((await readHeadCi(api([{ ...green, state: 'pending' }]), core)).silent).toBeUndefined();
    expect(
      (await readHeadCi(api([], [{ name: 'lint', status: 'queued' }]), other)).silent,
    ).toBeUndefined();
  });

  test('waits for all reports to finish before classifying and treats unavailable CI as waiting', async () => {
    expect(
      (await readHeadCi(api([failed], [{ name: 'lint', status: 'in_progress' }]), core)).state,
    ).toBe('waiting');
    expect((await readHeadCi(api([green], [done('future_state')]), core)).state).toBe('waiting');
    expect((await readHeadCi(api([green], [], ''), core)).state).toBe('waiting');
    const unavailable = api([green]);
    unavailable.rest.checks!.listForRef = async () => {
      throw new Error('403');
    };
    expect(await readHeadCi(unavailable, core)).toStrictEqual({
      headSha: 'abc',
      state: 'waiting',
      statuses: [],
    });
    delete unavailable.rest.checks;
    expect((await readHeadCi(unavailable, core)).state).toBe('waiting');
  });

  test('includes failures on later pages of statuses and check runs', async () => {
    const lots = Array.from({ length: 100 }, (_, i) => ({
      context: 'status' + i,
      state: 'success',
    }));
    const checks = Array.from({ length: 100 }, (_, i) => ({
      ...done('success'),
      name: 'check' + i,
    }));
    for (const [statuses, runs] of [
      [[...lots, failed], checks],
      [
        [...lots, green],
        [...checks, done('timed_out')],
      ],
    ] as const) {
      const result = await readHeadCi(api([...statuses], [...runs]), core);
      expect(result.state).toBe('failure');
      expect(result.statuses.filter((s) => s.state === 'failure')).toHaveLength(1);
    }
  });

  test('keeps Jenkins and same-named GitHub Check Runs distinct', async () => {
    const ci = await readHeadCi(api([green], [{ ...done('failure'), name: green.context }]), core);
    expect(ci.state).toBe('failure');
    expect(ci.statuses.filter((s) => s.state === 'failure').map((s) => s.source)).toEqual([
      'check',
    ]);
  });

  test('identifies each failed build consistently across polls', async () => {
    const first = await readHeadCi(api([failed, { ...failed, context: 'lint' }]), core);
    const reordered = await readHeadCi(api([{ ...failed, context: 'lint' }, failed]), core);
    const retried = await readHeadCi(
      api([
        { ...failed, id: 3 },
        { ...failed, context: 'lint' },
      ]),
      core,
    );
    expect(first.failureId).toBeTruthy();
    expect(reordered.failureId).toBe(first.failureId);
    expect(retried.failureId).not.toBe(first.failureId);
  });
});
