import { canonical, differingPaths, redactValue } from "./normalize.js";
import { inspectTrace, type TraceInspection } from "./inspect.js";
import type { Trace, TraceEvent } from "./types.js";

export type DiffStatus = "same" | "arg-drift" | "output-drift" | "added" | "removed" | "order-drift";
export type Severity = "fatal" | "warn" | "info";

export interface DiffEntry {
  status: DiffStatus;
  severity: Severity;
  label: string;
  aIndex?: number;
  bIndex?: number;
  differingPaths?: string[];
  /** True when this drift is downstream of the first fork (likely cascade). */
  downstream: boolean;
}

export interface TraceDiff {
  entries: DiffEntry[];
  /** Index into entries of the first divergence, or null when identical. */
  firstFork: number | null;
  verdict: "identical" | "drift" | "fatal-drift";
  summary: Record<DiffStatus, number>;
  tokenDeltaPct: number | null;
}

const WRITE_HINT = /(write|delete|remove|create|update|insert|send|exec|run|push|deploy|transfer|pay)/i;

/** Tool-call arguments compare as parsed JSON when possible (key order
 * and 1 vs 1.0 are not drift); unparseable fragments compare raw. */
function normalizeToolCalls(toolCalls: unknown): unknown {
  if (!Array.isArray(toolCalls)) return toolCalls;
  return toolCalls.map((tc) => {
    if (tc === null || typeof tc !== "object") return tc;
    const t = tc as Record<string, unknown>;
    let args: unknown = t["arguments"];
    if (typeof args === "string" && args.trim()) {
      try { args = JSON.parse(args); } catch { /* keep raw fragments */ }
    }
    return { ...(t["name"] !== undefined ? { name: t["name"] } : {}), arguments: args };
  });
}

/**
 * Provider-generated linkage ids inside an LLM request/response:
 * assistant `tool_calls[].id`, tool-message `tool_call_id`, Anthropic
 * `tool_use`/`tool_result` block ids, Responses item `id`/`call_id`
 * and `previous_response_id`, Gemini `functionCall`/`functionResponse`
 * ids and `thoughtSignature`. They are random per run — the streaming
 * aggregate already drops them for exactly this reason — so comparing
 * them raw makes every multi-turn tool trajectory fork on linkage
 * alone. Stripped only in their known provider positions, and only
 * for LLM events: an MCP result's `id` is data, not linkage.
 */
const CALL_ID_BLOCK_TYPES = new Set([
  "tool_use", "server_tool_use", "tool_result",
  "web_search_tool_result", "web_fetch_tool_result",
  "code_execution_tool_result", "bash_code_execution_tool_result",
  "text_editor_code_execution_tool_result", "tool_search_tool_result",
  "function_call", "custom_tool_call",
  "function_call_output", "custom_tool_call_output",
  "reasoning",
]);

function stripProviderCallIds(value: unknown, depth = 0): unknown {
  // Depth cap: canonical() refuses >256 levels right after this, so
  // past the cap the value is returned untouched for it to reject
  // instead of recursing into a stack overflow here.
  if (depth > 300 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => stripProviderCallIds(v, depth + 1));
  const obj = value as Record<string, unknown>;
  const type = typeof obj["type"] === "string" ? obj["type"] : undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === "thoughtSignature" || k === "previous_response_id") continue;
    if (k === "signature" && type === "thinking") continue;
    if (k === "encrypted_content" && type === "reasoning") continue;
    if ((k === "id" || k === "call_id" || k === "tool_use_id") &&
        type !== undefined && CALL_ID_BLOCK_TYPES.has(type)) continue;
    // Responses message item {type:"message", id:"msg_…", content:[…]}:
    // the content array is what makes it a provider item rather than
    // a user object that happens to carry type:"message" and a
    // semantic id.
    if (k === "id" && type === "message" && Array.isArray(obj["content"])) continue;
    if (k === "tool_call_id") continue;
    if ((k === "functionCall" || k === "functionResponse") &&
        v !== null && typeof v === "object" && !Array.isArray(v)) {
      const { id: _id, ...rest } = v as Record<string, unknown>;
      out[k] = stripProviderCallIds(rest, depth + 1);
      continue;
    }
    if (k === "tool_calls" && Array.isArray(v)) {
      out[k] = v.map((tc) => {
        if (tc === null || typeof tc !== "object" || Array.isArray(tc)) {
          return stripProviderCallIds(tc, depth + 1);
        }
        const { id: _id, ...rest } = tc as Record<string, unknown>;
        return stripProviderCallIds(rest, depth + 1);
      });
      continue;
    }
    out[k] = stripProviderCallIds(v, depth + 1);
  }
  return out;
}

/** Response-envelope fields that change every live run without the
 * trajectory changing: provider response id, creation/completion
 * timestamps, backend fingerprint. Model, finish/stop reason, content
 * and tool calls are semantics and stay. */
const PROVIDER_ENVELOPE_KEYS = new Set([
  "id", "created", "created_at", "completed_at",
  "responseId", "createTime", "system_fingerprint",
]);

function stripProviderEnvelope(payload: Record<string, unknown>): unknown {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (!PROVIDER_ENVELOPE_KEYS.has(k)) out[k] = v;
  }
  return stripProviderCallIds(out);
}

/** Direct recorder.llm() return values are arbitrary user objects;
 * envelope keys are only noise when the shape is a provider
 * response (a bare {id, created, text} keeps its fields). */
function isProviderResponseShape(r: Record<string, unknown>): boolean {
  return "choices" in r || "candidates" in r || "output" in r ||
    (r["type"] === "message" && Array.isArray(r["content"]));
}

