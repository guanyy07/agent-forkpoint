import { sha256 } from "./normalize.js";
import type { Trace, TraceEvent } from "./types.js";

/**
 * OpenTelemetry bridge: convert a recorded cassette into OTLP/JSON
 * (the `resourceSpans` shape an OTel Collector accepts on
 * /v1/traces), so a trajectory can land in the observability stack a
 * team already runs (Jaeger, Tempo, Honeycomb, …) instead of only in
 * forkpoint's own reports.
 *
 * Deliberately a light bridge, not a semantic-convention chase: it
 * emits the stable core of the GenAI conventions
 * (`gen_ai.operation.name`, `gen_ai.request.model`,
 * `gen_ai.usage.input_tokens` / `output_tokens`, `gen_ai.tool.name`)
 * plus `forkpoint.*` attributes for cassette-specific facts (seq,
 * match key, replayed, attempt, parallel group). Request/response
 * bodies are NOT exported — cassettes are redacted, but span
 * attributes are the wrong place for payloads; the match key joins a
 * span back to the cassette when detail is needed.
 *
 * Timing honesty: cassettes store per-call durations, not wall-clock
 * start times (determinism/privacy). Spans are therefore laid out
 * sequentially in start order from the header's `createdAt`, and the
 * root span carries `forkpoint.timing = "synthetic-sequential"` so
 * nobody mistakes the waterfall for measured concurrency. Durations
 * themselves are the recorded ones.
 */

export interface OtelExportOptions {
  /** `service.name` resource attribute. Default "agent-forkpoint". */
  serviceName?: string;
}

type AttrValue = string | number | boolean;
interface OtlpAttribute { key: string; value: Record<string, AttrValue> }
interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpAttribute[];
  status: { code: number; message?: string };
}

const attrs = (entries: Array<[string, AttrValue | undefined]>): OtlpAttribute[] =>
  entries
    .filter(([, v]) => v !== undefined)
    .map(([key, v]) => ({
      key,
      value: typeof v === "string" ? { stringValue: v }
        : typeof v === "boolean" ? { boolValue: v }
        : { intValue: String(Math.trunc(v as number)) },
    }));

/** Deterministic, non-zero hex id of `chars` length from a seed. */
function hexId(seed: string, chars: number): string {
  const hex = sha256(seed).slice(0, chars);
  return /^0+$/.test(hex) ? `${hex.slice(0, -1)}1` : hex;
}

const OPERATION: Record<TraceEvent["kind"], string> = {
  llm: "chat",
  mcp: "execute_tool",
  http: "http",
};

function spanName(e: TraceEvent): string {
  if (e.kind === "mcp") return `execute_tool ${e.tool ?? "unknown"}`;
  if (e.kind === "llm") return `chat ${e.model ?? "unknown"}`;
  return "http";
}

/** Convert a trace to an OTLP/JSON traces payload (plain object). */
export function traceToOtlp(trace: Trace, opts: OtelExportOptions = {}): Record<string, unknown> {
  const traceId = hexId(`trace:${trace.header.traceId}`, 32);
  const rootId = hexId(`root:${trace.header.traceId}`, 16);
  const baseMs = Date.parse(trace.header.createdAt);
  const base = Number.isFinite(baseMs) ? baseMs : 0;
  const nano = (ms: number) => String(BigInt(Math.round(ms)) * 1_000_000n);

  // Sequential synthetic timeline in start order (see header note).
  const ordered = [...trace.events].sort(
    (a, b) => (a.startSeq ?? a.seq) - (b.startSeq ?? b.seq));
  let cursor = base;
  const placed = ordered.map((e) => {
    const start = cursor;
    const duration = Number.isFinite(e.durationMs) ? Math.max(0, e.durationMs) : 0;
    cursor = start + duration;
    return { e, start, end: cursor };
  });

  // One scope span per distinct parentId, wrapping its children.
  const scopeIds = new Map<string, string>();
  for (const { e } of placed)
    if (e.parentId !== undefined && !scopeIds.has(e.parentId))
      scopeIds.set(e.parentId, hexId(`scope:${trace.header.traceId}:${e.parentId}`, 16));

  const spans: OtlpSpan[] = [{
    traceId,
    spanId: rootId,
    name: "agent.run",
    kind: 1, // INTERNAL
    startTimeUnixNano: nano(base),
    endTimeUnixNano: nano(Math.max(cursor, base)),
    attributes: attrs([
      ["forkpoint.trace_id", trace.header.traceId],
      ["forkpoint.schema_version", trace.header.schemaVersion],
      ["forkpoint.event_count", trace.events.length],
      ["forkpoint.timing", "synthetic-sequential"],
      ["forkpoint.git_sha", trace.header.gitSha],
      ["forkpoint.system_prompt_hash", trace.header.systemPromptHash],
      ["forkpoint.tool_schemas_hash", trace.header.toolSchemasHash],
    ]),
    status: { code: trace.events.some((e) => e.status === "error") ? 2 : 1 },
  }];

  for (const [parentId, spanId] of scopeIds) {
    const children = placed.filter(({ e }) => e.parentId === parentId);
    spans.push({
      traceId,
      spanId,
      parentSpanId: rootId,
      name: `scope ${parentId}`,
      kind: 1,
      startTimeUnixNano: nano(Math.min(...children.map((c) => c.start))),
      endTimeUnixNano: nano(Math.max(...children.map((c) => c.end))),
      attributes: attrs([["forkpoint.parent_id", parentId]]),
      status: { code: children.some(({ e }) => e.status === "error") ? 2 : 1 },
    });
  }

  for (const { e, start, end } of placed) {
    spans.push({
      traceId,
      spanId: hexId(`event:${trace.header.traceId}:${e.startSeq ?? e.seq}:${e.matchKey}:${e.occurrence}`, 16),
      parentSpanId: (e.parentId !== undefined ? scopeIds.get(e.parentId) : undefined) ?? rootId,
      name: spanName(e),
      kind: 3, // CLIENT: the agent calling out to a model/tool
      startTimeUnixNano: nano(start),
      endTimeUnixNano: nano(end),
      attributes: attrs([
        ["gen_ai.operation.name", OPERATION[e.kind]],
        ["gen_ai.request.model", e.model],
        ["gen_ai.tool.name", e.tool],
        ["gen_ai.usage.input_tokens", e.usage?.inputTokens],
        ["gen_ai.usage.output_tokens", e.usage?.outputTokens],
        ["forkpoint.kind", e.kind],
        ["forkpoint.seq", e.seq],
        ["forkpoint.start_seq", e.startSeq],
        ["forkpoint.end_seq", e.endSeq],
        ["forkpoint.match_key", e.matchKey],
        ["forkpoint.occurrence", e.occurrence],
        ["forkpoint.call_id", e.callId],
        ["forkpoint.attempt", e.attempt],
        ["forkpoint.parallel_group_id", e.parallelGroupId],
        ["forkpoint.replayed", e.replayed],
        ["forkpoint.status", e.status],
      ]),
      status: e.status === "ok"
        ? { code: 1 }
        : { code: 2, message: e.status },
    });
  }

  return {
    resourceSpans: [{
      resource: {
        attributes: attrs([
          ["service.name", opts.serviceName ?? "agent-forkpoint"],
          ["telemetry.sdk.name", "agent-forkpoint"],
        ]),
      },
      scopeSpans: [{
        scope: { name: "agent-forkpoint" },
        spans,
      }],
    }],
  };
}
