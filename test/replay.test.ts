import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { portableMounts, replayScript } from '../src/evidence/ab/replay.ts';
import { formatReviewMarkdown } from '../src/github/formatter.ts';
import { makeSampleBundle, makeSampleReview } from './helpers/review-fixtures.ts';

test('rejects unknown mounts and ambiguous revisions', () => {
  expect(
    portableMounts(['--mount', '/tmp/C:/var/www/html/core:ro'], '/tmp/A', '/tmp/B'),
  ).toBeUndefined();
  expect(replayScript(makeSampleBundle(), ['a', 'b'], [], [], ['true'])).toBeUndefined();
});

for (const mode of ['shell', 'browser'] as const) {
  test(
    'runs the published ' + mode + ' script with the tested merge and cleans both worktrees',
    () => {
      const cwd = mkdtempSync(join(tmpdir(), 'ck review '));
      try {
        const git = (...args: string[]) =>
          execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
        git('init', '-q');
        const commit = (label: string) => {
          writeFileSync(join(cwd, 'version'), label);
          git('add', 'version');
          git(
            '-c',
            'user.name=Fixture',
            '-c',
            'user.email=test@example.org',
            '-c',
            'commit.gpgsign=false',
            'commit',
            '-qm',
            label,
          );
          return git('rev-parse', 'HEAD');
        };
        const bundle = makeSampleBundle();
        bundle.abReport.testedMerge = { base: commit('base'), merge: commit('merge') };
        const mounts = portableMounts(
          [
            '--mount-a',
            '/runner/A/version:/var/www/html/core/version:ro',
            '--mount-b',
            '/runner/B/version:/var/www/html/core/version:ro',
          ],
          '/runner/A',
          '/runner/B',
        )!;
        bundle.abReport.standaloneReplay = {
          mounts,
          flags: [],
          command: ['cv', 'ext:enable', 'foo'],
        };
        const review = makeSampleReview();
        const proof =
          mode === 'shell'
            ? "false\necho $SIDE:$?\necho '$(touch unexpected)'"
            : "export default async () => 'ok'";
        Object.assign(review.findings[0]!, { liveProofMode: mode, liveProofCommand: proof });
        const body = formatReviewMarkdown(review, bundle).inlineComments[0]!.body;
        const script = body.split('```sh\n')[1]!.split('\n```')[0]!;
        writeFileSync(join(cwd, 'cv'), '#!/bin/sh\necho "$SIDE $*" >> setup\n', { mode: 0o755 });
        writeFileSync(
          join(cwd, 'docker'),
          '#!/bin/sh\necho "$3" >> cleanup\ncase "$3" in *A.compose.json) exit 1;; esac\n',
          { mode: 0o755 },
        );
        writeFileSync(
          join(cwd, 'ck'),
          `#!/bin/sh
set -eu
printf '%s\\n' "$@" >> calls
if [ "$1" = steps ]; then
 cat "$3" >> calls
 [ "$5" = after ]
 exit
fi
while [ "$#" -gt 0 ]; do
 case "$1" in
 --mount-a|--mount-b) cat "\${2%%:*}" >> versions ;;
 --out) mkdir -p "$2"; touch "$2/A.compose.json" "$2/B.compose.json" ;;
 --) shift; for SIDE in A B; do export SIDE; "$@"; done; exit ;;
 --json) echo '{"A":{"status":0},"B":{"status":0},"urls":{"A":"http://localhost:8400","B":"http://localhost:8401"}}' > "$2" ;;
 esac
 shift
done
`,
          { mode: 0o755 },
        );
        const run = spawnSync('/bin/sh', ['-c', script], {
          cwd,
          encoding: 'utf8',
          env: { ...process.env, HOME: cwd, PATH: cwd + ':' + process.env.PATH },
        });
        expect(run.status, run.stderr).toBe(mode === 'shell' ? 0 : 1);
        expect(readFileSync(join(cwd, 'versions'), 'utf8')).toBe('basemerge');
        const calls = readFileSync(join(cwd, 'calls'), 'utf8');
        expect(calls).toContain(proof);
        if (mode === 'browser') {
          expect(calls).toContain('after');
          expect(run.stderr).toContain('Cleanup incomplete');
          expect(readFileSync(join(cwd, 'cleanup'), 'utf8')).toContain('B.compose.json');
        } else {
          expect(run.stdout).toContain('A:1');
          expect(run.stdout).toContain('B:1');
          expect(readFileSync(join(cwd, 'setup'), 'utf8')).toContain('B ext:enable foo');
        }
        expect(readdirSync(cwd)).not.toContain('unexpected');
        expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  );
}

test('keeps verification and complete runnable checks when the review approaches the GitHub limit', () => {
  const bundle = makeSampleBundle();
  bundle.pr.baseSha = 'a'.repeat(40);
  bundle.pr.headSha = 'b'.repeat(40);
  for (let i = 0; i < 8; i++) {
    bundle.abReport.checks.push({
      name: 'proof-of-fix',
      imageA: 'standalone-master',
      imageB: 'standalone-master',
      status: 'FAIL',
      command: '/runner/private/ck ab',
      fixed: [],
      regressions: ['testFail'],
      bothFail: [],
      gone: [],
      passedBoth: [],
      basePassingTests: [],
      addedTestMethods: [],
      summary: 'one regression',
      replay: {
        mounts: [
          '--mount-a',
          'A:/var/www/html/ext/example:ro',
          '--mount-b',
          'B:/var/www/html/ext/example:ro',
        ],
        flags: ['--browser'],
        command: ['ckcoretest', '--filter', 'x'.repeat(9500)],
      },
    });
  }
  const { summaryBody } = formatReviewMarkdown(makeSampleReview(), bundle);
  expect(summaryBody).toContain('Upgrade step not run');
  expect(summaryBody).toContain('1 test red on A, green on B');
  expect(summaryBody).toContain("'--browser'");
  expect(summaryBody).not.toContain('/runner/private');
  expect(summaryBody.match(/Rerun proof-of-fix/g)!.length).toBeLessThan(8);
  expect(summaryBody).not.toContain('truncated');
});
