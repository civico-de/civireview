import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FinalVerdictSchema } from '../src/engine/schemas.ts';
import { formatReviewMarkdown, REVIEW_FORMAT } from '../src/github/formatter.ts';
import {
  applyRerender,
  loadSavedReview,
  planRerender,
  type RerenderOctokit,
  type SavedReview,
} from '../src/github/rerender.ts';
import { makeSampleBundle, makeSampleReview } from './helpers/review-fixtures.ts';

const TRIGGER = 55;
const OLD_MARKER = `<!-- civireview:v1 head_sha=bbbb2222 base_sha=aaaa1111 preset=custom score=2/5 trigger_comment=${TRIGGER} -->`;

function saved(): SavedReview {
  return {
    review: makeSampleReview(),
    bundle: makeSampleBundle(),
    render: { format: 1, preset: 'custom', triggerCommentId: TRIGGER },
  };
}

type PostedReview = { id: number; node_id: string; body: string; user: { login: string } };
type PostedComment = {
  id: number;
  node_id: string;
  pull_request_review_id?: number | null;
  path: string;
  line: number | null;
  original_line?: number;
  original_start_line?: number;
  side: string;
  body: string;
};

function mockOctokit(reviews: PostedReview[], comments: PostedComment[]) {
  const writes: Array<{ query: string; id: unknown; body: unknown }> = [];
  const octokit: RerenderOctokit = {
    async graphql(query, variables) {
      writes.push({ query, id: variables.id, body: variables.body });
      return {};
    },
    rest: {
      pulls: {
        async listReviews() {
          return { data: reviews };
        },
        async listReviewComments() {
          return { data: comments };
        },
      },
    },
  };
  return { octokit, writes };
}

const oldReview = (
  body = `## CiviReview: 🔴 **Needs Changes** · Confidence: **2/5**\n\n${OLD_MARKER}`,
) => ({
  id: 10,
  node_id: 'PRR_10',
  body,
  user: { login: 'civireview' },
});
const oldInline = (body = 'old inline body', reviewId = 10) => ({
  id: 20,
  node_id: 'PRRC_20',
  pull_request_review_id: reviewId,
  path: 'CRM/Contact/BAO/Contact.php',
  line: 11,
  side: 'RIGHT',
  body,
});

function twins() {
  const s = saved();
  const inline = s.review.findings.find((f) => f.path === 'CRM/Contact/BAO/Contact.php')!;
  s.review.findings.push({ ...inline, id: `${inline.id}-twin`, title: 'Twin' });
  const { inlineComments } = formatReviewMarkdown(s.review, s.bundle, s.render);
  const bodies = inlineComments.map((c) => c.body);
  expect(bodies).toHaveLength(2);
  return { s, bodies };
}
const secondInline = (body: string) => ({ ...oldInline(body), id: 21, node_id: 'PRRC_21' });

const headingOf = (s: SavedReview) =>
  formatReviewMarkdown(s.review, s.bundle, s.render).inlineComments[0]!.body.split('\n')[0]!;