function semanticResponse(response: unknown, kind: TraceEvent["kind"]): unknown {
  if (response === null || typeof response !== "object") return response;
  const r = response as Record<string, unknown>;
  const payload = r["payload"] as Record<string, unknown> | undefined;
  if (payload && typeof payload === "object" && "sse" in payload) {
    const sse = payload["sse"] as Record<string, unknown>;
    return {
      status: r["status"],
      sse: {
        content: sse["content"],
        ...(sse["toolInputJson"] !== undefined ? { toolInputJson: sse["toolInputJson"] } : {}),
        // Streamed tool calls are trajectory semantics: a fork in tool
        // name/arguments must surface even when text content is identical.
        ...(sse["toolCalls"] !== undefined ? { toolCalls: normalizeToolCalls(sse["toolCalls"]) } : {}),
        ...(sse["finishReason"] !== undefined ? { finishReason: sse["finishReason"] } : {}),
      },
    };
  }
  if (payload && typeof payload === "object" && ("chunks" in payload || "rawText" in payload)) {
    const { chunks: _c, chunkDelaysMs: _d, usage: _u, usageMetadata: _um, ...rest } = payload;
    // Non-SSE streamed body: `rest` is the provider response object
    // itself, envelope ids and all — same noise as below.
    return { status: r["status"],
      payload: kind === "mcp" ? rest : stripProviderEnvelope(rest) };
  }
  // wrapFetch non-streaming shape {status, headers, payload}: headers
  // (request ids, rate-limit counters) are transport noise, not drift.
  // The payload envelope (chatcmpl-/msg_ id, created, tool-call ids)
  // is the same class: random per live run, so a frozen-tools
  // candidate answering identically still forked at step 0 without
  // stripping it. MCP payloads keep their ids — there they are data.
  if (typeof r["status"] === "number" && "payload" in r) {
    const p = r["payload"];
    const cleanPayload = p !== null && typeof p === "object" &&
        ("usage" in (p as Record<string, unknown>) || "usageMetadata" in (p as Record<string, unknown>))
      ? { ...(p as Record<string, unknown>), usage: undefined, usageMetadata: undefined }
      : p;
    return { status: r["status"],
      payload: kind !== "mcp" && cleanPayload !== null &&
          typeof cleanPayload === "object" && !Array.isArray(cleanPayload)
        ? stripProviderEnvelope(cleanPayload as Record<string, unknown>)
        : cleanPayload };
  }
  // Token usage is reported separately (tokenDeltaPct / matrix); a pure
  // usage change is cost drift, not trajectory drift. Gemini spells it
  // usageMetadata — stripping only `usage` made a token-count-only
  // change in a generateContent response read as output-drift while
  // every other provider's identical change stayed identical.
  if ("usage" in r || "usageMetadata" in r) {
    const clean = { ...r, usage: undefined, usageMetadata: undefined };
    if (kind === "mcp") return clean;
    return isProviderResponseShape(r)
      ? stripProviderEnvelope(clean)
      : stripProviderCallIds(clean);
  }
  if (kind !== "mcp" && isProviderResponseShape(r)) return stripProviderEnvelope(r);
  return kind === "mcp" ? response : stripProviderCallIds(response);
}

/**
 * Legacy cassettes recorded before toolCalls aggregation have an `sse`
 * aggregate without the field: absence means "not captured", not "no
 * tool calls". When exactly one side is legacy, drop toolCalls from the
 * comparison instead of false-flagging every re-recorded stream.
 */
function alignLegacyToolCalls(semA: unknown, semB: unknown): [unknown, unknown] {
  const sseOf = (v: unknown) => (v !== null && typeof v === "object"
    ? (v as Record<string, unknown>)["sse"] as Record<string, unknown> | undefined
    : undefined);
  const a = sseOf(semA), b = sseOf(semB);
  if (!a || !b) return [semA, semB];
  const aHas = "toolCalls" in a, bHas = "toolCalls" in b;
  if (aHas === bHas) return [semA, semB];
  const strip = (v: unknown) => {
    const copy = { ...(v as Record<string, unknown>) };
    const sse = { ...(copy["sse"] as Record<string, unknown>) };
    delete sse["toolCalls"];
    copy["sse"] = sse;
    return copy;
  };
  return [aHas ? strip(semA) : semA, bHas ? strip(semB) : semB];
}

function label(e: TraceEvent): string {
  return e.kind === "mcp" ? `mcp:${e.tool ?? "?"}` : `${e.kind}:${e.model ?? "?"}`;
}
function alignKey(e: TraceEvent): string { return label(e); }
function identityKey(e: TraceEvent): string | null {
  return e.callId === undefined ? null : `${e.parentId ?? ""}\0${e.callId}\0${e.attempt ?? 0}`;
}

/** LCS alignment over (kind, tool/model) — DeepSeek draft, hardened in review. */
function lcsPairs(a0: TraceEvent[], b0: TraceEvent[]): Array<[number, number]> {
  // Trim common prefix/suffix first: identical or near-identical long
  // traces (the CI common case) must not pay O(n*m) LCS memory.
  let lo = 0;
  while (lo < a0.length && lo < b0.length && alignKey(a0[lo]!) === alignKey(b0[lo]!)) lo++;
  let hiA = a0.length, hiB = b0.length;
  while (hiA > lo && hiB > lo && alignKey(a0[hiA - 1]!) === alignKey(b0[hiB - 1]!)) { hiA--; hiB--; }
  const head: Array<[number, number]> = Array.from({ length: lo }, (_, i) => [i, i]);
  const tail: Array<[number, number]> = [];
  for (let i = hiA, j = hiB; i < a0.length; i++, j++) tail.push([i, j]);
  const a = a0.slice(lo, hiA), b = b0.slice(lo, hiB);
  const n = a.length, m = b.length;
  // DoS ceiling: a fully-rewritten 20k-event trace would allocate a
  // 20k x 20k DP table. Past the ceiling, degrade to greedy linear
  // alignment (label queues) — verdicts stay conservative (unmatched
  // steps surface as added/removed) instead of OOMing CI.
  if (n * m > 4_000_000) {
    const queues = new Map<string, number[]>();
    b.forEach((e, j) => { const q = queues.get(alignKey(e)) ?? []; q.push(j); queues.set(alignKey(e), q); });
    const greedy: Array<[number, number]> = [...head];
    let lastJ = -1;
    a.forEach((e, i) => {
      const q = queues.get(alignKey(e));
      while (q && q.length > 0 && q[0]! <= lastJ) q.shift();
      if (q && q.length > 0) { lastJ = q.shift()!; greedy.push([lo + i, lo + lastJ]); }
    });
    greedy.push(...tail);
    return greedy;
  }
  const aKeys = a.map(alignKey), bKeys = b.map(alignKey);
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = aKeys[i] === bKeys[j]
        ? dp[i + 1]![j + 1]! + 1
        : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const pairs: Array<[number, number]> = [...head];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (aKeys[i] === bKeys[j]) { pairs.push([lo + i, lo + j]); i++; j++; }
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
    else j++;
  }
  pairs.push(...tail);
  return pairs;
}

export interface DiffOptions { writeTools?: string[] }

