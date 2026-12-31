import { AsyncLocalStorage } from "node:async_hooks";
import { canonical, differingPaths, fingerprint, prepare, aggregateSSE, sha256 } from "./normalize.js";
import type { CallOptions, EventKind, Mode, RecorderOptions, Trace, TraceEvent, TraceHeader } from "./types.js";

export class ReplayMissError extends Error {
  readonly kind: EventKind;
  readonly tool?: string;
  readonly candidates: Array<{ seq: number; tool?: string; differingPaths: string[] }>;
  constructor(kind: EventKind, tool: string | undefined, request: unknown, pool: TraceEvent[], detail?: string) {
    const same = pool.filter((e) => e.kind === kind && (tool === undefined || e.tool === tool));
    const candidates = same.slice(0, 3).map((e) => ({
      seq: e.seq,
      ...(e.tool !== undefined ? { tool: e.tool } : {}),
      differingPaths: differingPaths(e.request, request),
    }));
    super(
      `replay miss: no recorded ${kind}${tool ? ` tool "${tool}"` : ""} call matches this request. ` +
      `Fail-closed: the live call was NOT executed. ` +
      (detail ? `${detail} ` : "") +
      (candidates.length
        ? `Closest recorded candidates: ${candidates.map((c) => `#${c.seq} differs at [${c.differingPaths.join(", ") || "occurrence count"}]`).join("; ")}`
        : "No recorded calls of this kind/tool exist in the baseline."),
    );
    this.name = "ReplayMissError";
    this.kind = kind;
    if (tool !== undefined) this.tool = tool;
    this.candidates = candidates;
  }
}

const WRITE_HINT = /(write|delete|remove|create|update|insert|send|exec|run|push|deploy|transfer|pay)/i;

interface ScopeContext { parentId?: string; parallelGroupId?: string }

function identityKey(parentId: string | undefined, callId: string, attempt: number): string {
  return `${parentId ?? ""}\0${callId}\0${attempt}`;
}

export class FlightRecorder {
  readonly mode: Mode;
  private opts: RecorderOptions;
  private events: TraceEvent[] = [];
  /** Start-order counter, assigned synchronously at dispatch. */
  private nextStartSeq = 0;
  /** Completion-order counter, assigned when an event lands. */
  private nextEndSeq = 0;
  private seen = new Map<string, number>();
  /** Baseline events by matchKey + exact occurrence (polling-safe). */
  private byOccurrence = new Map<string, TraceEvent>();
  /** Baseline events by (parentId, callId, attempt) identity. */
  private byIdentity = new Map<string, TraceEvent[]>();
  private baselineHasIdentity = false;
  private baselineEvents: TraceEvent[] = [];
  private inFlight = new Set<string>();
  private warnedConcurrent = new Set<string>();
  private attemptCounters = new Map<string, number>();
  private identityInFlight = new Set<string>();
  private als = new AsyncLocalStorage<ScopeContext>();

  constructor(opts: RecorderOptions) {
    this.mode = opts.mode;
    this.opts = opts;
    if (opts.mode !== "record") {
      if (!opts.baseline) throw new Error(`mode "${opts.mode}" requires a baseline trace`);
      this.baselineEvents = opts.baseline.events;
      for (const e of opts.baseline.events) {
        // Exact occurrence, not queue order: a v1 cassette stores events in
        // completion order, so queue-shift would hand occurrence 0 the
        // response of whichever identical call finished first. (Occurrence
        // itself was always assigned at dispatch start, even in v1.)
        // Identity events are NOT indexed here: the occurrence path must
        // never steal an event that identity matching owns (double-consume).
        if (e.callId === undefined) this.byOccurrence.set(`${e.matchKey}\0${e.occurrence}`, e);
        if (e.callId !== undefined) {
          this.baselineHasIdentity = true;
          const k = identityKey(e.parentId, e.callId, e.attempt ?? 0);
          const q = this.byIdentity.get(k) ?? [];
          q.push(e);
          this.byIdentity.set(k, q);
        }
      }
      for (const q of this.byIdentity.values()) {
        q.sort((x, y) => (x.startSeq ?? x.seq) - (y.startSeq ?? y.seq));
      }
    }
  }

  header(): TraceHeader {
    return {
      type: "header",
      schemaVersion: 2,
      seqSemantics: "start",
      traceId: this.opts.traceId ?? `trace-${Date.now().toString(36)}`,
      createdAt: new Date().toISOString(),
      ...(this.opts.toolSchemasHash ? { toolSchemasHash: this.opts.toolSchemasHash } : {}),
      ...(this.opts.systemPromptHash ? { systemPromptHash: this.opts.systemPromptHash } : {}),
      ...(this.opts.gitSha ? { gitSha: this.opts.gitSha } : {}),
    };
  }

