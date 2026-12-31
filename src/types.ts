export type EventKind = "llm" | "mcp" | "http";
export type Mode = "record" | "strict-replay" | "frozen-tools" | "mock-llm";
export type EventStatus = "ok" | "error" | "aborted";

export interface TraceHeader {
  type: "header";
  /**
   * v1: `seq` is completion order, no identity fields.
   * v2: `seq`/`startSeq` is start order, `endSeq` is completion order,
   * optional callId/parentId/attempt/parallelGroupId identity fields.
   * Readers accept both; writers emit v2. `seq` semantics are never
   * redefined in place — that is what the version bump is for.
   */
  schemaVersion: 1 | 2;
  /** Explicit seq semantics so new tools never misread old traces. */
  seqSemantics?: "start" | "completion";
  traceId: string;
  createdAt: string;
  toolSchemasHash?: string;
  /**
   * Recorded MCP `listTools` result (redacted), so strict-replay can
   * serve it without touching the live server. Optional for backward
   * compatibility: legacy cassettes carry only `toolSchemasHash`, and
   * strict-replay `listTools` against them fails closed with a
   * re-record hint instead of silently going live.
   */
  toolSchemas?: unknown;
  systemPromptHash?: string;
  gitSha?: string;
  dirtyTreeHash?: string;
}

export interface TraceEvent {
  type: "event";
  /**
   * v2: start order (=== startSeq). v1: completion order.
   * Check header.schemaVersion / seqSemantics before interpreting.
   */
  seq: number;
  /** Start order within the trace (v2+). Assigned synchronously at dispatch. */
  startSeq?: number;
  /** Completion order within the trace (v2+; migrated v1 gets endSeq=seq). */
  endSeq?: number;
  kind: EventKind;
  /** MCP tool name, when kind === "mcp". */
  tool?: string;
  /** LLM model name, when known. */
  model?: string;
  /** Canonical fingerprint of the (redacted, noise-stripped) request. */
  matchKey: string;
  /** Nth occurrence of this matchKey within the trace (polling support). */
  occurrence: number;
  /**
   * Explicit stable identity of this logical call, e.g. an OpenAI
   * tool_call id. Never auto-generated: counter/UUID ids shift under
   * retries and conditional branches and would poison matching.
   * Uniqueness scope is (parentId, callId, attempt).
   */
  callId?: string;
  /** Parent turn/scope id (explicit, or from recorder.scope()). */
  parentId?: string;
  /** Retry attempt for the same (parentId, callId); auto-increments. */
  attempt?: number;
  /**
   * Explicit unordered sibling group: reordering inside the group is
   * not drift. Without this mark, reordering is reported (order-drift),
   * because completion order can carry real side-effect semantics.
   */
  parallelGroupId?: string;
  request: unknown;
  response: unknown;
  status: EventStatus;
  durationMs: number;
  replayed?: boolean;
  usage?: { inputTokens?: number; outputTokens?: number };
}

export interface Trace {
  header: TraceHeader;
  events: TraceEvent[];
}

/** Per-call identity options for recorder.llm() / recorder.tool(). */
export interface CallOptions {
  callId?: string;
  parentId?: string;
  attempt?: number;
  parallelGroupId?: string;
}

/**
 * Experimental plugin hook (not yet stable API — see docs/API.md).
 * `onEvent` observes each event after redaction, as it lands in the
 * trace (live and replayed alike): metrics, live dashboards, audit
 * sinks. It receives a copy — mutating it cannot alter the cassette —
 * and it cannot veto or transform calls: policy belongs in your agent,
 * fail-closed replay semantics are not plugin-overridable. Observer
 * errors are swallowed (warned once) so a broken metrics hook can
 * never break the agent or mask a completed side effect as a failure.
 */
export interface RecorderInterceptor {
  name?: string;
  onEvent?(event: Readonly<TraceEvent>): void;
}

export interface RecorderOptions {
  mode: Mode;
  /** Baseline trace to replay from (required for replay modes). */
  baseline?: Trace;
  /** Dot-paths stripped before fingerprinting, e.g. ["metadata.date"]. */
  ignorePaths?: string[];
  /** Redact secrets before anything is stored. Default true. */
  redact?: boolean;
  /** Tools declared as writes. Drift/miss on these is FATAL / fail-closed. */
  writeTools?: string[];
  traceId?: string;
  toolSchemasHash?: string;
  /** Pre-recorded MCP listTools result to stamp into the header. */
  toolSchemas?: unknown;
  systemPromptHash?: string;
  gitSha?: string;
  dirtyTreeHash?: string;
  /**
   * Record per-chunk timing deltas (ms) for streamed LLM responses.
   * Off by default: chunk boundaries are always recorded, timing is
   * noise for diffs and only useful for latency forensics.
   */
  streamTiming?: boolean;
  /**
   * Replay recorded chunk timing deltas (capped per chunk). Off by
   * default so CI replay stays fast; turn on to reproduce TTFT-sensitive
   * client behavior.
   */
  replayStreamTiming?: boolean;
  /** Experimental observers; see RecorderInterceptor. */
  interceptors?: RecorderInterceptor[];
}