export function diffTraces(a: Trace, b: Trace, opts: DiffOptions = {}): TraceDiff {
  const writeSet = new Set(opts.writeTools ?? []);
  const isWrite = (e: TraceEvent) =>
    e.kind === "mcp" && e.tool !== undefined &&
    (writeSet.has(e.tool) || WRITE_HINT.test(e.tool));

  // 1) Identity alignment first: (parentId, callId, attempt) pairs survive
  //    initiation/completion reordering that label-LCS would misalign.
  const pairs: Array<[number, number]> = [];
  const pairedA = new Set<number>();
  const pairedB = new Set<number>();
  const bByIdentity = new Map<string, number[]>();
  b.events.forEach((e, j) => {
    const k = identityKey(e);
    if (k !== null) {
      const q = bByIdentity.get(k) ?? [];
      q.push(j);
      bByIdentity.set(k, q);
    }
  });
  a.events.forEach((e, i) => {
    const k = identityKey(e);
    if (k === null) return;
    const q = bByIdentity.get(k);
    if (q && q.length > 0) {
      const j = q.shift()!;
      pairs.push([i, j]);
      pairedA.add(i);
      pairedB.add(j);
    }
  });
  // 2) Remaining events align by label LCS over the unpaired subsequences.
  const restA = a.events.map((e, i) => [e, i] as const).filter(([, i]) => !pairedA.has(i));
  const restB = b.events.map((e, j) => [e, j] as const).filter(([, j]) => !pairedB.has(j));
  for (const [x, y] of lcsPairs(restA.map(([e]) => e), restB.map(([e]) => e))) {
    const i = restA[x]![1], j = restB[y]![1];
    pairs.push([i, j]);
    pairedA.add(i);
    pairedB.add(j);
  }
  pairs.sort((p, q) => p[0] - q[0]);

  // Order drift: matched pairs whose relative order flipped. Exempt only
  // when both sides explicitly mark the pair as one unordered parallel
  // group — sibling reordering is not blanket-exempt, because completion
  // order can carry real side-effect semantics (write-then-read races).
  const reordered = new Set<number>(); // baseline indices
  const anyParallel = pairs.some(([ai, bi]) =>
    a.events[ai]!.parallelGroupId !== undefined || b.events[bi]!.parallelGroupId !== undefined);
  if (!anyParallel) {
    // A pair is reordered iff some earlier pair has a larger bIndex or
    // some later pair has a smaller one: prefix-max / suffix-min, O(n).
    const prefixMax: number[] = [];
    let run = -Infinity;
    for (const [, bi] of pairs) { prefixMax.push(run); run = Math.max(run, bi); }
    run = Infinity;
    const suffixMin: number[] = new Array(pairs.length);
    for (let i = pairs.length - 1; i >= 0; i--) { suffixMin[i] = run; run = Math.min(run, pairs[i]![1]); }
    pairs.forEach(([ai, bi], i) => {
      if (prefixMax[i]! > bi || suffixMin[i]! < bi) reordered.add(ai);
    });
  } else {
    for (let p = 0; p < pairs.length; p++) {
      for (let q = p + 1; q < pairs.length; q++) {
        const [ai, bi] = pairs[p]!, [aj, bj] = pairs[q]!;
        if (bi < bj) continue;
        const ea1 = a.events[ai]!, ea2 = a.events[aj]!;
        const eb1 = b.events[bi]!, eb2 = b.events[bj]!;
        const exempt =
          ea1.parallelGroupId !== undefined &&
          ea1.parallelGroupId === ea2.parallelGroupId &&
          eb1.parallelGroupId === ea1.parallelGroupId &&
          eb2.parallelGroupId === ea1.parallelGroupId;
        if (!exempt) { reordered.add(ai); reordered.add(aj); }
      }
    }
  }

  const entries: DiffEntry[] = [];
  for (const [x, y] of pairs) {
    const ea = a.events[x]!, eb = b.events[y]!;
    // LLM requests echo the previous response's random call ids
    // (tool_calls[].id / tool_call_id / tool_use_id /
    // previous_response_id); those are linkage, not prompt drift.
    // MCP arguments keep every id — there an id is the call itself.
    const reqA = ea.kind === "mcp" ? ea.request : stripProviderCallIds(ea.request);
    const reqB = eb.kind === "mcp" ? eb.request : stripProviderCallIds(eb.request);
    const reqSame = canonical(reqA) === canonical(reqB);
    // Semantic response compare: stream chunk boundaries/timing/raw bytes
    // and replay headers are transport noise, not trajectory drift.
    // Event status (ok vs aborted vs error) IS drift.
    const [semA, semB] = alignLegacyToolCalls(
      semanticResponse(ea.response, ea.kind), semanticResponse(eb.response, eb.kind));
    const resSame = ea.status === eb.status && canonical(semA) === canonical(semB);
    // A paired step that changed tool/model identity is drift even when
    // args happen to match (read_file -> delete_file with same {path}).
    const labelSame = label(ea) === label(eb);
    const status: DiffStatus = !labelSame || !reqSame ? "arg-drift"
      : !resSame ? "output-drift"
      : reordered.has(x) ? "order-drift" : "same";
    entries.push({
      status,
      severity: status === "same" ? "info" : status === "order-drift" ? "warn" : (isWrite(ea) || isWrite(eb)) ? "fatal" : "warn",
      label: label(ea), aIndex: x, bIndex: y, downstream: false,
      ...(status === "arg-drift" || status === "output-drift"
        ? { differingPaths: !labelSame
            ? ["tool"]
            : ea.status !== eb.status && reqSame
              ? ["status"]
              : differingPaths(reqSame ? semA : reqA, reqSame ? semB : reqB) }
        : {}),
    });
  }
  a.events.forEach((e, i) => {
    if (!pairedA.has(i)) {
      entries.push({ status: "removed", severity: isWrite(e) ? "fatal" : "warn", label: label(e), aIndex: i, downstream: false });
    }
  });
  b.events.forEach((e, j) => {
    if (!pairedB.has(j)) {
      entries.push({ status: "added", severity: isWrite(e) ? "fatal" : "warn", label: label(e), bIndex: j, downstream: false });
    }
  });
  // Baseline order for matched/removed; added steps slot in by candidate
  // position relative to the matched candidate indices around them.
  const sortedB = pairs.map(([, bj]) => bj).sort((x, y) => x - y);
  const sortKey = (e: DiffEntry): number => {
    if (e.aIndex !== undefined) return e.aIndex;
    const target = e.bIndex ?? 0;
    let lo = 0, hi = sortedB.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (sortedB[mid]! < target) lo = mid + 1; else hi = mid; }
    return lo - 0.5 + Math.min(target, 4999) / 10000;
  };
  entries.sort((x, y) => sortKey(x) - sortKey(y));

  const firstFork = entries.findIndex((e) => e.status !== "same");
  entries.forEach((e, i) => { e.downstream = firstFork !== -1 && i > firstFork && e.status !== "same"; });
  const summary: Record<DiffStatus, number> = {
    same: 0, "arg-drift": 0, "output-drift": 0, added: 0, removed: 0, "order-drift": 0,
  };
  for (const e of entries) summary[e.status]++;

  const tokens = (t: Trace) => t.events.reduce((s, e) => s + (e.usage?.inputTokens ?? 0) + (e.usage?.outputTokens ?? 0), 0);
  const ta = tokens(a), tb = tokens(b);
  return {
    entries,
    firstFork: firstFork === -1 ? null : firstFork,
    verdict: entries.some((e) => e.severity === "fatal" && e.status !== "same")
      ? "fatal-drift"
      : firstFork === -1 ? "identical" : "drift",
    summary,
    tokenDeltaPct: ta > 0 ? Math.round(((tb - ta) / ta) * 1000) / 10 : null,
  };
}


export type ForkAttribution =
  | "request-drift"    // LLM request changed (prompt/model/params): input moved first
  | "tool-call-drift"  // same prefix, agent chose a different tool call / arguments
  | "output-drift"     // same request, different response/status
  | "policy-fork"      // an interceptor guard denied one side, not the other
  | "added-step" | "removed-step" | "order-drift";

