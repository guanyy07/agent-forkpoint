import { AsyncLocalStorage } from "node:async_hooks";
import { canonical, differingPaths, fingerprint, prepare, aggregateSSE, redactValue, sha256 } from "./normalize.js";
import type { CallOptions, EventKind, InterceptorRequestContext, Mode, RecorderInterceptor, RecorderOptions, Trace, TraceEvent, TraceHeader } from "./types.js";

export class ReplayMissError extends Error {
  readonly kind: EventKind;
  readonly tool?: string;
  readonly candidates: Array<{ seq: number; tool?: string; differingPaths: string[] }>;
  constructor(kind: EventKind, tool: string | undefined, request: unknown, pool: TraceEvent[], detail?: string) {
    const same = pool.filter((e) => e.kind === kind && (tool === undefined || e.tool === tool));
    // Closest first (fewest differing paths, then earliest seq): the
    // first three recorded calls are rarely the useful comparison.
    const candidates = same
      .map((e) => ({
        seq: e.seq,
        ...(e.tool !== undefined ? { tool: e.tool } : {}),
        differingPaths: differingPaths(e.request, request),
      }))
      .sort((x, y) => x.differingPaths.length - y.differingPaths.length || x.seq - y.seq)
      .slice(0, 3);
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

/**
 * An `onRequest` guard denied the call (or a recorded denial was
 * replayed). `denial` distinguishes an explicit `{ deny }` verdict
 * from a guard crash, timeout, or invalid verdict — all fail closed,
 * but only the first is a policy decision. The live call did NOT run
 * and no baseline event was consumed.
 */
export class InterceptorDeniedError extends Error {
  readonly guard?: string;
  readonly reason: string;
  readonly denial: "explicit" | "crash" | "timeout" | "invalid" | "recorded";
  constructor(opts: {
    guard?: string | undefined; reason: string;
    denial: InterceptorDeniedError["denial"]; cause?: unknown;
  }) {
    super(
      `[forkpoint] call denied by interceptor${opts.guard ? ` "${opts.guard}"` : ""}` +
      `${opts.denial === "explicit" || opts.denial === "recorded" ? "" : ` (${opts.denial})`}: ${opts.reason}. ` +
      "The live call was NOT executed.",
      opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "InterceptorDeniedError";
    if (opts.guard !== undefined) this.guard = opts.guard;
    this.reason = opts.reason;
    this.denial = opts.denial;
  }
}

const WRITE_HINT = /(write|delete|remove|create|update|insert|send|exec|run|push|deploy|transfer|pay)/i;

interface ScopeContext { parentId?: string; parallelGroupId?: string }

function identityKey(parentId: string | undefined, callId: string, attempt: number): string {
  return `${parentId ?? ""}\0${callId}\0${attempt}`;
}

interface CallContext {
  kind: EventKind;
  label: { tool?: string; model?: string };
  startSeq: number;
  prepared: unknown;
  matchKey: string;
  occurrence: number;
  parentId: string | undefined;
  callId: string | undefined;
  attempt: number | undefined;
  identity: Partial<TraceEvent>;
  implicitAttemptKey: string | undefined;
  started: number;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}

/** Pre-aborted contract: throw before anything runs, is consumed, or is recorded. */
function throwIfAborted(signal: AbortSignal | null | undefined): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error
    ? signal.reason
    : new DOMException("The operation was aborted", "AbortError");
}

/**
 * Deep copy for values crossing the recorder boundary (interceptor
 * copies, replayed responses). structuredClone first; JSON round-trip
 * next (drops functions/symbols rather than leaking shared references);
 * identity only as a last resort for uncloneable values.
 */
function cloneValue<T>(value: T): T {
  try { return structuredClone(value); } catch { /* fall through */ }
  try { return JSON.parse(JSON.stringify(value)) as T; } catch { return value; }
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
  private baselineHeader: TraceHeader | undefined;
  /** Counted, not a Set: concurrent identical calls must not clear each other. */
  private inFlight = new Map<string, number>();
  private headerIdentity: { traceId: string; createdAt: string } | undefined;
  private warnedConcurrent = new Set<string>();
  private attemptCounters = new Map<string, number>();
  private identityInFlight = new Set<string>();
  private als = new AsyncLocalStorage<ScopeContext>();
  private pendingStreams = new Set<{ done: Promise<void>; cancel: () => void }>();
  private warnedInterceptors = new Set<RecorderInterceptor>();

  constructor(opts: RecorderOptions) {
    // Validate eagerly (JS callers bypass TS): an invalid mode or an
    // over-long traceId would otherwise silently produce a cassette
    // parseTrace refuses to read back.
    const modes: Mode[] = ["record", "strict-replay", "frozen-tools", "mock-llm"];
    if (!opts || !modes.includes(opts.mode)) {
      throw new Error(`invalid mode "${String(opts?.mode)}" (expected ${modes.join(" | ")})`);
    }
    for (const field of ["traceId", "toolSchemasHash", "systemPromptHash", "gitSha", "dirtyTreeHash"] as const) {
      const v = opts[field];
      if (v !== undefined && (typeof v !== "string" || v.length === 0 || v.length > 4096)) {
        throw new Error(`${field} must be a non-empty string of at most 4096 chars`);
      }
    }
    for (const field of ["writeTools", "ignorePaths"] as const) {
      const v = opts[field];
      if (v !== undefined && (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x.length === 0))) {
        throw new Error(`${field} must be an array of non-empty strings`);
      }
    }
    if (opts.interceptors !== undefined && !Array.isArray(opts.interceptors)) {
      throw new Error("interceptors must be an array");
    }
    for (const interceptor of opts.interceptors ?? []) {
      if (!interceptor || typeof interceptor !== "object" ||
          (interceptor.name !== undefined && typeof interceptor.name !== "string") ||
          (interceptor.onEvent !== undefined && typeof interceptor.onEvent !== "function") ||
          (interceptor.onRequest !== undefined && typeof interceptor.onRequest !== "function")) {
        throw new Error("each interceptor must be an object with optional string name and function onEvent/onRequest hooks");
      }
    }
    if (opts.interceptorTimeoutMs !== undefined &&
        (!Number.isFinite(opts.interceptorTimeoutMs) || opts.interceptorTimeoutMs <= 0)) {
      throw new Error(`interceptorTimeoutMs must be a finite number > 0, got ${String(opts.interceptorTimeoutMs)}`);
    }
    this.mode = opts.mode;
    this.opts = opts;
    if (opts.mode !== "record") {
      if (!opts.baseline) throw new Error(`mode "${opts.mode}" requires a baseline trace`);
      this.baselineEvents = opts.baseline.events;
      this.baselineHeader = opts.baseline.header;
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
    // Memoized identity: trace() called twice is the same trace, so
    // traceId/createdAt must not change between calls.
    this.headerIdentity ??= {
      traceId: this.opts.traceId ?? `trace-${Date.now().toString(36)}`,
      createdAt: new Date().toISOString(),
    };
    return {
      type: "header",
      schemaVersion: 2,
      seqSemantics: "start",
      ...this.headerIdentity,
      ...(this.opts.toolSchemasHash ? { toolSchemasHash: this.opts.toolSchemasHash } : {}),
      ...(this.opts.toolSchemas !== undefined ? { toolSchemas: this.opts.toolSchemas } : {}),
      ...(this.opts.systemPromptHash ? { systemPromptHash: this.opts.systemPromptHash } : {}),
      ...(this.opts.gitSha ? { gitSha: this.opts.gitSha } : {}),
      ...(this.opts.dirtyTreeHash ? { dirtyTreeHash: this.opts.dirtyTreeHash } : {}),
    };
  }

  /**
   * Baseline events this mode was supposed to consume but has not yet
   * (0 in record mode). Mode-aware: frozen-tools keeps the LLM live, so
   * recorded LLM events are not "unconsumed"; mock-llm mirrors that.
   */
  get remainingBaseline(): number {
    return this.unconsumedBaseline().length;
  }

  private unconsumedBaseline(): TraceEvent[] {
    const frozen = (e: TraceEvent): boolean =>
      this.mode === "strict-replay" ? true
      : this.mode === "frozen-tools" ? e.kind !== "llm"
      : this.mode === "mock-llm" ? e.kind === "llm"
      : false;
    const left: TraceEvent[] = [...this.byOccurrence.values()].filter(frozen);
    for (const q of this.byIdentity.values()) left.push(...q.filter(frozen));
    return left.sort((x, y) => x.seq - y.seq);
  }

  /**
   * Fail if the replay did not consume the whole baseline: an agent
   * that stops early (skips the final write, takes a shortcut branch)
   * otherwise passes strict-replay silently, and only a later diff
   * would notice the removed steps. Call after the agent run, before
   * gating on trace(). No-op cost in record mode is an error: there
   * is no baseline to exhaust, and silently passing would hide a
   * misconfigured gate.
   */
  assertExhausted(): void {
    if (this.mode === "record") {
      throw new Error("assertExhausted() needs a replay mode with a baseline (record mode has nothing to exhaust)");
    }
    const left = this.unconsumedBaseline();
    if (left.length === 0) return;
    const shown = left.slice(0, 5)
      .map((e) => `#${e.seq} ${e.kind}${e.tool ? `:${e.tool}` : e.model ? `:${e.model}` : ""}`)
      .join(", ");
    throw new Error(
      `replay did not exhaust the baseline: ${left.length} recorded call(s) never happened ` +
      `(${shown}${left.length > 5 ? ", …" : ""}). The agent took a shorter path than the baseline.`);
  }

  /** Streams started but not yet landed in the trace. Assert 0 before gating on trace(). */
  get pendingCount(): number { return this.pendingStreams.size; }

  /**
   * Wait for in-flight stream recordings to land in the trace. With
   * timeoutMs, streams still pending after the deadline are cancelled
   * upstream and recorded as aborted (a caller that discarded the body
   * must not hang CI forever).
   */
  async flush(timeoutMs?: number): Promise<void> {
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
      throw new Error(`flush timeoutMs must be a finite number >= 0, got ${String(timeoutMs)}`);
    }
    if (timeoutMs === undefined) {
      while (this.pendingStreams.size > 0) {
        await Promise.allSettled([...this.pendingStreams].map((p) => p.done));
      }
      return;
    }
    const deadline = Date.now() + timeoutMs;
    while (this.pendingStreams.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        for (const p of [...this.pendingStreams]) p.cancel();
        await Promise.allSettled([...this.pendingStreams].map((p) => p.done));
        break;
      }
      await Promise.race([
        Promise.allSettled([...this.pendingStreams].map((p) => p.done)),
        new Promise((r) => setTimeout(r, remaining)),
      ]);
    }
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

  private beginCall(
    kind: EventKind,
    label: { tool?: string; model?: string },
    request: unknown,
    callOpts: CallOptions,
  ): CallContext {
    // Reject identity values parseTrace would refuse on read-back
    // (empty/over-long ids, negative/fractional attempt) before they
    // can land in a cassette. Checked before any counter moves, so a
    // rejected call does not burn a seq/occurrence.
    for (const field of ["callId", "parentId", "parallelGroupId"] as const) {
      const v = callOpts[field];
      if (v !== undefined && (typeof v !== "string" || v.length === 0 || v.length > 4096)) {
        throw new Error(`${field} must be a non-empty string of at most 4096 chars`);
      }
    }
    if (callOpts.attempt !== undefined &&
        (!Number.isSafeInteger(callOpts.attempt) || callOpts.attempt < 0)) {
      throw new Error(`attempt must be a non-negative integer, got ${String(callOpts.attempt)}`);
    }
    if (label.tool !== undefined &&
        (typeof label.tool !== "string" || label.tool.length === 0 || label.tool.length > 4096)) {
      throw new Error("tool name must be a non-empty string of at most 4096 chars");
    }
    // Everything here runs synchronously in call order, so
    // startSeq/occurrence/attempt reflect initiation, not completion.
    const startSeq = this.nextStartSeq++;
    // MCP arguments are semantics, not an LLM envelope: a top-level
    // `id`/`timestamp` argument must reach the fingerprint (see
    // stripNoise), or frozen replay serves another call's result.
    const prepared = prepare(request, { ...this.opts, semantic: kind === "mcp" });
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
    return {
      kind, label, startSeq, prepared, matchKey, occurrence,
      parentId, callId, attempt, identity, implicitAttemptKey,
      started: Date.now(),
    };
  }

  private endImplicit(ctx: CallContext): void {
    if (ctx.implicitAttemptKey) this.identityInFlight.delete(ctx.implicitAttemptKey);
  }

  private matchBaseline(ctx: CallContext): TraceEvent {
    const { kind, label, prepared, matchKey, occurrence, parentId, callId, attempt } = ctx;
    let recorded: TraceEvent | undefined;
    if (callId !== undefined && this.baselineHasIdentity) {
      const q = this.byIdentity.get(identityKey(parentId, callId, attempt ?? 0)) ?? [];
      recorded = q.shift();
      if (!recorded) {
        this.endImplicit(ctx);
        throw new ReplayMissError(kind, label.tool, prepared, this.baselineEvents,
          `Identity (parentId=${parentId ?? "-"}, callId=${callId}, attempt=${attempt ?? 0}) is not in the baseline; not falling back to occurrence matching.`);
      }
      this.byOccurrence.delete(`${recorded.matchKey}\0${recorded.occurrence}`);
      if (recorded.matchKey !== matchKey) {
        this.endImplicit(ctx);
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
        this.endImplicit(ctx);
        throw new ReplayMissError(kind, label.tool, prepared, this.baselineEvents);
      }
    }
    return recorded;
  }

  private emit(event: TraceEvent): void {
    for (const interceptor of this.opts.interceptors ?? []) {
      const warn = (err: unknown) => {
        if (!this.warnedInterceptors.has(interceptor)) {
          this.warnedInterceptors.add(interceptor);
          console.warn(`[forkpoint] interceptor${interceptor.name ? ` "${interceptor.name}"` : ""} threw and was ignored: ${err instanceof Error ? err.message : String(err)}`);
        }
      };
      try {
        // Deep copy: mutating the observed event must never reach the
        // cassette, even when structuredClone cannot handle the value.
        const result = interceptor.onEvent?.(cloneValue(event));
        // Async observers are not awaited, but their rejections are
        // swallowed too — an unhandled rejection would crash the agent
        // for a metrics hook's mistake.
        if (result && typeof (result as Promise<void>).catch === "function") {
          (result as Promise<void>).catch(warn);
        }
      } catch (err) {
        warn(err);
      }
    }
  }

  /**
   * Run `onRequest` guards in registration order, awaiting each: the
   * first deny/crash/timeout/invalid verdict short-circuits the rest
   * and the call itself. Unlike `onEvent` observers (swallowed,
   * unawaited), a guard failure must never silently allow a live
   * write, so every failure mode denies. Throws InterceptorDeniedError.
   */
  private async runGuards(ctx: CallContext, live: boolean): Promise<void> {
    const guards = (this.opts.interceptors ?? []).filter((i) => i.onRequest);
    if (guards.length === 0) return;
    const timeoutMs = this.opts.interceptorTimeoutMs ?? 5000;
    for (const guard of guards) {
      const context: InterceptorRequestContext = {
        kind: ctx.kind,
        ...(ctx.label.tool ? { tool: ctx.label.tool } : {}),
        ...(ctx.label.model ? { model: ctx.label.model } : {}),
        mode: this.mode,
        live,
        write: ctx.kind === "mcp" && ctx.label.tool !== undefined &&
          ((this.opts.writeTools ?? []).includes(ctx.label.tool) || WRITE_HINT.test(ctx.label.tool)),
        matchKey: ctx.matchKey,
        // Fresh deep copy per guard: mutating the view must not reach
        // the cassette, the fingerprint, or the next guard.
        request: cloneValue(ctx.prepared),
      };
      let verdict: unknown;
      try {
        verdict = await new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new InterceptorDeniedError({
              guard: guard.name, denial: "timeout",
              reason: `guard did not settle within ${timeoutMs}ms`,
            })), timeoutMs);
          timer.unref?.();
          // Late settlement after a timeout is swallowed here, never
          // an unhandled rejection and never a second decision.
          Promise.resolve().then(() => guard.onRequest!(context)).then(
            (v) => { clearTimeout(timer); resolve(v); },
            (e: unknown) => { clearTimeout(timer); reject(e); });
        });
      } catch (err) {
        if (err instanceof InterceptorDeniedError) throw err;
        throw new InterceptorDeniedError({
          guard: guard.name, denial: "crash",
          reason: err instanceof Error ? err.message : String(err),
          cause: err,
        });
      }
      if (verdict === undefined || verdict === null) continue;
      if (typeof verdict === "object" &&
          typeof (verdict as { deny?: unknown }).deny === "string" &&
          (verdict as { deny: string }).deny.length > 0) {
        throw new InterceptorDeniedError({
          guard: guard.name, denial: "explicit",
          reason: (verdict as { deny: string }).deny,
        });
      }
      // No `allow` verdict exists: anything else (e.g. `{allow:true}`
      // from a policy-engine-shaped plugin) is a guard bug, and a
      // buggy guard denies rather than silently passing the call.
      throw new InterceptorDeniedError({
        guard: guard.name, denial: "invalid",
        reason: "guard returned an invalid verdict (expected void or { deny: string }; there is no allow verdict)",
      });
    }
  }

  /** Record a guard denial as a first-class event, then rethrow. */
  private pushDenied(ctx: CallContext, err: InterceptorDeniedError): void {
    // The reason is guard-controlled text: redact secret shapes,
    // strip control chars, cap length before it lands in a cassette
    // that may be committed to a repo.
    const reason = String(redactValue(err.reason))
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, "?")
      .slice(0, 500);
    const event: TraceEvent = {
      type: "event", seq: ctx.startSeq, startSeq: ctx.startSeq, endSeq: this.nextEndSeq++,
      kind: ctx.kind,
      ...(ctx.label.tool ? { tool: ctx.label.tool } : {}),
      ...(ctx.label.model ? { model: ctx.label.model } : {}),
      matchKey: ctx.matchKey, occurrence: ctx.occurrence, ...ctx.identity,
      request: ctx.prepared,
      response: { denied: { ...(err.guard ? { guard: err.guard } : {}), reason, denial: err.denial } },
      status: "denied", durationMs: Date.now() - ctx.started,
    };
    this.events.push(event);
    this.emit(event);
    this.endImplicit(ctx);
  }

  /** Throw the recorded denial for a replayed `denied` event. */
  private throwRecordedDenial(recorded: TraceEvent): never {
    const denied = (recorded.response as { denied?: { guard?: string; reason?: string } } | null)?.denied;
    throw new InterceptorDeniedError({
      guard: typeof denied?.guard === "string" ? denied.guard : undefined,
      reason: typeof denied?.reason === "string" && denied.reason ? denied.reason : "recorded denial",
      denial: "recorded",
    });
  }

  private pushReplay(ctx: CallContext, recorded: TraceEvent): void {
    const event: TraceEvent = {
      type: "event", seq: ctx.startSeq, startSeq: ctx.startSeq, endSeq: this.nextEndSeq++,
      kind: ctx.kind,
      ...(ctx.label.tool ? { tool: ctx.label.tool } : {}),
      ...(ctx.label.model ? { model: ctx.label.model } : {}),
      matchKey: ctx.matchKey, occurrence: ctx.occurrence, ...ctx.identity,
      request: ctx.prepared, response: cloneValue(recorded.response),
      status: recorded.status, durationMs: 0, replayed: true,
      ...(recorded.usage ? { usage: recorded.usage } : {}),
    };
    this.events.push(event);
    this.emit(event);
    this.endImplicit(ctx);
  }

  private pushLive(ctx: CallContext, response: unknown, status: TraceEvent["status"]): void {
    // Same split as the request side: an MCP result's top-level `id`
    // is data the diff must see; an LLM response's is provider noise.
    const prepared = prepare(response, { ...this.opts, semantic: ctx.kind === "mcp" });
    const event: TraceEvent = {
      type: "event", seq: ctx.startSeq, startSeq: ctx.startSeq, endSeq: this.nextEndSeq++,
      kind: ctx.kind,
      ...(ctx.label.tool ? { tool: ctx.label.tool } : {}),
      ...(ctx.label.model ? { model: ctx.label.model } : {}),
      matchKey: ctx.matchKey, occurrence: ctx.occurrence, ...ctx.identity,
      request: ctx.prepared, response: prepared,
      status, durationMs: Date.now() - ctx.started,
      ...(status === "ok" ? usageOf(prepared) : {}),
    };
    this.events.push(event);
    this.emit(event);
  }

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
    // Pre-aborted: nothing runs, nothing is consumed, nothing is
    // recorded, no seq is burned. A write tool must never execute
    // because the caller forgot to check its own signal.
    throwIfAborted(callOpts.signal);
    if (callOpts.timeoutMs !== undefined &&
        (!Number.isFinite(callOpts.timeoutMs) || callOpts.timeoutMs < 0)) {
      throw new Error(`timeoutMs must be a finite number >= 0, got ${String(callOpts.timeoutMs)}`);
    }
    const ctx = this.beginCall(kind, label, request, callOpts);
    // Guards run before live execution AND before baseline matching:
    // a deny consumes no baseline event and executes nothing.
    try {
      await this.runGuards(ctx, liveEnabled);
    } catch (err) {
      if (err instanceof InterceptorDeniedError) this.pushDenied(ctx, err);
      else this.endImplicit(ctx);
      throw err;
    }
    if (!liveEnabled) {
      const recorded = this.matchBaseline(ctx);
      this.pushReplay(ctx, recorded);
      if (recorded.status === "denied") this.throwRecordedDenial(recorded);
      if (recorded.status === "error") {
        const msg = (recorded.response as { error?: string } | null)?.error ?? "recorded error";
        throw new Error(msg);
      }
      if (recorded.status === "aborted") {
        throw new DOMException("The operation was aborted", "AbortError");
      }
      // Clone: mutating the replayed result must not rewrite the
      // baseline cassette or the candidate event that references it.
      return decode(cloneValue(recorded.response));
    }

    if (this.inFlight.has(ctx.matchKey) && ctx.callId === undefined && !this.warnedConcurrent.has(ctx.matchKey)) {
      this.warnedConcurrent.add(ctx.matchKey);
      console.warn("[forkpoint] concurrent identical calls without callId: matching is by start occurrence; initiation jitter can swap them — pass { callId } to pin identity");
    }
    this.inFlight.set(ctx.matchKey, (this.inFlight.get(ctx.matchKey) ?? 0) + 1);
    try {
      const value = await this.runLive(live, callOpts);
      try {
        this.pushLive(ctx, encode(value), "ok");
      } catch (recordErr) {
        // The live call succeeded — possibly a write. Never mask that
        // as an ordinary failure the caller might blindly retry.
        throw new Error(
          `[forkpoint] live ${kind} call succeeded but recording it failed: ` +
          `${recordErr instanceof Error ? recordErr.message : String(recordErr)}. ` +
          "The side effect may already have happened; do not retry blindly.",
          { cause: recordErr });
      }
      return value;
    } catch (err) {
      // Recording-failure errors above already carry their context and
      // must not be re-recorded as a live-call error.
      if (err instanceof Error && err.message.startsWith("[forkpoint] live ")) throw err;
      const aborted = isAbortError(err);
      try {
        this.pushLive(ctx,
          { error: err instanceof Error ? err.message : String(err) },
          aborted ? "aborted" : "error");
      } catch { /* recording an error must never mask the original error */ }
      throw err;
    } finally {
      const leftInFlight = (this.inFlight.get(ctx.matchKey) ?? 1) - 1;
      if (leftInFlight <= 0) this.inFlight.delete(ctx.matchKey);
      else this.inFlight.set(ctx.matchKey, leftInFlight);
      this.endImplicit(ctx);
    }
  }

  /**
   * Run a live call under the caller's signal/timeout. Whichever
   * settles first wins; a late live settlement after abort/timeout is
   * swallowed (no double record, no unhandled rejection). The live
   * function itself is only cancelled if it honors the signal — the
   * recorder cannot reach inside it.
   */
  private runLive<T>(live: () => Promise<T>, callOpts: CallOptions): Promise<T> {
    const { signal, timeoutMs } = callOpts;
    if (!signal && timeoutMs === undefined) return live();
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const onAbort = () => finish(() => reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted", "AbortError")));
      const timer = timeoutMs === undefined ? undefined : setTimeout(
        () => finish(() => reject(new DOMException(
          `The operation timed out after ${timeoutMs}ms`, "TimeoutError"))),
        timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      // Promise.resolve().then: a synchronous throw from live() becomes
      // a rejection on the same path as an async failure.
      Promise.resolve().then(live).then(
        (v) => finish(() => resolve(v)),
        (e: unknown) => finish(() => reject(e)), // original rejection value preserved
      );
    });
  }

  /**
   * Streaming LLM fetch (used by wrapFetch). Live modes pull through:
   * the caller receives chunks as they arrive (TTFT is never blocked on
   * recording) and recording happens on consumption; the event lands in
   * the trace when the stream ends, errors, aborts, or is cancelled —
   * await flush() (and check pendingCount) before gating on trace().
   * Replay modes emit the recorded chunk boundaries; a recorded abort
   * replays as partial chunks + stream error.
   */
  async llmFetchStream(
    request: { url: string; headers?: Record<string, string>; body?: unknown },
    liveFetch: () => Promise<Response>,
    signal?: AbortSignal | null,
  ): Promise<Response> {
    throwIfAborted(signal);
    const model = (request.body as { model?: string } | null)?.model;
    const ctx = this.beginCall("llm", model ? { model } : {}, request, {});
    try {
      await this.runGuards(ctx, this.llmLive());
    } catch (err) {
      if (err instanceof InterceptorDeniedError) this.pushDenied(ctx, err);
      else this.endImplicit(ctx);
      throw err;
    }
    if (!this.llmLive()) {
      const recorded = this.matchBaseline(ctx);
      this.pushReplay(ctx, recorded);
      if (recorded.status === "denied") this.throwRecordedDenial(recorded);
      if (recorded.status === "error") {
        const msg = (recorded.response as { error?: string } | null)?.error ?? "recorded error";
        throw new Error(msg);
      }
      return replayStreamResponse(recorded, request, this.opts.replayStreamTiming === true);
    }
    let res: Response;
    try {
      res = await liveFetch();
    } catch (err) {
      const aborted = signal?.aborted === true || isAbortError(err);
      this.pushLive(ctx,
        { error: err instanceof Error ? err.message : String(err) },
        aborted ? "aborted" : "error");
      this.endImplicit(ctx);
      throw err;
    }
    if (!res.body) {
      const text = await res.text().catch(() => "");
      this.pushLive(ctx, { status: res.status, payload: parseMaybeJson(text) }, "ok");
      this.endImplicit(ctx);
      return new Response(text, { status: res.status, headers: res.headers });
    }
    const status = res.status;
    const contentType = res.headers.get("content-type") ?? "";
    const headers = new Headers(res.headers);
    // Body is already decoded by fetch; forwarding encoding/length
    // headers would contradict the bytes the caller actually reads.
    headers.delete("content-encoding");
    headers.delete("content-length");
    headers.delete("transfer-encoding");
    return new Response(
      this.pullThroughStream(ctx, res.body, status, contentType, signal, res.headers),
      { status, statusText: res.statusText, headers });
  }

  /**
   * Pull-driven passthrough (not tee): recording happens as the caller
   * consumes, so a caller that breaks/cancels stops the upstream
   * generation instead of letting it run (and bill) to completion, and
   * the cassette holds what the agent actually consumed. The event
   * lands when the stream ends, errors, aborts, or is cancelled.
   */
  private pullThroughStream(
    ctx: CallContext,
    body: ReadableStream<Uint8Array>,
    httpStatus: number,
    contentType: string,
    signal: AbortSignal | null | undefined,
    headers: Headers,
  ): ReadableStream<Uint8Array> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    const delays: number[] = [];
    let last = Date.now();
    let settled = false;
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => { resolveDone = r; });
    const entry = {
      done,
      cancel: () => {
        finish(new Error("forkpoint flush timeout"), true);
        void reader.cancel(new Error("forkpoint flush timeout")).catch(() => {});
      },
    };
    this.pendingStreams.add(entry);

    const finish = (failure: unknown, cancelled: boolean) => {
      if (settled) return;
      settled = true;
      const tail = decoder.decode();
      if (tail) chunks.push(tail);
      let raw = chunks.join("");
      // Redact on the joined text first: a secret split across chunk
      // boundaries is invisible to per-chunk redaction. If redaction
      // changed anything, chunk boundaries are sacrificed (single
      // chunk) rather than leaking secret fragments.
      let storedChunks = chunks;
      if (this.opts.redact !== false) {
        const redacted = redactValue(raw) as string;
        if (redacted !== raw) { raw = redacted; storedChunks = [redacted]; }
      }
      const isSse = contentType.includes("text/event-stream") || /^\s*(event:|data:)/.test(raw);
      const parsed = parseMaybeJson(raw);
      const agg = isSse ? aggregateSSE(raw) : undefined;
      const payload: Record<string, unknown> = isSse
        ? { sse: agg, raw, chunks: storedChunks }
        : parsed !== null && typeof parsed === "object"
          ? { ...asRecord(parsed), chunks: storedChunks }
          : { rawText: raw, contentType, chunks: storedChunks };
      if (this.opts.streamTiming) payload["chunkDelaysMs"] = delays;
      const aborted = cancelled || signal?.aborted === true || isAbortError(failure);
      const inlineError = agg?.error;
      if (failure !== undefined && !aborted) {
        payload["error"] = failure instanceof Error ? failure.message : String(failure);
      } else if (inlineError !== undefined) {
        payload["error"] = inlineError;
      }
      this.pushLive(ctx, { status: httpStatus, headers: replayHeaders(headers), payload },
        aborted ? "aborted"
          : failure !== undefined || inlineError !== undefined ? "error"
          : "ok");
      this.endImplicit(ctx);
      this.pendingStreams.delete(entry);
      resolveDone();
    };

    let reading = false;
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (reading || settled) return;
        reading = true;
        try {
          const { done: eof, value } = await reader.read();
          if (eof) {
            finish(undefined, false);
            controller.close();
            return;
          }
          const now = Date.now();
          delays.push(now - last);
          last = now;
          chunks.push(decoder.decode(value, { stream: true }));
          controller.enqueue(value);
        } catch (err) {
          finish(err, false);
          controller.error(err);
        } finally {
          reading = false;
        }
      },
      cancel: async (reason) => {
        finish(reason, true);
        await reader.cancel(reason).catch(() => {});
      },
    });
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

  /**
   * Adapter: wrap a plain async tool function so every call is
   * recorded/frozen under `name` — for tools that are not MCP clients
   * (local functions, REST helpers, DB queries). Arguments are recorded
   * as-is (single arg) or as an array (multiple args); in replay modes
   * the function is never invoked on a miss (fail-closed, as tool()).
   */
  wrapTool<A extends unknown[], T>(
    name: string,
    fn: (...args: A) => Promise<T>,
    opts: CallOptions = {},
  ): (...args: A) => Promise<T> {
    return (...args: A) =>
      this.tool(name, args.length <= 1 ? (args[0] ?? {}) : args, () => fn(...args), opts);
  }

  /**
   * Adapter: wrap a plain async LLM function whose first argument is
   * the request object (recorded/fingerprinted like llm()).
   */
  wrapLlm<A extends [unknown, ...unknown[]], T>(
    fn: (...args: A) => Promise<T>,
    opts: CallOptions = {},
  ): (...args: A) => Promise<T> {
    return (...args: A) => this.llm(args[0], () => fn(...args), opts);
  }

  /**
   * Hash + record the MCP tool schema set so silent schema drift is
   * visible — and store the (redacted) result itself in the header, so
   * strict-replay can serve `listTools` without the live server.
   */
  noteToolSchemas(tools: unknown): string {
    const prepared = prepare(tools, { ...this.opts, semantic: true });
    const hash = sha256(canonical(prepared));
    this.opts = { ...this.opts, toolSchemasHash: hash, toolSchemas: prepared };
    return hash;
  }

  /** Recorded listTools result from the baseline header, if present. */
  baselineToolSchemas(): unknown {
    return this.baselineHeader?.toolSchemas;
  }
}

