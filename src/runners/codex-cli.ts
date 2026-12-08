import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { z } from 'zod';
import { outsideWorktree } from '../mcp/client.ts';
import { extractJsonFromCliText, toCliJsonSchema } from './claude-cli.ts';
import { runCliProcess } from './cli-process.ts';
import { liveProbeMcpServer } from './live-prove.ts';
import { estimateStageCostUsd } from './pricing.ts';
import {
  parseModelSpec,
  type ExtraMcpServerConfig,
  type StageRequest,
  type StageResult,
  type StageRunner,
  type StageUsage,
} from './types.ts';

function makeOpenAiStrictSchema(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(makeOpenAiStrictSchema);
  }
  if (!node || typeof node !== 'object') {
    return node;
  }
  const obj = { ...(node as Record<string, unknown>) };
  delete obj.$schema;
  // OpenAI strict mode rejects unsupported keywords on objects/strings in some contexts
  delete obj.propertyNames;

  if (obj.type === 'object' && obj.properties && typeof obj.properties === 'object') {
    const props = obj.properties as Record<string, unknown>;
    const existingRequired = new Set<string>(
      Array.isArray(obj.required) ? (obj.required as string[]) : [],
    );
    const nextProps: Record<string, unknown> = {};
    for (const [key, propVal] of Object.entries(props)) {
      let transformed = makeOpenAiStrictSchema(propVal) as Record<string, unknown>;
      if (!existingRequired.has(key)) {
        if (typeof transformed.type === 'string') {
          transformed = { ...transformed, type: [transformed.type, 'null'] };
        } else if (Array.isArray(transformed.type)) {
          if (!transformed.type.includes('null')) {
            transformed = { ...transformed, type: [...transformed.type, 'null'] };
          }
        } else if (Array.isArray(transformed.anyOf)) {
          transformed = {
            ...transformed,
            anyOf: [...transformed.anyOf, { type: 'null' }],
          };
        } else {
          transformed = { anyOf: [transformed, { type: 'null' }] };
        }
      }
      nextProps[key] = transformed;
    }
    obj.properties = nextProps;
    obj.required = Object.keys(nextProps);
    obj.additionalProperties = false;
  } else if (obj.type === 'object' && !obj.properties) {
    obj.additionalProperties = false;
  }

  if (obj.items !== undefined) {
    obj.items = makeOpenAiStrictSchema(obj.items);
  }
  if (Array.isArray(obj.anyOf)) {
    obj.anyOf = obj.anyOf.map(makeOpenAiStrictSchema);
  }
  if (Array.isArray(obj.oneOf)) {
    obj.oneOf = obj.oneOf.map(makeOpenAiStrictSchema);
  }
  if (Array.isArray(obj.allOf)) {
    obj.allOf = obj.allOf.map(makeOpenAiStrictSchema);
  }
  if (obj.$defs && typeof obj.$defs === 'object') {
    const nextDefs: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj.$defs as Record<string, unknown>)) {
      nextDefs[k] = makeOpenAiStrictSchema(v);
    }
    obj.$defs = nextDefs;
  }
  return obj;
}

export function toCodexStrictJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return makeOpenAiStrictSchema(toCliJsonSchema(schema)) as Record<string, unknown>;
}

function stripNullFields(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripNullFields);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== null) {
        out[k] = stripNullFields(v);
      }
    }
    return out;
  }
  return value;
}

function codexMcpServerFlags(server: ExtraMcpServerConfig, required = false): string[] {
  const safe = outsideWorktree(server);
  // Codex splits override keys on dots and preserves quotation marks in the name.
  const prefix = `mcp_servers.${safe.name}`;
  const flags = [
    '-c',
    `${prefix}.command=${JSON.stringify(safe.command)}`,
    '-c',
    `${prefix}.args=${JSON.stringify(safe.args)}`,
    ...(required ? ['-c', `${prefix}.required=true`] : []),
  ];
  if (safe.timeoutMs) {
    flags.push('-c', `${prefix}.tool_timeout_sec=${Math.ceil(safe.timeoutMs / 1000)}`);
  }
  return flags;
}

interface CodexEvent {
  type?: string;
  item?: {
    type?: string;
    tool?: string;
    arguments?: unknown;
    status?: string;
    result?: { content?: Array<{ type?: string; text?: string }> };
    command?: string;
    args?: string[];
    aggregated_output?: string;
  };
  usage?: {
    input_tokens?: number;
    cached_input_tokens?: number;
    output_tokens?: number;
  };
}