export interface FirstDivergence {
  /** Index into diff entries (the step number shown in reports). */
  step: number;
  status: DiffStatus;
  severity: Severity;
  label: string;
  attribution: ForkAttribution;
  differingPaths: string[];
  /** Steps before the fork that are identical — the shared prefix. */
  sharedPrefix: number;
  /** Drifted steps after the fork (likely cascade, folded away here). */
  downstreamDrift: number;
  verdict: TraceDiff["verdict"];
  baselineIndex: number | null;
  candidateIndex: number | null;
  /** Redacted, truncated request (or response for output-drift) per side. */
  baseline: string | null;
  candidate: string | null;
}

function snippet(value: unknown, cap = 240): string {
  let text: string;
  try { text = JSON.stringify(redactValue(value)) ?? "null"; }
  catch { text = "(unserializable)"; }
  // Cassette-controlled text must not inject terminal escapes into logs.
  text = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
  return text.length > cap ? `${text.slice(0, cap)}…` : text;
}

/**
 * The first fork as a first-class value: where the trajectory diverged,
 * what kind of change it was (input moved vs the agent changed its mind
 * vs output moved), the shared prefix before it, and how much downstream
 * cascade followed. Null when the trajectories are identical.
 */
export function firstDivergence(diff: TraceDiff, a: Trace, b: Trace): FirstDivergence | null {
  if (diff.firstFork === null) return null;
  const step = diff.firstFork;
  const entry = diff.entries[step]!;
  const ea = entry.aIndex !== undefined ? a.events[entry.aIndex] : undefined;
  const eb = entry.bIndex !== undefined ? b.events[entry.bIndex] : undefined;
  const kind = (eb ?? ea)?.kind;
  const attribution: ForkAttribution =
    // A guard denial on exactly one side is a policy change, not the
    // model changing its mind — naming it output-drift would send the
    // reader hunting through prompts for a fork policy caused.
    (ea?.status === "denied") !== (eb?.status === "denied") ? "policy-fork"
    : entry.status === "added" ? "added-step"
    : entry.status === "removed" ? "removed-step"
    : entry.status === "order-drift" ? "order-drift"
    : entry.status === "output-drift" ? "output-drift"
    : kind === "mcp" ? "tool-call-drift" : "request-drift";
  const pick = (e: TraceEvent | undefined): string | null =>
    e === undefined ? null
    : snippet(entry.status === "output-drift" ? e.response : e.request);
  return {
    step, status: entry.status, severity: entry.severity, label: entry.label,
    attribution, differingPaths: entry.differingPaths ?? [],
    sharedPrefix: diff.entries.slice(0, step).filter((e) => e.status === "same").length,
    downstreamDrift: diff.entries.slice(step + 1).filter((e) => e.status !== "same").length,
    verdict: diff.verdict,
    baselineIndex: entry.aIndex ?? null, candidateIndex: entry.bIndex ?? null,
    baseline: pick(ea), candidate: pick(eb),
  };
}

const ATTRIBUTION_TEXT: Record<ForkAttribution, string> = {
  "request-drift": "the LLM request changed first (prompt / model / params) — input moved",
  "tool-call-drift": "same prefix, same tool returns — the agent changed its mind",
  "output-drift": "same request, different response — output moved",
  "policy-fork": "an interceptor guard denied this call on one side only — policy moved, not the model",
  "added-step": "the candidate took an extra step here",
  "removed-step": "the candidate skipped this step",
  "order-drift": "steps reordered here (order can carry write-then-read semantics)",
};

/** One-screen first-fork report: the `forkpoint fork` / `diff --first-divergence` output. */
export function formatFirstDivergence(
  diff: TraceDiff, a: Trace, b: Trace, aName = "baseline", bName = "candidate",
): string {
  const safe = (x: string) => x.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
  const fork = firstDivergence(diff, a, b);
  if (!fork)
    return `✅ No fork: ${safe(aName)} → ${safe(bName)} are identical (${diff.summary.same} steps).\n`;
  const lines = [
    `🔀 First fork at step ${fork.step}: ${safe(fork.label)} — ${fork.status} [${fork.severity.toUpperCase()}]`,
    `   shared prefix: ${fork.sharedPrefix} identical step(s) before the fork`,
    `   attribution: ${fork.attribution} — ${ATTRIBUTION_TEXT[fork.attribution]}`,
  ];
  if (fork.differingPaths.length)
    lines.push(`   differs at: ${fork.differingPaths.map(safe).join(", ")}`);
  if (fork.baseline !== null) lines.push(`   baseline : ${fork.baseline}`);
  if (fork.candidate !== null) lines.push(`   candidate: ${fork.candidate}`);
  lines.push(
    `   downstream: ${fork.downstreamDrift} drifted step(s) after the fork (likely cascade)`,
    `   verdict: ${fork.verdict} · same ${diff.summary.same} · arg-drift ${diff.summary["arg-drift"]} · ` +
      `output-drift ${diff.summary["output-drift"]} · added ${diff.summary.added} · removed ${diff.summary.removed}` +
      (diff.summary["order-drift"] ? ` · order-drift ${diff.summary["order-drift"]}` : ""),
    `   full diff: forkpoint diff ${safe(aName)} ${safe(bName)} --md`,
  );
  return lines.join("\n") + "\n";
}

/** Neutralize cassette-controlled text for Markdown (PR comments). */
export function mdSafe(s: string): string {
  return s.replace(/[\r\n]+/g, " ").replace(/`/g, "'").replace(/\|/g, "\\|")
    .replace(/\[/g, "\\[").replace(/\]/g, "\\]").slice(0, 300);
}

export function diffMarkdown(diff: TraceDiff, aName = "baseline", bName = "candidate"): string {
  const lines: string[] = [];
  lines.push(`## Trajectory diff: ${mdSafe(aName)} → ${mdSafe(bName)}`);
  lines.push("");
  if (diff.firstFork === null) {
    lines.push(`✅ **Identical trajectory** (${diff.summary.same} steps). No fork point.`);
  } else {
    const fork = diff.entries[diff.firstFork]!;
    lines.push(`🔀 **First fork at step ${diff.firstFork}**: \`${mdSafe(fork.label)}\` — ${fork.status}` +
      (fork.differingPaths?.length ? ` (differs at ${fork.differingPaths.map((p) => `\`${mdSafe(p)}\``).join(", ")})` : "") +
      ` [${fork.severity.toUpperCase()}]`);
    lines.push("");
    lines.push(`Verdict: **${diff.verdict}** · same ${diff.summary.same} · arg-drift ${diff.summary["arg-drift"]} · ` +
      `output-drift ${diff.summary["output-drift"]} · added ${diff.summary.added} · removed ${diff.summary.removed}` +
      (diff.summary["order-drift"] ? ` · order-drift ${diff.summary["order-drift"]}` : "") +
      (diff.tokenDeltaPct !== null ? ` · tokens ${diff.tokenDeltaPct >= 0 ? "+" : ""}${diff.tokenDeltaPct}%` : ""));
    lines.push("");
    lines.push("| # | step | status | severity | note |");
    lines.push("|---|------|--------|----------|------|");
    diff.entries.forEach((e, i) => {
      if (e.status === "same" && i !== diff.firstFork) return;
      lines.push(`| ${i} | \`${mdSafe(e.label)}\` | ${e.status} | ${e.severity} | ${i === diff.firstFork ? "**ROOT FORK**" : e.downstream ? "downstream" : ""} |`);
    });
  }
  return lines.join("\n") + "\n";
}

