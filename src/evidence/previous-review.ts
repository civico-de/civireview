import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FinalReview, VerifiedFinding } from '../engine/schemas.ts';
import { extractAllReviewedMarkers, writtenBy } from './github.ts';
import {
  PreviousReviewContextSchema,
  type PrComment,
  type PreviousReviewContext,
  type PreviousReviewFinding,
} from './types.ts';

function compactFinding(f: VerifiedFinding): PreviousReviewFinding {
  return {
    id: f.id,
    path: f.path,
    startLine: f.startLine,
    endLine: f.endLine,
    severity: f.reassessedSeverity,
    verdict: f.verdict,
    confidence: f.confidence,
    title: f.title,
    summary: f.issue,
  };
}

function safeSlug(repoFullName: string): string {
  return repoFullName
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Path beside `statePath` (inside `.civireview-pr` in CI workers) for the PR's latest review. */
export function previousReviewPath(
  statePath: string,
  repoFullName: string,
  prNumber: number,
): string {
  return join(dirname(statePath), 'reviews', `${safeSlug(repoFullName)}-${prNumber}.json`);
}

export function savePreviousReview(statePath: string, review: FinalReview): void {
  const payload: PreviousReviewContext = {
    source: 'cache',
    headSha: review.headSha,
    verdict: review.verdict,
    ...(review.shortSummary ? { summary: review.shortSummary } : {}),
    findings: review.findings.map(compactFinding),
    ...(review.uncertainFindings?.length
      ? { uncertainFindings: review.uncertainFindings.map(compactFinding) }
      : {}),
    ...(review.rejectedFindings?.length
      ? { rejectedFindings: review.rejectedFindings.map(compactFinding) }
      : {}),
    ...(review.notVerified.length ? { notVerified: review.notVerified } : {}),
  };
  const filePath = previousReviewPath(statePath, review.repo, review.prNumber);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
}

export function loadCachedPreviousReview(
  statePath: string,
  repoFullName: string,
  prNumber: number,
  expectedHeadSha?: string,
): PreviousReviewContext | undefined {
  const filePath = previousReviewPath(statePath, repoFullName, prNumber);
  if (!existsSync(filePath)) return undefined;
  try {
    const parsed = PreviousReviewContextSchema.safeParse(
      JSON.parse(readFileSync(filePath, 'utf8')),
    );
    if (!parsed.success) return undefined;
    if (expectedHeadSha && parsed.data.headSha !== expectedHeadSha) return undefined;
    return parsed.data;
  } catch {
    return undefined;
  }
}

export function extractPreviousReviewFromComments(
  comments: PrComment[],
  botLogin?: string,
  expectedHeadSha?: string,
): PreviousReviewContext | undefined {
  const own = writtenBy(comments, botLogin);
  let matchedReview: { body: string; headSha: string } | undefined;
  for (let i = own.length - 1; i >= 0; i--) {
    const c = own[i]!;
    if (c.kind !== 'review' && c.kind !== 'issue_comment') continue;
    const marker = extractAllReviewedMarkers([{ body: c.body, author: c.author }], botLogin).at(-1);
    if (!marker?.headSha) continue;
    if (expectedHeadSha && marker.headSha !== expectedHeadSha) continue;
    matchedReview = { body: c.body, headSha: marker.headSha };
    break;
  }
  if (!matchedReview) return undefined;

  const inlineComments = own
    .filter((c) => c.kind === 'review_comment' && Boolean(c.path))
    .slice(-30)
    .map((c) => ({
      path: c.path!,
      ...(c.line !== undefined ? { line: c.line } : {}),
      body: c.body,
    }));

  return {
    source: 'github',
    headSha: matchedReview.headSha,
    reviewBody: matchedReview.body.slice(0, 12_000),
    ...(inlineComments.length > 0 ? { inlineComments } : {}),
  };
}

export function resolvePreviousReview(options: {
  statePath?: string;
  repoFullName: string;
  prNumber: number;
  lastReviewedHeadSha?: string;
  comments: PrComment[];
  botLogin?: string;
}): PreviousReviewContext | undefined {
  const { statePath, repoFullName, prNumber, lastReviewedHeadSha, comments, botLogin } = options;
  if (!lastReviewedHeadSha) return undefined;
  if (statePath) {
    const cached = loadCachedPreviousReview(statePath, repoFullName, prNumber, lastReviewedHeadSha);
    if (cached) return cached;
  }
  return extractPreviousReviewFromComments(comments, botLogin, lastReviewedHeadSha);
}

function formatFindingLine(f: PreviousReviewFinding): string {
  return `- [${f.severity} | ${f.verdict} | ${f.confidence}%] ${f.path}:${f.startLine}-${f.endLine} (${f.id}) — ${f.title}: ${f.summary}`;
}

export function formatPreviousReviewForPrompt(prev: PreviousReviewContext): string {
  const lines: string[] = [
    `Previously reviewed head SHA: ${prev.headSha} (source: ${prev.source})`,
  ];
  if (prev.verdict) lines.push(`Previous verdict: ${prev.verdict}`);
  if (prev.summary) lines.push(`Previous summary: ${prev.summary}`);

  if (prev.source === 'cache') {
    if (prev.findings && prev.findings.length > 0) {
      lines.push('', 'Previous reported findings (check whether each is fixed or still open):');
      lines.push(...prev.findings.map(formatFindingLine));
    } else {
      lines.push('', 'Previous reported findings: none.');
    }
    if (prev.uncertainFindings && prev.uncertainFindings.length > 0) {
      lines.push('', 'Previous uncertain findings:');
      lines.push(...prev.uncertainFindings.map(formatFindingLine));
    }
    if (prev.rejectedFindings && prev.rejectedFindings.length > 0) {
      lines.push(
        '',
        'Previously rejected findings (do not repeat unless new evidence refutes the rejection):',
      );
      lines.push(...prev.rejectedFindings.map(formatFindingLine));
    }
    if (prev.notVerified && prev.notVerified.length > 0) {
      lines.push('', 'Previously not verified:');
      lines.push(...prev.notVerified.map((item) => `- ${item}`));
    }
    return lines.join('\n');
  }

  if (prev.reviewBody) {
    lines.push('', 'Previous review body:', prev.reviewBody);
  }
  if (prev.inlineComments && prev.inlineComments.length > 0) {
    lines.push('', 'Previous inline review comments:');
    lines.push(
      ...prev.inlineComments.map(
        (c) => `- ${c.path}${c.line !== undefined ? `:${c.line}` : ''}: ${c.body}`,
      ),
    );
  }
  return lines.join('\n');
}
