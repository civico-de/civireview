import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, test } from 'bun:test';
import {
  allocate,
  reconcile,
  remoteReservations,
  type Ledger,
} from '../scripts/dispatch-watch-work.ts';
import { type WatchAlert } from '../scripts/watch-alerts.ts';
import { makeWorkerReceipt } from '../scripts/watch-worker-state.ts';
import {
  type SeenState,
  type WatcherRunRecord,
  makeCommentKey,
  summarizeRunBudget,
} from '../src/github/watcher-auth.ts';
import { type WatchWorkItem } from '../src/github/watch-work.ts';

const absent = async () => undefined;
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const write = (file: string, data: unknown) => writeFileSync(file, JSON.stringify(data));

const now = Date.parse('2026-03-04T15:00:00Z');
const at = new Date(now).toISOString();
const limits = { maxPerHour: 10, maxDailyUsd: 15, reviewBudget: 2 };
const work = (
  prNumber: number,
  kind: WatchWorkItem['kind'] = 'review',
  commentId = prNumber * 100,
): WatchWorkItem => ({
  repoFullName: 'civicrm/civicrm-core',
  prNumber,
  commentId,
  commentKind: 'issue_comment',
  kind,
});
const initial = (): SeenState => ({ seenCommentKeys: [], recentRuns: [] });
function history(item: WatchWorkItem, estimatedUsd: number): WatcherRunRecord {
  return {
    at,
    repo: item.repoFullName,
    prNumber: item.prNumber,
    commentId: item.commentId,
    kind: item.kind,
    estimatedUsd,
  };
}
function remote(entry: Ledger[number], status = 'completed') {
  return { id: 123, display_title: 'watch-pr:' + entry.id, created_at: at, updated_at: at, status };
}

async function alertsFor(
  failure: { reason: string; givenUp: boolean } | undefined,
  { lost = false, dryRun = false } = {},
) {
  const item = work(1);
  const leases = allocate(initial(), [], [item], limits, now, dryRun);
  const alerts: WatchAlert[] = [];
  const receipt = makeWorkerReceipt(initial(), item, {
    drained: true,
    runs: [],
    estimatedUsd: 0,
    failure,
  });
  const get = async () => (lost ? undefined : receipt);
  await reconcile(initial(), leases, now, [remote(leases[0]!)], get, alerts);
  return alerts.map((alert) => [alert.key, alert.reason]);
}