function esc(s: string): string {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export interface DiffReport {
  verdict: TraceDiff["verdict"];
  firstFork: number | null;
  summary: TraceDiff["summary"];
  tokenDeltaPct: number | null;
  baseline: TraceInspection;
  candidate: TraceInspection;
  entries: DiffEntry[];
}

/**
 * Machine-readable diff report (the JSON behind `forkpoint diff --json`
 * and the HTML header): verdict + per-trace inspection + entries.
 * JSON-serializable as-is; contains no request/response bodies.
 */
export function diffReport(diff: TraceDiff, a: Trace, b: Trace): DiffReport {
  return {
    verdict: diff.verdict, firstFork: diff.firstFork, summary: diff.summary,
    tokenDeltaPct: diff.tokenDeltaPct,
    baseline: inspectTrace(a), candidate: inspectTrace(b),
    entries: diff.entries,
  };
}

export type FailOn = "fatal" | "warn" | "never";

export interface DiffJunitOptions {
  /**
   * Gate threshold, same semantics as the CLI `--fail-on` (default
   * "fatal"): drift at/above it becomes a JUnit `<failure>`, drift
   * below it stays a passing testcase annotated in `<system-out>`.
   * Failures therefore exist exactly when the CLI would exit 1.
   */
  failOn?: FailOn;
  /** Testsuite name. Default "agent-forkpoint trajectory diff". */
  suiteName?: string;
  /** Recorded as testsuite properties (never in testcase identity). */
  baselineLabel?: string;
  candidateLabel?: string;
}

const XML_ATTR_CAP = 512;
const XML_TEXT_CAP = 4096;

/**
 * XML 1.0 Char production: escaping &<>"' is not enough — a single
 * illegal control character (or lone surrogate, or U+FFFE/U+FFFF) in a
 * cassette-controlled tool name makes strict parsers reject the whole
 * report. Illegal code points become U+FFFD (visible, not silent).
 */
function xmlChars(s: string): string {
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    out += cp === 0x9 || cp === 0xa || cp === 0xd ||
      (cp >= 0x20 && cp <= 0xd7ff) || (cp >= 0xe000 && cp <= 0xfffd) || cp >= 0x10000
      ? ch : "�";
  }
  return out;
}

/** Truncate by code points (never split a surrogate pair), before
 * escaping (never cut an entity). The marker keeps truncation visible. */
function truncateCodePoints(s: string, cap: number): string {
  if (s.length <= cap) return s;
  const pts = Array.from(s);
  if (pts.length <= cap) return s;
  return `${pts.slice(0, cap).join("")}… [truncated ${pts.length - cap} chars]`;
}

/** Attribute value: single-line (multi-line context belongs in the
 * failure body), sanitized, capped, escaped. Exported for matrix.ts
 * (internal reuse only — not re-exported from index.ts, so the two
 * JUnit reporters can never drift apart on escaping). */
export function xmlAttr(s: string, cap = XML_ATTR_CAP): string {
  return truncateCodePoints(xmlChars(s).replace(/[\r\n\t]+/g, " "), cap)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** Element text: no CDATA (a literal ]]> in cassette text would break
 * out); plain escaping handles it. CR is a character reference so it
 * survives XML line-ending normalization. Internal reuse: see xmlAttr. */
export function xmlText(s: string, cap = XML_TEXT_CAP): string {
  return truncateCodePoints(xmlChars(s), cap)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/\r/g, "&#13;");
}

/**
 * JUnit XML projection of a {@link DiffReport} — the same frozen shape
 * behind `diff --json`, never a second verdict computation. One diff
 * entry = one testcase whose name/classname are stable across runs
 * (label + kind; no step numbers, timestamps or hashes, so CI history
 * and flaky detection keep working when unrelated steps move — the
 * step number lives in the failure message/body).
 *
 * Gate semantics mirror the CLI exit code exactly: drift at/above
 * `failOn` is a `<failure>`; drift below the gate is a *passing*
 * testcase with the detail in `<system-out>` — not `<skipped>`,
 * because the step was compared, and skipped would claim it never ran
 * (and pollute skipped counts some CI treats as incomplete). So
 * `failures > 0` iff `forkpoint diff --fail-on <same>` exits 1.
 * `errors`/`skipped` are always 0 (a produced report means the diff
 * itself ran); `time` is 0 — cassettes carry no wall-clock diff time
 * and a fabricated duration would be worse than none. No
 * request/response bodies are included (the report has none).
 */
