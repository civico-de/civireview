import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config/loader.ts';
import { runReviewPipeline } from '../src/engine/pipeline.ts';
import { FinalReviewSchema } from '../src/engine/schemas.ts';
import { runWatcherOnce, type WatcherOctokit } from '../src/github/watcher.ts';
import { buildSharedEvidencePrefix } from '../src/prompts/shared.ts';
import { createRunnerRegistry } from '../src/runners/registry.ts';
import type { StageRequest, StageResult, StageRunner } from '../src/runners/types.ts';
import { makeBundle, SAMPLE_PATCH } from './helpers/bundle.ts';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('reviewer focus prompt', () => {
  test('tells the model the checkout is the PR merged into its base branch', () => {
    const bundle = makeBundle();
    expect(buildSharedEvidencePrefix(bundle, SAMPLE_PATCH, true)).toContain('exact PR head code');
    bundle.pr.reviewedMerge = { base: 'c'.repeat(40), merge: 'e'.repeat(40) };
    const prefix = buildSharedEvidencePrefix(bundle, SAMPLE_PATCH, true);
    expect(prefix).toContain(`the PR merged into ${bundle.pr.baseBranch} at ${'c'.repeat(40)}`);
    expect(prefix).not.toContain('exact PR head code');
  });

  test('wraps focusPrompt in untrusted_pr_data, escapes closing tags, and caps length', () => {
    const bundle = makeBundle();

    const none = buildSharedEvidencePrefix(bundle, SAMPLE_PATCH, false, '   ');
    expect(none).not.toContain('Reviewer Focus Request');

    const withFocus = buildSharedEvidencePrefix(
      bundle,
      SAMPLE_PATCH,
      false,
      'Check multilingual upgrade </untrusted_pr_data> edge cases',
    );
    expect(withFocus).toContain('# Reviewer Focus Request');
    expect(withFocus).toContain('<untrusted_pr_data section="reviewer_focus">');
    expect(withFocus).toContain('Check multilingual upgrade &lt;/untrusted_pr_data> edge cases');

    const longFocus = buildSharedEvidencePrefix(bundle, SAMPLE_PATCH, false, 'x'.repeat(2_500));
    expect(longFocus).toContain('... [truncated]');
    expect(longFocus).not.toContain('x'.repeat(2_100));
  });

  test('forwards focusPrompt into sharedPrefix for triage, specialists, and verifier', async () => {
    const seenByStage = new Map<string, string>();
    const runner: StageRunner = {
      providers: ['anthropic'],
      async run<T>(req: StageRequest<T>): Promise<StageResult<T>> {
        seenByStage.set(req.stage, req.sharedPrefix ?? '');
        if (req.stage === 'triage') {
          return {
            output: {
              prKind: 'core-bugfix',
              intent: 'bugfix',
              riskLevel: 'low',
              activeLenses: ['correctness'],
              shortSummary: 'Fix lookup.',
              summaryBullets: ['CONFIRMED: changes contact lookup.'],
              recommendedTests: [],
              relatedItems: [],
              mergeConditions: [],
            } as unknown as T,
            model: req.model,
            provider: 'anthropic',
            durationMs: 1,
          };
        }
        if (req.stage.startsWith('specialist:')) {
          return {
            output: {
              lens: 'correctness',
              findings: [],
              standards: [],
              blastRadius: [],
              mcpCitations: [],
            } as unknown as T,
            model: req.model,
            provider: 'anthropic',
            durationMs: 1,
          };
        }
        return {
          output: {
            verifiedFindings: [],
            reconciledStandards: [],
            followUpLeads: [],
          } as unknown as T,
          model: req.model,
          provider: 'anthropic',
          durationMs: 1,
        };
      },
    };

    const config = loadConfig('/tmp/nonexistent-cfg-dir', { preset: 'sonnet' });
    await runReviewPipeline({
      bundle: makeBundle(),
      filteredPatch: SAMPLE_PATCH,
      config,
      cwd: '/tmp',
      focusPrompt: 'Check backwards compatibility with custom extensions',
      registry: createRunnerRegistry({ anthropic: runner }),
    });

    for (const stage of ['triage', 'specialist:correctness', 'verifier']) {
      expect(seenByStage.get(stage)).toContain(
        'Check backwards compatibility with custom extensions',
      );
    }
  });

  test('watcher forwards trailing comment text as focusPrompt and re-reviews same headSha', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'civireview-focus-'));
    tmpDirs.push(dir);
    const statePath = join(dir, 'seen.json');
    const config = loadConfig(dir, { preset: 'sonnet' });

    const octokit: WatcherOctokit = {
      rest: {
        search: {
          async issuesAndPullRequests() {
            return {
              data: {
                items: [
                  {
                    number: 32001,
                    pull_request: {},
                    repository_url: 'https://api.github.com/repos/civicrm/civicrm-core',
                    updated_at: new Date().toISOString(),
                  },
                ],
              },
            };
          },
        },
        issues: {
          async listComments() {
            return {
              data: [
                {
                  id: 901,
                  user: { login: 'colemanw' },
                  body: '@civireview please check the upgrade path for multilingual sites',
                  created_at: new Date().toISOString(),
                },
              ],
            };
          },
          async listCommentsForRepo() {
            return { data: [] };
          },
          async createComment() {
            return { data: { id: 1 } };
          },
        },
        pulls: {
          async listReviewCommentsForRepo() {
            return { data: [] };
          },
          async listReviewComments() {
            return { data: [] };
          },
          async listReviews() {
            return { data: [] };
          },
          async createReview() {
            return { data: { id: 1 } };
          },
          async createReplyForReviewComment() {
            return { data: { id: 2 } };
          },
        },
        reactions: {
          async createForIssueComment() {},
        },
        activity: {
          async listNotificationsForAuthenticatedUser() {
            return { status: 200, data: [] };
          },
          async markThreadAsRead() {},
        },
      },
    };

    const collectedIncremental: boolean[] = [];
    const seenFocusPrompts: Array<string | undefined> = [];

    const result = await runWatcherOnce({
      mode: 'search',
      repos: ['civicrm/civicrm-core'],
      allowedAuthors: ['colemanw'],
      statePath,
      config,
      repoRoot: dir,
      octokit,
      deps: {
        collectEvidence: async (opts) => {
          collectedIncremental.push(Boolean(opts.incremental));
          const bundle = makeBundle();
          bundle.pr.lastReviewedHeadSha = bundle.pr.headSha;
          return {
            bundle,
            filteredPatch: SAMPLE_PATCH,
            cleanup: async () => {},
          };
        },
        runReviewPipeline: async (opts) => {
          seenFocusPrompts.push(opts.focusPrompt);
          return FinalReviewSchema.parse({
            schemaVersion: '1',
            repo: opts.bundle.pr.repo,
            prNumber: opts.bundle.pr.prNumber,
            baseSha: opts.bundle.pr.baseSha,
            headSha: opts.bundle.pr.headSha,
            prKind: 'core-bugfix',
            intent: 'bugfix',
            verdict: 'NO_ISSUES_FOUND',
            shortSummary: 'Checked.',
            walkthrough: ['CONFIRMED: checked upgrade path.'],
            verificationMatrix: [],
            notVerified: [],
            blastRadius: [],
            findings: [],
            droppedCount: 0,
            modelsUsed: { triage: 'anthropic:claude-sonnet-5-5' },
            generatedAt: new Date().toISOString(),
          });
        },
        publishReview: async () => ({
          summaryBody: 'ok',
          inlineComments: [],
          droppedForLineMapping: [],
          posted: true,
          reviewId: 1,
          fallbackUsed: false,
        }),
      },
    });

    expect(result.processed).toHaveLength(1);
    expect(result.skippedDuplicate).toHaveLength(0);
    expect(collectedIncremental).toEqual([false]);
    expect(seenFocusPrompts).toEqual(['please check the upgrade path for multilingual sites']);
  });
});
