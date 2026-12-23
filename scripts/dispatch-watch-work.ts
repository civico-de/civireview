import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  loadSeenState,
  makeCommentKey,
  saveSeenState,
  summarizeRunBudget,
  type SeenState,
  type WatcherRunRecord,
} from '../src/github/watcher-auth.ts';
import { alertSchema, postAlerts, type WatchAlert } from './watch-alerts.ts';
import { projectWorkerState, makeWorkerReceipt } from './watch-worker-state.ts';

import { workItemSchema as work, type WatchWorkItem as Work } from '../src/github/watch-work.ts';

const lease = z.object({
  id: z.string().regex(/^[\w.~-]+$/),
  item: work,
  reservedUsd: z.number().positive(),
  at: z.iso.datetime(),
});
type Lease = z.infer<typeof lease>;
export type Ledger = Lease[];
type Settings = Record<string, unknown> & { dryRun: boolean };
type Limits = { maxPerHour: number; maxDailyUsd: number; reviewBudget: number };
type Receipt = ReturnType<typeof makeWorkerReceipt>;
interface RemoteRun {
  id: number;
  display_title: string;
  status: string;
  updated_at: string;
  created_at: string;
}

const stateDir = '.civireview-state';
const seenPath = join(stateDir, 'seen.json');
const ledgerPath = join(stateDir, 'dispatch.json');
const planPath = join(stateDir, 'plan.json');
const hour = 3600_000;

function prKey(item: Work) {
  return item.repoFullName.toLowerCase() + '#' + item.prNumber;
}

/** Reserve the whole stage allowance until the worker reports its actual cost. */
export function allocate(
  state: SeenState,
  pending: Ledger,
  candidates: Work[],
  limits: Limits,
  now: number,
  dryRun = false,
): Ledger {
  const running = new Set(pending.map((entry) => prKey(entry.item)));
  const budget = summarizeRunBudget(state.recentRuns ?? [], now);
  let availableUsd =
    limits.maxDailyUsd -
    budget.usdToday -
    pending.reduce((total, entry) => total + entry.reservedUsd, 0);
  let slots = limits.maxPerHour - budget.runsLastHour - pending.length;
  const reservations: Ledger = [];
  const lastRun = new Map<string, number>();
  for (const run of state.recentRuns ?? []) {
    const key = run.repo.toLowerCase() + '#' + run.prNumber;
    lastRun.set(key, Math.max(lastRun.get(key) ?? 0, Date.parse(run.at)));
  }
  for (const item of candidates.toSorted(
    (a, b) => (lastRun.get(prKey(a)) ?? 0) - (lastRun.get(prKey(b)) ?? 0),
  )) {
    if (slots <= 0) break;
    const reserve = Math.min(
      limits.maxDailyUsd,
      item.kind === 'triage' ? 0.1 : limits.reviewBudget,
    );
    const key = prKey(item);
    const comment = makeCommentKey(item.repoFullName, item.commentId);
    if (
      running.has(key) ||
      state.seenCommentKeys.includes(comment) ||
      reserve > availableUsd + 1e-10
    )
      continue;
    reservations.push({
      id: [
        dryRun ? 'preview' : 'live',
        ...item.repoFullName.split('/'),
        item.prNumber,
        item.commentId,
        item.commentKind,
        item.kind,
        reserve,
        randomUUID(),
      ].join('~'),
      at: new Date(now).toISOString(),
      item,
      reservedUsd: reserve,
    });
    running.add(key);
    slots--;
    availableUsd -= reserve;
  }
  return reservations;
}