function usageOf(response: unknown): { usage?: { inputTokens?: number; outputTokens?: number } } {
  const r = response as {
    usage?: Record<string, number>;
    usageMetadata?: Record<string, number>;
    payload?: {
      usage?: Record<string, number>;
      usageMetadata?: Record<string, number>;
      sse?: { usage?: Record<string, number> };
    };
  } | null;
  // Only counts parseTrace accepts on read-back: a malformed provider
  // value (string, float, negative) must drop out here instead of
  // landing in the cassette and making it unreadable.
  const count = (v: number | undefined): number | undefined =>
    v !== undefined && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
  const u = r?.usage ?? r?.payload?.usage ?? r?.payload?.sse?.usage;
  if (u) {
    // Anthropic input_tokens is only the uncached part: cache creation
    // and cache read are disjoint addends (unlike OpenAI cached_tokens
    // / Gemini cachedContentTokenCount, subsets of the prompt count),
    // so input = input_tokens + cache_creation + cache_read or a
    // prompt-caching call's cost is silently understated. Malformed
    // components drop out individually.
    const base = count(u["input_tokens"]);
    const cacheCreation = count(u["cache_creation_input_tokens"]);
    const cacheRead = count(u["cache_read_input_tokens"]);
    const anthropicInput = base === undefined && cacheCreation === undefined && cacheRead === undefined
      ? undefined : count((base ?? 0) + (cacheCreation ?? 0) + (cacheRead ?? 0));
    const input = u["prompt_tokens"] !== undefined && u["prompt_tokens"] !== null
      ? count(u["prompt_tokens"]) : anthropicInput;
    const output = count(u["completion_tokens"] ?? u["output_tokens"]);
    return { usage: { ...(input !== undefined ? { inputTokens: input } : {}), ...(output !== undefined ? { outputTokens: output } : {}) } };
  }
  // Non-streaming Gemini reports usageMetadata, not usage — the SSE
  // aggregate already maps it (aggregateSSE), but a plain
  // generateContent response reached here unmapped and its token cost
  // silently vanished from inspect/matrix/tokenDeltaPct.
  const meta = r?.usageMetadata ?? r?.payload?.usageMetadata;
  if (meta && typeof meta === "object") {
    // Same mapping as aggregateSSE: totalTokenCount = prompt +
    // candidates + toolUsePrompt + thoughts, and candidatesTokenCount
    // excludes thinking tokens — output is candidates + thoughts,
    // input is prompt + toolUsePrompt. cachedContentTokenCount is a
    // subset of promptTokenCount, not an addend. Malformed components
    // drop out individually instead of poisoning the sum.
    const prompt = count(meta["promptTokenCount"]);
    const toolUsePrompt = count(meta["toolUsePromptTokenCount"]);
    const candidates = count(meta["candidatesTokenCount"]);
    const thoughts = count(meta["thoughtsTokenCount"]);
    const input = prompt === undefined && toolUsePrompt === undefined
      ? undefined : count((prompt ?? 0) + (toolUsePrompt ?? 0));
    const output = candidates === undefined && thoughts === undefined
      ? undefined : count((candidates ?? 0) + (thoughts ?? 0));
    if (input !== undefined || output !== undefined) {
      return { usage: { ...(input !== undefined ? { inputTokens: input } : {}), ...(output !== undefined ? { outputTokens: output } : {}) } };
    }
  }
  return {};
}

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

