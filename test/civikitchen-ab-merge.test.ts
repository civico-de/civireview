import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AbConfigSchema, ChecksConfigSchema } from '../src/config/schema.ts';
import { runCiviKitchenAb, type ExecFn } from '../src/evidence/civikitchen-ab.ts';
import { parseUnifiedDiff } from '../src/evidence/diff-filter.ts';

const IMAGE_SHA = 'd'.repeat(40);
const OLD_BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const MASTER = 'c'.repeat(40);
const MERGE = 'e'.repeat(40);

const diffFiles = parseUnifiedDiff(
  [
    'diff --git a/CRM/Utils/Money.php b/CRM/Utils/Money.php',
    '--- a/CRM/Utils/Money.php',
    '+++ b/CRM/Utils/Money.php',
    '@@ -1 +1,2 @@',
    ' <?php',
    '+// fix',
  ].join('\n'),
);

/**
 * Fakes git and docker for one core review: `driftByBase` gives the paths that differ
 * between the image's core and each base, `given` the merge the collector resolved.
 */
async function review(opts: {
  driftByBase: Record<string, string>;
  given?: { base: string; merge: string };
}) {
  const repoDir = mkdtempSync(join(tmpdir(), 'civireview-merge-'));
  const calls: string[][] = [];
  const execFn: ExecFn = async (args) => {
    calls.push(args);
    if (args[0] === 'docker' && args[1] === 'run') {
      return { exitCode: 0, stdout: `git . ${IMAGE_SHA}\nvendor-sync\n`, stderr: '' };
    }
    if (args[0] === 'git' && args[3] === 'worktree' && args[4] === 'add') {
      const target = args[6]!;
      mkdirSync(join(target, 'CRM/Utils'), { recursive: true });
      writeFileSync(join(target, 'CRM/Utils/Money.php'), '<?php\n');
      writeFileSync(join(target, 'composer.lock'), '{}\n');
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'git' && args[3] === 'diff' && args.includes(IMAGE_SHA)) {
      return { exitCode: 0, stdout: opts.driftByBase[args.at(-1)!] ?? '', stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  try {
    const outcome = await runCiviKitchenAb({
      repoRoot: repoDir,
      repoInfo: { kind: 'civicrm-core', root: repoDir, recommendedImage: 'standalone-master' },
      baseSha: OLD_BASE,
      headSha: HEAD,
      ...(opts.given ? { merge: opts.given } : {}),
      prNumber: 32384,
      diffFiles,
      abConfig: AbConfigSchema.parse({ enabled: true, ckCommand: 'ck' }),
      checksConfig: ChecksConfigSchema.parse({ liveProve: false, browser: false }),
      execFn,
      worktreeBaseDir: join(repoDir, '.worktrees'),
    });
    return { outcome, calls };
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
}

const worktrees = (calls: string[][]) =>
  calls.filter((a) => a[0] === 'git' && a[3] === 'worktree' && a[4] === 'add').map((a) => a.at(-1));
const notes = (outcome: Awaited<ReturnType<typeof review>>['outcome']) =>
  outcome.abReport.notVerified.join('\n');

describe("A/B on GitHub's merge of the PR", () => {
  test('puts A on the merge base and B on the merge', async () => {
    const { outcome, calls } = await review({
      driftByBase: { [MASTER]: 'Civi/New.php\n' },
      given: { base: MASTER, merge: MERGE },
    });
    expect(worktrees(calls)).toEqual([MASTER, MERGE]);
    expect(outcome.abReport.testedMerge).toEqual({ base: MASTER, merge: MERGE });
    const driftBases = calls
      .filter((a) => a[0] === 'git' && a[3] === 'diff' && a.includes(IMAGE_SHA))
      .map((a) => a.at(-1));
    expect(driftBases).toEqual([MASTER]);
    expect(notes(outcome)).not.toContain('composer dependencies');
  });

  test('without a merge runs on base and head and names a base with other composer files', async () => {
    const { outcome, calls } = await review({
      driftByBase: { [OLD_BASE]: 'composer.lock\nCRM/Utils/Money.php\n' },
    });
    expect(worktrees(calls)).toEqual([OLD_BASE, HEAD]);
    expect(outcome.abReport.testedMerge).toBeUndefined();
    expect(notes(outcome)).toContain(
      `The base ${OLD_BASE.slice(0, 10)} has other composer dependencies than standalone-master and A/B runs on it.`,
    );
  });

  test('a base with the image composer files gets no composer note', async () => {
    const { outcome } = await review({ driftByBase: { [OLD_BASE]: 'CRM/Utils/Money.php\n' } });
    expect(notes(outcome)).not.toContain('composer dependencies');
  });
});
