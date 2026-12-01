import { describe, expect, test } from 'bun:test';
import { formatStageTelemetry } from '../src/engine/telemetry.ts';

const base = { stage: 'verifier', model: 'anthropic:claude-opus-4-1', durationMs: 1000 } as const;
const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15, steps: 4 };

describe('stage telemetry', () => {
  test('names each tool with its call count', () => {
    const line = formatStageTelemetry({
      ...base,
      maxSteps: 35,
      usage: {
        ...usage,
        toolCalls: 3,
        toolUses: [
          { tool: 'read_file', input: '{}' },
          { tool: 'live_probe_ab', input: '{}' },
          { tool: 'read_file', input: '{}' },
        ],
      },
    });
    expect(line).toContain('steps=4/35 tools=3 (read_file:2, live_probe_ab:1)');
  });

  test('shows the cache use of the first request', () => {
    const line = formatStageTelemetry({
      ...base,
      usage: {
        ...usage,
        stepUsage: [
          { cacheRead: 14220, cacheWrite: 2443, uncached: 4, output: 590 },
          { cacheRead: 16663, cacheWrite: 900, uncached: 2, output: 80 },
        ],
      },
    });
    expect(line).toContain('first_step=read 14,220/write 2,443 out=');
    expect(formatStageTelemetry({ ...base, usage })).not.toContain('first_step');
  });

  test('stays a bare count without named calls', () => {
    const line = formatStageTelemetry({ ...base, usage: { ...usage, toolCalls: 0 } });
    expect(line).toContain('steps=4 tools=0 dur=');
  });
});
