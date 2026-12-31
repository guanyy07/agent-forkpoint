import { canonical, differingPaths, fingerprint, prepare, aggregateSSE, sha256 } from "./normalize.js";
import type { EventKind, Mode, RecorderOptions, Trace, TraceEvent, TraceHeader } from "./types.js";

export class ReplayMissError extends Error {
  readonly kind: EventKind;
  readonly tool?: string;
  readonly candidates: Array<{ seq: number; tool?: string; differingPaths: string[] }>;
  constructor(kind: EventKind, tool: string | undefined, request: unknown, pool: TraceEvent[]) {
    const same = pool.filter((e) => e.kind === kind && (tool === undefined || e.tool === tool));
    const candidates = same.slice(0, 3).map((e) => ({
      seq: e.seq,
      ...(e.tool !== undefined ? { tool: e.tool } : {}),
      differingPaths: differingPaths(e.request, request),
    }));
    super(
      `replay miss: no recorded ${kind}${tool ? ` tool "${tool}"` : ""} call matches this request. ` +
      `Fail-closed: the live call was NOT executed. ` +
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

export class FlightRecorder {
  readonly mode: Mode;
  private opts: RecorderOptions;
  private events: TraceEvent[] = [];
  private seq = 0;
  private seen = new Map<string, number>();
  /** Remaining baseline events per matchKey, consumed in occurrence order. */
  private pool = new Map<string, TraceEvent[]>();
  private baselineEvents: TraceEvent[] = [];
  private inFlight = new Set<string>();

  constructor(opts: RecorderOptions) {
    this.mode = opts.mode;
    this.opts = opts;
    if (opts.mode !== "record") {
      if (!opts.baseline) throw new Error(`mode "${opts.mode}" requires a baseline trace`);
      this.baselineEvents = opts.baseline.events;
      for (const e of opts.baseline.events) {
        const q = this.pool.get(e.matchKey) ?? [];
        q.push(e);
        this.pool.set(e.matchKey, q);
      }
    }
  }

  header(): TraceHeader {
    return {
      type: "header",
      schemaVersion: 1,
      traceId: this.opts.traceId ?? `trace-${Date.now().toString(36)}`,
      createdAt: new Date().toISOString(),
      ...(this.opts.toolSchemasHash ? { toolSchemasHash: this.opts.toolSchemasHash } : {}),
      ...(this.opts.systemPromptHash ? { systemPromptHash: this.opts.systemPromptHash } : {}),
      ...(this.opts.gitSha ? { gitSha: this.opts.gitSha } : {}),
    };
  }

  trace(): Trace {
    return { header: this.header(), events: [...this.events] };
  }

  isWriteTool(tool: string): boolean {
    return (this.opts.writeTools ?? []).includes(tool) || WRITE_HINT.test(tool);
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
  ): Promise<T> {
    const prepared = prepare(request, this.opts);
    const matchKey = fingerprint({ kind, tool: label.tool ?? null, request: prepared });
    const occurrence = this.seen.get(matchKey) ?? 0;
    this.seen.set(matchKey, occurrence + 1);
    const started = Date.now();

    if (!liveEnabled) {
      const queue = this.pool.get(matchKey) ?? [];
      const recorded = queue.shift();
      if (!recorded) throw new ReplayMissError(kind, label.tool, prepared, this.baselineEvents);
      this.events.push({
        type: "event", seq: this.seq++, kind,
        ...(label.tool ? { tool: label.tool } : {}),
        ...(label.model ? { model: label.model } : {}),
        matchKey, occurrence, request: prepared, response: recorded.response,
        status: recorded.status, durationMs: 0, replayed: true,
        ...(recorded.usage ? { usage: recorded.usage } : {}),
      });
      if (recorded.status === "error") {
        const msg = (recorded.response as { error?: string } | null)?.error ?? "recorded error";
        throw new Error(msg);
      }
      return decode(recorded.response);
    }

    if (this.inFlight.has(matchKey)) {
      console.warn("[forkpoint] concurrent identical calls detected; occurrence-order matching may misalign under concurrency");
    }
    this.inFlight.add(matchKey);
    try {
      const value = await live();
      const response = prepare(encode(value), this.opts);
      this.events.push({
        type: "event", seq: this.seq++, kind,
        ...(label.tool ? { tool: label.tool } : {}),
        ...(label.model ? { model: label.model } : {}),
        matchKey, occurrence, request: prepared, response,
        status: "ok", durationMs: Date.now() - started,
        ...usageOf(response),
      });
      return value;
    } catch (err) {
      this.events.push({
        type: "event", seq: this.seq++, kind,
        ...(label.tool ? { tool: label.tool } : {}),
        ...(label.model ? { model: label.model } : {}),
        matchKey, occurrence, request: prepared,
        response: { error: err instanceof Error ? err.message : String(err) },
        status: "error", durationMs: Date.now() - started,
      });
      throw err;
    } finally {
      this.inFlight.delete(matchKey);
    }
  }

  /** Record/replay an LLM call. In frozen-tools mode the LLM stays live. */
  llm<T>(request: unknown, live: () => Promise<T>): Promise<T> {
    const model = (request as { model?: string } | null)?.model;
    return this.dispatch("llm", model ? { model } : {}, request, live, this.llmLive(),
      (r) => r as T, (v) => v);
  }

  /** Record/replay an MCP tool call. In frozen-tools mode tools are frozen. */
  tool<T>(name: string, args: unknown, live: () => Promise<T>): Promise<T> {
    return this.dispatch("mcp", { tool: name }, args, live, this.mcpLive(),
      (r) => r as T, (v) => v);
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
export function wrapMcpClient<T extends McpClientLike>(recorder: FlightRecorder, client: T): T {
  // Proxy, not spread: real MCP clients are class instances whose methods
  // live on the prototype (ping, listResources, connect, …). Spreading
  // would silently drop them — caught by the official-SDK smoke test.
  const callTool = async (...args: unknown[]) => {
    const first = args[0] as { name?: string; arguments?: unknown } | string;
    const name = typeof first === "string" ? first : first?.name ?? "unknown";
    const toolArgs = typeof first === "string" ? args[1] : first?.arguments;
    return recorder.tool(name, toolArgs ?? {}, () =>
      (client.callTool as (...a: unknown[]) => Promise<unknown>)(...args));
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