  trace(): Trace {
    // Start order, regardless of completion interleaving.
    return { header: this.header(), events: [...this.events].sort((a, b) => a.seq - b.seq) };
  }

  isWriteTool(tool: string): boolean {
    return (this.opts.writeTools ?? []).includes(tool) || WRITE_HINT.test(tool);
  }

  /**
   * Run fn inside a parent scope: every recorded call inside carries
   * parentId (explicit per-call parentId wins). With { parallel: true }
   * the scope is also an unordered sibling group — reordering inside it
   * is not drift. Nested scopes override. Note AsyncLocalStorage can be
   * lost across worker/subprocess/EventEmitter boundaries in some libs;
   * pass parentId explicitly there.
   */
  scope<T>(parentId: string, fn: () => Promise<T>, opts: { parallel?: boolean } = {}): Promise<T> {
    // A nested non-parallel scope is a branch boundary: it clears the
    // inherited parallel group so sequential steps inside one branch are
    // not reorder-exempt just because an ancestor fanned out.
    const ctx: ScopeContext = {
      parentId,
      ...(opts.parallel ? { parallelGroupId: parentId } : {}),
    };
    return this.als.run(ctx, fn);
  }

  private llmLive(): boolean { return this.mode === "record" || this.mode === "frozen-tools"; }
  private mcpLive(): boolean { return this.mode === "record" || this.mode === "mock-llm"; }

