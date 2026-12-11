import { describe, expect, test } from 'bun:test';
import { computeFinalVerdict } from '../src/engine/findings.ts';
import { computeConfidenceScore, reconcileMatrixForTriage } from '../src/engine/matrix.ts';
import {
  fetchJenkinsStatus,
  parseBadStyleFiles,
  parseDuderinoFailedTasks,
} from '../src/evidence/jenkins.ts';

const SAMPLE_DUDERINO_FAILED_HTML = `
<table class="table table-striped">
<tbody>
<tr><td><a href="https://test.civicrm.org/job/CiviCRM-Test/257689"><span class="glyphicon glyphicon-remove text-danger"></span></a></td><td><code>drupal-clean</code></td><td><code>php82m57</code></td><td><code>phpunit-e2e phpunit-uf</code></td><td><code>disable</code></td><td><span>test-3</span></td><td><div><a href="https://test.civicrm.org/job/CiviCRM-Test/257689/testReport"><span class="text-danger">2 failed</span>, <span class="text-success">1481 passed</span>, <span class="text-warning">404 skipped</span></a></div></td><td><div role="group" class="btn-group"></div></td></tr>
<tr><td><a href="https://test.civicrm.org/job/CiviCRM-Style/99100"><span class="glyphicon glyphicon-remove text-danger"></span></a></td><td><code>style</code></td><td><code>php82</code></td><td><code>civilint</code></td><td><code>disable</code></td><td><span>test-1</span></td><td><div><span class="text-danger">1 failed</span></div></td><td><div role="group" class="btn-group"></div></td></tr>
</tbody>
</table>
`;

const SAMPLE_BAD_STYLE_HTML = `
<div id="bad-style-details-body">
  <ul>
    <li><code>CRM/Contact/BAO/Contact.php</code></li>
    <li><code>ext/sequentialcreditnotes/sequentialcreditnotes.php</code></li>
  </ul>
</div>
`;

