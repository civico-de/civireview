import { expect, test } from 'bun:test';
import {
  buildAbCheckFromJson,
  buildAbCheckFromStdout,
  formatAbDiagnosticTail,
  formatAbOutputSnippet,
  parseCkAbJsonReport,
  parseDemoErrors,
} from '../src/evidence/ab/parsers.ts';

test('A/B diagnostics retain the Composer error before the install usage', () => {
  const reason = 'app-1  | Failed to download example/dependency';
  const stderr = [
    'ck: the stack did not boot. The end of its log:',
    reason,
    'app-1  | install [--prefer-source] [--prefer-dist] ' + '[--long-option] '.repeat(60),
  ].join('\n');

  const tail = formatAbDiagnosticTail('', stderr);
  expect(tail).toContain(reason);
  expect(tail).not.toContain('[--prefer-source]');
  expect(formatAbOutputSnippet('', stderr, 2).split('\n').at(-1)).toBe(reason);
});

test('a report without any test is no result, not a pass', () => {
  const check = buildAbCheckFromJson({
    name: 'base-test-regression',
    args: ['ck', 'ab'],
    imageA: 'a',
    imageB: 'b',
    res: { exitCode: 0, stdout: '', stderr: '' },
    parsedJson: parseCkAbJsonReport('{}'),
    hasProductionCodeChange: true,
    addedTestMethods: [],
  });
  expect(check.status).toBe('ERROR');
  expect(check.summary).toBe('the report of the run lists no test');
});

test('a run where only the PR side wrote results is not a proof', () => {
  const check = buildAbCheckFromStdout({
    name: 'proof-of-fix',
    args: ['ck', 'ab'],
    imageA: 'a',
    imageB: 'b',
    res: {
      exitCode: 2,
      stdout: '',
      stderr: 'ck ab: only B wrote /tmp/ck-ab.xml; the other side stopped before its tests ran',
    },
    addedTestMethods: [],
  });
  expect(check.status).toBe('ERROR');
  expect(check.summary).toContain('not compared');
});

test('demo errors count only when the PR adds them', () => {
  const out = [
    'ck demo: recording Standalone before',
    'ck demo: Standalone before: 1 script errors',
    '  TypeError: old is undefined',
    'ck demo: recording Standalone after',
    'ck demo: Standalone after: 2 script errors',
    '  TypeError: old is undefined',
    '  ReferenceError: added is not defined',
    'ck demo: /out/index.html',
  ].join('\n');
  expect(parseDemoErrors(out)).toEqual(['ReferenceError: added is not defined']);
  expect(parseDemoErrors('ck demo: /out/index.html\n')).toEqual([]);
});

// The shape of a real run whose ckcoretest stopped before PHPUnit on both stacks.
const HARNESS_DIED = JSON.stringify({
  mode: 'exit-status',
  A: { status: 2 },
  B: { status: 2 },
  exit_code: 2,
});

test('no test result on either side marks the check as a harness failure', () => {
  const check = buildAbCheckFromJson({
    name: 'base-test-regression',
    args: ['ck', 'ab'],
    imageA: 'a',
    imageB: 'b',
    res: {
      exitCode: 2,
      stdout: '',
      stderr:
        'ckcoretest: core 6.22.alpha1 has no tag in https://github.com/civicrm/civicrm-core.git',
    },
    parsedJson: parseCkAbJsonReport(HARNESS_DIED),
    hasProductionCodeChange: true,
    addedTestMethods: [],
  });
  expect(check.status).toBe('ERROR');
  expect(check.noTestResult).toBe(true);
});

test('a report that lists no test is a harness failure too', () => {
  const check = buildAbCheckFromJson({
    name: 'base-test-regression',
    args: ['ck', 'ab'],
    imageA: 'a',
    imageB: 'b',
    res: { exitCode: 0, stdout: '', stderr: '' },
    parsedJson: parseCkAbJsonReport('{}'),
    hasProductionCodeChange: true,
    addedTestMethods: [],
  });
  expect(check.noTestResult).toBe(true);
});

test('a test that fails only on the base is a result, not a harness failure', () => {
  const check = buildAbCheckFromJson({
    name: 'proof-of-fix',
    args: ['ck', 'ab'],
    imageA: 'a',
    imageB: 'b',
    res: { exitCode: 0, stdout: '', stderr: '' },
    parsedJson: parseCkAbJsonReport(
      JSON.stringify({ mode: 'exit-status', A: { status: 255 }, B: { status: 0 }, exit_code: 0 }),
    ),
    hasProductionCodeChange: true,
    addedTestMethods: [],
  });
  expect(check.noTestResult).toBe(false);
});

test('a comparison with pre-existing failures on both sides is a result', () => {
  const check = buildAbCheckFromJson({
    name: 'base-test-regression',
    args: ['ck', 'ab'],
    imageA: 'a',
    imageB: 'b',
    res: { exitCode: 0, stdout: '', stderr: '' },
    parsedJson: parseCkAbJsonReport(
      JSON.stringify({
        mode: 'junit',
        groups: { passed_both: ['CRM_FooTest::testA'], both: ['CRM_FooTest::testB'] },
        counts: { a: 2, b: 2 },
      }),
    ),
    hasProductionCodeChange: true,
    addedTestMethods: [],
  });
  expect(check.noTestResult).toBe(false);
});

test('the text fallback flags a runner error but not a base that stopped early', () => {
  const runnerError = buildAbCheckFromStdout({
    name: 'base-test-regression',
    args: ['ck', 'ab'],
    imageA: 'a',
    imageB: 'b',
    res: { exitCode: 2, stdout: '', stderr: 'docker: Error response from daemon' },
    addedTestMethods: [],
  });
  expect(runnerError.noTestResult).toBe(true);
  const onlyB = buildAbCheckFromStdout({
    name: 'proof-of-fix',
    args: ['ck', 'ab'],
    imageA: 'a',
    imageB: 'b',
    res: { exitCode: 2, stdout: '', stderr: 'ck ab: only B wrote /tmp/ck-ab.xml' },
    addedTestMethods: [],
  });
  expect(onlyB.noTestResult).toBeFalsy();
});