function applyReceipt(state: SeenState, entry: Lease, input: Receipt) {
  const { item } = entry;
  const scoped = projectWorkerState(input.state, item);
  const receipt = makeWorkerReceipt(scoped, item, { ...input, estimatedUsd: input.usd });
  state.recentRuns ??= [];
  state.recentRuns.push(...receipt.runs);
  if (entry.id.startsWith('preview~')) return;
  const key = makeCommentKey(item.repoFullName, item.commentId);
  state.retryKeys = state.retryKeys?.filter((retried) => retried !== key);
  if (scoped.seenCommentKeys.includes(key) && !state.seenCommentKeys.includes(key))
    state.seenCommentKeys.push(key);
  state.ciActions = { ...state.ciActions, ...scoped.ciActions };
  if (state.failedAttempts) delete state.failedAttempts[key];
  state.failedAttempts = { ...state.failedAttempts, ...scoped.failedAttempts };
  if (receipt.drained && state.ciQueue) delete state.ciQueue[key];
  if (!receipt.drained && scoped.ciQueue?.[key])
    state.ciQueue = { ...state.ciQueue, [key]: scoped.ciQueue[key] };
}

/** A terminal worker without a receipt may already have incurred its whole allowance. */
function chargeMissing(state: SeenState, entry: Lease, at: string) {
  state.recentRuns ??= [];
  const { item } = entry;
  const run: WatcherRunRecord = {
    repo: item.repoFullName,
    prNumber: item.prNumber,
    commentId: item.commentId,
    kind: item.kind,
    at,
    estimatedUsd: entry.reservedUsd,
  };
  state.recentRuns.push(run);
}

export async function reconcile(
  state: SeenState,
  ledger: Ledger,
  now: number,
  runs: RemoteRun[],
  getReceipt: (run: RemoteRun, id: string) => Promise<Receipt | undefined>,
  alerts: WatchAlert[] = [],
): Promise<Ledger> {
  const alert = (entry: Lease, run: RemoteRun, key: string, reason: string) => {
    if (entry.id.startsWith('preview~') || alerts.some((known) => known.key === key)) return;
    const { repoFullName, prNumber } = entry.item;
    alerts.push({ key, repoFullName, prNumber, runId: run.id, reason });
  };
  const byName = new Map(runs.map((run) => [run.display_title, run]));
  const active: Ledger = [];
  for (const entry of ledger) {
    const run = byName.get('watch-pr:' + entry.id);
    if (!run) {
      // The poll may have been interrupted between saving the reservation and dispatching.
      if (now - Date.parse(entry.at) < hour / 4) active.push(entry);
      continue;
    }
    if (run.status !== 'completed') {
      active.push(entry);
      continue;
    }
    try {
      const receipt = await getReceipt(run, entry.id);
      if (receipt) {
        applyReceipt(state, entry, receipt);
        if (receipt.failure?.givenUp) alert(entry, run, `run-${run.id}`, receipt.failure.reason);
      } else {
        console.warn(
          'Missing worker receipt for ' +
            prKey(entry.item) +
            '; charging reserved USD ' +
            entry.reservedUsd,
        );
        chargeMissing(state, entry, run.updated_at);
        // Such a mention is dispatched again, so one alert covers all its lost runs.
        const mention = makeCommentKey(entry.item.repoFullName, entry.item.commentId);
        alert(entry, run, `lost-${mention}`, 'The worker ended without a receipt.');
      }
    } catch {
      console.warn(
        'Worker receipt unavailable for ' + prKey(entry.item) + '; keeping its reservation',
      );
      active.push(entry);
    }
  }
  return active;
}

// A worker's run title carries enough identity to restore an evicted reservation cache.
export function remoteReservations(runs: RemoteRun[]): Ledger {
  const recovered: Ledger = [];
  for (const run of runs.toSorted((a, b) => a.created_at.localeCompare(b.created_at))) {
    if (!run.display_title.startsWith('watch-pr:')) continue;
    const id = run.display_title.slice('watch-pr:'.length);
    const [mode, owner, repo, pr, comment, commentKind, kind, usd, uuid] = id.split('~');
    if (!z.uuid().safeParse(uuid).success || (mode !== 'preview' && mode !== 'live')) continue;
    recovered.push(
      lease.parse({
        id,
        at: run.created_at,
        reservedUsd: Number(usd),
        item: {
          repoFullName: owner + '/' + repo,
          prNumber: Number(pr),
          commentId: Number(comment),
          commentKind,
          kind,
        },
      }),
    );
  }
  return recovered;
}

