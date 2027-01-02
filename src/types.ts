export type EventKind = "llm" | "mcp" | "http";
export type Mode = "record" | "strict-replay" | "frozen-tools" | "mock-llm";
export type EventStatus = "ok" | "error" | "aborted" | "denied";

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
  /**
   * Cancellation for this call. Already-aborted at dispatch: throws
   * AbortError before anything runs — no live call, no baseline
   * consumption, no event recorded. Aborting mid-live-call records
   * `status: "aborted"` and throws AbortError; a live function that
   * ignores the signal may still finish in the background (its late
   * settlement is swallowed, never double-recorded), so pass the
   * signal into the function itself when it supports one.
   */
  signal?: AbortSignal;
  /**
   * Live-call deadline in ms. On expiry the call records
   * `status: "aborted"` and throws a TimeoutError; same late-settlement
   * rule as `signal`. Replay is synchronous and ignores the deadline
   * (the pre-aborted `signal` check still applies).
   */
  timeoutMs?: number;
}

/** What an `onRequest` guard sees. `request` is the redacted,
 * noise-stripped form that lands in the cassette (a deep copy) — a
 * guard therefore cannot inspect secret values, by design; decide on
 * structure, tool/model identity, `write`, and `matchKey`, not on
 * credential material. `live` says whether this call would execute
 * live (record / live side of frozen modes) or be served from the
 * baseline; the guard runs before either, and before any baseline
 * event is consumed. */
export interface InterceptorRequestContext {
  kind: EventKind;
  tool?: string;
  model?: string;
  mode: Mode;
  live: boolean;
  /** Declared write tool (`writeTools`) or write-shaped tool name. */
  write: boolean;
  matchKey: string;
  request: unknown;
}

/**
 * The only verdicts a guard can return: pass (`void`) or deny.
 * There is deliberately no `allow` verdict — a guard can only tighten
 * the recorder's fail-closed semantics, never loosen them (it cannot
 * turn a replay miss into a live call, or override another guard's
 * deny). Returning anything else is a guard bug and denies the call.
 */
export type InterceptorVerdict = void | { deny: string };

/**
 * Experimental plugin hooks (not yet stable API — see docs/API.md).
 *
 * `onEvent` observes each event after redaction, as it lands in the
 * trace (live and replayed alike): metrics, live dashboards, audit
 * sinks. It receives a copy — mutating it cannot alter the cassette.
 * Observer errors — synchronous throws and rejected promises alike —
 * are swallowed (warned once per interceptor) so a broken metrics
 * hook can never break the agent. Observers are not awaited.
 *
 * `onRequest` is the opposite contract: a veto-only guard, awaited in
 * registration order before the call executes live or is served from
 * the baseline. Returning `{ deny: reason }`, throwing, timing out
 * (`interceptorTimeoutMs`), or returning an invalid verdict all deny
 * the call — a crashing guard must never silently allow a live write
 * — and the denial is recorded as a first-class `status: "denied"`
 * event (guard name + redacted reason) so the cassette explains the
 * branch the agent took, and diff attributes it as a policy fork
 * rather than model/upstream drift. The caller receives an
 * `InterceptorDeniedError`; no live call runs and no baseline event
 * is consumed. Guards cannot transform requests or responses.
 */
export interface RecorderInterceptor {
  name?: string;
  onEvent?(event: Readonly<TraceEvent>): void | Promise<void>;
  onRequest?(ctx: InterceptorRequestContext): InterceptorVerdict | Promise<InterceptorVerdict>;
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
  /** Experimental observers/guards; see RecorderInterceptor. */
  interceptors?: RecorderInterceptor[];
  /**
   * Per-guard `onRequest` deadline in ms (default 5000). A guard that
   * does not settle in time denies the call: fail-closed must not
   * become fail-hang. Late guard settlement is swallowed.
   */
  interceptorTimeoutMs?: number;
}