export function diffJunit(report: DiffReport, opts: DiffJunitOptions = {}): string {
  const failOn = opts.failOn ?? "fatal";
  if (failOn !== "fatal" && failOn !== "warn" && failOn !== "never") {
    throw new Error(`diffJunit: failOn must be fatal|warn|never, got "${String(failOn)}"`);
  }
  const gated = (e: DiffEntry): boolean =>
    e.status !== "same" &&
    (failOn === "warn" || (failOn === "fatal" && e.severity === "fatal"));
  const pathsText = (e: DiffEntry): string => {
    const paths = e.differingPaths ?? [];
    const shown = paths.slice(0, 50).map((p) => truncateCodePoints(xmlChars(p), 200));
    return shown.join(", ") + (paths.length > 50 ? `, … and ${paths.length - 50} more` : "");
  };
  const detail = (e: DiffEntry, step: number): string[] => [
    `step ${step}: ${e.label} — ${e.status} [${e.severity}]` +
      (step === report.firstFork ? " (first fork)" : e.downstream ? " (downstream of first fork)" : ""),
    `baseline step: ${e.aIndex ?? "—"} · candidate step: ${e.bIndex ?? "—"}`,
    ...((e.differingPaths?.length ?? 0) > 0 ? [`differs at: ${pathsText(e)}`] : []),
    `verdict: ${report.verdict} · fail-on: ${failOn}`,
    ...(step === report.firstFork
      ? ["Fix the first fork first; downstream drift is likely cascade."]
      : e.downstream ? ["Downstream of the first fork — likely cascade; fix the fork first."] : []),
  ];
  interface JunitCase { name: string; classname: string; failure?: { message: string; type: string; body: string }; systemOut?: string }
  const cases: JunitCase[] = report.entries.map((e, step) => {
    const kind = e.label.split(":", 1)[0]!;
    const base = {
      name: e.label,
      classname: `agent-forkpoint.${kind === "llm" || kind === "mcp" || kind === "http" ? kind : "step"}`,
    };
    if (e.status === "same") return base;
    if (gated(e)) {
      return { ...base, failure: {
        message: `step ${step}: ${e.label} ${e.status} [${e.severity}]` +
          (step === report.firstFork ? " (first fork)" : "") +
          ((e.differingPaths?.length ?? 0) > 0 ? ` differs at ${pathsText(e)}` : ""),
        type: e.status,
        body: detail(e, step).join("\n"),
      } };
    }
    return { ...base, systemOut:
      `Drift below the fail-on gate (fail-on=${failOn}): reported, not failing.\n` +
      detail(e, step).join("\n") };
  });
  if (cases.length === 0) {
    // Both trajectories empty: one passing testcase, so CI test
    // reporters never see a zero-test suite for a green gate.
    cases.push({ name: "trajectory (no steps)", classname: "agent-forkpoint.trajectory",
      systemOut: "Both trajectories are empty; nothing to compare." });
  }
  // Counts are derived from the final testcase nodes, never tallied
  // separately where they could drift from the emitted XML.
  const failures = cases.filter((c) => c.failure !== undefined).length;
  const counts = `tests="${cases.length}" failures="${failures}" errors="0" skipped="0" time="0"`;
  const properties: Array<[string, string]> = [
    ["verdict", report.verdict],
    ["fail-on", failOn],
    ["first-fork", report.firstFork === null ? "none" : String(report.firstFork)],
    ...(opts.baselineLabel !== undefined ? [["baseline", opts.baselineLabel] as [string, string]] : []),
    ...(opts.candidateLabel !== undefined ? [["candidate", opts.candidateLabel] as [string, string]] : []),
    ...(report.tokenDeltaPct !== null ? [["token-delta-pct", String(report.tokenDeltaPct)] as [string, string]] : []),
  ];
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuites ${counts}>`,
    `  <testsuite name="${xmlAttr(opts.suiteName ?? "agent-forkpoint trajectory diff")}" ${counts}>`,
    `    <properties>`,
    ...properties.map(([k, v]) => `      <property name="${xmlAttr(k)}" value="${xmlAttr(v)}"/>`),
    `    </properties>`,
  ];
  for (const c of cases) {
    const open = `    <testcase name="${xmlAttr(c.name)}" classname="${xmlAttr(c.classname)}" time="0"`;
    if (c.failure) {
      lines.push(`${open}>`,
        `      <failure message="${xmlAttr(c.failure.message)}" type="${xmlAttr(c.failure.type)}">${xmlText(c.failure.body)}</failure>`,
        `    </testcase>`);
    } else if (c.systemOut !== undefined) {
      lines.push(`${open}>`,
        `      <system-out>${xmlText(c.systemOut)}</system-out>`,
        `    </testcase>`);
    } else {
      lines.push(`${open}/>`);
    }
  }
  lines.push(`  </testsuite>`, `</testsuites>`);
  return lines.join("\n") + "\n";
}

export interface DiffHtmlOptions {
  title?: string;
  baselineLabel?: string;
  candidateLabel?: string;
  /** Cap rendered rows (first-fork row always kept). Default 2000. */
  maxRows?: number;
  /** Default "auto" (prefers-color-scheme, toggleable in-page). */
  theme?: "auto" | "light" | "dark";
  /** Extra write-tool names for the write-operation filter/badge,
   * beyond the built-in name hints (same names as diffTraces). */
  writeTools?: string[];
}

function prettyTruncated(value: unknown, cap = 2000): string {
  let text: string;
  try { text = JSON.stringify(redactValue(value), null, 2) ?? "null"; }
  catch { text = "(unserializable)"; }
  return text.length > cap ? `${text.slice(0, cap)}\n… [truncated ${text.length - cap} chars]` : text;
}

/**
 * Single self-contained HTML report — no server, no external assets,
 * no CDN. Interactive (text search over tool names + differing paths /
 * status, severity, write-operation and fork-state filters / hide-same /
 * collapse-downstream-cascade / jump-to-first-fork / theme toggle /
 * j-k keyboard row navigation; fully readable with JS disabled — the
 * filters are progressive enhancement over the static table) with a
 * static inline script: every cassette-controlled
 * string is HTML-escaped before interpolation, request/response
 * details are re-redacted before display, and a CSP meta forbids
 * loading anything external. Works from file:// and as a CI artifact.
 */
export function diffHtml(diff: TraceDiff, a: Trace, b: Trace, opts: DiffHtmlOptions = {}): string {
  const maxRows = opts.maxRows ?? 2000;
  const title = opts.title ?? "Trajectory diff";
  const aLabel = opts.baselineLabel ?? a.header.traceId;
  const bLabel = opts.candidateLabel ?? b.header.traceId;
  const shown = diff.entries.map((e, i) => [e, i] as const).filter(([, i]) => i < maxRows || i === diff.firstFork);
  const hiddenCount = diff.entries.length - shown.length;
  const downstreamCount = diff.entries.filter((e) => e.downstream).length;
  const report = diffReport(diff, a, b);
  // The frozen diffReport shape, embedded for copy/paste into issues and
  // dashboards. Capped: a huge trace's full JSON belongs in --json, not
  // inlined into an HTML artifact someone attaches to a PR.
  const reportJson = JSON.stringify(report, null, 2);
  const embedJson = reportJson.length <= 65536;
  const stat = (k: string, v: string | number) =>
    `<div class="stat"><span class="stat-v">${esc(String(v))}</span><span class="stat-k">${esc(k)}</span></div>`;
  const writeSet = new Set(opts.writeTools ?? []);
  const isWriteEvent = (ev: TraceEvent | undefined): boolean =>
    ev !== undefined && ev.kind === "mcp" && ev.tool !== undefined &&
    (writeSet.has(ev.tool) || WRITE_HINT.test(ev.tool));
  const rows = shown.map(([e, i]) => {
    const isFork = i === diff.firstFork;
    const ea = e.aIndex !== undefined ? a.events[e.aIndex] : undefined;
    const eb = e.bIndex !== undefined ? b.events[e.bIndex] : undefined;
    // Either side counts: a read_file -> delete_file fork is a write
    // step even though the (baseline) label says read_file.
    const isWrite = isWriteEvent(ea) || isWriteEvent(eb);
    const forkState = isFork ? "first-fork" : e.downstream ? "downstream" : e.status === "same" ? "same" : "drift";
    const detail = e.status === "same" ? "" :
      `<details><summary>request / response (redacted)</summary><div class="cols">` +
      `<div><h4>baseline</h4><pre>${esc(prettyTruncated(ea ? { request: ea.request, response: ea.response, status: ea.status } : null))}</pre></div>` +
      `<div><h4>candidate</h4><pre>${esc(prettyTruncated(eb ? { request: eb.request, response: eb.response, status: eb.status } : null))}</pre></div>` +
      `</div></details>`;
    const search = `${e.label} ${e.status} ${e.severity} ${forkState}${isWrite ? " write" : ""} ${(e.differingPaths ?? []).join(" ")}`.toLowerCase();
    return `<tr tabindex="0" id="row-${i}" class="${e.status === "same" ? "same" : e.severity}${isFork ? " fork" : ""}${e.downstream ? " downstream" : ""}"` +
      ` data-status="${esc(e.status)}" data-severity="${esc(e.severity)}" data-write="${isWrite}" data-fork-state="${forkState}" data-search="${esc(search)}">` +
      `<td>${i}</td><td><code>${esc(e.label)}</code>${isFork ? ' <span class="badge fork-badge">⬅ FIRST FORK</span>' : ""}` +
      `${isWrite ? ' <span class="badge write-badge">write</span>' : ""}` +
      `${e.downstream ? ' <span class="badge">downstream</span>' : ""}${detail}</td>` +
      `<td>${esc(e.status)}</td><td><span class="sev sev-${esc(e.severity)}">${esc(e.severity)}</span></td>` +
      `<td>${esc((e.differingPaths ?? []).join(", "))}</td></tr>`;
  }).join("\n");
  const forkEntry = diff.firstFork !== null ? diff.entries[diff.firstFork]! : null;
  return `<!doctype html>
<html lang="en"${opts.theme && opts.theme !== "auto" ? ` data-theme="${opts.theme}"` : ""}><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<title>${esc(title)} — ${esc(diff.verdict)}</title>
<style>
:root{--bg:#fff;--fg:#1a1d21;--muted:#5b6470;--card:#f4f6f8;--border:#d6dce2;--code:#0b5cad;--fatal-bg:#fdecec;--warn-bg:#fff4d6;--fork:#b3261e;--focus:#0b5cad}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#0d1117;--fg:#e6edf3;--muted:#9aa7b4;--card:#161b22;--border:#30363d;--code:#79c0ff;--fatal-bg:#3d1418;--warn-bg:#33270a;--fork:#ff7b72;--focus:#79c0ff}}
:root[data-theme="dark"]{--bg:#0d1117;--fg:#e6edf3;--muted:#9aa7b4;--card:#161b22;--border:#30363d;--code:#79c0ff;--fatal-bg:#3d1418;--warn-bg:#33270a;--fork:#ff7b72;--focus:#79c0ff}
*{box-sizing:border-box}body{font-family:system-ui,-apple-system,sans-serif;margin:0 auto;max-width:1100px;padding:1.5rem 1rem 3rem;background:var(--bg);color:var(--fg);line-height:1.45}
h1{font-size:1.4rem;margin:.2rem 0}.sub{color:var(--muted)}code{color:var(--code);word-break:break-all}
.banner{border:1px solid var(--border);border-left:6px solid var(--muted);background:var(--card);border-radius:8px;padding:.8rem 1rem;margin:1rem 0}
.banner.fatal-drift{border-left-color:var(--fork)}.banner.identical{border-left-color:#2da44e}.banner.drift{border-left-color:#d29922}
.stats{display:flex;flex-wrap:wrap;gap:.6rem;margin:1rem 0}.stat{background:var(--card);border:1px solid var(--border);border-radius:8px;padding:.5rem .8rem;display:flex;flex-direction:column;min-width:6.5rem}
.stat-v{font-size:1.15rem;font-weight:650}.stat-k{color:var(--muted);font-size:.78rem;text-transform:uppercase;letter-spacing:.04em}
.controls{display:flex;flex-wrap:wrap;gap:.6rem;align-items:center;margin:1rem 0;position:sticky;top:0;background:var(--bg);padding:.5rem 0;z-index:2}
.controls input[type=search]{flex:1 1 12rem;padding:.45rem .6rem;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg)}
.controls select,.controls button,.controls a.jump{padding:.45rem .6rem;border:1px solid var(--border);border-radius:6px;background:var(--card);color:var(--fg);cursor:pointer}
.controls a.jump{text-decoration:none;font-weight:600;color:var(--fork);border-color:var(--fork)}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
table{border-collapse:collapse;width:100%}td,th{border:1px solid var(--border);padding:.45rem .6rem;text-align:left;vertical-align:top}
tr.fatal{background:var(--fatal-bg)}tr.warn{background:var(--warn-bg)}tr.same{opacity:.55}
tr.fork{box-shadow:inset 4px 0 0 var(--fork);font-weight:600}
.badge{font-size:.72rem;border:1px solid var(--border);border-radius:999px;padding:.05rem .45rem;color:var(--muted);white-space:nowrap}
.fork-badge{color:var(--fork);border-color:var(--fork);font-weight:700}
.write-badge{color:var(--fork);border-color:var(--fork)}
.sev-fatal{color:var(--fork);font-weight:700}.sev-warn{color:#b07d10;font-weight:600}
details{margin-top:.4rem}summary{cursor:pointer;color:var(--muted);font-size:.85rem}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:.8rem}.cols h4{margin:.4rem 0 .2rem;font-size:.8rem;color:var(--muted)}
pre{background:var(--card);border:1px solid var(--border);border-radius:6px;padding:.6rem;overflow:auto;font-size:.78rem;max-height:22rem;white-space:pre-wrap;word-break:break-word}
[hidden]{display:none!important}.kbd{border:1px solid var(--border);border-bottom-width:2px;border-radius:4px;padding:0 .3rem;font-size:.8em}
@media (max-width:640px){.cols{grid-template-columns:1fr}td,th{padding:.35rem .4rem;font-size:.9rem}.stat{min-width:5.2rem}}
@media print{.controls{display:none}body{max-width:none}tr.same{opacity:1}}
</style></head>
<body>
<h1>${esc(title)}</h1>
<p class="sub">Baseline <code>${esc(aLabel)}</code> (${a.events.length} steps) → candidate <code>${esc(bLabel)}</code> (${b.events.length} steps) · generated by agent-forkpoint · self-contained, no external assets</p>
<div class="banner ${esc(diff.verdict)}" role="status"><strong>Verdict: ${esc(diff.verdict)}</strong>${
  forkEntry && diff.firstFork !== null
    ? ` — first fork at step <a href="#row-${diff.firstFork}">${diff.firstFork}</a>: <code>${esc(forkEntry.label)}</code> ${esc(forkEntry.status)} [${esc(forkEntry.severity.toUpperCase())}]` +
      (forkEntry.differingPaths?.length ? `, differs at ${esc(forkEntry.differingPaths.join(", "))}` : "") +
      (downstreamCount ? `. ${downstreamCount} downstream step(s) after the fork are likely cascade — fix the fork first.` : "")
    : " — trajectories are identical. No fork point."}</div>
<div class="stats">
${stat("steps", diff.entries.length)}${stat("same", diff.summary.same)}${stat("arg-drift", diff.summary["arg-drift"])}${stat("output-drift", diff.summary["output-drift"])}${stat("added", diff.summary.added)}${stat("removed", diff.summary.removed)}${stat("order-drift", diff.summary["order-drift"])}${stat("tokens Δ", diff.tokenDeltaPct === null ? "—" : `${diff.tokenDeltaPct >= 0 ? "+" : ""}${diff.tokenDeltaPct}%`)}${stat("candidate tokens", report.candidate.tokens.total)}${stat("candidate errors", report.candidate.byStatus.error + report.candidate.byStatus.aborted)}${report.candidate.byStatus.denied ? stat("candidate denied", report.candidate.byStatus.denied) : ""}
</div>
<noscript><p class="sub">Filters and search need JavaScript; the full report below is readable without it.</p></noscript>
<div class="controls" role="search">
<input type="search" id="q" placeholder="Search tool name / differing path…  ( / to focus )" aria-label="Search steps by tool name or differing path">
<select id="f-status" aria-label="Filter by status"><option value="">all statuses</option>${(["same","arg-drift","output-drift","added","removed","order-drift"] as const).map((s) => `<option value="${s}">${s}</option>`).join("")}</select>
<select id="f-sev" aria-label="Filter by severity"><option value="">all severities</option><option value="fatal">fatal</option><option value="warn">warn</option><option value="info">info</option></select>
<select id="f-write" aria-label="Filter by write operation"><option value="">write + non-write</option><option value="true">write operations only</option><option value="false">non-write only</option></select>
<select id="f-fork" aria-label="Filter by fork state"><option value="">all fork states</option><option value="first-fork">first fork only</option><option value="downstream">downstream cascade</option><option value="drift">all drift (fork + downstream)</option><option value="same">same only</option></select>
${diff.firstFork !== null ? `<a class="jump" id="jump-fork" href="#row-${diff.firstFork}">⬅ jump to first fork (step ${diff.firstFork})</a>` : ""}
<label><input type="checkbox" id="hide-same"> hide same</label>
${downstreamCount ? `<button type="button" id="toggle-cascade" aria-expanded="true">Collapse downstream cascade (${downstreamCount})</button>` : ""}
<button type="button" id="expand-all">Expand all details</button>
<button type="button" id="collapse-all">Collapse details</button>
<button type="button" id="theme" aria-label="Toggle color theme">◐ theme</button>
<span class="sub" id="count" aria-live="polite"></span>
</div>
<p class="sub">Keyboard: <span class="kbd">/</span> search · <span class="kbd">j</span>/<span class="kbd">k</span> move between rows · <span class="kbd">Enter</span> expand row details${diff.firstFork !== null ? ` · <span class="kbd">f</span> jump to first fork` : ""}</p>
<table><thead><tr><th>#</th><th>step</th><th>status</th><th>severity</th><th>differing paths</th></tr></thead>
<tbody>
${rows}
</tbody></table>
<p class="sub" id="no-rows" hidden>No rows match the current filters.</p>
${hiddenCount > 0 ? `<p class="sub">… ${hiddenCount} more row(s) not rendered (maxRows=${maxRows}); use --json / diffReport for the full entry list.</p>` : ""}
${embedJson
    ? `<details id="json-report"><summary>JSON report (diffReport — same shape as <code>forkpoint diff --json</code>)</summary>` +
      `<p><button type="button" id="copy-json">Copy JSON</button> <span class="sub" id="copy-status" aria-live="polite"></span></p>` +
      `<pre id="json-report-body">${esc(reportJson)}</pre></details>`
    : `<p class="sub">JSON report omitted from this page (${reportJson.length} chars); use <code>forkpoint diff --json</code>.</p>`}
<script>
(function(){
"use strict";
var rows=[].slice.call(document.querySelectorAll("tbody tr"));
var q=document.getElementById("q"),fs=document.getElementById("f-status"),fv=document.getElementById("f-sev"),
fw=document.getElementById("f-write"),ff=document.getElementById("f-fork"),
hs=document.getElementById("hide-same"),count=document.getElementById("count"),
noRows=document.getElementById("no-rows"),cascade=true;
function forkMatch(state,want){if(!want)return true;
if(want==="drift")return state!=="same";return state===want;}
function apply(){var needle=q.value.trim().toLowerCase(),n=0;
rows.forEach(function(r){var show=(!needle||r.dataset.search.indexOf(needle)>=0)
&&(!fs.value||r.dataset.status===fs.value)&&(!fv.value||r.dataset.severity===fv.value)
&&(!fw.value||r.dataset.write===fw.value)&&forkMatch(r.dataset.forkState,ff.value)
&&!(hs.checked&&r.dataset.status==="same")
&&!(!cascade&&r.classList.contains("downstream"));
r.hidden=!show;if(show)n++;});
count.textContent=n+" / "+rows.length+" rows";noRows.hidden=n!==0;}
[q,fs,fv,fw,ff,hs].forEach(function(el){el.addEventListener("input",apply);el.addEventListener("change",apply);});
var jump=document.getElementById("jump-fork");
function goFork(){if(!jump)return;
var row=document.querySelector(jump.getAttribute("href"));
if(!row)return;
// A filtered-out fork row cannot be jumped to: clear filters first.
q.value="";fs.value="";fv.value="";fw.value="";ff.value="";hs.checked=false;cascade=true;
var tc2=document.getElementById("toggle-cascade");
if(tc2){tc2.setAttribute("aria-expanded","true");tc2.textContent=tc2.textContent.replace(/^Expand/,"Collapse");}
apply();row.scrollIntoView({block:"center"});row.focus({preventScroll:true});}
if(jump)jump.addEventListener("click",function(ev){ev.preventDefault();goFork();});
var tc=document.getElementById("toggle-cascade");
if(tc)tc.addEventListener("click",function(){cascade=!cascade;tc.setAttribute("aria-expanded",String(cascade));
tc.textContent=(cascade?"Collapse":"Expand")+" downstream cascade";apply();});
document.getElementById("expand-all").addEventListener("click",function(){
document.querySelectorAll("details").forEach(function(d){d.open=true;});});
document.getElementById("collapse-all").addEventListener("click",function(){
document.querySelectorAll("details").forEach(function(d){d.open=false;});});
var copyBtn=document.getElementById("copy-json");
if(copyBtn)copyBtn.addEventListener("click",function(){
var text=document.getElementById("json-report-body").textContent;
var status=document.getElementById("copy-status");
function done(ok){status.textContent=ok?"copied":"copy failed — select the text manually";}
if(navigator.clipboard&&navigator.clipboard.writeText){
navigator.clipboard.writeText(text).then(function(){done(true);},function(){done(false);});
}else done(false);});
document.getElementById("theme").addEventListener("click",function(){
var cur=document.documentElement.getAttribute("data-theme");
var dark=cur?cur==="dark":window.matchMedia("(prefers-color-scheme: dark)").matches;
document.documentElement.setAttribute("data-theme",dark?"light":"dark");});
document.addEventListener("keydown",function(ev){
if(ev.key==="/"&&document.activeElement!==q){ev.preventDefault();q.focus();return;}
if(ev.target===q||ev.target.tagName==="SELECT")return;
if(ev.key==="f"){ev.preventDefault();goFork();return;}
var visible=rows.filter(function(r){return !r.hidden;});
var idx=visible.indexOf(document.activeElement);
if(ev.key==="j"||ev.key==="k"){ev.preventDefault();
var next=visible[Math.max(0,Math.min(visible.length-1,idx+(ev.key==="j"?1:-1)))];
if(next)next.focus();}
if(ev.key==="Enter"&&idx>=0){var d=document.activeElement.querySelector("details");
if(d){ev.preventDefault();d.open=!d.open;}}});
apply();
})();
</script>
</body></html>\n`;
}