// Endpoint shapes, anchored to path segments: a REST URL that merely
// contains "messages" (/api/messages-archive, /messages/123) is not an
// LLM call and must pass through untouched. Gemini puts the method
// after a colon (.../models/x:streamGenerateContent?alt=sse).
const LLM_URL = /(?:^|[/:])(?:chat\/completions|completions|messages|responses|generateContent|streamGenerateContent)\/?(?:$|[?#])/;

/**
 * Wrap fetch: LLM endpoints are recorded/replayed by request fingerprint.
 * Non-LLM requests pass through untouched. Streaming requests pull
 * through (caller gets chunks as they arrive; recording happens on
 * consumption) and replay with the recorded chunk boundaries.
 * Non-streaming replay returns the recorded status/headers/body —
 * JSON payloads re-serialized, non-JSON bodies byte-for-byte.
 */
export function wrapFetch(recorder: FlightRecorder, fetchFn: FetchFn): FetchFn {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!LLM_URL.test(url)) return fetchFn(input, init);
    let body: unknown = null;
    const rawBody = init?.body ?? (input instanceof Request ? await input.clone().text() : null);
    if (typeof rawBody === "string" && rawBody) {
      try { body = JSON.parse(rawBody); } catch { body = rawBody; }
    } else if (rawBody instanceof URLSearchParams) {
      body = rawBody.toString();
    } else if (rawBody !== null && rawBody !== undefined && rawBody !== "") {
      // FormData/Blob/ArrayBuffer bodies cannot be fingerprinted as
      // JSON; recording them as null would make distinct calls collide
      // and replay each other's responses. Fail loud, before any live
      // call, instead of silently mis-recording.
      throw new Error(
        "[forkpoint] wrapFetch cannot record a non-string request body " +
        `(${rawBody.constructor?.name ?? typeof rawBody}) for an LLM endpoint; ` +
        "send a JSON string body, or record this call with recorder.llm()/tool() explicitly");
    }
    const headers = relevantHeaders(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const method = init?.method ?? (input instanceof Request ? input.method : "POST");
    const request = { url: stripQuery(url), method, headers, body };
    // Gemini streams via :streamGenerateContent?alt=sse, not body.stream.
    const streaming = (body as { stream?: boolean } | null)?.stream === true ||
      /:streamGenerateContent(?:$|[?#])/.test(url) || /[?&]alt=sse(?:&|$)/.test(url);
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

    if (streaming) {
      return recorder.llmFetchStream(request, () => fetchFn(input, init), signal);
    }

    const recorded = await recorder.llm(request, async () => {
      const res = await fetchFn(input, init);
      const text = await res.clone().text();
      return {
        status: res.status,
        headers: replayHeaders(res.headers, true),
        payload: parseMaybeJson(text),
        __live: res,
      } as unknown;
      // Forward the caller's signal: without it a pre-aborted fetch
      // replayed successfully (consuming the baseline) instead of
      // rejecting like fetch — and like recorder.llm/tool — must.
    }, signal ? { signal } : {});

    const rec = recorded as {
      status?: number; headers?: Record<string, string>; payload?: unknown; __live?: Response;
    };
    if (rec.__live instanceof Response) return rec.__live;
    const status = rec.status ?? 200;
    const replayHdrs = { ...(rec.headers ?? {}) };
    // 204/205/304 must not carry a body; Response() throws otherwise.
    if (status === 204 || status === 205 || status === 304) {
      return new Response(null, { status, headers: replayHdrs });
    }
    if (typeof rec.payload === "string") {
      // Non-JSON body recorded verbatim; do not JSON-quote it on replay.
      return new Response(rec.payload, {
        status, headers: { "content-type": "text/plain", ...replayHdrs },
      });
    }
    return new Response(JSON.stringify(rec.payload ?? null), {
      status, headers: { "content-type": "application/json", ...replayHdrs },
    });
  };
}

/** Response headers worth replaying; credentials/cookies never stored. */
function replayHeaders(headers?: Headers, includeContentType = false): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  const keys = ["x-request-id", "request-id", "anthropic-ratelimit-requests-remaining",
    ...(includeContentType ? ["content-type"] : [])];
  for (const k of keys) {
    const v = headers.get(k);
    if (v) out[k] = v;
  }
  return out;
}

function parseMaybeJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return text; }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : { body: value };
}