  private async dispatch<T>(
    kind: EventKind,
    label: { tool?: string; model?: string },
    request: unknown,
    live: () => Promise<T>,
    liveEnabled: boolean,
    decode: (recorded: unknown) => T,
    encode: (value: T) => unknown,
    callOpts: CallOptions = {},
  ): Promise<T> {
    // Everything up to the first await runs synchronously in call order,
    // so startSeq/occurrence/attempt reflect initiation, not completion.
    const startSeq = this.nextStartSeq++;
    const prepared = prepare(request, this.opts);
    const matchKey = fingerprint({ kind, tool: label.tool ?? null, request: prepared });
    const occurrence = this.seen.get(matchKey) ?? 0;
    this.seen.set(matchKey, occurrence + 1);
    const scope = this.als.getStore();
    const parentId = callOpts.parentId ?? scope?.parentId;
    const parallelGroupId = callOpts.parallelGroupId ?? scope?.parallelGroupId;
    const callId = callOpts.callId;
    let attempt: number | undefined;
    let implicitAttemptKey: string | undefined;
    if (callId !== undefined) {
      const base = `${parentId ?? ""}\0${callId}`;
      attempt = callOpts.attempt ?? this.attemptCounters.get(base) ?? 0;
      this.attemptCounters.set(base, Math.max(this.attemptCounters.get(base) ?? 0, attempt + 1));
      if (callOpts.attempt === undefined) {
        // Parallel/hedged retries of one identity with implicit attempt:
        // who gets attempt N depends on initiation jitter, so responses
        // can swap silently. Require explicit attempt there. Sequential
        // retries never overlap and stay implicit-friendly.
        if (this.identityInFlight.has(base)) {
          throw new Error(
            `[forkpoint] parallel calls share identity (parentId=${parentId ?? "-"}, callId=${callId}) ` +
            `with implicit attempt; pass explicit { attempt } for hedged/parallel retries`);
        }
        implicitAttemptKey = base;
        this.identityInFlight.add(base);
      }
    }
    const identity: Partial<TraceEvent> = {
      ...(callId !== undefined ? { callId, attempt: attempt ?? 0 } : {}),
      ...(parentId !== undefined ? { parentId } : {}),
      ...(parallelGroupId !== undefined ? { parallelGroupId } : {}),
    };
    const started = Date.now();

    if (!liveEnabled) {
      let recorded: TraceEvent | undefined;
      if (callId !== undefined && this.baselineHasIdentity) {
        const q = this.byIdentity.get(identityKey(parentId, callId, attempt ?? 0)) ?? [];
        recorded = q.shift();
        if (!recorded) {
          if (implicitAttemptKey) this.identityInFlight.delete(implicitAttemptKey);
          throw new ReplayMissError(kind, label.tool, prepared, this.baselineEvents,
            `Identity (parentId=${parentId ?? "-"}, callId=${callId}, attempt=${attempt ?? 0}) is not in the baseline; not falling back to occurrence matching.`);
        }
        this.byOccurrence.delete(`${recorded.matchKey}\0${recorded.occurrence}`);
        if (recorded.matchKey !== matchKey) {
          if (implicitAttemptKey) this.identityInFlight.delete(implicitAttemptKey);
          throw new ReplayMissError(kind, label.tool, prepared, [recorded],
            `Identity (parentId=${parentId ?? "-"}, callId=${callId}, attempt=${attempt ?? 0}) matched but its arguments drifted.`);
        }
      } else {
        // No callId, or a legacy baseline with no identity events at all:
        // exact-occurrence matching (initiation jitter without callId can
        // still swap identical calls — pass callId to pin identity).
        const k = `${matchKey}\0${occurrence}`;
        recorded = this.byOccurrence.get(k);
        if (recorded) this.byOccurrence.delete(k);
        if (!recorded) {
          if (implicitAttemptKey) this.identityInFlight.delete(implicitAttemptKey);
          throw new ReplayMissError(kind, label.tool, prepared, this.baselineEvents);
        }
      }
      this.events.push({
        type: "event", seq: startSeq, startSeq, endSeq: this.nextEndSeq++, kind,
        ...(label.tool ? { tool: label.tool } : {}),
        ...(label.model ? { model: label.model } : {}),
        matchKey, occurrence, ...identity, request: prepared, response: recorded.response,
        status: recorded.status, durationMs: 0, replayed: true,
        ...(recorded.usage ? { usage: recorded.usage } : {}),
      });
      if (implicitAttemptKey) this.identityInFlight.delete(implicitAttemptKey);
      if (recorded.status === "error") {
        const msg = (recorded.response as { error?: string } | null)?.error ?? "recorded error";
        throw new Error(msg);
      }
      return decode(recorded.response);
    }

    if (this.inFlight.has(matchKey) && callId === undefined && !this.warnedConcurrent.has(matchKey)) {
      this.warnedConcurrent.add(matchKey);
      console.warn("[forkpoint] concurrent identical calls without callId: matching is by start occurrence; initiation jitter can swap them — pass { callId } to pin identity");
    }
    this.inFlight.add(matchKey);
    try {
      const value = await live();
      const response = prepare(encode(value), this.opts);
      this.events.push({
        type: "event", seq: startSeq, startSeq, endSeq: this.nextEndSeq++, kind,
        ...(label.tool ? { tool: label.tool } : {}),
        ...(label.model ? { model: label.model } : {}),
        matchKey, occurrence, ...identity, request: prepared, response,
        status: "ok", durationMs: Date.now() - started,
        ...usageOf(response),
      });
      return value;
    } catch (err) {
      this.events.push({
        type: "event", seq: startSeq, startSeq, endSeq: this.nextEndSeq++, kind,
        ...(label.tool ? { tool: label.tool } : {}),
        ...(label.model ? { model: label.model } : {}),
        matchKey, occurrence, ...identity, request: prepared,
        response: { error: err instanceof Error ? err.message : String(err) },
        status: "error", durationMs: Date.now() - started,
      });
      throw err;
    } finally {
      this.inFlight.delete(matchKey);
      if (implicitAttemptKey) this.identityInFlight.delete(implicitAttemptKey);
    }
  }

  /** Record/replay an LLM call. In frozen-tools mode the LLM stays live. */
  llm<T>(request: unknown, live: () => Promise<T>, opts: CallOptions = {}): Promise<T> {
    const model = (request as { model?: string } | null)?.model;
    return this.dispatch("llm", model ? { model } : {}, request, live, this.llmLive(),
      (r) => r as T, (v) => v, opts);
  }

  /**
   * Record/replay an MCP tool call. In frozen-tools mode tools are frozen.
   * Pass { callId } (e.g. the model's tool_call id) for parallel fan-out:
   * identity matching survives initiation and completion reordering.
   */
  tool<T>(name: string, args: unknown, live: () => Promise<T>, opts: CallOptions = {}): Promise<T> {
    return this.dispatch("mcp", { tool: name }, args, live, this.mcpLive(),
      (r) => r as T, (v) => v, opts);
  }

  /** Hash + record the MCP tool schema set so silent schema drift is visible. */
  noteToolSchemas(tools: unknown): string {
    const hash = sha256(canonical(prepare(tools, this.opts)));
    this.opts = { ...this.opts, toolSchemasHash: hash };
    return hash;
  }
}

function usageOf(response: unknown): { usage?: { inputTokens?: number; outputTokens?: number } } {
  const u = (response as { usage?: Record<string, number> } | null)?.usage;
  if (!u) return {};
  const input = u["prompt_tokens"] ?? u["input_tokens"];
  const output = u["completion_tokens"] ?? u["output_tokens"];
  return { usage: { ...(input !== undefined ? { inputTokens: input } : {}), ...(output !== undefined ? { outputTokens: output } : {}) } };
}

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const LLM_URL = /(chat\/completions|messages|generateContent|responses|completions)/;

