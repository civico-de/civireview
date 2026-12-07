import { describe, expect, test } from 'bun:test';
import { loadConfig } from '../src/config/loader.ts';
import { runReviewPipeline } from '../src/engine/pipeline.ts';
import { createRunnerRegistry } from '../src/runners/registry.ts';
import type { StageRunner } from '../src/runners/types.ts';
import { makeBundle, SAMPLE_PATCH } from './helpers/bundle.ts';

describe('Stage 1 specialist concurrency', () => {
  test('warms cache with specialist #1 before parallelizing remaining specialists when triage uses a different model', async () => {
    const config = loadConfig('/tmp/nonexistent-cfg-dir', {
      preset: 'sonnet',
      models: { triage: 'anthropic:claude-haiku-5-5' },
    });
    let inFlight = 0;
    let maxConcurrent = 0;
    const events: string[] = [];

    const mockRunner: StageRunner = {
      providers: ['anthropic'],
      async run(req) {
        if (req.stage.startsWith('specialist:')) {
          events.push(`start:${req.stage}`);
          inFlight += 1;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          await new Promise((r) => setTimeout(r, 10));
          inFlight -= 1;
          events.push(`end:${req.stage}`);
        }
        if (req.stage === 'triage') {
          return {
            output: req.schema.parse({
              prKind: 'core-bugfix',
              intent: 'bugfix',
              riskLevel: 'medium',
              activeLenses: ['correctness', 'security', 'tests'],
              summaryBullets: [],
              recommendedAbTests: [],
            }),
            model: req.model,
            provider: 'anthropic',
            durationMs: 1,
          };
        }
        if (req.stage === 'verifier') {
          return {
            output: req.schema.parse({ verifiedFindings: [], notes: 'ok' }),
            model: req.model,
            provider: 'anthropic',
            durationMs: 1,
          };
        }
        return {
          output: req.schema.parse({
            lens: req.stage.replace('specialist:', ''),
            summary: 'ok',
            findings: [],
            checkedWithoutFindings: [],
          }),
          model: req.model,
          provider: 'anthropic',
          durationMs: 1,
        };
      },
    };

    await runReviewPipeline({
      bundle: makeBundle(),
      filteredPatch: SAMPLE_PATCH,
      config,
      cwd: process.cwd(),
      registry: createRunnerRegistry({ anthropic: mockRunner }),
    });

    expect(events.indexOf('end:specialist:correctness')).toBeLessThan(
      events.indexOf('start:specialist:security'),
    );
    expect(events.indexOf('end:specialist:correctness')).toBeLessThan(
      events.indexOf('start:specialist:tests'),
    );
    expect(maxConcurrent).toBe(2);
  });
});