interface RecordedStreamPayload {
  sse?: { content: string; chunks: number; toolInputJson?: string; toolCalls?: unknown[] };
  raw?: string;
  chunks?: string[];
  chunkDelaysMs?: number[];
  rawText?: string;
  contentType?: string;
  choices?: Array<{ message?: { content?: string } }>;
  content?: Array<{ type?: string; text?: string }>;
}

/**
 * Build the replay Response for a recorded streaming call. Recorded
 * chunk boundaries replay exactly; legacy cassettes without chunks get
 * provider-shaped synthesis (Anthropic event sequence vs OpenAI deltas)
 * that real SDK stream parsers accept. A recorded abort emits the
 * partial chunks, then errors the stream like the live abort did.
 */
function replayStreamResponse(
  recorded: TraceEvent,
  request: { url: string; headers?: Record<string, string>; body?: unknown },
  replayTiming: boolean,
): Response {
  const rec = recorded.response as {
    status?: number; headers?: Record<string, string>; payload?: RecordedStreamPayload;
  } | null;
  const payload = rec?.payload ?? {};
  const httpStatus = rec?.status ?? 200;
  if (payload.rawText !== undefined) {
    return new Response(payload.rawText, {
      status: httpStatus,
      headers: { "content-type": payload.contentType ?? "text/plain", ...rec?.headers },
    });
  }
  if (payload.sse === undefined && payload.chunks === undefined && payload.raw === undefined) {
    // Recorded non-SSE response to a streaming request (e.g. HTTP error
    // JSON): replay it as-is so SDK error handling sees the same shape.
    return new Response(JSON.stringify(payload), {
      status: httpStatus, headers: { "content-type": "application/json" },
    });
  }
  const chunks = payload.chunks ?? (payload.raw !== undefined ? [payload.raw] : synthesizeChunks(payload, request));
  const delays = replayTiming ? payload.chunkDelaysMs : undefined;
  const aborted = recorded.status === "aborted";
  const encoder = new TextEncoder();
  let i = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (i < chunks.length) {
        const delay = delays?.[i];
        if (delay !== undefined && delay > 0) {
          await new Promise((r) => setTimeout(r, Math.min(delay, 1000)));
        }
        controller.enqueue(encoder.encode(chunks[i]!));
        i++;
        return;
      }
      if (aborted) {
        controller.error(new DOMException("The operation was aborted", "AbortError"));
      } else {
        controller.close();
      }
    },
  });
  return new Response(stream, {
    status: httpStatus, headers: { "content-type": "text/event-stream", ...rec?.headers },
  });
}

