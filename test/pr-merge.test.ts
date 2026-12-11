import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultExec } from '../src/evidence/ab/exec.ts';
import { fetchPrMerge } from '../src/evidence/ab/merge-ref.ts';
import { loadConfig } from '../src/config/loader.ts';
import { runReviewPipeline } from '../src/engine/pipeline.ts';
import { materializeHeadWorktree } from '../src/engine/worktree.ts';
import { createRunnerRegistry } from '../src/runners/registry.ts';
import type { StageRunner } from '../src/runners/types.ts';
import { makeBundle } from './helpers/bundle.ts';

let root = '';
let origin = '';
let clone = '';

function git(cwd: string, ...args: string[]): string {
  const res = Bun.spawnSync(
    ['git', '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args],
    { cwd },
  );
  if (res.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr.toString()}`);
  return res.stdout.toString().trim();
}

function commit(file: string, message: string): string {
  writeFileSync(join(origin, file), `${message}\n`);
  git(origin, 'add', file);
  git(origin, 'commit', '-q', '-m', message);
  return git(origin, 'rev-parse', 'HEAD');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'civireview-pr-merge-'));
  origin = join(root, 'origin');
  clone = join(root, 'clone');
  git(root, 'init', '-q', '-b', 'master', origin);
  commit('Base.php', 'base');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A PR branched from `base`, with master moved on since, and GitHub's merge ref. */
function behindPr() {
  const base = git(origin, 'rev-parse', 'HEAD');
  git(origin, 'checkout', '-q', '-b', 'pr');
  const head = commit('Pr.php', 'pr change');
  git(origin, 'checkout', '-q', 'master');
  const master = commit('OnlyOnMaster.php', 'master change');
  git(origin, 'merge', '-q', '--no-ff', '-m', 'merge pr', 'pr');
  const merge = git(origin, 'rev-parse', 'HEAD');
  git(origin, 'update-ref', 'refs/pull/7/merge', merge);
  git(origin, 'reset', '-q', '--hard', master);
  git(root, 'clone', '-q', origin, clone);
  return { base, head, master, merge };
}

describe("GitHub's test merge of a PR that is behind its base branch", () => {
  test('the review reads the merge, which has files that are only on master', async () => {
    const { base, head, master, merge } = behindPr();

    const merged = await fetchPrMerge({
      repoRoot: clone,
      prNumber: 7,
      baseSha: base,
      headSha: head,
      execFn: defaultExec,
    });
    expect(merged).toEqual({ base: master, merge });

    const atHead = await materializeHeadWorktree(clone, head);
    const atMerge = await materializeHeadWorktree(clone, merge);
    try {
      expect(existsSync(join(atHead.effectiveCwd, 'OnlyOnMaster.php'))).toBe(false);
      expect(existsSync(join(atMerge.effectiveCwd, 'OnlyOnMaster.php'))).toBe(true);
      expect(existsSync(join(atMerge.effectiveCwd, 'Pr.php'))).toBe(true);
    } finally {
      await atHead.cleanup();
      await atMerge.cleanup();
    }
  });

  test('a PR without a merge ref, e.g. one with conflicts, reports why', async () => {
    const { base, head } = behindPr();
    git(origin, 'update-ref', '-d', 'refs/pull/7/merge');

    const merged = await fetchPrMerge({
      repoRoot: clone,
      prNumber: 7,
      baseSha: base,
      headSha: head,
      execFn: defaultExec,
    });
    expect(merged).toMatchObject({ error: expect.stringContaining('GitHub has no merge') });
  });

  test('a merge GitHub computed for an earlier head is not used', async () => {
    const { base } = behindPr();
    git(origin, 'checkout', '-q', 'pr');
    const newHead = commit('Pr.php', 'pr follow-up');
    git(origin, 'checkout', '-q', 'master');
    git(clone, 'fetch', '-q', 'origin', 'pr');

    const merged = await fetchPrMerge({
      repoRoot: clone,
      prNumber: 7,
      baseSha: base,
      headSha: newHead,
      execFn: defaultExec,
    });
    expect(merged).toMatchObject({ error: expect.stringContaining('not of the head') });
  });

  test('a merge onto a commit that lacks the PR base is not used', async () => {
    const { head } = behindPr();
    git(origin, 'checkout', '-q', '--orphan', 'other');
    const foreignBase = commit('Other.php', 'unrelated base');
    git(origin, 'checkout', '-q', '-f', 'master');
    git(clone, 'fetch', '-q', 'origin', 'other');

    const merged = await fetchPrMerge({
      repoRoot: clone,
      prNumber: 7,
      baseSha: foreignBase,
      headSha: head,
      execFn: defaultExec,
    });
    expect(merged).toMatchObject({ error: expect.stringContaining('lacks the base') });
  });

  test('the review stages read the merge when the bundle carries one', async () => {
    const { base, head, master, merge } = behindPr();
    const bundle = makeBundle();
    bundle.pr = {
      ...bundle.pr,
      baseSha: base,
      headSha: head,
      reviewedMerge: { base: master, merge },
    };
    const seen: boolean[] = [];
    const runner: StageRunner = {
      providers: ['anthropic'],
      async run(req) {
        seen.push(existsSync(join(req.cwd, 'OnlyOnMaster.php')));
        return {
          output: req.schema.parse({
            prKind: 'core-bugfix',
            intent: 'bugfix',
            riskLevel: 'low',
            activeLenses: [],
            summaryBullets: [],
            recommendedAbTests: [],
          }),
          model: req.model,
          provider: 'anthropic',
          durationMs: 1,
        };
      },
    };
    await expect(
      runReviewPipeline({
        bundle,
        filteredPatch: '',
        config: loadConfig('/tmp/nonexistent-cfg-dir', { preset: 'sonnet' }),
        cwd: clone,
        registry: createRunnerRegistry({ anthropic: runner }),
      }),
    ).rejects.toThrow(/no active lenses/);
    expect(seen).toEqual([true]);
  });
});
