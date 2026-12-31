import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

type Comment = {
  id: number;
  updated_at: string;
  body: string;
  html_url: string;
  user: { login: string };
};

// A version manager's python3 shim can cost a second per call; the script starts several.
const python = Bun.spawnSync(['python3', '-c', 'import sys; print(sys.executable)']);
const PATH = `${dirname(python.stdout.toString().trim())}:${process.env.PATH}`;
const SCRIPT = join(import.meta.dir, '..', 'scripts', 'external-cron-trigger.sh');
// A minute that is no 5-minute recheck slot.
const T0 = 1_800_000_060;

let server: ReturnType<typeof Bun.serve>;
let home = '';
let comments: { issues: Comment[]; pulls: Comment[] };
let runs: Array<{ status: string }>;
let commentQueries: string[];
let runQueries: string[];
let dispatches: unknown[];
let latest: { id: number; status: string; conclusion: string; created_at: string };
let marker: { name: string; conclusion: string };
let jobReads: number;

const mention = (over: Partial<Comment> = {}): Comment => ({
  id: 1,
  updated_at: '2027-01-15T08:00:00Z',
  body: 'Please look, @CiviReview --full',
  html_url: 'https://github.com/civicrm/civicrm-core/pull/5#issuecomment-1',
  user: { login: 'someone' },
  ...over,
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'civireview-cron-'));
  comments = { issues: [], pulls: [] };
  runs = [];
  commentQueries = [];
  runQueries = [];
  dispatches = [];
  latest = {
    id: 912,
    status: 'completed',
    conclusion: 'success',
    created_at: new Date((T0 + 60) * 1000).toISOString(),
  };
  marker = { name: 'Waiting for CI', conclusion: 'success' };
  jobReads = 0;
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const list = /^\/repos\/civicrm\/civicrm-core\/(issues|pulls)\/comments$/.exec(url.pathname);
      if (list) {
        commentQueries.push(url.search);
        return Response.json(comments[list[1] as 'issues' | 'pulls']);
      }
      if (
        url.pathname.endsWith('/runs') &&
        url.searchParams.get('event') === 'workflow_dispatch' &&
        url.searchParams.get('branch') === 'main'
      ) {
        return Response.json({ workflow_runs: [latest] });
      }
      if (/\/actions\/runs\/\d+\/jobs$/.test(url.pathname)) {
        jobReads++;
        return Response.json({ jobs: [{ conclusion: 'success', steps: [marker] }] });
      }
      if (url.pathname.endsWith('/runs')) {
        runQueries.push(url.pathname);
        const isPoll = url.pathname.endsWith('/workflows/watch-core.yml/runs');
        return Response.json({ workflow_runs: isPoll ? runs : [{ status: 'in_progress' }] });
      }
      if (url.pathname.endsWith('/dispatches') && req.method === 'POST') {
        dispatches.push(await req.json());
        return new Response(null, { status: 204 });
      }
      return new Response('unexpected request', { status: 500 });
    },
  });
});

afterEach(async () => {
  await server.stop(true);
  rmSync(home, { recursive: true, force: true });
});

async function poll(now: number, recheckMinutes = 90): Promise<string> {
  const proc = Bun.spawn(['bash', SCRIPT], {
    env: {
      PATH,
      HOME: home,
      XDG_CACHE_HOME: join(home, 'cache'),
      CIVIREVIEW_ENV_FILE: join(home, 'none.env'),
      GH_DISPATCH_TOKEN: 'test-token',
      GITHUB_API: `http://127.0.0.1:${server.port}`,
      NOW_EPOCH: String(now),
      RECHECK_MINUTES: String(recheckMinutes),
    },
    stderr: 'pipe',
  });
  const log = await new Response(proc.stderr).text();
  expect(await proc.exited, log).toBe(0);
  return log;
}

test('the first run only records its start', async () => {
  comments.issues = [mention()];

  await poll(T0);

  expect(commentQueries).toHaveLength(0);
  expect(dispatches).toHaveLength(0);
});

test('a comment on a pull request with the trigger dispatches the workflow once', async () => {
  await poll(T0);
  comments.issues = [mention()];

  await poll(T0 + 60);
  await poll(T0 + 120);

  expect(dispatches).toEqual([{ ref: 'main', inputs: { dry_run: false } }]);
  expect(commentQueries[0]).toContain('per_page=100');
  expect(commentQueries[0]).toContain('since=2027-01-15T07:56:00Z');
});