function synthesizeChunks(
  payload: RecordedStreamPayload,
  request: { url: string; headers?: Record<string, string>; body?: unknown },
): string[] {
  if (payload.sse?.toolInputJson !== undefined ||
      (Array.isArray(payload.sse?.toolCalls) && payload.sse.toolCalls.length > 0)) {
    throw new Error(
      "legacy cassette recorded tool-call input but no stream chunks; " +
      "refusing to synthesize a text-only stream that would silently drop the tool call");
  }
  const content = payload.sse?.content
    ?? payload.choices?.[0]?.message?.content
    ?? payload.content?.find((c) => c.type === "text")?.text;
  if (content === undefined) {
    throw new Error("recorded response has no streamable content; refusing to synthesize an empty SSE stream");
  }
  const model = (request.body as { model?: string } | null)?.model ?? "replay";
  const anthropic = /\/messages(\?|$)/.test(request.url) || request.headers?.["anthropic-version"] !== undefined;
  if (anthropic) {
    const ev = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    return [
      ev("message_start", { type: "message_start", message: { id: "msg_replay", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } }),
      ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: content } }),
      ev("content_block_stop", { type: "content_block_stop", index: 0 }),
      ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } }),
      ev("message_stop", { type: "message_stop" }),
    ];
  }
  const chunk = (delta: unknown, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: "chatcmpl-replay", object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  return [
    chunk({ role: "assistant", content: "" }),
    chunk({ content }),
    chunk({}, "stop"),
    "data: [DONE]\n\n",
  ];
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
  const listTools = client.listTools || recorder.mode === "strict-replay"
    ? async (...args: unknown[]) => {
        if (recorder.mode === "strict-replay") {
          // Zero-network contract: serve the recorded schema set, or
          // fail closed. Legacy cassettes carry only the hash — going
          // live silently would break reproducibility exactly when CI
          // is offline, which is when strict-replay matters most.
          const recorded = recorder.baselineToolSchemas();
          if (recorded === undefined) {
            throw new Error(
              "[forkpoint] strict-replay listTools: baseline cassette has no recorded tool schemas " +
              "(only a hash, or none); refusing to call the live server. " +
              "Re-record with this version so listTools is captured, or skip listTools in replay.");
          }
          return structuredClone(recorded);
        }
        const tools = await (client.listTools as (...a: unknown[]) => Promise<unknown>)(...args);
        recorder.noteToolSchemas(tools);
        return tools;
      }
    : undefined;
  // Other MCP read surfaces are not recorded, so in strict-replay they
  // must fail closed rather than quietly touching the live server.
  const FROZEN_READS = new Set(["listResources", "listPrompts", "readResource", "getPrompt"]);
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === "callTool") return callTool;
      if (prop === "listTools" && listTools) return listTools;
      if (recorder.mode === "strict-replay" && typeof prop === "string" && FROZEN_READS.has(prop)) {
        return async () => {
          throw new Error(
            `[forkpoint] strict-replay: MCP ${prop} is not recorded in the cassette; ` +
            "refusing to call the live server (zero-network contract). " +
            "Record it via recorder.tool() explicitly if the agent needs it in replay.");
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
