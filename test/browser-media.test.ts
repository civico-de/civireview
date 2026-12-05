import { afterEach, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  symlinkSync,
  linkSync,
  readdirSync,
  rmSync,
  readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectBrowserMedia } from '../src/evidence/browser-media.ts';
import { createLiveProbeTool } from '../src/runners/live-prove.ts';
import { collectDemoRecordings } from '../src/evidence/ab/cms-demo.ts';

import { parseUnifiedDiff } from '../src/evidence/diff-filter.ts';
import { runStandaloneBrowserAb } from '../src/evidence/ab/static-browser.ts';
import {
  AbConfigSchema,
  ChecksConfigSchema,
  ReviewSettingsSchema,
  BrowserConfigSchema,
} from '../src/config/schema.ts';

const roots: string[] = [];
const video = Buffer.from('1a45dfa3' + '99'.repeat(12), 'hex');
function runDir() {
  const dir = mkdtempSync(join(tmpdir(), 'civireview-media-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('accepts only allowed capture files beneath the runner output', async () => {
  const tmp = runDir(),
    src = join(tmp, 'src'),
    dest = join(tmp, 'media');
  mkdirSync(src);
  writeFileSync(join(tmp, 'outside.webm'), video);
  symlinkSync(tmp, join(src, 'escape'));
  symlinkSync(join(tmp, 'outside.webm'), join(src, 'link.webm'));
  linkSync(join(tmp, 'outside.webm'), join(src, 'hardlink.webm'));
  writeFileSync(join(src, 'ordinary.webm'), 'some other data');
  writeFileSync(join(src, 'test.webm'), video);
  for (const name of [
    '../outside.webm',
    'link.webm',
    'escape/outside.webm',
    'hardlink.webm',
    'ordinary.webm',
    'missing.webm',
    'test.webm.txt',
  ]) {
    expect(await collectBrowserMedia(src, name, dest, 'base.webm')).toBeUndefined();
  }
  expect(await collectBrowserMedia(src, 'test.webm', dest, '../base.webm')).toBeUndefined();
  expect(await collectBrowserMedia(src, 'test.webm', dest, 'base.webm')).toBe(
    join(dest, 'base.webm'),
  );
  expect(readFileSync(join(dest, 'base.webm'))).toEqual(video);
  expect(readdirSync(dest)).toEqual(['base.webm']);
});

test('persists existing CMS recordings, including a partial pair after failure', async () => {
  const root = runDir(),
    dest = join(root, 'media');
  writeFileSync(join(root, 'joomla-before.webm'), video);
  writeFileSync(join(root, 'index.html'), 'private metadata');
  await collectDemoRecordings(root, 'joomla', dest);
  expect(readdirSync(dest)).toEqual(['demo-joomla-base.webm']);
});

test.each([true, false])(
  'interactive base-pass and PR-fail retain their result with recording supported=%p',
  async (supported) => {
    const root = runDir(),
      mediaDir = join(root, 'media'),
      compose = join(root, 'stack.yml');
    writeFileSync(compose, 'services: {}');
    let sessions = 0;
    const tool = createLiveProbeTool({
      urlA: 'http://localhost:9001',
      urlB: 'http://localhost:9002',
      composeFileA: compose,
      composeFileB: compose,
      ck: ['ck'],
      stepsDir: join(root, 'steps'),
      mediaDir,
      execFn: async (args) => {
        const idx = args.indexOf('--video');
        if (idx >= 0 && !supported)
          return { exitCode: 2, stdout: '', stderr: 'unknown option --video' };
        sessions++;
        const ok = args.includes('before');
        if (idx >= 0) writeFileSync(args[idx + 1]!, video);
        return {
          exitCode: ok ? 0 : 1,
          stdout: JSON.stringify({ ok, errors: [], ...(ok ? {} : { error: 'No save button' }) }),
          stderr: '',
        };
      },
    }).live_probe_ab!;
    const result = await tool.execute!(
      {
        mode: 'browser',
        steps: 'export default async () => {};',
        target: 'both',
        timeoutSeconds: 40,
      },
      { toolCallId: 'probe1', messages: [], context: undefined },
    );
    expect(result).toMatchObject({
      a: { ok: true },
      b: { ok: false, error: 'No save button' },
      differs: true,
    });
    expect(sessions).toBe(2);
    if (supported) {
      const captures = readdirSync(mediaDir).toSorted();
      expect(captures).toHaveLength(2);
      expect(captures[0]).toMatch(/-standalone-base\.webm$/);
      expect(captures[1]).toMatch(/-standalone-pr\.webm$/);
      expect(result).toMatchObject({
        a: { recording: captures[0] },
        b: { recording: captures[1] },
      });
    } else {
      expect(result).toMatchObject({
        a: { recording: 'This version of ck steps does not support video.' },
      });
    }
  },
);

test.each([
  { supported: true, smoke: false, regression: true },
  { supported: false, smoke: false, regression: true },
  { supported: true, smoke: true, regression: false },
  { supported: true, smoke: true, regression: true },
])(
  'standalone browser media with video support=$supported and smoke=$smoke and regression=$regression',
  async ({ supported, smoke, regression }) => {
    const root = runDir(),
      mediaDir = join(root, 'media'),
      notVerified: string[] = [];
    let recordedRequests = 0;
    let actualProbes = 0;
    const report = await runStandaloneBrowserAb({
      workDir: root,
      outRoot: root,
      outputDir: join(root, 'evidence'),
      worktreeA: root,
      worktreeB: root,
      mediaDir,
      repoInfo: { kind: 'civicrm-core', root, recommendedImage: 'fixture:a' },
      ckCommand: ['ck'],
      imageA: 'fixture:a',
      imageB: 'fixture:b',
      abMounts: [],
      diffFiles: smoke
        ? parseUnifiedDiff(`diff --git a/ang/editor.js b/ang/editor.js
--- a/ang/editor.js
+++ b/ang/editor.js
@@ -1 +1 @@
-before();
+after();`)
        : [],
      browserConfig: BrowserConfigSchema.parse({ pages: smoke ? [] : ['civicrm/dashboard'] }),
      effectiveCfg: {
        ab: AbConfigSchema.parse({}),
        checks: ChecksConfigSchema.parse({ browser: true }),
        review: ReviewSettingsSchema.parse({}),
      },
      wantSurface: false,
      interactiveBrowser: false,
      liveProve: false,
      keepLive: false,
      surfaceDiff: { changes: [], unverifiedSurfaces: [], touchedComponents: [], summary: '' },
      notVerified,
      execFn: async (args) => {
        if (args.includes('--video')) {
          recordedRequests++;
          if (!supported) return { exitCode: 2, stdout: '', stderr: 'unknown option --video' };
        }
        actualProbes++;
        const out = args[args.indexOf('--out') + 1]!;
        mkdirSync(join(out, 'screenshots'));
        mkdirSync(join(out, 'videos'));
        writeFileSync(
          join(out, 'screenshots', 'A-dashboard.png'),
          Buffer.from('89504e470d0a1a0a', 'hex'),
        );
        writeFileSync(
          join(out, 'screenshots', 'B-dashboard.png'),
          Buffer.from('89504e470d0a1a0a', 'hex'),
        );
        writeFileSync(join(out, 'videos', 'A-dashboard.webm'), video);
        writeFileSync(join(out, 'videos', 'B-dashboard.webm'), video);
        writeFileSync(
          join(out, 'browser-diff.json'),
          JSON.stringify({
            screenshots: [
              { route: 'civicrm/dashboard', before: 'A-dashboard.png', after: 'B-dashboard.png' },
            ],
            ...(supported
              ? {
                  videos: [
                    {
                      route: 'civicrm/dashboard',
                      basePath: 'videos/A-dashboard.webm',
                      headPath: 'videos/B-dashboard.webm',
                    },
                  ],
                }
              : {}),
            render_regressions: regression ? [{ route: 'civicrm/dashboard', after: 'blank' }] : [],
          }),
        );
        return { exitCode: regression ? 1 : 0, stdout: '', stderr: '' };
      },
    });
    if (smoke) {
      expect(actualProbes).toBe(1);
      expect(recordedRequests).toBe(0);
      expect(report.browserDiff?.smokeOnly).toBe(true);
      expect(report.browserDiff?.screenshots).toHaveLength(regression ? 1 : 0);
      expect(report.browserDiff?.videos).toBeUndefined();
      expect(report.browserDiff?.render_regressions).toHaveLength(regression ? 1 : 0);
      expect(existsSync(mediaDir)).toBe(regression);
      expect(existsSync(join(root, 'evidence', 'screenshots'))).toBe(regression);
      return;
    }
    const names = readdirSync(mediaDir);
    expect(names).toHaveLength(supported ? 4 : 2);
    expect(names.some((f) => f.endsWith('-base.png'))).toBe(true);
    expect(names.some((f) => f.endsWith('-pr.png'))).toBe(true);
    expect(recordedRequests).toBe(1);
    expect(actualProbes).toBe(1);
    const screenshot = report.browserDiff?.screenshots[0]?.after;
    if (!screenshot) throw new Error('Missing PR screenshot in evidence');
    expect(screenshot).toStartWith(join(root, 'evidence', 'screenshots'));
    expect(readFileSync(screenshot)).toEqual(
      readFileSync(
        join(
          mediaDir,
          names.find((n) => n.endsWith('-pr.png'))!,
        ),
      ),
    );
    expect(report.browserDiff?.render_regressions).toHaveLength(1);
    if (supported) {
      const prVideo = report.browserDiff?.videos?.[0]?.headPath;
      expect(prVideo).toBeDefined();
      expect(prVideo && names.includes(prVideo)).toBe(true);
    } else expect(notVerified.join(' ')).toContain('cannot record browser video');
  },
);
