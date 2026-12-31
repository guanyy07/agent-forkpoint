export type EventKind = "llm" | "mcp" | "http";
export type Mode = "record" | "strict-replay" | "frozen-tools" | "mock-llm";
export type EventStatus = "ok" | "error" | "aborted";

export interface TraceHeader {
  type: "header";
  schemaVersion: 1;
  traceId: string;
  createdAt: string;
  toolSchemasHash?: string;
  systemPromptHash?: string;
  gitSha?: string;
}

export interface TraceEvent {
  type: "event";
  seq: number;
  kind: EventKind;
  /** MCP tool name, when kind === "mcp". */
  tool?: string;
  /** LLM model name, when known. */
  model?: string;
  /** Canonical fingerprint of the (redacted, noise-stripped) request. */
  matchKey: string;
  /** Nth occurrence of this matchKey within the trace (polling support). */
  occurrence: number;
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
  systemPromptHash?: string;
  gitSha?: string;
}
