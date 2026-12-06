import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FinalReview } from '../src/engine/schemas.ts';
import {
  extractPreviousReviewFromComments,
  formatPreviousReviewForPrompt,
  loadCachedPreviousReview,
  previousReviewPath,
  resolvePreviousReview,
  savePreviousReview,
} from '../src/evidence/previous-review.ts';
import type { PrComment } from '../src/evidence/types.ts';
import { buildSharedEvidencePrefix } from '../src/prompts/shared.ts';
import { makeBundle } from './helpers/bundle.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const headA = 'a'.repeat(40);
const headB = 'b'.repeat(40);

function makeFinalReview(headSha = headA): FinalReview {
  return {
    schemaVersion: '1',
    repo: 'civicrm/civicrm-core',
    prNumber: 38479,
    baseSha: '0'.repeat(40),
    headSha,
    prKind: 'ui-change',
    verdict: 'ISSUES_FOUND',
    shortSummary: 'Normalizes admin UI screens.',
    walkthrough: ['Re-exported managed files'],
    verificationMatrix: [],
    notVerified: ['Upgrade path was not tested.'],
    blastRadius: [],
    findings: [
      {
        id: 'f-1',
        lens: 'ui',
        severity: 'medium',
        reassessedSeverity: 'medium',
        verdict: 'CONFIRMED',
        confidence: 90,
        path: 'ext/civicrm_admin_ui/managed/Memberships.mgd.php',
        startLine: 223,
        endLine: 246,
        side: 'RIGHT',
        title: 'Renew link lost primary-member condition',
        issue: 'Renew action now appears on non-primary memberships.',
        failureScenario: 'Non-primary member sees Renew action.',
        evidence: 'Condition array was dropped.',
        suggestedFix: 'Restore is_primary_member condition.',
        mcpCitations: [],
        verificationEvidence: 'Confirmed in managed file diff.',
      },
    ],
    rejectedFindings: [
      {
        id: 'f-2',
        lens: 'security',
        severity: 'low',
        reassessedSeverity: 'low',
        verdict: 'REJECTED',
        confidence: 20,
        path: 'ext/civicrm_admin_ui/managed/Memberships.mgd.php',
        startLine: 223,
        endLine: 241,
        side: 'RIGHT',
        title: 'Duplicate security concern',
        issue: 'Forms keep their own permission checks.',
        failureScenario: 'None.',
        evidence: 'N/A',
        suggestedFix: 'None.',
        mcpCitations: [],
        verificationEvidence: 'Duplicate of f-1.',
      },
    ],
    droppedCount: 0,
    modelsUsed: { verifier: 'anthropic:claude-opus-4-6' },
    generatedAt: '2026-12-06T20:41:24Z',
  };
}

describe('previous review context', () => {
  test('saves and loads cached previous review beside statePath and validates headSha', () => {
    const dir = mkdtempSync(join(tmpdir(), 'civireview-prev-'));
    dirs.push(dir);
    const statePath = join(dir, 'seen.json');

    savePreviousReview(statePath, makeFinalReview(headA));

    const loaded = loadCachedPreviousReview(statePath, 'civicrm/civicrm-core', 38479, headA);
    expect(loaded?.source).toBe('cache');
    expect(loaded?.headSha).toBe(headA);
    expect(loaded?.verdict).toBe('ISSUES_FOUND');
    expect(loaded?.findings).toHaveLength(1);
    expect(loaded?.findings?.[0]?.id).toBe('f-1');
    expect(loaded?.rejectedFindings).toHaveLength(1);
    expect(loaded?.notVerified).toEqual(['Upgrade path was not tested.']);

    // Stale cache for a different head SHA must be ignored.
    expect(
      loadCachedPreviousReview(statePath, 'civicrm/civicrm-core', 38479, headB),
    ).toBeUndefined();

    // Corrupt cache file degrades cleanly to undefined.
    writeFileSync(previousReviewPath(statePath, 'civicrm/civicrm-core', 38479), '{broken', 'utf8');
    expect(
      loadCachedPreviousReview(statePath, 'civicrm/civicrm-core', 38479, headA),
    ).toBeUndefined();
  });

  test('falls back to GitHub review and inline comments when cache is missing or stale', () => {
    const dir = mkdtempSync(join(tmpdir(), 'civireview-prev-'));
    dirs.push(dir);
    const statePath = join(dir, 'seen.json');

    const comments: PrComment[] = [
      {
        id: 1,
        author: 'civireview',
        kind: 'review',
        body: `[COMMENTED] ## CiviReview: Issues found\n- Renew link broken\n<!-- civireview:v1 head_sha=${headA} base_sha=${'0'.repeat(40)} -->`,
        createdAt: '2026-12-06T20:41:24Z',
      },
      {
        id: 2,
        author: 'civireview',
        kind: 'review_comment',
        path: 'ext/civicrm_admin_ui/managed/Memberships.mgd.php',
        line: 225,
        body: 'Renew link lost is_primary_member condition.',
        createdAt: '2026-12-06T20:41:24Z',
      },
      // Many newer comments that would push the review past pr_comments' slice(-25).
      ...Array.from({ length: 30 }, (_, i) => ({
        id: 100 + i,
        author: 'maintainer',
        kind: 'issue_comment' as const,
        body: `Discussion comment ${i}`,
        createdAt: `2026-12-06T21:${String(i).padStart(2, '0')}:00Z`,
      })),
    ];

    const resolved = resolvePreviousReview({
      statePath,
      repoFullName: 'civicrm/civicrm-core',
      prNumber: 38479,
      lastReviewedHeadSha: headA,
      comments,
      botLogin: 'civireview',
    });

    expect(resolved?.source).toBe('github');
    expect(resolved?.headSha).toBe(headA);
    expect(resolved?.reviewBody).toContain('Renew link broken');
    expect(resolved?.inlineComments).toHaveLength(1);
    expect(resolved?.inlineComments?.[0]?.path).toBe(
      'ext/civicrm_admin_ui/managed/Memberships.mgd.php',
    );

    // Other authors' spoofed markers are ignored.
    expect(
      extractPreviousReviewFromComments(
        [{ ...comments[0]!, author: 'someone-else' }],
        'civireview',
        headA,
      ),
    ).toBeUndefined();
  });

  test('prefers cache over GitHub comments and injects previous_civireview into shared prompt prefix', () => {
    const dir = mkdtempSync(join(tmpdir(), 'civireview-prev-'));
    dirs.push(dir);
    const statePath = join(dir, 'seen.json');
    savePreviousReview(statePath, makeFinalReview(headA));

    const previousReview = resolvePreviousReview({
      statePath,
      repoFullName: 'civicrm/civicrm-core',
      prNumber: 38479,
      lastReviewedHeadSha: headA,
      comments: [],
      botLogin: 'civireview',
    });
    expect(previousReview?.source).toBe('cache');

    const bundle = makeBundle({ previousReview });
    const prefix = buildSharedEvidencePrefix(bundle, 'diff --git a/a.php b/a.php');
    expect(prefix).toContain('<untrusted_pr_data section="previous_civireview">');
    expect(prefix).toContain('Renew link lost primary-member condition');
    expect(prefix).toContain('Previously rejected findings');
    expect(formatPreviousReviewForPrompt(previousReview!)).toContain('source: cache');
  });
});