function gh(args: string[], body?: unknown) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    input: body === undefined ? undefined : JSON.stringify(body),
    maxBuffer: 24 * 1024 * 1024,
  });
}
function env(name: string) {
  const result = process.env[name];
  if (!result) throw new Error('Missing ' + name);
  return result;
}
function json(path: string) {
  return JSON.parse(readFileSync(path, 'utf8'));
}
function atomicWrite(path: string, data: unknown) {
  writeFileSync(path + '.tmp', JSON.stringify(data));
  renameSync(path + '.tmp', path);
}
function fingerprint() {
  const hash = createHash('sha256');
  for (const path of [seenPath, ledgerPath])
    hash.update(existsSync(path) ? readFileSync(path) : '').update('\0');
  return hash.digest('hex');
}
function listRuns(ledger: Ledger, repo: string, ref: string, now: number): RemoteRun[] {
  const first = new Date(
    Math.min(now - 48 * hour, ...ledger.map((e) => Date.parse(e.at))) - 60_000,
  ).toISOString();
  const pages = JSON.parse(
    gh([
      'api',
      '--method',
      'GET',
      '--paginate',
      '--slurp',
      `repos/${repo}/actions/workflows/watch-pr.yml/runs`,
      '-f',
      'branch=' + ref,
      '-f',
      'event=workflow_dispatch',
      '-f',
      'actor=github-actions[bot]',
      '-f',
      'created=>=' + first,
      '-F',
      'per_page=100',
    ]),
  );
  const runs: RemoteRun[] = pages.flatMap(
    (page: { workflow_runs: RemoteRun[] }) => page.workflow_runs,
  );
  if (runs.length < pages[0]?.total_count)
    throw new Error('Incomplete worker run listing; reservations retained');
  return runs;
}
async function fetchReceipt(
  repo: string,
  run: RemoteRun,
  id: string,
): Promise<Receipt | undefined> {
  const name = 'watch-receipt-' + id;
  const artifacts = JSON.parse(
    gh([
      'api',
      '--method',
      'GET',
      `repos/${repo}/actions/runs/${run.id}/artifacts`,
      '-f',
      'name=' + name,
    ]),
  );
  if (
    !artifacts.artifacts.some(
      (artifact: { name: string; expired: boolean }) => artifact.name === name && !artifact.expired,
    )
  )
    return;
  const temp = mkdtempSync(join(tmpdir(), 'watch-receipt-'));
  try {
    gh(['run', 'download', String(run.id), '--repo', repo, '--name', name, '--dir', temp]);
    return json(join(temp, 'receipt.json'));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function mainPaths() {
  const runnerTemp = env('RUNNER_TEMP');
  return {
    batch: join(runnerTemp, 'civireview-worker-dispatch.json'),
    before: join(runnerTemp, 'civireview-watch-initial-state'),
  };
}
async function main(mode: string | undefined) {
  const paths = mainPaths();
  const repo = env('GITHUB_REPOSITORY'),
    ref = env('GITHUB_REF_NAME');
  const now = Date.now();
  const state = loadSeenState(seenPath);
  const {
    pending: ledger,
    settled,
    alerts,
  } = z
    .object({
      pending: z.array(lease),
      settled: z.record(z.string(), z.iso.datetime()),
      alerts: z.array(alertSchema).default([]),
    })
    .parse(existsSync(ledgerPath) ? json(ledgerPath) : { pending: [], settled: {} });

  if (mode === 'reconcile') {
    writeFileSync(paths.before, fingerprint());
    mkdirSync(stateDir, { recursive: true });
    const runs = listRuns(ledger, repo, ref, now);
    const known = new Set(ledger.map((e) => e.id));
    const recent = runs.filter(
      (r) => Date.parse(r.created_at) >= now - 48 * hour || r.status !== 'completed',
    );
    const recovered = remoteReservations(recent).filter((e) => !known.has(e.id) && !settled[e.id]);
    const leases = [...ledger, ...recovered];
    const live = await reconcile(
      state,
      leases,
      now,
      runs,
      (run, id) => fetchReceipt(repo, run, id),
      alerts,
    );
    const issue = process.env.ALERT_ISSUE;
    const unposted = issue
      ? postAlerts(
          alerts,
          {
            repo,
            issue: z.coerce.number().int().positive().parse(issue),
            mention: process.env.ALERT_MENTION,
          },
          gh,
        )
      : [];
    const ids = new Set(leases.map((entry) => 'watch-pr:' + entry.id));
    for (const entry of live) ids.delete('watch-pr:' + entry.id);
    const completed = runs.filter(
      (run) => run.status === 'completed' && ids.has(run.display_title),
    );
    for (const run of completed)
      settled[run.display_title.slice('watch-pr:'.length)] = run.updated_at;
    for (const [id, at] of Object.entries(settled))
      if (Date.parse(at) < now - 49 * hour) delete settled[id];
    if (completed.length) saveSeenState(seenPath, state, now);
    if (existsSync(ledgerPath) || live.length || completed.length)
      atomicWrite(ledgerPath, { pending: live, settled, alerts: unposted });
    return;
  }
  const settings: Settings = z
    .object({ dryRun: z.boolean() })
    .passthrough()
    .parse(JSON.parse(env('WORKER_SETTINGS')));
  if (mode === 'prepare') {
    const plan = z
      .object({ work: z.array(work), waitingForCiCount: z.number(), throttledCount: z.number() })
      .parse(json(planPath));
    const positive = z.coerce.number().finite().positive();
    const reservations = allocate(
      state,
      ledger,
      plan.work,
      {
        maxPerHour: positive.int().parse(env('MAX_PER_HOUR')),
        maxDailyUsd: positive.parse(env('MAX_DAILY_USD')),
        reviewBudget: positive.parse(process.env.REVIEW_BUDGET_USD ?? '10'),
      },
      now,
      settings.dryRun,
    );
    if (reservations.length)
      atomicWrite(ledgerPath, { pending: [...ledger, ...reservations], settled, alerts });
    atomicWrite(paths.batch, reservations);
    const waiting = Boolean(
      ledger.length ||
      plan.work.length ||
      plan.waitingForCiCount ||
      plan.throttledCount ||
      Object.keys(state.ciQueue ?? {}).length,
    );
    const changed = readFileSync(paths.before, 'utf8') !== fingerprint();
    appendFileSync(env('GITHUB_OUTPUT'), `waiting=${waiting}\nchanged=${changed}\n`);
    return;
  }
  if (mode !== 'send') throw new Error('Expected reconcile, prepare or send');
  const failures: string[] = [];
  for (const entry of z.array(lease).parse(json(paths.batch))) {
    const bootstrap = projectWorkerState(state, entry.item);
    try {
      gh(
        [
          'api',
          '--method',
          'POST',
          `repos/${repo}/actions/workflows/watch-pr.yml/dispatches`,
          '--input',
          '-',
        ],
        {
          ref,
          inputs: {
            work_id: entry.id,
            item: JSON.stringify({ ...entry.item, bootstrap }),
            settings: JSON.stringify({ ...settings, maxBudgetUsd: entry.reservedUsd }),
          },
        },
      );
    } catch {
      failures.push(entry.id);
    }
  }
  if (failures.length) throw new Error('Unconfirmed worker dispatch: ' + failures.join(', '));
}

if (import.meta.main) await main(process.argv[2]);
