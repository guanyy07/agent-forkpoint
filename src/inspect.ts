import { scanSecretKeys, scanSecrets } from "./normalize.js";
import { parseTrace, serializeTrace } from "./store.js";
import type { EventKind, EventStatus, Trace } from "./types.js";

export interface TraceInspection {
  traceId: string;
  schemaVersion: 1 | 2;
  createdAt: string;
  events: number;
  byKind: Record<EventKind, number>;
  byStatus: Record<EventStatus, number>;
  /** Call counts per MCP tool / LLM model label, busiest first. */
  byLabel: Array<{ label: string; count: number }>;
  replayed: number;
  durationMs: { total: number; max: number; p50: number; p95: number };
  tokens: { input: number; output: number; total: number };
  /** Events carrying explicit callId identity / parallel-group marks. */
  withCallId: number;
  parallelGroups: number;
  toolSchemasHash?: string;
  gitSha?: string;
}

function percentile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
}

/**
 * Programmatic `forkpoint inspect`: aggregate stats for dashboards,
 * CI summaries and sanity gates ("did the candidate even call tools?").
 * Pure function of the trace; safe on empty traces.
 */
export function inspectTrace(trace: Trace): TraceInspection {
  const byKind: Record<EventKind, number> = { llm: 0, mcp: 0, http: 0 };
  const byStatus: Record<EventStatus, number> = { ok: 0, error: 0, aborted: 0, denied: 0 };
  const labels = new Map<string, number>();
  const durations: number[] = [];
  const groups = new Set<string>();
  let replayed = 0, withCallId = 0, input = 0, output = 0;
  for (const e of trace.events) {
    byKind[e.kind]++;
    byStatus[e.status]++;
    const label = e.kind === "mcp" ? `mcp:${e.tool ?? "?"}` : `${e.kind}:${e.model ?? "?"}`;
    labels.set(label, (labels.get(label) ?? 0) + 1);
    durations.push(e.durationMs);
    if (e.replayed) replayed++;
    if (e.callId !== undefined) withCallId++;
    if (e.parallelGroupId !== undefined) groups.add(e.parallelGroupId);
    input += e.usage?.inputTokens ?? 0;
    output += e.usage?.outputTokens ?? 0;
  }
  durations.sort((x, y) => x - y);
  return {
    traceId: trace.header.traceId,
    schemaVersion: trace.header.schemaVersion,
    createdAt: trace.header.createdAt,
    events: trace.events.length,
    byKind, byStatus,
    byLabel: [...labels.entries()]
      .map(([label, count]) => ({ label, count }))
      .sort((x, y) => y.count - x.count || x.label.localeCompare(y.label)),
    replayed,
    durationMs: {
      total: durations.reduce((s, d) => s + d, 0),
      max: durations[durations.length - 1] ?? 0,
      p50: percentile(durations, 0.5),
      p95: percentile(durations, 0.95),
    },
    tokens: { input, output, total: input + output },
    withCallId,
    parallelGroups: groups.size,
    ...(trace.header.toolSchemasHash ? { toolSchemasHash: trace.header.toolSchemasHash } : {}),
    ...(trace.header.gitSha ? { gitSha: trace.header.gitSha } : {}),
  };
}

export interface VerifyResult {
  ok: boolean;
  /** Secret-shaped values found, as `prefix…(N chars)` — never the value. */
  secretShapes: string[];
  /** Dotted paths of secret-named keys holding non-placeholder values. */
  secretKeys: string[];
}

/**
 * Programmatic `forkpoint verify` for a parsed trace: scans both for
 * secret-shaped values and for secret-named keys whose value was never
 * redacted ({"apiKey":"hunter2…"} has no recognizable shape). Run this
 * before committing a cassette or attaching one to a PR.
 */
export function verifyTrace(trace: Trace): VerifyResult {
  const secretShapes = scanSecrets(serializeTrace(trace));
  const secretKeys: string[] = [];
  if (trace.header.toolSchemas !== undefined) {
    for (const p of scanSecretKeys(trace.header.toolSchemas)) {
      secretKeys.push(`header.toolSchemas.${p}`);
    }
  }
  trace.events.forEach((e, i) => {
    for (const p of scanSecretKeys(e.request)) secretKeys.push(`events[${i}].request.${p}`);
    for (const p of scanSecretKeys(e.response)) secretKeys.push(`events[${i}].response.${p}`);
  });
  return { ok: secretShapes.length === 0 && secretKeys.length === 0, secretShapes, secretKeys };
}

/**
 * Verify raw cassette text (what the CLI reads from disk). Parses first
 * so structural corruption is reported as such, then scans the raw
 * bytes too — JSON `\uXXXX` escapes can hide a secret from a parsed
 * view's re-serialization just as they hide it from naive grep.
 * Throws on an unparseable cassette (fail closed: unverifiable ≠ clean).
 */
export function verifyTraceText(text: string): VerifyResult {
  const trace = parseTrace(text);
  const result = verifyTrace(trace);
  const rawShapes = scanSecrets(text).filter((s) => !result.secretShapes.includes(s));
  const secretShapes = [...result.secretShapes, ...rawShapes];
  return { ok: secretShapes.length === 0 && result.secretKeys.length === 0, secretShapes, secretKeys: result.secretKeys };
}
