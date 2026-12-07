import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface HeadWorktreeHandle {
  effectiveCwd: string;
  atHeadSha: boolean;
  cleanup: () => Promise<void>;
}

/**
 * Ensures Stage 0/1/2 file tools (`Read`/`Grep`/`Glob`) inspect the exact PR
 * `headSha` even when the local checkout is on a different branch.
 */
export async function materializeHeadWorktree(
  cwd: string,
  headSha: string,
): Promise<HeadWorktreeHandle> {
  const noop: HeadWorktreeHandle = {
    effectiveCwd: cwd,
    atHeadSha: false,
    cleanup: async () => {},
  };
  if (!headSha || !/^[0-9a-f]{7,40}$/i.test(headSha) || !existsSync(cwd)) {
    return noop;
  }

  const runGit = async (args: string[]): Promise<{ code: number; out: string }> => {
    try {
      const proc = Bun.spawn(['git', '-C', cwd, ...args], {
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      return { code, out: out.trim() };
    } catch {
      return { code: 1, out: '' };
    }
  };

  const headRes = await runGit(['rev-parse', 'HEAD']);
  if (headRes.code !== 0) {
    return noop;
  }
  if (
    headRes.out.toLowerCase() === headSha.toLowerCase() ||
    headRes.out.toLowerCase().startsWith(headSha.toLowerCase())
  ) {
    // Uncommitted edits in the checkout would be read as if they were part of the PR head,
    // so a dirty tree is reviewed from a clean worktree of the same commit instead.
    const statusRes = await runGit(['status', '--porcelain', '--untracked-files=no']);
    if (statusRes.code === 0 && statusRes.out === '') {
      return { effectiveCwd: cwd, atHeadSha: true, cleanup: async () => {} };
    }
  }

  const existsRes = await runGit(['cat-file', '-e', `${headSha}^{commit}`]);
  if (existsRes.code !== 0) {
    return noop;
  }

  const wtDir = mkdtempSync(join(tmpdir(), 'civireview-head-'));
  const addRes = await runGit(['worktree', 'add', '--detach', wtDir, headSha]);
  if (addRes.code !== 0) {
    rmSync(wtDir, { recursive: true, force: true });
    return noop;
  }

  return {
    effectiveCwd: wtDir,
    atHeadSha: true,
    cleanup: async () => {
      await runGit(['worktree', 'remove', '--force', wtDir]);
      rmSync(wtDir, { recursive: true, force: true });
    },
  };
}
