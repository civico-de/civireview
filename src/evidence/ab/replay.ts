import { DEFAULT_EXEC_TIMEOUT_S } from './probe-command.ts';
import { shellQuote } from './test-targets.ts';
import type { EvidenceBundle } from '../types.ts';

// Store argv, never the runner's paths or a shell-parsed copy of check.command.
export function portableMounts(mounts: string[], a: string, b: string): string[] | undefined {
  const result: string[] = [];
  for (let i = 0; i < mounts.length; i += 2) {
    const flag = mounts[i]!;
    const spec = mounts[i + 1];
    if (!spec || !['--mount', '--mount-a', '--mount-b'].includes(flag)) return;
    const root = [a, b].find((path) => spec.startsWith(path + '/') || spec.startsWith(path + ':'));
    if (!root) return;
    const suffix = spec.slice(root.length);
    if (!/^[^:]*:\/var\/www\/html\/[^:]+:ro$/.test(suffix) || suffix.split('/').includes('..'))
      return;
    result.push(flag, (root === a ? 'A' : 'B') + suffix);
  }
  return result;
}

export function replayScript(
  bundle: EvidenceBundle,
  images: string[],
  mounts: string[],
  flags: string[],
  command: string[],
  steps?: string,
  timeoutSeconds = DEFAULT_EXEC_TIMEOUT_S,
): string | undefined {
  const merge = bundle.abReport.testedMerge;
  const a = merge?.base ?? bundle.pr.baseSha;
  const b = merge?.merge ?? bundle.pr.headSha;
  if (![a, b].every((sha) => /^[a-f0-9]{40}$/.test(sha))) return;
  if (!images.every((tag) => /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(tag))) return;
  const args = ['ck ab', ...images.map(shellQuote), '--name "cr-$id"', '--out "$dir/report"'];
  for (let i = 0; i < mounts.length; i += 2) {
    const flag = mounts[i]!;
    const spec = mounts[i + 1];
    if (!spec || !['--mount', '--mount-a', '--mount-b'].includes(flag) || !/^[AB][/:]/.test(spec))
      return;
    args.push('\\\n    ' + flag, '"$dir/"' + shellQuote(spec));
  }
  if (steps) args.push('--keep --expose --json "$dir/result.json"');
  args.push(...flags.map(shellQuote), '\\\n    --', ...command.map(shellQuote));
  const script = [
    '(',
    '  set -eu',
    ...(Number.isSafeInteger(bundle.pr.prNumber) && bundle.pr.prNumber > 0
      ? [
          `  if ! git cat-file -e '${a}^{commit}' || ! git cat-file -e '${b}^{commit}'; then`,
          `    echo 'Missing commits. For an upstream clone try git fetch origin refs/pull/${bundle.pr.prNumber}/${merge ? 'merge' : 'head'}' >&2`,
          "    echo 'A newer revision may no longer include the tested commits.' >&2",
          '    exit 1',
          '  fi',
        ]
      : []),
    '  dir=$(mktemp -d "$HOME/ck-review-XXXXXXXX")',
    '  id=$(basename "$dir" | tr A-Z a-z)',
    '  echo "Reports: $dir/report"',
    '  cleanup() {',
    '    failed=0',
    '    for side in A B; do',
    ...(steps
      ? [
          '      file="$dir/report/$side.compose.json"',
          '      if [ -f "$file" ]; then docker compose -f "$file" down -v || failed=1; fi',
        ]
      : []),
    '      if [ -f "$dir/$side/.git" ]; then git worktree remove --force "$dir/$side" || failed=1; fi',
    '    done',
    '    if [ "$failed" = 1 ]; then echo "Cleanup incomplete in $dir" >&2; exit 1; fi',
    '  }',
    '  trap cleanup EXIT',
    '  git worktree add --detach "$dir/A" ' + a,
    '  git worktree add --detach "$dir/B" ' + b,
    '  ' + args.join(' '),
    ...(steps
      ? [
          `  jq -e '.A.status == 0 and .B.status == 0' "$dir/result.json" >/dev/null || { echo "A/B setup failed" >&2; exit 1; }`,
          "  printf '%s\\n' " + shellQuote(steps) + ' > "$dir/steps.mts"',
          '  rc=0',
          '  for side in A B; do',
          '    phase=before',
          '    if [ "$side" = B ]; then phase=after; fi',
          '    url=$(jq -er ".urls.$side" "$dir/result.json")',
          '    ck steps "$url" "$dir/steps.mts" --phase "$phase" --timeout ' +
            shellQuote(String(timeoutSeconds)) +
            ' || rc=1',
          '  done',
          '  exit "$rc"',
        ]
      : []),
    ')',
  ].join('\n');
  if (script.length <= 12000 && !/[\r\0\u202a-\u202e\u2066-\u2069]/u.test(script)) return script;
}