test('an inline review comment with the trigger dispatches too', async () => {
  await poll(T0);
  comments.pulls = [
    mention({ html_url: 'https://github.com/civicrm/civicrm-core/pull/5#discussion_r1' }),
  ];

  await poll(T0 + 60);

  expect(dispatches).toHaveLength(1);
});

test('an edited mention dispatches again', async () => {
  await poll(T0);
  comments.issues = [mention()];
  await poll(T0 + 60);
  comments.issues = [mention({ updated_at: '2027-01-15T08:02:00Z' })];

  await poll(T0 + 120);

  expect(dispatches).toHaveLength(2);
});

test('comments without the trigger, on an issue, or by the bot do not dispatch', async () => {
  await poll(T0);
  comments.issues = [
    mention({ id: 2, body: 'Looks good to me' }),
    mention({ id: 3, html_url: 'https://github.com/civicrm/civicrm-core/issues/9#issuecomment-3' }),
    mention({ id: 4, user: { login: 'CiviReview' } }),
  ];

  await poll(T0 + 60);

  expect(dispatches).toHaveLength(0);
});

test('a mention keeps the workflow polled every five minutes while CI may run', async () => {
  await poll(T0);
  comments.issues = [mention()];
  await poll(T0 + 60);

  const log = await poll(T0 + 240);

  expect(log).toContain('wait-for-ci recheck slot');
  expect(dispatches).toHaveLength(2);
});

test('a gap of more than ten minutes between two polls dispatches once', async () => {
  await poll(T0);

  const log = await poll(T0 + 660);
  await poll(T0 + 720);

  expect(log).toContain('poll gap of 660s');
  expect(dispatches).toHaveLength(1);
});

test('a running PR worker leaves the poll available for a new mention', async () => {
  await poll(T0);
  comments.issues = [mention()];
  await poll(T0 + 60);
  expect(runQueries).toEqual(['/repos/civico-de/civireview/actions/workflows/watch-core.yml/runs']);
  expect(dispatches).toHaveLength(1);
});

test('a queued or running workflow is not dispatched again', async () => {
  await poll(T0);
  comments.issues = [mention()];
  runs = [{ status: 'in_progress' }];

  const log = await poll(T0 + 60);

  expect(log).toContain('already queued or running');
  expect(dispatches).toHaveLength(0);
});

test('continues past the initial window until a completed watcher drains its CI queue', async () => {
  await poll(T0, 1);
  comments.issues = [mention()];
  await poll(T0 + 60, 1);
  await poll(T0 + 240, 1);
  expect(dispatches).toHaveLength(2);
  marker.name = 'CI queue drained';
  await poll(T0 + 540, 1);
  expect(jobReads).toBe(2);

  marker.name = 'Waiting for CI';
  await poll(T0 + 840, 1);
  expect(jobReads).toBe(2);
  expect(dispatches).toHaveLength(2);
});

test('an idle trigger resumes when a watcher run dispatched elsewhere reports waiting CI', async () => {
  await poll(T0, 1);
  comments.issues = [mention()];
  await poll(T0 + 60, 1);
  marker.name = 'CI queue drained';
  await poll(T0 + 240, 1);
  expect([dispatches.length, jobReads]).toEqual([1, 1]);

  expect(await poll(T0 + 540, 1)).toBe('');
  expect([dispatches.length, jobReads]).toEqual([1, 1]);

  latest = { ...latest, id: 913, created_at: new Date((T0 + 600) * 1000).toISOString() };
  marker.name = 'Waiting for CI';
  expect(await poll(T0 + 840, 1)).toContain('watcher run 913 reports waiting CI');
  expect([dispatches.length, jobReads]).toEqual([2, 2]);

  marker.name = 'CI queue drained';
  expect(await poll(T0 + 1140, 1)).toBe('');
  expect([dispatches.length, jobReads]).toEqual([2, 3]);
});

for (const scenario of ['dry run', 'unrelated step', 'failed run', 'older run']) {
  test(`ends extended polling without a current positive workflow signal: ${scenario}`, async () => {
    await poll(T0, 1);
    comments.issues = [mention()];
    await poll(T0 + 60, 1);
    if (scenario === 'dry run') marker.conclusion = 'skipped';
    if (scenario === 'unrelated step') marker.name = 'Upload saved reviews';
    if (scenario === 'failed run') latest.conclusion = 'failure';
    if (scenario === 'older run') latest.created_at = new Date(T0 * 1000).toISOString();
    await poll(T0 + 240, 1);
    await poll(T0 + 540, 1);
    expect(dispatches).toHaveLength(1);
  });
}