/**
 * Wrap fetch: LLM endpoints are recorded/replayed by request fingerprint.
 * Non-LLM requests pass through untouched. Replay synthesizes the recorded
 * JSON (or a single-chunk SSE stream when the request asked for streaming).
 */
export function wrapFetch(recorder: FlightRecorder, fetchFn: FetchFn): FetchFn {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!LLM_URL.test(url)) return fetchFn(input, init);
    let body: unknown = null;
    const rawBody = init?.body ?? (input instanceof Request ? await input.clone().text() : null);
    if (typeof rawBody === "string" && rawBody) {
      try { body = JSON.parse(rawBody); } catch { body = rawBody; }
    }
    const headers = relevantHeaders(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const request = { url: stripQuery(url), method: init?.method ?? "POST", headers, body };
    const streaming = (body as { stream?: boolean } | null)?.stream === true;

    const recorded = await recorder.llm(request, async () => {
      const res = await fetchFn(input, init);
      const text = await res.clone().text();
      let parsed: unknown = text;
      try { parsed = JSON.parse(text); } catch { /* keep text */ }
      const payload = streaming && typeof parsed === "string"
        ? { sse: aggregateSSE(parsed), raw: parsed }
        : parsed;
      return { status: res.status, payload, __live: res } as unknown;
    });

    const rec = recorded as { status?: number; payload?: unknown; __live?: Response };
    if (rec.__live instanceof Response) return rec.__live;
    if (streaming) {
      const agg = (rec.payload as { sse?: { content: string } } | null)?.sse;
      const fallback = (rec.payload as { choices?: Array<{ message?: { content?: string } }> } | null)
        ?.choices?.[0]?.message?.content;
      const content = agg?.content ?? fallback;
      if (content === undefined) throw new Error("recorded response has no streamable content; refusing to synthesize an empty SSE stream");
      const chunk = JSON.stringify({ choices: [{ delta: { content } }] });
      return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, {
        status: rec.status ?? 200, headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(JSON.stringify(rec.payload ?? null), {
      status: rec.status ?? 200, headers: { "content-type": "application/json" },
    });
  };
}

function stripQuery(url: string): string {
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) {
      if (/key|token|secret|auth/i.test(k)) u.searchParams.delete(k);
    }
    const q = u.searchParams.toString();
    return u.origin + u.pathname + (q ? `?${q}` : "");
  } catch { return url; }
}

/** Version/feature headers affect semantics; credentials never enter the fingerprint. */
function relevantHeaders(headers: ConstructorParameters<typeof Headers>[0] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  const keep = /^(anthropic-version|anthropic-beta|openai-beta|openai-organization|x-api-version)$/i;
  new Headers(headers).forEach((v, k) => { if (keep.test(k)) out[k] = v; });
  return out;
}

export interface McpClientLike {
  callTool: (...args: never[]) => Promise<unknown>;
  listTools?: ((...args: never[]) => Promise<unknown>) | undefined;
  [key: string]: unknown;
}

/**
 * Wrap an MCP client: callTool is recorded/frozen; listTools hashes the
 * schema set into the trace header. Supports both
 * callTool({name, arguments}) and callTool(name, args) shapes.
 */
export function wrapMcpClient<T extends McpClientLike>(
  recorder: FlightRecorder,
  client: T,
  opts: { identity?: (name: string, args: unknown) => CallOptions | undefined } = {},
): T {
  // Proxy, not spread: real MCP clients are class instances whose methods
  // live on the prototype (ping, listResources, connect, …). Spreading
  // would silently drop them — caught by the official-SDK smoke test.
  const callTool = async (...args: unknown[]) => {
    const first = args[0] as { name?: string; arguments?: unknown } | string;
    const name = typeof first === "string" ? first : first?.name ?? "unknown";
    const toolArgs = typeof first === "string" ? args[1] : first?.arguments;
    return recorder.tool(name, toolArgs ?? {}, () =>
      (client.callTool as (...a: unknown[]) => Promise<unknown>)(...args),
      opts.identity?.(name, toolArgs ?? {}) ?? {});
  };
  const listTools = client.listTools
    ? async (...args: unknown[]) => {
        const tools = await (client.listTools as (...a: unknown[]) => Promise<unknown>)(...args);
        recorder.noteToolSchemas(tools);
        return tools;
      }
    : undefined;
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === "callTool") return callTool;
      if (prop === "listTools" && listTools) return listTools;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
