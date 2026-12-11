import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { load } from 'js-yaml';

interface Workflow {
  jobs: Record<string, { steps: Array<{ name: string; run?: string }> }>;
}

function step(filename: string, job: string, name: string) {
  const workflow = load(
    readFileSync(join(import.meta.dir, '../.github/workflows', filename), 'utf8'),
  ) as Workflow;
  const script = workflow.jobs[job]?.steps.find((s) => s.name === name)?.run;
  if (!script) throw new Error(`Missing shell step ${name} in ${filename}`);
  return script;
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function harness() {
  const cwd = mkdtempSync(join(tmpdir(), 'civireview-worker-shell-'));
  dirs.push(cwd);
  mkdirSync(join(cwd, '.civireview-state'));
  writeFileSync(join(cwd, 'bun'), '#!/bin/sh\nprintf "%s\\n" "$@" > argv\nprintf "{}\\n"\n', {
    mode: 0o755,
  });
  const env = {
    PATH: cwd + ':' + process.env.PATH,
    DRY_RUN: 'true',
    AB_ENABLED: 'false',
    MAX_AGE_MINUTES: '240',
    GITHUB_ENV: join(cwd, 'env'),
    GITHUB_OUTPUT: join(cwd, 'output'),
    PRESET: 'sonnet',
    EFFORT: 'medium',
    DEPTH: 'balanced',
    MAX_PER_HOUR: '3',
    MAX_DAILY_USD: '10',
    WATCH_REPOS: 'civicrm/civicrm-core',
    GITHUB_TOKEN: 'fixture',
    WATCH_MODE: 'search',
    ALLOW_ORGS: 'civicrm',
    TRIGGER_STR: '@civireview',
    WAIT_FOR_CI: 'true',
    BOT_LOGIN: 'civireview',
    ALLOW_ASSOCIATIONS: '',
    ALLOW_USERS: '',
    RETRY_TRIAGE: '',
  };
  return {
    cwd,
    env,
    run(script: string, overrides: Record<string, string> = {}) {
      return spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
        cwd,
        env: { ...env, ...overrides },
        encoding: 'utf8',
      });
    },
    args: () => readFileSync(join(cwd, 'argv'), 'utf8').trimEnd().split('\n'),
  };
}

test('poll serializes typed overrides and passes the planner a dry run without worker flags', () => {
  const shell = harness();
  const options = step('watch-core.yml', 'poll', 'Set worker options');
  expect(shell.run(options).status).toBe(0);
  expect(
    JSON.parse(readFileSync(shell.env.GITHUB_ENV, 'utf8').slice('WORKER_SETTINGS='.length)),
  ).toEqual({
    dryRun: true,
    abEnabled: false,
    maxAgeMinutes: '240',
    preset: 'sonnet',
    effort: 'medium',
    depth: 'balanced',
  });
  const plan = step('watch-core.yml', 'poll', 'Find eligible PRs');
  expect(shell.run(plan).status).toBe(0);
  expect(shell.args()).toContain('--plan-work');
  expect(shell.args()).toContain('--dry-run');
  expect(shell.args()).not.toContain('--check-only');
  expect(shell.args()).not.toContain('--retry-triage');
  expect(JSON.parse(readFileSync(join(shell.cwd, '.civireview-state/plan.json'), 'utf8'))).toEqual(
    {},
  );
});

test('poll hands a requested triage retry to the planner', () => {
  const shell = harness();
  const plan = step('watch-core.yml', 'poll', 'Find eligible PRs');
  expect(shell.run(plan, { RETRY_TRIAGE: 'civicrm/civicrm-core#42' }).status).toBe(0);
  const args = shell.args();
  expect(args[args.indexOf('--retry-triage') + 1]).toBe('civicrm/civicrm-core#42');
});

test('each worker passes only its reserved item to the watcher and enforces the review options', () => {
  const shell = harness();
  const validate = step('watch-pr.yml', 'worker', 'Validate worker inputs');
  const processWork = step('watch-pr.yml', 'worker', 'Process reserved mention');
  for (const kind of ['triage', 'review']) {
    const item = JSON.stringify({
      repoFullName: 'civicrm/civicrm-core',
      prNumber: 123,
      commentId: 42,
      commentKind: 'issue_comment',
      kind,
    });
    const options = {
      WORK_ID: 'civicrm~123-1',
      ITEM: item,
      SETTINGS: '{"maxBudgetUsd":1,"abEnabled":false,"dryRun":true}',
      STATE_PATH: '.civireview-pr/seen.json',
      RESULT_PATH: 'watch-result.json',
      WORK_KIND: kind,
      MAX_BUDGET_USD: '1',
    };
    expect(shell.run(validate, { ...options, WATCH_REPOS: 'another/repo' }).status).not.toBe(0);
    expect(shell.run(validate, options).status).toBe(0);
    expect(shell.run(processWork, options).status).toBe(0);
    const args = shell.args();
    expect(args[args.indexOf('--work-item') + 1]).toBe(item);
    expect(args[args.indexOf('--max-budget-usd') + 1]).toBe('1');
    expect(args.includes('--cwd')).toBe(kind === 'review');
    expect(args.includes('--browser-media-dir')).toBe(kind === 'review');
    expect(args).toContain('--dry-run');
    expect(args).toContain('--no-ab');
    expect(JSON.parse(readFileSync(join(shell.cwd, options.RESULT_PATH), 'utf8'))).toEqual({});
  }
});

test('poll waits for a just-saved state entry and refuses to dispatch without one', () => {
  const shell = harness();
  const verify = step('watch-core.yml', 'poll', 'Verify saved reservations');
  const key = 'civireview-poll-v2-1-1';
  writeFileSync(join(shell.cwd, 'sleep'), '#!/bin/sh\necho "$1" >> slept\n', {
    mode: 0o755,
  });
  // Fake API answers with a prefix match only, then also the exact key after VISIBLE_AFTER calls.
  writeFileSync(
    join(shell.cwd, 'gh'),
    [
      '#!/bin/sh',
      'echo x >> calls',
      'entries=\'{"key":"civireview-poll-v2-1-10"}\'',
      'if [ "$(wc -l < calls)" -gt "$VISIBLE_AFTER" ]; then entries="$entries,{\\"key\\":\\"$STATE_KEY\\"}"; fi',
      'for a; do jq_expr="$a"; done',
      'echo "{\\"actions_caches\\":[$entries]}" | jq "$jq_expr"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const reset = () => {
    for (const f of ['calls', 'slept']) rmSync(join(shell.cwd, f), { force: true });
  };
  const opts = { STATE_KEY: key, GITHUB_REPOSITORY: 'civico-de/civireview' };

  expect(shell.run(verify, { ...opts, VISIBLE_AFTER: '0' }).status).toBe(0);
  expect(readFileSync(join(shell.cwd, 'calls'), 'utf8').trim().split('\n')).toHaveLength(1);

  reset();
  expect(shell.run(verify, { ...opts, VISIBLE_AFTER: '2' }).status).toBe(0);
  expect(readFileSync(join(shell.cwd, 'slept'), 'utf8').trim().split('\n')).toEqual(['2', '4']);

  reset();
  const missing = shell.run(verify, { ...opts, VISIBLE_AFTER: '99' });
  expect(missing.status).not.toBe(0);
  expect(missing.stdout).toContain(`::error::Coordinator state ${key} is not in the cache`);
  expect(readFileSync(join(shell.cwd, 'calls'), 'utf8').trim().split('\n')).toHaveLength(6);
});
