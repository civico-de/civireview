import type { ExecFn } from './parsers.ts';

/**
 * Fetches GitHub's test merge of the PR (`refs/pull/N/merge`): the head merged onto the
 * base branch as GitHub last saw it. Returns an error text when GitHub has no merge,
 * e.g. for a PR with conflicts, or when the merge is of another head.
 */
export async function fetchPrMerge(params: {
  repoRoot: string;
  prNumber: number;
  baseSha: string;
  headSha: string;
  execFn: ExecFn;
}): Promise<{ base: string; merge: string } | { error: string }> {
  const { repoRoot, prNumber, baseSha, headSha, execFn } = params;
  const ref = `refs/civireview/pull-${prNumber}-merge`;
  const fetched = await execFn(
    ['git', '-C', repoRoot, 'fetch', '--no-tags', 'origin', `+refs/pull/${prNumber}/merge:${ref}`],
    { timeoutMs: 180_000 },
  );
  if (fetched.exitCode !== 0) {
    return { error: `GitHub has no merge of the PR into its base (${fetched.stderr.trim()})` };
  }
  const parents = await execFn(['git', '-C', repoRoot, 'rev-list', '--parents', '-n', '1', ref], {
    timeoutMs: 10_000,
  });
  const [merge, base, head] = parents.stdout.trim().split(/\s+/);
  if (parents.exitCode !== 0 || !merge || !base || !head) {
    return { error: `${ref} is not a merge commit` };
  }
  if (head !== headSha) {
    return {
      error: `GitHub's merge is of ${head.slice(0, 10)}, not of the head ${headSha.slice(0, 10)}`,
    };
  }
  const contains = await execFn(
    ['git', '-C', repoRoot, 'merge-base', '--is-ancestor', baseSha, base],
    { timeoutMs: 30_000 },
  );
  if (contains.exitCode !== 0) {
    return {
      error: `GitHub's merge is onto ${base.slice(0, 10)}, which lacks the base ${baseSha.slice(0, 10)}`,
    };
  }
  return { base, merge };
}
