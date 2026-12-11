import type { CiCheckItem, CiStatusReport } from './types.ts';

export interface CommitStatusInput {
  context: string;
  state: string;
  targetUrl?: string | null;
  description?: string | null;
}

export interface FetchJenkinsStatusOptions {
  statuses: CommitStatusInput[];
  fetchImpl?: typeof fetch;
  jenkinsUser?: string;
  jenkinsToken?: string;
  timeoutMs?: number;
  onRetryAvailable?: (submit: () => Promise<void>) => void;
}

const JENKINS_BASE = 'https://test.civicrm.org';
const DUDERINO_BATCH_RE =
  /^https:\/\/test\.civicrm\.org\/duderino\/batch\/[A-Za-z0-9._-]+\/\d+(?=[/?#]|$)/i;

function normalizeCiState(rawState: string): CiCheckItem['state'] {
  const s = rawState.toLowerCase();
  if (s === 'success' || s === 'passed') return 'success';
  if (s === 'failure' || s === 'failed') return 'failure';
  if (s === 'pending' || s === 'queued' || s === 'in_progress') return 'pending';
  if (s === 'error') return 'error';
  return 'unknown';
}

function stripHtmlTags(raw: string): string {
  return raw
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface DuderinoFailedTask {
  job: string;
  build: string;
  jobUrl: string;
  cells: string;
  results: string;
}

/**
 * Parses failed task rows from `test.civicrm.org/duderino/batch/.../tasks?filter=failed`.
 */
export function parseDuderinoFailedTasks(html: string): DuderinoFailedTask[] {
  const flat = html.replace(/\r?\n/g, ' ');
  const tasks: DuderinoFailedTask[] = [];
  const rowMatches = flat.match(/<tr><td><a href="https?:\/\/test\.civicrm\.org\/job\/.*?<\/tr>/gi);
  if (!rowMatches) return tasks;

  for (const row of rowMatches) {
    const linkMatch = row.match(
      /href="(https?:\/\/test\.civicrm\.org\/job\/([A-Za-z0-9._-]+)\/(\d+))"/i,
    );
    if (!linkMatch?.[1] || !linkMatch[2] || !linkMatch[3]) continue;
    const jobUrl = linkMatch[1];
    const job = linkMatch[2];
    const build = linkMatch[3];

    const codeCells = Array.from(row.matchAll(/<code>([^<]*)<\/code>/gi))
      .slice(0, 3)
      .map((m) => stripHtmlTags(m[1] ?? ''))
      .filter(Boolean)
      .join(' ');

    const resultsMatch = row.match(/<td><div>(.*?)<\/div><\/td><td><div role="group"/i);
    const results = resultsMatch?.[1] ? stripHtmlTags(resultsMatch[1]) : '';

    tasks.push({
      job,
      build,
      jobUrl,
      cells: codeCells,
      results,
    });
  }
  return tasks;
}

// A fresh runner can lose its local reservation. Duderino keeps the task's attempts.
async function hasSingleBuild(
  action: URL,
  task: DuderinoFailedTask,
  fetchFn: typeof fetch,
  timeoutMs: number,
) {
  const details = new URL(action.pathname.replace(/\/retry$/, ''), action.origin);
  const response = await fetchFn(details, {
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) return false;
  const attempts: string[] = [];
  let title = '';
  await new HTMLRewriter()
    .on('.panel-title a', {
      element(a) {
        title = '';
        a.onEndTag(() => {
          if (/^Jenkins (Build|Queue)\b/.test(title.trim())) attempts.push(title.trim());
        });
      },
      text(chunk) {
        title += chunk.text;
      },
    })
    .transform(response)
    .text();
  return attempts.length === 1 && attempts[0] === `Jenkins Build (${task.job} #${task.build})`;
}

// Keep signed actions in this request's closure, outside the evidence sent to the model.
async function readTaskRetries(
  html: string,
  batch: string,
  tasks: DuderinoFailedTask[],
  fetchFn: typeof fetch,
  timeoutMs: number,
) {
  if (
    !/^https:\/\/test\.civicrm\.org\/duderino\/batch\/CiviCRM-PR\/\d+$/.test(batch) ||
    !tasks.length
  )
    return;
  const actions = new Map<string, URL>();
  let rows = 0;
  let rowActions = 0;
  let valid = true;
  await new HTMLRewriter()
    .on('tbody > tr', {
      element(row) {
        rows++;
        rowActions = 0;
        row.onEndTag(() => {
          if (rowActions !== 1) valid = false;
        });
      },
    })
    .on('tbody > tr td a[hx-post]', {
      element(a) {
        const url = URL.parse(a.getAttribute('hx-post') ?? '', batch);
        if (!url || url.origin !== JENKINS_BASE || url.username || url.password || url.hash) return;
        const task = url.pathname.match(/^(.+)\/(\d+)\/retry$/);
        if (!task || url.origin + task[1] !== batch || !url.searchParams.get('jwt')) return;
        actions.set(url.pathname, url);
        rowActions++;
      },
    })
    .transform(new Response(html))
    .text();
  if (!valid || rows !== tasks.length || actions.size !== tasks.length) return;
  return async () => {
    const results = await Promise.all(
      Array.from(actions.values(), async (url, index) => {
        try {
          if (!(await hasSingleBuild(url, tasks[index]!, fetchFn, timeoutMs))) return 'unconfirmed';
          const response = await fetchFn(url, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (response.ok && (await response.text()).trim() === 'OK') return 'queued';
          if ([400, 401, 403, 404, 422, 429].includes(response.status)) return 'refused';
        } catch {
          // Fetch errors can include the signed URL.
        }
        return 'unconfirmed';
      }),
    );
    const queued = results.filter((result) => result === 'queued').length;
    if (queued !== results.length) {
      throw Object.assign(
        new Error(`Duderino confirmed ${queued} of ${results.length} task retries`),
        {
          definitelyRefused: results.every((result) => result === 'refused'),
        },
      );
    }
  };
}

/**
 * Extracts offending file paths from Duderino's public `CiviCRM-Style/<build>/bad-style` page.
 */
export function parseBadStyleFiles(html: string): string[] {
  const marker = 'id="bad-style-details-body"';
  const idx = html.indexOf(marker);
  if (idx === -1) return [];
  const slice = html.slice(idx);
  const endIdx = slice.indexOf('</ul>');
  const section = endIdx !== -1 ? slice.slice(0, endIdx) : slice.slice(0, 4000);
  const files: string[] = [];
  for (const m of section.matchAll(/<code>([^<]+)<\/code>/gi)) {
    const file = stripHtmlTags(m[1] ?? '');
    if (file && !files.includes(file)) {
      files.push(file);
    }
  }
  return files.slice(0, 30);
}

type StyleDiagnostic = NonNullable<CiStatusReport['styleDiagnostics']>[number];

function parseStyleDiagnostics(log: string): StyleDiagnostic[] {
  const diagnostics = new Map<string, StyleDiagnostic>();
  let phpFile = '';
  for (const raw of log.split(/\r?\n/)) {
    const line = Bun.stripANSI(raw).trim();
    if (line.startsWith('FILE: ')) phpFile = line.slice(6).replace(/^.*\/web\/src\//, '');
    const js = line.match(/^([\w./-]+\.js): line (\d+), col \d+, (.{1,350} \([EW]\d+\))$/);
    const php = phpFile && line.match(/^(\d+)\s*\|\s*(?:ERROR|WARNING)\s*\|\s*(.{1,350})$/);
    const file = js?.[1] ?? phpFile;
    const number = Number(js?.[2] ?? (php && php[1]));
    const message = js?.[3] ?? (php && php[2]);
    if (file && number > 0 && message) {
      diagnostics.set(line + file, { file, line: number, message });
      if (diagnostics.size === 20) break;
    }
  }
  return [...diagnostics.values()];
}

async function readConsole(
  job: string,
  build: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  auth?: string,
): Promise<{ log: string; truncated: boolean } | { reason: string }> {
  if (!auth) return { reason: 'Jenkins console credentials unavailable' };
  try {
    const response = await fetchFn(`${JENKINS_BASE}/job/${job}/${build}/consoleText`, {
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'text/plain', Authorization: auth },
    });
    if (!response.ok) return { reason: `Jenkins console HTTP ${response.status}` };
    const reader = response.body?.getReader();
    if (!reader) return { reason: 'empty Jenkins console' };
    const decoder = new TextDecoder();
    let remaining = 2 * 1024 * 1024;
    let log = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) return { log: log + decoder.decode(), truncated: false };
      log += decoder.decode(value.subarray(0, remaining), { stream: true });
      if (value.length > remaining) {
        await reader.cancel();
        return { log: log.slice(0, log.lastIndexOf('\n') + 1), truncated: true };
      }
      remaining -= value.length;
    }
  } catch {
    return { reason: 'Jenkins console request failed' };
  }
}

async function styleConsole(
  build: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  auth?: string,
): Promise<
  { diagnostics: StyleDiagnostic[]; reason?: never } | { reason: string; diagnostics?: never }
> {
  const result = await readConsole('CiviCRM-Style', build, fetchFn, timeoutMs, auth);
  if ('reason' in result) return result;
  const diagnostics = parseStyleDiagnostics(result.log);
  if (diagnostics.length) return { diagnostics };
  return {
    reason: result.truncated
      ? 'no recognized style diagnostics in first 2 MiB of Jenkins console'
      : 'no recognized style diagnostics in Jenkins console',
  };
}

const CONSOLE_FAILURE_RE =
  /fatal error|uncaught|server has gone away|out of memory|segmentation fault|no space left|\bkilled\b|timed out|exceeded/i;

/** The distinct error lines of a build log, for a job that left no test report. */
export function consoleFailureLines(log: string): string[] {
  const lines = new Set<string>();
  for (const raw of log.split(/\r?\n/)) {
    const line = Bun.stripANSI(raw).trim();
    if (!CONSOLE_FAILURE_RE.test(line) || /Kill process \(pid=/.test(line)) continue;
    lines.add(line.slice(0, 300));
    if (lines.size === 8) break;
  }
  return [...lines];
}

interface ExtractedJenkinsCase {
  label: string;
  traceSnippet?: string;
  traceComplete: boolean;
}

function extractJenkinsFailedCasesFromJson(data: unknown): ExtractedJenkinsCase[] {
  const failed: ExtractedJenkinsCase[] = [];
  const seen = new Set<string>();
  if (!data || typeof data !== 'object') return failed;
  const obj = data as Record<string, unknown>;
  const suites = Array.isArray(obj.suites) ? obj.suites : [];
  for (const suite of suites) {
    if (!suite || typeof suite !== 'object') continue;
    const cases = Array.isArray((suite as Record<string, unknown>).cases)
      ? ((suite as Record<string, unknown>).cases as unknown[])
      : [];
    for (const testCase of cases) {
      if (!testCase || typeof testCase !== 'object') continue;
      const tc = testCase as Record<string, unknown>;
      const status = typeof tc.status === 'string' ? tc.status.toUpperCase() : '';
      if (status === 'FAILED' || status === 'REGRESSION') {
        const cls = typeof tc.className === 'string' ? tc.className : '';
        const name = typeof tc.name === 'string' ? tc.name : '';
        const label = cls && name ? `${cls}::${name}` : cls || name;
        if (!label || seen.has(label)) continue;
        seen.add(label);

        const rawTrace =
          typeof tc.errorStackTrace === 'string' && tc.errorStackTrace.trim()
            ? tc.errorStackTrace
            : typeof tc.errorDetails === 'string'
              ? tc.errorDetails
              : '';
        const traceLines = rawTrace
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.length > 0 && l !== label);
        const traceSnippet =
          traceLines.length > 0 ? traceLines.slice(0, 5).join(' | ').slice(0, 320) : undefined;
        failed.push({
          label,
          traceSnippet,
          traceComplete: traceSnippet === traceLines.join(' | '),
        });
        if (failed.length >= 25) return failed;
      }
    }
  }
  return failed;
}

/**
 * Summarizes PR commit statuses and fetches public CiviCRM Duderino failed
 * tasks, `CiviCRM-Style` bad-style files, and optional authenticated Jenkins
 * `/testReport/api/json` failed test names + stack traces without throwing.
 */
export async function fetchJenkinsStatus(
  options: FetchJenkinsStatusOptions,
): Promise<CiStatusReport> {
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8000;
  const jenkinsUser = options.jenkinsUser ?? process.env.CIVICRM_JENKINS_USER;
  const jenkinsToken = options.jenkinsToken ?? process.env.CIVICRM_JENKINS_TOKEN;
  const authHeader =
    jenkinsUser && jenkinsToken
      ? `Basic ${Buffer.from(`${jenkinsUser}:${jenkinsToken}`).toString('base64')}`
      : undefined;

  const checks: CiCheckItem[] = [];
  let jenkinsBatchUrl: string | undefined;
  const jenkinsFailedTests: string[] = [];
  const jenkinsFailureDetails: string[] = [];

  for (const st of options.statuses) {
    const targetUrl = st.targetUrl ?? undefined;
    const item: CiCheckItem = {
      name: st.context,
      state: normalizeCiState(st.state),
      targetUrl,
      description: st.description ?? undefined,
    };

    if (targetUrl) {
      const batchMatch = targetUrl.match(DUDERINO_BATCH_RE);
      if (batchMatch && !jenkinsBatchUrl) {
        jenkinsBatchUrl = batchMatch[0];
      }
    }

    checks.push(item);
  }

  const failingJenkinsJobs: Array<{
    job: string;
    build: string;
    jobUrl: string;
    header: string;
    expectedFailures?: number;
  }> = [];
  const styleBuilds = new Map<string, string>();
  const noReportJobs: Array<{ job: string; build: string; header: string }> = [];
  const styleDiagnostics: StyleDiagnostic[] = [];
  let failureEvidenceComplete = true;

  // 1. Fetch public Duderino failed tasks page (`<batchUrl>/tasks?filter=failed`)
  if (jenkinsBatchUrl) {
    try {
      const resp = await fetchFn(`${jenkinsBatchUrl}/tasks?filter=failed`, {
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { Accept: 'text/html' },
      });
      if (resp.ok) {
        const html = await resp.text();
        const tasks = parseDuderinoFailedTasks(html);
        const dataRows = html.match(/<tr\b[^>]*>\s*<td\b/gi)?.length ?? 0;
        if (!tasks.length || tasks.length !== dataRows || tasks.length > 6) {
          failureEvidenceComplete = false;
        }
        if (options.onRetryAvailable && failureEvidenceComplete) {
          const submit = await readTaskRetries(html, jenkinsBatchUrl, tasks, fetchFn, timeoutMs);
          if (submit) options.onRetryAvailable(submit);
        }
        for (const task of tasks.slice(0, 6)) {
          const header = `${task.job} #${task.build}${task.cells ? ` (${task.cells})` : ''}${task.results ? ` — ${task.results}` : ''}`;
          const failedCount = task.results.match(/\b([1-9]\d*)\s+failed/i)?.[1];
          if (task.job === 'CiviCRM-Style') {
            styleBuilds.set(task.build, header);
          } else if (failedCount) {
            failingJenkinsJobs.push({
              job: task.job,
              build: task.build,
              jobUrl: `${JENKINS_BASE}/job/${task.job}/${task.build}`,
              expectedFailures: Number(failedCount),
              header,
            });
            if (!authHeader) {
              jenkinsFailureDetails.push(
                `${header} (test names require CIVICRM_JENKINS_USER + CIVICRM_JENKINS_TOKEN)`,
              );
            }
          } else {
            // Duderino can report an executor failure before JUnit starts.
            if (
              !/agent (?:went offline|disconnected)|lost (?:connection to (?:the )?)?(?:agent|executor)/i.test(
                task.results,
              )
            ) {
              failureEvidenceComplete = false;
            }
            noReportJobs.push({ job: task.job, build: task.build, header });
          }
        }
      } else {
        failureEvidenceComplete = false;
      }
    } catch {
      failureEvidenceComplete = false;
    }
  }

  // Also include any direct `/job/<name>/<build>` failing commit status URLs
  for (const c of checks) {
    if (c.state !== 'failure' && c.state !== 'error') continue;
    if (jenkinsBatchUrl && c.targetUrl?.match(DUDERINO_BATCH_RE)?.[0] === jenkinsBatchUrl) continue;
    const directMatch = c.targetUrl?.match(
      /^(https:\/\/test\.civicrm\.org\/job\/([A-Za-z0-9._-]+)\/(\d+))(?=[/?#]|$)/i,
    );
    if (directMatch?.[2] === 'CiviCRM-Style' && directMatch[3]) {
      if (!styleBuilds.has(directMatch[3]))
        styleBuilds.set(directMatch[3], `CiviCRM-Style #${directMatch[3]}`);
      continue;
    }
    if (!directMatch) failureEvidenceComplete = false;
    if (
      directMatch?.[1] &&
      directMatch[2] &&
      directMatch[3] &&
      !failingJenkinsJobs.some((j) => j.jobUrl === directMatch[1])
    ) {
      failingJenkinsJobs.push({
        job: directMatch[2],
        build: directMatch[3],
        jobUrl: directMatch[1],
        header: `${directMatch[2]} #${directMatch[3]}`,
      });
    }
  }

  for (const { job, build, header } of noReportJobs) {
    const result = await readConsole(job, build, fetchFn, timeoutMs, authHeader);
    const lines = 'reason' in result ? [] : consoleFailureLines(result.log);
    jenkinsFailureDetails.push(
      lines.length
        ? `${header} (no JUnit test report; console errors:\n${lines.join('\n')})`
        : `${header} (no JUnit test report — see console)`,
    );
  }

  for (const [build, header] of styleBuilds) {
    let reportStatus = 'style report request failed';
    try {
      const response = await fetchFn(
        `${JENKINS_BASE}/duderino/build/CiviCRM-Style/${build}/bad-style`,
        {
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
          headers: { Accept: 'text/html' },
        },
      );
      reportStatus = `style report HTTP ${response.status}`;
      if (response.ok) {
        const html = await response.text();
        const files = parseBadStyleFiles(html);
        if (files.length) {
          jenkinsFailureDetails.push(`${header}: bad style in ${files.join(', ')}`);
          for (const file of files) {
            const tag = `CiviCRM-Style:${file}`;
            if (!jenkinsFailedTests.includes(tag)) jenkinsFailedTests.push(tag);
          }
          reportStatus = 'style report listed affected files';
        } else {
          reportStatus = 'style report listed no files';
        }
      }
    } catch {
      // The authenticated console can still provide the lint result.
    }
    const result = await styleConsole(build, fetchFn, timeoutMs, authHeader);
    // The console parser recognizes lint diagnostics, not every possible build failure.
    failureEvidenceComplete = false;
    if (result.diagnostics) {
      styleDiagnostics.push(...result.diagnostics);
      jenkinsFailureDetails.push(
        header +
          ': ' +
          result.diagnostics.map((d) => `${d.file}:${d.line}: ${d.message}`).join('\n'),
      );
    } else {
      jenkinsFailureDetails.push(`${header} (${reportStatus}; ${result.reason})`);
    }
  }

  // 2. If Jenkins credentials are available, fetch exact failed test names + stack traces
  if ((!authHeader && failingJenkinsJobs.length > 0) || failingJenkinsJobs.length > 5) {
    failureEvidenceComplete = false;
  }
  if (authHeader && failingJenkinsJobs.length > 0) {
    const reportTree =
      'failCount,passCount,skipCount,suites[cases[className,name,status,errorStackTrace,errorDetails]]';
    for (const target of failingJenkinsJobs.slice(0, 5)) {
      try {
        const cleanUrl = target.jobUrl.replace(/\/+$/, '');
        const reportUrl = `${cleanUrl}/testReport/api/json?tree=${reportTree}`;
        const resp = await fetchFn(reportUrl, {
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            Authorization: authHeader,
            Accept: 'application/json',
          },
        });
        if (resp.ok) {
          const json = await resp.json();
          const cases = extractJenkinsFailedCasesFromJson(json);
          if (
            !cases.length ||
            cases.length !== json.failCount ||
            cases.length > 8 ||
            (target.expectedFailures !== undefined && cases.length !== target.expectedFailures) ||
            cases.some((c) => !c.traceComplete)
          ) {
            failureEvidenceComplete = false;
          }
          if (cases.length > 0) {
            const caseSummaries = cases
              .slice(0, 8)
              .map((c) => (c.traceSnippet ? `${c.label} (${c.traceSnippet})` : c.label));
            jenkinsFailureDetails.push(`${target.header}: ${caseSummaries.join('; ')}`);
            for (const c of cases) {
              if (!jenkinsFailedTests.includes(c.label)) {
                jenkinsFailedTests.push(c.label);
              }
            }
          } else {
            jenkinsFailureDetails.push(target.header);
          }
        } else {
          failureEvidenceComplete = false;
          jenkinsFailureDetails.push(`${target.header} (Jenkins API HTTP ${resp.status})`);
        }
      } catch {
        failureEvidenceComplete = false;
        jenkinsFailureDetails.push(target.header);
      }
    }
  }

  let overallState: CiStatusReport['overallState'] = 'unknown';
  if (checks.length > 0) {
    if (checks.some((c) => c.state === 'failure' || c.state === 'error')) {
      overallState = 'failure';
    } else if (checks.some((c) => c.state === 'pending')) {
      overallState = 'pending';
    } else if (checks.every((c) => c.state === 'success')) {
      overallState = 'success';
    }
  }

  const passedCount = checks.filter((c) => c.state === 'success').length;
  const failedCount = checks.filter((c) => c.state === 'failure' || c.state === 'error').length;
  const pendingCount = checks.filter((c) => c.state === 'pending').length;

  const summary =
    checks.length === 0
      ? 'No CI commit statuses reported.'
      : `${checks.length} CI checks: ${passedCount} passed, ${failedCount} failed, ${pendingCount} pending${jenkinsFailedTests.length > 0 ? ` (${jenkinsFailedTests.length} failed test(s) extracted)` : ''}.`;

  return {
    overallState,
    checks,
    jenkinsBatchUrl,
    ...(failedCount ? { failureEvidenceComplete } : {}),
    jenkinsFailedTests,
    ...(styleDiagnostics.length ? { styleDiagnostics } : {}),
    ...(jenkinsFailureDetails.length > 0 ? { jenkinsFailureDetails } : {}),
    summary,
  };
}
