import { z } from 'zod';

export const alertSchema = z.object({
  /** Posted at most once per key, also when lost coordinator state replays a receipt. */
  key: z.string().regex(/^[\w./#~-]+$/),
  repoFullName: z.string(),
  prNumber: z.number().int().positive(),
  runId: z.number().int().positive(),
  reason: z.string(),
});
export type WatchAlert = z.infer<typeof alertSchema>;

export type GitHubApi = (args: string[], body?: unknown) => string;

/** Error text can quote a pull request, so it must not mention anyone or carry markup. */
export function plainReason(text: string): string {
  return text.replace(/`/g, "'").replace(/\s+/g, ' ').trim().slice(0, 400);
}

const marker = (alert: WatchAlert) => `<!-- civireview:alert ${alert.key} -->`;

export function alertBody(alert: WatchAlert, repo: string, mention?: string): string {
  const { repoFullName, prNumber, runId } = alert;
  return [
    `${mention ? `@${mention} ` : ''}No review for [${repoFullName}#${prNumber}](https://github.com/${repoFullName}/pull/${prNumber}).`,
    '',
    `Reason: \`${plainReason(alert.reason)}\``,
    `Run: https://github.com/${repo}/actions/runs/${runId}`,
    '',
    marker(alert),
  ].join('\n');
}

/** Comments each alert on the one alert issue and returns those to try again on the next poll. */
export function postAlerts(
  alerts: WatchAlert[],
  target: { repo: string; issue: number; mention?: string },
  api: GitHubApi,
): WatchAlert[] {
  if (alerts.length === 0) return [];
  const path = `repos/${target.repo}/issues/${target.issue}`;
  let left = alerts;
  try {
    const pages: Array<Array<{ body?: string | null; user?: { login?: string } | null }>> =
      JSON.parse(
        api(['api', '--method', 'GET', '--paginate', '--slurp', `${path}/comments?per_page=100`]),
      );
    const posted = pages
      .flat()
      .filter((comment) => comment.user?.login === 'github-actions[bot]')
      .map((comment) => comment.body ?? '');
    left = alerts.filter((alert) => !posted.some((body) => body.includes(marker(alert))));
    if (left.length === 0) return [];
    if (JSON.parse(api(['api', path])).state === 'closed')
      api(['api', '--method', 'PATCH', path, '--input', '-'], { state: 'open' });
    for (const alert of left) {
      api(['api', '--method', 'POST', `${path}/comments`, '--input', '-'], {
        body: alertBody(alert, target.repo, target.mention),
      });
      left = left.filter((other) => other !== alert);
    }
  } catch (error) {
    // Reviews go on without the alert issue; the coordinator keeps what was not posted.
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`::warning::Could not post ${left.length} alert(s): ${plainReason(message)}`);
  }
  return left;
}
