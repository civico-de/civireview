import type { EvidenceBundle } from '../evidence/types.ts';

/** A/B checks that produced no test result on either side: the review would rest on a broken harness. */
export class AbHarnessError extends Error {
  constructor(readonly checks: string[]) {
    super(`A/B harness produced no test result; review withheld. ${checks.join('; ')}`);
    this.name = 'AbHarnessError';
  }
}

// Checks whose side A is the unchanged base; the matrix runs the PR's code on both sides.
const BASE_SIDE_CHECKS = new Set(['proof-of-fix', 'base-test-regression']);

function lastOutputLine(snippet: string | undefined): string {
  const lines = (snippet ?? '').split('\n').map((l) => l.trim());
  return lines.filter((l) => l !== '').at(-1) ?? '';
}

/** Throws before any model runs when an A/B check got no test result from either side. */
export function assertAbHarnessProducedResults(bundle: EvidenceBundle): void {
  const broken = bundle.abReport.checks
    .filter((c) => c.noTestResult && BASE_SIDE_CHECKS.has(c.name))
    .map((c) => {
      const tail = lastOutputLine(c.outputSnippet);
      return `${c.name}: ${c.summary}${tail ? ` (${tail.slice(0, 300)})` : ''}`;
    });
  if (broken.length > 0) {
    throw new AbHarnessError(broken);
  }
}
