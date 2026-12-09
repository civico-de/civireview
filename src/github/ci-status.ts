import { createHash } from 'node:crypto';
import type { CommitStatusInput } from '../evidence/jenkins.ts';
import type { WatcherMention, WatcherOctokit } from './watcher-auth.ts';

interface HeadCiStatus extends CommitStatusInput {
  source: 'status' | 'check';
  id?: number;
}

export interface HeadCi {
  headSha?: string;
  state: 'waiting' | 'failure' | 'success';
  statuses: HeadCiStatus[];
  failureId?: string;
  /** The required CI has not reported anything on this head. */
  silent?: boolean;
}

async function readPages<T>(load: (page: number) => Promise<T[]>): Promise<T[]> {
  const rows: T[] = [];
  for (let page = 1; ; page++) {
    const items = await load(page);
    rows.push(...items);
    if (items.length < 100) return rows;
  }
}

function checkState(status: string, conclusion?: string | null): string {
  if (status !== 'completed') return 'pending';
  switch (conclusion) {
    case 'success':
    case 'skipped':
    case 'neutral':
      return conclusion;
    case 'action_required':
    case 'cancelled':
    case 'failure':
    case 'stale':
    case 'timed_out':
    case 'startup_failure':
      return 'failure';
    default:
      return 'unknown';
  }
}

export async function readHeadCi(
  octokit: WatcherOctokit,
  { owner, repo, prNumber }: Pick<WatcherMention, 'owner' | 'repo' | 'prNumber'>,
): Promise<HeadCi> {
  const waiting: HeadCi = { state: 'waiting', statuses: [] };
  const { pulls, repos, checks } = octokit.rest;
  if (!pulls.get || !repos?.getCombinedStatusForRef || !checks?.listForRef) return waiting;
  const getStatuses = repos.getCombinedStatusForRef;
  try {
    const pr = await pulls.get({ owner, repo, pull_number: prNumber });
    const ref = pr.data.head?.sha;
    if (!ref) return waiting;
    waiting.headSha = ref;
    const params = { owner, repo, ref, per_page: 100 };
    const [commitStatuses, checkRuns] = await Promise.all([
      readPages(async (page) => {
        const { data } = await getStatuses({ ...params, page });
        if (!data.statuses) throw new Error('Missing commit status list');
        return data.statuses;
      }),
      readPages(async (page) => {
        const { data } = await checks.listForRef({ ...params, filter: 'latest', page });
        return data.check_runs;
      }),
    ]);
    const statuses = commitStatuses.map<HeadCiStatus>((item) => ({
      source: 'status',
      id: item.id,
      context: item.context ?? '',
      state: item.state ?? 'unknown',
      targetUrl: item.target_url,
      description: item.description,
    }));
    const hasJenkins = statuses.some((item) => item.context === 'CiviCRM-PR');
    for (const run of checkRuns) {
      statuses.push({
        source: 'check',
        id: run.id,
        context: run.name,
        state: checkState(run.status, run.conclusion),
        targetUrl: run.html_url,
        description: run.conclusion,
      });
    }
    const result = { ...waiting, statuses };
    if (owner.toLowerCase() === 'civicrm' && repo.toLowerCase() === 'civicrm-core' && !hasJenkins) {
      return { ...result, silent: true };
    }
    if (!statuses.length) return { ...result, silent: true };
    if (
      statuses.some(
        (item) =>
          !item.context ||
          !['success', 'failure', 'error', 'skipped', 'neutral'].includes(item.state),
      )
    ) {
      return result;
    }
    const failures = statuses.filter((item) => item.state === 'failure' || item.state === 'error');
    if (failures.length) {
      const identities = failures
        .map(({ source, context, id, targetUrl }) =>
          JSON.stringify([source, context, id, targetUrl]),
        )
        .toSorted();
      const failureId = createHash('sha256').update(JSON.stringify(identities)).digest('hex');
      return { ...result, state: 'failure', failureId };
    }
    if (statuses.some((item) => item.state === 'success')) return { ...result, state: 'success' };
    return result;
  } catch {
    return waiting;
  }
}