describe('Jenkins / Duderino CI evidence & flaky-CI reconciliation', () => {
  test('parseDuderinoFailedTasks and parseBadStyleFiles extract job metadata and style files', () => {
    const tasks = parseDuderinoFailedTasks(SAMPLE_DUDERINO_FAILED_HTML);
    expect(tasks).toHaveLength(2);
    expect(tasks[0]!.job).toBe('CiviCRM-Test');
    expect(tasks[0]!.build).toBe('257689');
    expect(tasks[0]!.cells).toBe('drupal-clean php82m57 phpunit-e2e phpunit-uf');
    expect(tasks[0]!.results).toBe('2 failed, 1481 passed, 404 skipped');

    const badFiles = parseBadStyleFiles(SAMPLE_BAD_STYLE_HTML);
    expect(badFiles).toEqual([
      'CRM/Contact/BAO/Contact.php',
      'ext/sequentialcreditnotes/sequentialcreditnotes.php',
    ]);
  });

  test('fetchJenkinsStatus follows Duderino failed jobs into authenticated Jenkins testReport API and public bad-style', async () => {
    const requestedUrls: string[] = [];
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      requestedUrls.push(u);
      if (u.includes('/tasks?filter=failed')) {
        return new Response(SAMPLE_DUDERINO_FAILED_HTML, { status: 200 });
      }
      if (u.includes('/bad-style')) {
        return new Response(SAMPLE_BAD_STYLE_HTML, { status: 200 });
      }
      if (u.endsWith('/job/CiviCRM-Style/99100/consoleText')) {
        return new Response('ext/mixed.js: line 9, col 10, Unexpected token. (E030)');
      }
      if (u.includes('/job/CiviCRM-Test/257689/testReport/api/json')) {
        const headers = init?.headers as Record<string, string> | undefined;
        expect(headers?.Authorization).toMatch(/^Basic /);
        return new Response(
          JSON.stringify({
            failCount: 1,
            passCount: 1481,
            skipCount: 404,
            suites: [
              {
                cases: [
                  {
                    className: 'E2E_Core_SeleniumFlakeTest',
                    name: 'testSlowModalTimeout',
                    status: 'FAILED',
                    errorStackTrace:
                      'E2E_Core_SeleniumFlakeTest::testSlowModalTimeout\nTimed out waiting for modal after 30s\n/var/www/tests/E2E/SeleniumFlakeTest.php:88',
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    }) as unknown as typeof fetch;

    const ci = await fetchJenkinsStatus({
      statuses: [
        {
          context: 'CiviCRM-PR',
          state: 'failure',
          targetUrl: 'https://test.civicrm.org/duderino/batch/CiviCRM-PR/20894421',
        },
      ],
      jenkinsUser: 'botuser',
      jenkinsToken: 'secret-token',
      fetchImpl: mockFetch,
    });

    expect(ci.overallState).toBe('failure');
    expect(ci.failureEvidenceComplete).toBe(false);
    expect(ci.jenkinsBatchUrl).toBe('https://test.civicrm.org/duderino/batch/CiviCRM-PR/20894421');
    expect(ci.jenkinsFailedTests).toContain('E2E_Core_SeleniumFlakeTest::testSlowModalTimeout');
    expect(ci.jenkinsFailedTests).toContain('CiviCRM-Style:CRM/Contact/BAO/Contact.php');
    expect(ci.styleDiagnostics?.[0]?.file).toBe('ext/mixed.js');
    expect(ci.jenkinsFailureDetails?.some((d) => d.includes('Timed out waiting for modal'))).toBe(
      true,
    );
    expect(requestedUrls.some((u) => u.includes('/testReport/api/json'))).toBe(true);
  });

  test('complete evidence requires all failed cases, full traces and every failed status', async () => {
    const direct = {
      context: 'PR',
      state: 'failure',
      targetUrl: 'https://test.civicrm.org/job/CiviCRM-Test/123',
    };
    const failed = {
      className: 'ExampleTest',
      name: 'testRunner',
      status: 'FAILED',
      errorDetails: 'Lost connection to agent',
    };
    for (const [cases, failCount, status, expected] of [
      [[failed], 1, 200, true],
      [[failed], 2, 200, false],
      [[{ ...failed, errorDetails: 'x'.repeat(321) }], 1, 200, false],
      [[failed], 1, 403, false],
      [Array.from({ length: 9 }, (_, i) => ({ ...failed, name: String(i) })), 9, 200, false],
    ] as const) {
      const ci = await fetchJenkinsStatus({
        statuses: [direct],
        jenkinsUser: 'fixture',
        jenkinsToken: 'fixture',
        fetchImpl: (async (url, init) => {
          expect(String(url)).toStartWith(
            'https://test.civicrm.org/job/CiviCRM-Test/123/testReport/',
          );
          expect(init?.redirect).toBe('error');
          return Response.json({ failCount, suites: [{ cases }] }, { status });
        }) as typeof fetch,
      });
      expect(ci.failureEvidenceComplete).toBe(expected);
    }
    const ci = await fetchJenkinsStatus({
      statuses: [direct, { context: 'Other', state: 'failure' }],
      jenkinsUser: 'fixture',
      jenkinsToken: 'fixture',
      fetchImpl: (async () =>
        Response.json({ failCount: 1, suites: [{ cases: [failed] }] })) as unknown as typeof fetch,
    });
    expect(ci.failureEvidenceComplete).toBe(false);
  });

  test('only an explicitly reported infrastructure failure accounts for a task without JUnit', async () => {
    const row =
      '<tr><td><a href="https://test.civicrm.org/job/CiviCRM-Test/123">Job</a></td><td><div>Agent disconnected</div></td><td><div role="group"></div></td></tr>';
    for (const [html, expected] of [
      [row, true],
      [row.replace('Agent disconnected', 'Failed'), false],
      [row + '<tr><td>Unknown task</td></tr>', false],
      [row.repeat(7), false],
    ] as const) {
      const ci = await fetchJenkinsStatus({
        statuses: [
          {
            context: 'PR',
            state: 'failure',
            targetUrl: 'https://test.civicrm.org/duderino/batch/CiviCRM-PR/1',
          },
        ],
        fetchImpl: (async () => new Response(html)) as unknown as typeof fetch,
      });
      expect(ci.failureEvidenceComplete).toBe(expected);
    }
  });

  test('an insecure direct job URL cannot receive credentials', async () => {
    let calls = 0;
    const ci = await fetchJenkinsStatus({
      statuses: [
        {
          context: 'PR',
          state: 'failure',
          targetUrl: 'http://test.civicrm.org/job/CiviCRM-Test/1',
        },
      ],
      jenkinsUser: 'fixture',
      jenkinsToken: 'fixture',
      fetchImpl: (async () => {
        calls++;
        return new Response();
      }) as unknown as typeof fetch,
    });
    expect(calls).toBe(0);
    expect(ci.failureEvidenceComplete).toBe(false);
  });

  test('reconcileMatrixForTriage downgrades likely-flaky CI to WARN and upgrades NFC passed-both to PASS', () => {
    const matrix = [
      {
        check: 'CI / Jenkins',
        status: 'FAIL' as const,
        detail:
          '1 CI checks: 0 passed, 1 failed — failed tests: E2E_Core_SeleniumFlakeTest::testSlowModalTimeout',
      },
      {
        check: 'A/B Proof-of-Fix',
        status: 'WARN' as const,
        detail: '1 test(s) passed on A and B (no fail-to-pass transition observed)',
        noFailToPass: true,
      },
    ];

    const reconciled = reconcileMatrixForTriage(matrix, {
      prKind: 'core-ref-nfc',
      intent: 'refactor',
      riskLevel: 'low',
      activeLenses: ['correctness', 'tests'],
      summaryBullets: ['Refactor'],
      recommendedAbTests: [],
      ciFailureAssessment: 'likely-flaky',
      ciFailureReason: 'Unrelated Selenium modal timeout in E2E suite',
    });

    const ciRow = reconciled.find((r) => r.check === 'CI / Jenkins');
    const proofRow = reconciled.find((r) => r.check === 'A/B Proof-of-Fix');
    expect(ciRow?.status).toBe('WARN');
    expect(ciRow?.detail).toContain('likely unrelated flake');
    expect(proofRow?.status).toBe('PASS');
    expect(proofRow?.detail).toBe('1 test(s) passed on A and B');

    expect(computeFinalVerdict([], reconciled)).toBe('NO_ISSUES_FOUND');
    const score = computeConfidenceScore({
      verdict: 'NO_ISSUES_FOUND',
      findings: [],
      verificationMatrix: reconciled,
      prKind: 'core-ref-nfc',
    });
    expect(score.score).toBe(4);
    expect(score.rationale).toContain('likely unrelated flake');
  });
});

test('uses only signed actions from the failed rows of the assessed batch', async () => {
  const batch = 'https://test.civicrm.org/duderino/batch/CiviCRM-PR/100';
  for (const variant of [
    'valid',
    'wrong batch',
    'unsigned',
    'external',
    'duplicate',
    'refused',
    'partial',
    'timeout',
    'queued',
    'already rebuilt',
  ]) {
    const posted: string[] = [];
    let row = 0;
    const html = SAMPLE_DUDERINO_FAILED_HTML.replaceAll(
      '<div role="group" class="btn-group"></div>',
      () => {
        const id = variant === 'duplicate' ? 1 : ++row;
        let url = batch + '/' + id + '/retry?jwt=private-action';
        if (row === 2 && variant === 'wrong batch') url = url.replace('/100/', '/101/');
        if (row === 2 && variant === 'unsigned') url = url.split('?')[0]!;
        if (row === 2 && variant === 'external')
          url = url.replace('test.civicrm.org', 'example.org');
        return '<div role="group"><a href="#" hx-post="' + url + '">Retry</a></div>';
      },
    );
    let retry: (() => Promise<void>) | undefined;
    const report = await fetchJenkinsStatus({
      statuses: [{ context: 'CiviCRM-PR', state: 'failure', targetUrl: batch }],
      jenkinsUser: '',
      jenkinsToken: '',
      fetchImpl: (async (input, init) => {
        if (init?.method === 'POST') {
          posted.push(String(input));
          expect(init.redirect).toBe('error');
          expect(init.headers).toBeUndefined();
          if (variant === 'timeout') throw new Error(String(input));
          if (variant === 'refused' || (variant === 'partial' && posted.length === 2))
            return new Response('', { status: 403 });
          return new Response('OK');
        }
        if (/\/100\/[12]$/.test(String(input))) {
          const label = String(input).endsWith('/1')
            ? 'CiviCRM-Test #257689'
            : 'CiviCRM-Style #99100';
          const headings = [`Jenkins Build (${label})`];
          if (variant === 'queued') headings.push('Jenkins Queue (#)');
          if (variant === 'already rebuilt') headings.push('Jenkins Build (CiviCRM-Test #20000)');
          return new Response(
            headings
              .map((title) => '<h2 class="panel-title"><a><span></span> ' + title + '</a></h2>')
              .join(''),
          );
        }
        return new Response(String(input).endsWith('filter=failed') ? html : SAMPLE_BAD_STYLE_HTML);
      }) as typeof fetch,
      onRetryAvailable: (submit) => {
        retry = submit;
      },
    });
    expect(JSON.stringify(report)).not.toContain('private-action');
    expect(posted).toEqual([]);
    if (variant === 'valid') {
      expect(retry).toBeDefined();
      await retry!();
      expect(posted).toEqual([1, 2].map((id) => batch + '/' + id + '/retry?jwt=private-action'));
    } else if (['refused', 'partial', 'timeout', 'queued', 'already rebuilt'].includes(variant)) {
      expect(retry).toBeDefined();
      expect(
        await retry!().catch((err) => ({
          message: err.message,
          definitelyRefused: err.definitelyRefused,
        })),
      ).toEqual({
        message: 'Duderino confirmed ' + (variant === 'partial' ? 1 : 0) + ' of 2 task retries',
        definitelyRefused: variant === 'refused',
      });
    } else expect(retry).toBeUndefined();
  }
});

test('style console fallback extracts only located lint messages and restricts credentials to Jenkins', async () => {
  const consoleText = [
    'WARNING: Cannot forward SSH agent.',
    'ext/af/join.js: line 17, col 31, Expected an identifier. (E030)',
    'FILE: /jenkins/web/src/CRM/Core.php',
    ' 12 | ERROR | [x] Incorrect indentation',
    'ext/af/join.js: line 17, col 31, Expected an identifier. (E030)',
  ].join('\n');
  for (const status of [200, 403]) {
    const report = await fetchJenkinsStatus({
      statuses: [
        {
          context: 'style',
          state: 'failure',
          targetUrl: 'https://test.civicrm.org/job/CiviCRM-Style/18007',
        },
      ],
      jenkinsUser: 'user',
      jenkinsToken: 'fixture',
      fetchImpl: (async (input, init) => {
        const headers = new Headers(init?.headers);
        expect(init?.redirect).toBe('error');
        if (String(input).endsWith('/bad-style')) {
          expect(headers.has('Authorization')).toBe(false);
          return new Response(null, { status: 404 });
        }
        expect(String(input)).toBe('https://test.civicrm.org/job/CiviCRM-Style/18007/consoleText');
        expect(headers.get('Authorization')).toBe('Basic ' + btoa('user:fixture'));
        return new Response(consoleText, { status });
      }) as typeof fetch,
    });
    expect(report.failureEvidenceComplete).toBe(false);
    if (status === 200) {
      expect(report.styleDiagnostics).toEqual([
        { file: 'ext/af/join.js', line: 17, message: 'Expected an identifier. (E030)' },
        { file: 'CRM/Core.php', line: 12, message: '[x] Incorrect indentation' },
      ]);
      expect(JSON.stringify(report)).not.toContain('SSH agent');
    } else {
      expect(report.jenkinsFailureDetails).toEqual([
        'CiviCRM-Style #18007 (style report HTTP 404; Jenkins console HTTP 403)',
      ]);
    }
  }
});

test('a console exceeding the read limit never attributes a partial diagnostic', async () => {
  const diagnostic = 'ext/af/join.js: line 17, col 31, Expected an identifier. (E030)';
  const log =
    'x'.repeat(2 * 1024 * 1024 - diagnostic.length - 1) + '\n' + diagnostic + ' more output\n';
  const report = await fetchJenkinsStatus({
    statuses: [
      {
        context: 'style',
        state: 'failure',
        targetUrl: 'https://test.civicrm.org/job/CiviCRM-Style/1',
      },
    ],
    jenkinsUser: 'user',
    jenkinsToken: 'fixture',
    fetchImpl: (async (input) =>
      String(input).endsWith('/consoleText')
        ? new Response(log)
        : new Response(null, { status: 404 })) as typeof fetch,
  });
  expect(report.styleDiagnostics).toBeUndefined();
  expect(report.jenkinsFailureDetails?.[0]).toContain('first 2 MiB');
});

test('a job without a test report hands its console error lines to triage', async () => {
  const html = SAMPLE_DUDERINO_FAILED_HTML.replace(
    /<tr><td><a href="https:\/\/test\.civicrm\.org\/job\/CiviCRM-Style[\s\S]*?<\/tr>\n/,
    '',
  ).replace(/<div><a href="[^"]*testReport">[\s\S]*?<\/a><\/div>/, '<div></div>');
  const consoleText = [
    'Installing CiviCRM',
    'PDOException: SQLSTATE[HY000]: General error: 2006 MySQL server has gone away',
    'PDOException: SQLSTATE[HY000]: General error: 2006 MySQL server has gone away',
    '[mysql] Kill process (pid=585, sig=15)',
    "ERROR: Step 'Publish xUnit test result report' failed",
  ].join('\n');
  const fetchFor = (consoleStatus: number) =>
    (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/tasks?filter=failed')) return new Response(html);
      expect(url).toBe('https://test.civicrm.org/job/CiviCRM-Test/257689/consoleText');
      return new Response(consoleText, { status: consoleStatus });
    }) as typeof fetch;
  const statuses = [
    {
      context: 'CiviCRM-PR',
      state: 'failure',
      targetUrl: 'https://test.civicrm.org/duderino/batch/CiviCRM-PR/1',
    },
  ];

  const report = await fetchJenkinsStatus({
    statuses,
    jenkinsUser: 'user',
    jenkinsToken: 'fixture',
    fetchImpl: fetchFor(200),
  });
  expect(report.failureEvidenceComplete).toBe(false);
  expect(report.jenkinsFailureDetails).toEqual([
    'CiviCRM-Test #257689 (drupal-clean php82m57 phpunit-e2e phpunit-uf) (no JUnit test report; console errors:\nPDOException: SQLSTATE[HY000]: General error: 2006 MySQL server has gone away)',
  ]);

  const denied = await fetchJenkinsStatus({
    statuses,
    jenkinsUser: 'user',
    jenkinsToken: 'fixture',
    fetchImpl: fetchFor(403),
  });
  expect(denied.jenkinsFailureDetails?.[0]).toEndWith('(no JUnit test report — see console)');
});
