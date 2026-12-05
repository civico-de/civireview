import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config/loader.ts';
import { loadSeenState, runWatcherOnce, type WatcherOctokit } from '../src/github/watcher.ts';
import type { HeadCi } from '../src/github/ci-status.ts';
import { makeSampleBundle, makeSampleReview } from './helpers/review-fixtures.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const emptyList = async () => ({ data: [] });

function setup() {
  const bundle = makeSampleBundle();
  const repo = bundle.pr.repo;
  const dir = mkdtempSync(join(tmpdir(), 'ci-review-race-'));
  dirs.push(dir);
  const statePath = join(dir, 'state.json');
  const outDir = join(dir, 'reviews');
  const events: string[] = [];
  let ci: HeadCi = { state: 'success', headSha: bundle.pr.headSha, statuses: [] };
  const octokit = {
    rest: {
      search: {
        issuesAndPullRequests: async () => ({ data: { items: [{ number: bundle.pr.prNumber }] } }),
      },
      issues: {
        listComments: async () => ({
          data: [{ id: 7, body: '@civireview', user: { login: 'maint' } }],
        }),
        listCommentsForRepo: emptyList,
      },
      pulls: {
        listReviews: emptyList,
        listReviewComments: emptyList,
        listReviewCommentsForRepo: emptyList,
      },
    },
  } as unknown as WatcherOctokit;
  const run = (options: { checkOnly?: boolean; ciOnly?: boolean } = {}, afterModel?: () => void) =>
    runWatcherOnce({
      mode: 'search',
      repos: [repo],
      allowedAuthors: ['maint'],
      repoRoot: dir,
      statePath,
      outDir,
      config: loadConfig(dir),
      octokit,
      waitForCi: true,
      ...options,
      deps: {
        readHeadCi: async () => ci,
        collectEvidence: async ({ expectedHeadSha }) => {
          events.push('evidence');
          expect(expectedHeadSha).toBe(bundle.pr.headSha);
          return {
            bundle,
            filteredPatch: '',
            cleanup: async () => {
              events.push('cleanup');
            },
          };
        },
        runReviewPipeline: async () => {
          events.push('model');
          afterModel?.();
          return makeSampleReview();
        },
        publishReview: async () => {
          events.push('publish');
          throw new Error('Review published while CI was not eligible');
        },
      },
    });
  return {
    run,
    setCi: (value: Partial<HeadCi>) => {
      ci = { ...ci, ...value };
    },
    events,
    statePath,
    outDir,
  };
}

for (const change of [{ state: 'waiting' }, { headSha: 'ffff3333' }] as const) {
  test(
    'discards the completed review when CI changes during the model run ' + JSON.stringify(change),
    async () => {
      const { run, setCi, events, statePath, outDir } = setup();
      const res = await run({}, () => setCi(change));
      expect(res.waitingForCi.map((m) => m.commentId)).toEqual([7]);
      expect(res.failed).toEqual([]);
      expect(res.processed).toEqual([]);
      expect(events).toEqual(['evidence', 'model', 'cleanup']);
      expect(existsSync(outDir)).toBe(false);
      const persisted = loadSeenState(statePath);
      expect(persisted.seenCommentKeys).toEqual([]);
      expect(persisted.ciQueue?.['civicrm/civicrm-core#7']).toBeDefined();
      expect(persisted.recentRuns?.map((r) => r.kind)).toEqual(['review']);
    },
  );
}

test('green CI arriving after discovery waits for a full-review worker', async () => {
  const { run, setCi, events, statePath, outDir } = setup();
  setCi({ state: 'waiting' });
  expect((await run({ checkOnly: true })).waitingForCi).toHaveLength(1);
  expect(existsSync(statePath)).toBe(false);
  setCi({ state: 'success' });
  expect((await run({ ciOnly: true })).pending).toHaveLength(1);
  expect(events).toEqual([]);
  expect(existsSync(outDir)).toBe(false);
  expect(loadSeenState(statePath).ciQueue?.['civicrm/civicrm-core#7']).toBeDefined();
});