describe('PR worker dispatcher', () => {
  test('a running full review leaves another PR eligible for triage while serializing its own PR', () => {
    const state = initial();
    const [active] = allocate(state, [], [work(1)], limits, now);
    expect(
      allocate(
        state,
        [active!],
        [work(1), work(1, 'triage', 102), work(2, 'triage'), work(2), work(3)],
        limits,
        now,
      ).map((e) => [e.item.prNumber, e.item.kind, e.reservedUsd]),
    ).toEqual([
      [2, 'triage', 0.1],
      [3, 'review', 2],
    ]);
  });

  test('historic charges and reservations reduce the global budget and slot count before dispatch', () => {
    const state = { ...initial(), recentRuns: [history(work(2), 12.8)] };
    const ledger = allocate(state, [], [work(1)], limits, now);
    const candidates = [work(4), work(2, 'triage'), work(3, 'triage')];
    expect(allocate(state, ledger, candidates, limits, now).map((e) => e.item.prNumber)).toEqual([
      3, 2,
    ]);
    expect(
      allocate(state, ledger, candidates, { ...limits, maxPerHour: 3 }, now).map(
        (e) => e.item.prNumber,
      ),
    ).toEqual([3]);
    expect(allocate(state, ledger, candidates, { ...limits, maxPerHour: 2 }, now)).toEqual([]);
  });

  test('one receipt drains only its own comment and reconciles actual USD', async () => {
    const a = work(1),
      b = work(2);
    const ka = makeCommentKey(a.repoFullName, a.commentId),
      kb = makeCommentKey(b.repoFullName, b.commentId);
    const state = {
      ...initial(),
      ciQueue: { [ka]: a, [kb]: b },
      failedAttempts: { [ka]: 1, [kb]: 1 },
    };
    const leases = allocate(state, [], [a, b], limits, now);
    const receipt = makeWorkerReceipt(
      { seenCommentKeys: [ka, kb], ciQueue: {}, failedAttempts: {}, ciActions: {} },
      a,
      { drained: true, runs: [history(a, 0.2)], estimatedUsd: 0.2 },
    );
    const left = await reconcile(
      state,
      leases,
      now,
      [remote(leases[0]!), remote(leases[1]!, 'in_progress')],
      async () => receipt,
    );
    expect(left).toEqual([leases[1]!]);
    expect(state.seenCommentKeys).toEqual([ka]);
    expect(state.ciQueue).toEqual({ [kb]: b });
    expect(state.failedAttempts).toEqual({ [kb]: 1 });
    expect(summarizeRunBudget(state.recentRuns!, now)).toEqual({ runsLastHour: 1, usdToday: 0.2 });
  });

  test('a preview shares the PR lock and budget but never drains the real request', async () => {
    const a = work(5);
    const key = makeCommentKey(a.repoFullName, a.commentId);
    const state = { ...initial(), ciQueue: { [key]: a }, failedAttempts: { [key]: 1 } };
    const leases = allocate(state, [], [a], limits, now, true);
    const [run] = leases.map((e) => remote(e, 'in_progress'));
    const recovered = remoteReservations([run!]);
    expect(allocate(state, recovered, [a], limits, now)).toEqual([]);
    const receipt = makeWorkerReceipt({ seenCommentKeys: [key], ciActions: {} }, a, {
      drained: true,
      runs: [history(a, 0.3)],
      estimatedUsd: 0.3,
    });
    expect(await reconcile(state, leases, now, [remote(leases[0]!)], async () => receipt)).toEqual(
      [],
    );
    expect(state.seenCommentKeys).toEqual([]);
    expect(state.ciQueue).toEqual({ [key]: a });
    expect(state.failedAttempts).toEqual({ [key]: 1 });
    expect(summarizeRunBudget(state.recentRuns!, now).usdToday).toBe(0.3);
    expect(allocate(state, [], [a], limits, now)).toHaveLength(1);
  });

  test('a live receipt settles an operator retry', async () => {
    const a = work(6);
    const key = makeCommentKey(a.repoFullName, a.commentId);
    const state = { ...initial(), ciQueue: { [key]: a }, retryKeys: [key, 'other/repo#1'] };
    const leases = allocate(state, [], [a], limits, now);
    expect(leases).toHaveLength(1);
    const receipt = makeWorkerReceipt({ seenCommentKeys: [key], ciActions: {} }, a, {
      drained: true,
      runs: [history(a, 0.3)],
      estimatedUsd: 0.3,
    });
    await reconcile(state, leases, now, [remote(leases[0]!)], async () => receipt);
    expect(state.retryKeys).toEqual(['other/repo#1']);
    expect(state.seenCommentKeys).toContain(key);
  });

  test('a lost or rejected dispatch eventually releases its slot; an active job never expires', async () => {
    const leases = allocate(initial(), [], [work(1)], limits, now);
    expect(await reconcile(initial(), leases, now + 60000, [], absent)).toEqual(leases);
    expect(await reconcile(initial(), leases, now + 20 * 60000, [], absent)).toEqual([]);
    expect(
      await reconcile(
        initial(),
        leases,
        now + 24 * 3600000,
        [remote(leases[0]!, 'queued')],
        absent,
      ),
    ).toEqual(leases);
  });

  test('a missing receipt consumes the reserved amount and an unreadable receipt leaves the ledger unsettled', async () => {
    const state = initial(),
      leases = allocate(state, [], [work(1)], limits, now);
    expect(
      await reconcile(state, leases, now, [remote(leases[0]!)], async () => {
        throw new Error('Artifact service unavailable');
      }),
    ).toEqual(leases);
    expect(state.recentRuns).toEqual([]);
    const active = await reconcile(state, leases, now, [remote(leases[0]!)], async () => undefined);
    expect(active).toEqual([]);
    expect(state.seenCommentKeys).toEqual([]);
    expect(summarizeRunBudget(state.recentRuns!, now).usdToday).toBe(2);
  });

  test('only a given-up mention or a lost worker raises an alert', async () => {
    const reason = 'verifier: The operation timed out.';
    expect(await alertsFor(undefined)).toEqual([]);
    expect(await alertsFor({ reason, givenUp: false })).toEqual([]);
    expect(await alertsFor({ reason, givenUp: true })).toEqual([['run-123', reason]]);
    expect(await alertsFor({ reason, givenUp: true }, { dryRun: true })).toEqual([]);
    expect(await alertsFor(undefined, { lost: true })).toEqual([
      ['lost-civicrm/civicrm-core#100', 'The worker ended without a receipt.'],
    ]);
  });
});