describe('rerender', () => {
  test('updates the matching review and its inline comment through GraphQL', async () => {
    const { octokit, writes } = mockOctokit(
      [oldReview(), { ...oldReview(), id: 11, node_id: 'PRR_11', body: 'unrelated' }],
      [oldInline(), { ...oldInline('other review', 11), id: 21, node_id: 'PRRC_21', line: 99 }],
    );

    const plan = await planRerender(saved(), octokit, 'civireview');
    await applyRerender(plan, octokit);

    expect(plan.reviewId).toBe(10);
    expect(plan.body).toContain('## CiviReview: 🔴 **Issues found** · 1 high, 1 medium');
    expect(plan.body).toContain('· `claude-haiku-4-5`, `claude-sonnet-4-6`, `gpt-5.2`');
    expect(plan.body).toContain(`format=${REVIEW_FORMAT} trigger_comment=${TRIGGER} -->`);
    expect(writes.map((w) => [w.id, w.query.includes('updatePullRequestReviewComment')])).toEqual([
      ['PRR_10', false],
      ['PRRC_20', true],
    ]);
    expect(String(writes[1]!.body)).toContain('<summary>Evidence');
  });

  test('attaches an uploaded artifact to the matching review without changing inline comments', async () => {
    const s = saved();
    s.bundle.pr.isPrivateRepo = false;
    const formatted = formatReviewMarkdown(s.review, s.bundle, s.render);
    const { octokit, writes } = mockOctokit(
      [oldReview(formatted.summaryBody)],
      [oldInline(formatted.inlineComments[0]!.body)],
    );
    const artifact = 'https://github.com/example/reviews/actions/runs/42/artifacts/100';
    s.render.browserMediaUrl = artifact;
    const plan = await planRerender(s, octokit, 'civireview');
    await applyRerender(plan, octokit);
    expect(plan.comments).toHaveLength(0);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.id).toBe('PRR_10');
    expect(writes[0]?.body).toContain(`[View browser evidence](${artifact})`);
  });

  test('an unchanged review writes nothing', async () => {
    const s = saved();
    const formatted = formatReviewMarkdown(s.review, s.bundle, {
      preset: 'custom',
      triggerCommentId: TRIGGER,
    });
    const { octokit, writes } = mockOctokit(
      [oldReview(formatted.summaryBody)],
      [oldInline(formatted.inlineComments[0]!.body)],
    );

    const plan = await planRerender(s, octokit);
    await applyRerender(plan, octokit);

    expect(plan.bodyChanged).toBe(false);
    expect(plan.unchangedComments).toBe(1);
    expect(writes).toEqual([]);
  });

  test('inline findings GitHub refused stay in the summary', async () => {
    const posted = `## CiviReview\n\n### Inline Findings (Moved to Summary)\n\n…\n\n${OLD_MARKER}`;
    const { octokit } = mockOctokit([oldReview(posted)], []);
    const plan = await planRerender(saved(), octokit);
    expect(plan.inlineMovedToSummary).toBe(true);
    expect(plan.body).toContain('### Inline Findings (Moved to Summary)');
    expect(plan.comments).toEqual([]);
  });

  test('no or several matching reviews are an error', async () => {
    await expect(planRerender(saved(), mockOctokit([], []).octokit)).rejects.toThrow(
      'Expected one posted review for civicrm/civicrm-core#99 (head bbbb222, trigger comment 55), found 0.',
    );
    const twice = mockOctokit([oldReview(), { ...oldReview(), id: 12 }], []).octokit;
    await expect(planRerender(saved(), twice)).rejects.toThrow('found 2.');
  });

  test('a review by another login does not match', async () => {
    const { octokit } = mockOctokit([{ ...oldReview(), user: { login: 'someone' } }], []);
    await expect(planRerender(saved(), octokit, 'civireview')).rejects.toThrow('found 0.');
  });

  test('a collapsed review is refused', async () => {
    const collapsed = `Superseded by …\n\n<details><summary>Earlier review</summary>\n\n${OLD_MARKER}\n</details>\n<!-- civireview:collapsed -->`;
    const { octokit } = mockOctokit([oldReview(collapsed)], []);
    await expect(planRerender(saved(), octokit)).rejects.toThrow(
      'is collapsed under a later review',
    );
  });

  test('an inline comment on another line stops the plan before any write', async () => {
    const { octokit, writes } = mockOctokit([oldReview()], [{ ...oldInline(), line: 12 }]);
    await expect(planRerender(saved(), octokit)).rejects.toThrow(
      'new CRM/Contact/BAO/Contact.php:11:RIGHT, posted CRM/Contact/BAO/Contact.php:12:RIGHT',
    );
    expect(writes).toEqual([]);
  });

  test('deleted inline comments are a mismatch, not a moved summary', async () => {
    const { octokit, writes } = mockOctokit([oldReview()], []);
    await expect(planRerender(saved(), octokit)).rejects.toThrow(
      'new CRM/Contact/BAO/Contact.php:11:RIGHT',
    );
    expect(writes).toEqual([]);
  });

  test('a comment shifted by later commits matches by its original line', async () => {
    const { octokit } = mockOctokit(
      [oldReview()],
      [{ ...oldInline(), line: 30, original_line: 11 }],
    );
    const plan = await planRerender(saved(), octokit);
    expect(plan.comments.map((c) => c.id)).toEqual([20]);
  });

  test('a multiline comment matches only with the same start line', async () => {
    const posted = { ...oldInline(), original_start_line: 9 };
    const { octokit, writes } = mockOctokit([oldReview()], [posted]);
    await expect(planRerender(saved(), octokit)).rejects.toThrow(
      'posted CRM/Contact/BAO/Contact.php:9-11:RIGHT',
    );
    expect(writes).toEqual([]);
  });

  describe('a file renamed after the review', () => {
    const PATH = 'CRM/Contact/BAO/Contact.php';

    test.each(['CRM/Contact/Renamed.php', 'CRM/Other.php'])(
      'its comment is found at %s by lines and heading',
      async (path) => {
        const s = saved();
        const file = s.bundle.diffFiles.find((f) => f.path === PATH)!;
        s.bundle.diffFiles.push({ ...file, path: 'CRM/Other.php' });
        const moved = { ...oldInline(`${headingOf(s)}\n\nold text`), path };
        const plan = await planRerender(s, mockOctokit([oldReview()], [moved]).octokit);
        expect(plan.comments.map((c) => c.id)).toEqual([20]);

        const elsewhere = mockOctokit([oldReview()], [{ ...moved, line: 12 }]).octokit;
        await expect(planRerender(s, elsewhere)).rejects.toThrow(`posted ${path}:12:RIGHT`);
      },
    );

    test('another finding on the same lines of another file is not taken for it', async () => {
      const other = { ...oldInline('**[HIGH | PROVEN] Another finding**'), path: 'CRM/Other.php' };
      const { octokit, writes } = mockOctokit([oldReview()], [other]);
      await expect(planRerender(saved(), octokit)).rejects.toThrow('posted CRM/Other.php:11:RIGHT');
      expect(writes).toEqual([]);
    });

    test('two files it could have been stop the plan', async () => {
      const s = saved();
      const inline = s.review.findings.find((f) => f.path === PATH)!;
      const file = s.bundle.diffFiles.find((f) => f.path === PATH)!;
      s.bundle.diffFiles.push({ ...file, path: 'CRM/Other.php' });
      s.review.findings.push({ ...inline, id: 'other', path: 'CRM/Other.php' });
      const moved = { ...oldInline(headingOf(s)), id: 21, path: 'CRM/Contact/Renamed.php' };
      const { octokit } = mockOctokit([oldReview()], [oldInline(), moved]);
      await expect(planRerender(s, octokit)).rejects.toThrow('posted CRM/Contact/Renamed.php:11');
    });
  });

  describe('two findings on one position', () => {
    test('unchanged bodies match in any order', async () => {
      const { s, bodies } = twins();
      const { octokit } = mockOctokit(
        [oldReview()],
        [oldInline(bodies[1]), secondInline(bodies[0]!)],
      );
      const plan = await planRerender(s, octokit);
      expect(plan.unchangedComments).toBe(2);
      expect(plan.comments).toEqual([]);
    });

    test('one changed body goes to the comment that is left', async () => {
      const { s, bodies } = twins();
      const { octokit } = mockOctokit([oldReview()], [oldInline(bodies[1]), secondInline('old')]);
      const plan = await planRerender(s, octokit);
      expect(plan.comments.map((c) => [c.id, c.body])).toEqual([[21, bodies[0]!]]);
    });

    test('changed bodies follow the posting order', async () => {
      const { s, bodies } = twins();
      const { octokit } = mockOctokit([oldReview()], [secondInline('old b'), oldInline('old a')]);
      const plan = await planRerender(s, octokit);
      expect(plan.comments.map((c) => [c.id, c.body])).toEqual([
        [20, bodies[0]!],
        [21, bodies[1]!],
      ]);
    });

    test('a missing or an extra comment stops the plan', async () => {
      const key = 'CRM/Contact/BAO/Contact.php:11:RIGHT';
      const one = mockOctokit([oldReview()], [oldInline()]).octokit;
      await expect(planRerender(twins().s, one)).rejects.toThrow(`: new ${key}.`);
      const two = mockOctokit([oldReview()], [oldInline(), secondInline('old')]).octokit;
      await expect(planRerender(saved(), two)).rejects.toThrow(`: posted ${key}.`);
    });
  });

  test('a saved directory names every missing file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rerender-'));
    writeFileSync(join(dir, 'review.json'), '{}');
    expect(() => loadSavedReview(dir)).toThrow(`${dir} lacks evidence.json, render.json`);
  });

  test('a saved verdict is computed again from the saved findings and checks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rerender-'));
    const review = makeSampleReview();
    const mediumOnly = { ...review, verdict: 'QUESTIONS_ONLY', findings: [review.findings[1]] };
    writeFileSync(join(dir, 'review.json'), JSON.stringify(mediumOnly));
    writeFileSync(join(dir, 'evidence.json'), JSON.stringify(makeSampleBundle()));
    writeFileSync(join(dir, 'render.json'), JSON.stringify({ format: 3 }));
    expect(loadSavedReview(dir).review.verdict).toBe('ISSUES_FOUND');
  });
});

describe('saved reviews', () => {
  test('a verdict saved under its earlier name is read as the current one', () => {
    expect(FinalVerdictSchema.parse('READY')).toBe('NO_ISSUES_FOUND');
    expect(FinalVerdictSchema.parse('NEEDS_CHANGES')).toBe('ISSUES_FOUND');
    expect(FinalVerdictSchema.parse('QUESTIONS_ONLY')).toBe('QUESTIONS_ONLY');
    expect(FinalVerdictSchema.safeParse('APPROVED').success).toBe(false);
  });
});