function parseCodexJsonlUsage(
  stdout: string,
  modelSpec: string,
  promptChars: { sharedPrefix: number; system: number; user: number },
): StageUsage | undefined {
  const events: CodexEvent[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed) as CodexEvent;
      if (parsed && typeof parsed.type === 'string') events.push(parsed);
    } catch {
      // Ignore non-JSON lines
    }
  }
  if (events.length === 0) return undefined;

  const toolUses: NonNullable<StageUsage['toolUses']> = [];
  let rawInput = 0;
  let cachedInput = 0;
  let outputTokens = 0;
  let hasTurnUsage = false;
  let turns = 0;

  for (const ev of events) {
    if (ev.type === 'item.completed' && ev.item) {
      if (ev.item.type === 'mcp_tool_call' && ev.item.tool) {
        const text = ev.item.result?.content
          ?.map((c) => c.text ?? '')
          .join('')
          .trim();
        toolUses.push({
          tool: ev.item.tool,
          input: (JSON.stringify(ev.item.arguments ?? {}) ?? '').slice(0, 300),
          ...(text && ev.item.status !== 'failed' ? { output: text.slice(0, 300) } : {}),
        });
      } else if (ev.item.type === 'command_execution' && ev.item.command) {
        const cmd = [ev.item.command, ...(ev.item.args ?? [])].join(' ');
        toolUses.push({
          tool: 'command_execution',
          input: cmd.slice(0, 300),
          ...(ev.item.aggregated_output && ev.item.status !== 'failed'
            ? { output: ev.item.aggregated_output.slice(0, 300) }
            : {}),
        });
      }
    } else if (ev.type === 'turn.completed') {
      turns += 1;
      if (ev.usage) {
        hasTurnUsage = true;
        rawInput += ev.usage.input_tokens ?? 0;
        cachedInput += ev.usage.cached_input_tokens ?? 0;
        outputTokens += ev.usage.output_tokens ?? 0;
      }
    }
  }

  if (!hasTurnUsage && toolUses.length === 0) return undefined;
  const uncachedInput = Math.max(0, rawInput - cachedInput);
  const baseUsage: StageUsage = {
    inputTokens: uncachedInput,
    outputTokens,
    ...(cachedInput > 0 ? { cachedInputTokens: cachedInput } : {}),
    totalTokens: uncachedInput + cachedInput + outputTokens,
    steps: turns || 1,
    toolCalls: toolUses.length,
    ...(toolUses.length > 0 ? { toolUses } : {}),
    promptChars,
  };
  return {
    ...baseUsage,
    estimatedUsd: estimateStageCostUsd(modelSpec, baseUsage),
  };
}

export class CodexCliRunner implements StageRunner {
  readonly providers = ['codex-cli'] as const;
  readonly supportsLiveStacks = true;

  async run<T>(req: StageRequest<T>): Promise<StageResult<T>> {
    const start = Date.now();
    const parsed = parseModelSpec(req.model);

    const tmpDir = mkdtempSync(join(tmpdir(), 'civireview-codex-'));
    chmodSync(tmpDir, 0o700);
    const schemaPath = join(tmpDir, 'output-schema.json');
    const outPath = join(tmpDir, 'last-message.json');

    writeFileSync(schemaPath, JSON.stringify(toCodexStrictJsonSchema(req.schema), null, 2), {
      mode: 0o600,
    });

    // Put sharedPrefix FIRST so triage, specialists, and verifier share the exact
    // same prompt-cache prefix before their stage-specific systemPrompt.
    const fullPrompt = [
      req.sharedPrefix ?? '',
      req.systemPrompt,
      req.userPrompt,
      'Respond with valid JSON matching the provided output schema only.',
    ]
      .filter(Boolean)
      .join('\n\n');

    const codexBin = process.env.CODEX_BIN || 'codex';
    const imageFlags: string[] = [];
    for (const img of (req.images ?? []).slice(0, 6)) {
      if (existsSync(img.path)) {
        imageFlags.push('-i', img.path);
      }
    }

    const mcpFlags = [
      ...(req.extraMcpServers ?? []).flatMap((server) => codexMcpServerFlags(server)),
      ...(req.liveStacks ? codexMcpServerFlags(liveProbeMcpServer(req.liveStacks), true) : []),
    ];
    const codexEffort = req.effort === 'max' ? 'xhigh' : req.effort;
    const args = [
      codexBin,
      'exec',
      '--json',
      ...(parsed.modelId !== 'default' ? ['--model', parsed.modelId] : []),
      ...(codexEffort ? ['-c', `model_reasoning_effort=${JSON.stringify(codexEffort)}`] : []),
      '--sandbox',
      'read-only',
      '--output-schema',
      schemaPath,
      '--output-last-message',
      outPath,
      ...imageFlags,
      ...(req.mcpScope?.enabled && req.mcpScope.url
        ? ['-c', `mcp_servers.civicrm-knowledge.url=${JSON.stringify(req.mcpScope.url)}`]
        : []),
      ...mcpFlags,
      '-',
    ];

    try {
      const { stdout, stderr, exitCode } = await runCliProcess(args, {
        cwd: req.cwd,
        stdin: fullPrompt,
        timeoutMs: req.timeoutMs,
        label: 'codex CLI',
      });

      if (exitCode !== 0) {
        const errTail = (stderr || stdout).slice(-1500);
        throw new Error(`codex CLI exited with ${exitCode}: ${errTail}`);
      }

      let rawText = stdout;
      try {
        rawText = readFileSync(outPath, 'utf8');
      } catch {
        // Fallback to stdout
      }

      const candidate = stripNullFields(extractJsonFromCliText(rawText));
      const output = req.schema.parse(candidate);
      const usage = parseCodexJsonlUsage(stdout, parsed.raw, {
        sharedPrefix: req.sharedPrefix?.length ?? 0,
        system: req.systemPrompt.length,
        user: req.userPrompt.length,
      });

      return {
        output,
        model: parsed.raw,
        provider: parsed.provider,
        ...(usage ? { usage } : {}),
        durationMs: Date.now() - start,
        rawText,
      };
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}