test('separate workflow invocations reserve before send, recover a dropped cache and charge each receipt once', () => {
  const script = resolve(import.meta.dir, '../scripts/dispatch-watch-work.ts');
  const dir = mkdtempSync(join(tmpdir(), 'civireview-dispatch-'));
  const stateDir = join(dir, '.civireview-state');
  const env = {
    ...process.env,
    PATH: dir + ':' + process.env.PATH,
    RUNNER_TEMP: dir,
    GITHUB_REPOSITORY: 'example/reviewer',
    GITHUB_REF_NAME: 'main',
    GITHUB_OUTPUT: join(dir, 'outputs'),
    MAX_DAILY_USD: '4',
    MAX_PER_HOUR: '4',
    REVIEW_BUDGET_USD: '2',
    WORKER_SETTINGS: JSON.stringify({ dryRun: false }),
    ALERT_ISSUE: '5',
  };
  const run = (mode: string) => execFileSync(process.execPath, [script, mode], { cwd: dir, env });
  const a = work(7),
    b = work(8, 'triage');
  const plan = (items: WatchWorkItem[]) =>
    write(join(stateDir, 'plan.json'), { work: items, waitingForCiCount: 0, throttledCount: 0 });
  try {
    mkdirSync(stateDir);
    write(join(dir, 'remote.json'), []);
    writeFileSync(
      join(dir, 'gh'),
      `#!${process.execPath}
import {existsSync,readFileSync,writeFileSync,copyFileSync} from 'node:fs';
const args=process.argv.slice(2);
if(args.includes('--jq') && args.includes('--slurp')) throw Error('Unsupported flags');
if(args.some(s=>s.includes('/issues/5'))){
 if(!existsSync('issue.json'))throw Error('HTTP 503');
 const comments=JSON.parse(readFileSync('issue.json','utf8'));
 if(args.includes('--paginate'))console.log(JSON.stringify([comments]));
 else if(args.includes('POST')){
  comments.push({...JSON.parse(readFileSync(0,'utf8')),user:{login:'github-actions[bot]'}});
  writeFileSync('issue.json',JSON.stringify(comments));
 }else console.log(JSON.stringify({state:'open'}));
}else if(args.includes('POST')){
 const body=JSON.parse(readFileSync(0,'utf8'));
 const {work_id}=body.inputs;
 const leases=JSON.parse(readFileSync('.civireview-state/dispatch.json','utf8')).pending;
 if(!leases.some(e=>e.id===work_id))throw Error('Missing durable reservation');
 const remote=JSON.parse(readFileSync('remote.json','utf8'));
 remote.push({id:remote.length+1,display_title:'watch-pr:'+work_id,status:'in_progress',created_at:new Date().toISOString(),updated_at:new Date().toISOString()});
 writeFileSync('remote.json',JSON.stringify(remote));
}else if(args.some(s=>s.endsWith('artifacts'))){
 console.log(JSON.stringify({artifacts:[{expired:false,name:args.find(v=>v.startsWith('name=')).slice(5)}]}));
}else if(args.includes('download')){
 copyFileSync('receipt.json',args[args.indexOf('--dir')+1]+'/receipt.json');
}else if(args.includes('--paginate') && args.includes('--slurp') && args.includes('actor=github-actions[bot]')){
 const runs=JSON.parse(readFileSync('remote.json','utf8'));
 console.log(JSON.stringify([{total_count:runs.length,workflow_runs:runs}]));
}else throw Error('Unexpected mocked command: '+args);
`,
      { mode: 0o755 },
    );
    run('reconcile');
    plan([a]);
    run('prepare');
    expect(read(join(dir, 'remote.json'))).toHaveLength(0);
    run('send');
    expect(read(join(dir, 'remote.json'))).toHaveLength(1);
    rmSync(join(stateDir, 'dispatch.json'));
    run('reconcile');
    plan([a, b]);
    run('prepare');
    run('send');
    const remoteRuns = read(join(dir, 'remote.json'));
    expect(remoteRuns).toHaveLength(2);
    remoteRuns[0].status = 'completed';
    write(join(dir, 'remote.json'), remoteRuns);
    const key = makeCommentKey(a.repoFullName, a.commentId);
    write(
      join(dir, 'receipt.json'),
      makeWorkerReceipt({ seenCommentKeys: [key] }, a, {
        drained: true,
        runs: [{ ...history(a, 0.42), at: new Date().toISOString() }],
        estimatedUsd: 0.42,
        failure: { reason: 'verifier: The operation timed out.', givenUp: true },
      }),
    );
    // The alert survives polls on which GitHub does not take it, then is posted once.
    run('reconcile');
    plan([work(9)]);
    run('prepare');
    expect(read(join(stateDir, 'dispatch.json')).alerts).toHaveLength(1);
    write(join(dir, 'issue.json'), []);
    run('reconcile');
    run('reconcile');
    expect(read(join(dir, 'issue.json'))).toHaveLength(1);
    expect(read(join(stateDir, 'dispatch.json')).alerts).toEqual([]);
    expect(read(join(stateDir, 'seen.json')).recentRuns).toHaveLength(1);
    expect(read(join(stateDir, 'seen.json')).seenCommentKeys).toEqual([key]);
    expect(read(join(stateDir, 'dispatch.json')).pending).toHaveLength(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
