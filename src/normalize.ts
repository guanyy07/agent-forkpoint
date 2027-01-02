import { createHash } from "node:crypto";

/** Max nesting accepted by canonical/redact/stripNoise (cassette-as-attack-surface). */
export const MAX_DEPTH = 256;

function guardDepth(depth: number): void {
  if (depth > MAX_DEPTH) throw new Error(`value nested deeper than ${MAX_DEPTH} levels (refusing to process)`);
}

/** Deterministic JSON: sorted keys, undefined dropped. Cycle/depth safe. */
export function canonical(value: unknown): string {
  return canonicalInner(value, 0, new Set());
}
function canonicalInner(value: unknown, depth: number, seen: Set<object>): string {
  // Non-JSON numbers must not collide with null/0 in fingerprints or
  // diffs: JSON.stringify maps NaN/Infinity to "null" and -0 to "0",
  // which would make {x:NaN} and {x:null} the same recorded call.
  if (typeof value === "number") {
    if (Number.isNaN(value)) return '"#NaN"';
    if (value === Infinity) return '"#Infinity"';
    if (value === -Infinity) return '"#-Infinity"';
    if (Object.is(value, -0)) return '"#-0"';
    return JSON.stringify(value);
  }
  if (typeof value === "bigint") return `"#bigint:${value.toString()}"`;
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  guardDepth(depth);
  if (value instanceof Date) return JSON.stringify(`#date:${value.toISOString()}`);
  // Map/Set/class instances have no enumerable own keys to speak of and
  // would canonicalize to "{}" — colliding with a real empty object and
  // silently matching the wrong cassette entry. Fail loudly instead;
  // callers should pass JSON-shaped data (what cassettes can store).
  const proto = Object.getPrototypeOf(value) as unknown;
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) {
    throw new Error(
      `canonical: ${(value as object).constructor?.name ?? "non-plain object"} is not JSON-shaped; ` +
      "convert it to plain data before recording");
  }
  if (seen.has(value)) throw new Error("circular structure cannot be canonicalized");
  seen.add(value);
  try {
    if (Array.isArray(value)) return `[${value.map((v) => canonicalInner(v, depth + 1, seen)).join(",")}]`;
    const obj = value as Record<string, unknown>;
    let keys = Object.keys(obj);
    // Fast path: keys already sorted and none undefined (the common case
    // for cassette round-trips) skips filter+sort allocation.
    let sorted = true;
    for (let i = 0; i < keys.length; i++) {
      if (obj[keys[i]!] === undefined || (i > 0 && keys[i - 1]! > keys[i]!)) { sorted = false; break; }
    }
    if (!sorted) keys = keys.filter((k) => obj[k] !== undefined).sort();
    let out = "{";
    for (let i = 0; i < keys.length; i++) {
      if (i > 0) out += ",";
      out += `${JSON.stringify(keys[i])}:${canonicalInner(obj[keys[i]!], depth + 1, seen)}`;
    }
    return out + "}";
  } finally { seen.delete(value); }
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const SECRET_KEY = /^(authorization|proxy-authorization|api[-_]?key|apikey|x-api-key|x-goog-api-key|ocp-apim-subscription-key|subscription[-_]?key|x-auth-token|token|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|password|passwd|secret|client[-_]?secret|aws[-_]?secret[-_]?access[-_]?key|private[-_]?key|cookie|set-cookie|session|session[-_]?id|credential|credentials|auth)$/i;
/** Vendor-prefixed variants (openai-api-key, x-custom-auth-token, …). */
const SECRET_KEY_SUFFIX = /(^|[-_])(api[-_]?key|auth[-_]?token|access[-_]?token|refresh[-_]?token)$/i;
function isSecretKey(k: string): boolean {
  return SECRET_KEY.test(k) || SECRET_KEY_SUFFIX.test(k);
}
// Value patterns shared by redaction (aggressive, >=8) and scanning.
// Covers: Bearer/Basic, OpenAI-style sk-, GitHub (classic + fine-grained),
// AWS access keys, Google API keys, Slack, GitLab, npm, PyPI, JWTs,
// PEM private-key blocks, and URL userinfo passwords.
const SECRET_VALUE = new RegExp([
  String.raw`([Bb][Ee][Aa][Rr][Ee][Rr]\s+|[Bb][Aa][Ss][Ii][Cc]\s+)[A-Za-z0-9._\-+/=]{8,}`,
  String.raw`sk-[A-Za-z0-9_\-]{8,}`,
  String.raw`gh[pousr]_[A-Za-z0-9]{8,}`,
  String.raw`github_pat_[A-Za-z0-9_]{8,}`,
  String.raw`glpat-[A-Za-z0-9_\-]{8,}`,
  String.raw`AKIA[0-9A-Z]{12,}`,
  String.raw`AIza[A-Za-z0-9_\-]{10,}`,
  String.raw`xox[baprs]-[A-Za-z0-9\-]{8,}`,
  String.raw`npm_[A-Za-z0-9]{8,}`,
  String.raw`pypi-[A-Za-z0-9_\-]{8,}`,
  String.raw`(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}`,
  String.raw`whsec_[A-Za-z0-9]{8,}`,
  String.raw`ya29\.[A-Za-z0-9_\-]{8,}`,
  String.raw`eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}`,
  String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----`,
  String.raw`([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+@`,
].join("|"), "g");

function placeholder(secret: string): string {
  return `[REDACTED:${sha256(secret).slice(0, 8)}]`;
}

/** Assign without prototype pollution: "__proto__" stays an own data key. */
function setOwn(out: Record<string, unknown>, k: string, v: unknown): void {
  if (k === "__proto__" || k === "constructor" || k === "prototype") {
    Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  } else out[k] = v;
}

/**
 * Redact secrets with a stable, distinguishing placeholder:
 * `[REDACTED:<sha256(value)[:8]>]` — two different secrets stay
 * distinguishable in diffs/match keys, the value itself never lands on disk.
 * A secret-named key redacts its whole subtree (objects included).
 */
export function redactValue(value: unknown): unknown {
  return redactInner(value, 0, new Set());
}
function redactInner(value: unknown, depth: number, seen: Set<object>): unknown {
  if (typeof value === "string") {
    return value.replace(SECRET_VALUE, (m, authPrefix: string | undefined, urlPrefix: string | undefined) =>
      authPrefix
        ? `${authPrefix}${placeholder(m)}`
        : urlPrefix
          ? `${urlPrefix}${placeholder(m.slice(urlPrefix.length, -1))}@`
          : placeholder(m));
  }
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return value;
  guardDepth(depth);
  if (seen.has(value)) throw new Error("circular structure cannot be redacted");
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((v) => redactInner(v, depth + 1, seen));
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>);
    // Header-style {name:"Authorization", value:"..."}: the value is secret
    // because of its sibling, not its own key name.
    const nameVal = entries.find(([k]) => k === "name" || k === "key")?.[1];
    const siblingSecret = typeof nameVal === "string" && isSecretKey(nameVal.trim());
    for (const [k, v] of entries) {
      const secret = (isSecretKey(k) || (siblingSecret && k === "value")) && v !== null && v !== undefined;
      setOwn(out, k, secret
        ? placeholder(typeof v === "string" ? v : canonical(v))
        : redactInner(v, depth + 1, seen));
    }
    return out;
  } finally { seen.delete(value); }
}

const NOISE_KEY = /^(request[-_]?id|x-request-id|trace[-_]?id|span[-_]?id|timestamp|created[-_]?at|id)$/i;

/**
 * Strip volatile noise (ids, timestamps) that would make fingerprints drift.
 * The top-level noise keys and `__`-prefixed keys are LLM-envelope noise
 * (provider request ids, internal markers like `__live`). With
 * `semantic: true` the value is user semantics instead — MCP tool
 * arguments/results, tool schemas — where a top-level `id` or `timestamp`
 * is the call itself (`get_user({id: 2})` must not fingerprint as
 * `get_user({})` and replay user 1's recorded result), so only the
 * caller's explicit `ignorePaths` are stripped.
 */
export function stripNoise(
  value: unknown, ignorePaths: string[] = [], path = "",
  opts: { semantic?: boolean } = {},
): unknown {
  return stripInner(value, new Set(ignorePaths), path, 0, new Set(), opts.semantic === true);
}
function stripInner(
  value: unknown, ignore: Set<string>, path: string, depth: number,
  seen: Set<object>, semantic: boolean,
): unknown {
  if (value === null || typeof value !== "object" || value instanceof Date) return value;
  guardDepth(depth);
  if (seen.has(value)) throw new Error("circular structure cannot be stripped");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((v, i) => stripInner(v, ignore, `${path}.${i}`, depth + 1, seen, semantic));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const p = path ? `${path}.${k}` : k;
      if (!semantic && k.startsWith("__")) continue;
      if (!semantic && NOISE_KEY.test(k) && path === "") continue;
      if (ignore.has(p) || ignore.has(k)) continue;
      setOwn(out, k, stripInner(v, ignore, p, depth + 1, seen, semantic));
    }
    return out;
  } finally { seen.delete(value); }
}

/** Prepare a request for storage + fingerprinting. Redaction happens first. */
export function prepare(
  value: unknown,
  opts: { redact?: boolean; ignorePaths?: string[]; semantic?: boolean } = {},
): unknown {
  const redacted = opts.redact === false ? value : redactValue(value);
  return stripNoise(redacted, opts.ignorePaths ?? [], "",
    opts.semantic === undefined ? {} : { semantic: opts.semantic });
}

export function fingerprint(prepared: unknown): string {
  return sha256(canonical(prepared));
}

/** Shallow field-level diff paths between two prepared requests (for miss reports). */
export function differingPaths(a: unknown, b: unknown, path = "", depth = 0): string[] {
  if (a === b) return [];
  if (depth > 3 || a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return canonical(a) === canonical(b) ? [] : [path || "(root)"];
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(ao), ...Object.keys(bo)]);
  const out: string[] = [];
  for (const k of keys) {
    out.push(...differingPaths(ao[k], bo[k], path ? `${path}.${k}` : k, depth + 1));
    if (out.length >= 12) break;
  }
  return out.slice(0, 12);
}

export interface SseToolCall {
  name?: string;
  /** Concatenated argument fragments (JSON text, possibly incomplete on abort). */
  arguments: string;
}

export interface SseAggregate {
  content: string;
  chunks: number;
  /** Anthropic input_json_delta fragments, kept out of `content`. */
  toolInputJson?: string;
  /**
   * Streamed tool calls in first-appearance order: OpenAI Chat
   * `delta.tool_calls` (grouped by `index`, argument fragments
   * concatenated), OpenAI Responses `function_call` /
   * `custom_tool_call` output items (grouped by `output_index`),
   * Anthropic `tool_use` blocks (`content_block_start` name +
   * `input_json_delta` fragments) and Gemini `functionCall` parts
   * (complete per part; `args` object serialized as JSON text).
   * Provider call ids are deliberately dropped — they are random per
   * run and would turn every diff into false-positive drift; name +
   * arguments are the semantics.
   */
  toolCalls?: SseToolCall[];
  finishReason?: string;
  usage?: Record<string, number>;
  /** Inline SSE error event (HTTP 200, then `event: error`). */
  error?: string;
}

/**
 * Aggregate an SSE stream into its semantic parts. Shapes covered:
 * OpenAI Chat Completions, OpenAI Responses, Anthropic Messages and
 * Gemini `streamGenerateContent` — the endpoint families `wrapFetch`
 * records. Every recorded family must aggregate, or diff compares two
 * empty aggregates and a changed text/tool call reads as "identical"
 * (the recorded raw chunks are transport, deliberately not diffed).
 * Reasoning/thinking deltas are excluded throughout: they are not the
 * trajectory the agent acts on and would false-flag diffs. Refusal
 * text counts as content — a refusal replacing an answer is drift.
 */
export function aggregateSSE(text: string): SseAggregate {
  let content = "";
  let toolInputJson = "";
  let chunks = 0;
  let finishReason: string | undefined;
  let usage: Record<string, number> | undefined;
  // Gemini usageMetadata components, last-seen per field: a later chunk
  // that omits a field does not reset it to zero (fields are cumulative
  // totals, absent ≠ 0), so output/input are sums of last-seen values.
  let geminiPrompt: number | undefined;
  let geminiCandidates: number | undefined;
  let geminiThoughts: number | undefined;
  let geminiToolUsePrompt: number | undefined;
  let error: string | undefined;
  const toolCalls: SseToolCall[] = [];
  const byIndex = new Map<string, SseToolCall>();
  const toolSlot = (key: string): SseToolCall => {
    let slot = byIndex.get(key);
    if (!slot) { slot = { arguments: "" }; byIndex.set(key, slot); toolCalls.push(slot); }
    return slot;
  };
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    chunks++;
    try {
      const j = JSON.parse(data) as Record<string, unknown>;
      const choices = j["choices"] as Array<Record<string, unknown>> | undefined;
      const delta = choices?.[0]?.["delta"] as Record<string, unknown> | undefined;
      if (typeof delta?.["content"] === "string") content += delta["content"];
      if (typeof delta?.["refusal"] === "string") content += delta["refusal"];
      const fr = choices?.[0]?.["finish_reason"];
      if (typeof fr === "string") finishReason = fr;
      // OpenAI streamed tool calls: fragments arrive per `index`, often
      // interleaved across parallel calls; name may arrive after args.
      const deltaTools = delta?.["tool_calls"] as Array<Record<string, unknown>> | undefined;
      if (Array.isArray(deltaTools)) {
        for (const tc of deltaTools) {
          if (tc === null || typeof tc !== "object") continue;
          const slot = toolSlot(`oai:${typeof tc["index"] === "number" ? tc["index"] : toolCalls.length}`);
          const fn = tc["function"] as Record<string, unknown> | undefined;
          if (typeof fn?.["name"] === "string" && fn["name"]) slot.name = fn["name"];
          if (typeof fn?.["arguments"] === "string") slot.arguments += fn["arguments"];
        }
      }
      // Legacy OpenAI function_call delta (pre-tool_calls shape).
      const legacyFn = delta?.["function_call"] as Record<string, unknown> | undefined;
      if (legacyFn && typeof legacyFn === "object") {
        const slot = toolSlot("oai:legacy");
        if (typeof legacyFn["name"] === "string" && legacyFn["name"]) slot.name = legacyFn["name"];
        if (typeof legacyFn["arguments"] === "string") slot.arguments += legacyFn["arguments"];
      }
      // Anthropic: tool_use block start carries the name, input_json_delta
      // fragments (keyed by content-block index) carry the arguments.
      if (j["type"] === "content_block_start") {
        const block = j["content_block"] as Record<string, unknown> | undefined;
        if (block?.["type"] === "tool_use") {
          const slot = toolSlot(`ant:${typeof j["index"] === "number" ? j["index"] : toolCalls.length}`);
          if (typeof block["name"] === "string" && block["name"]) slot.name = block["name"];
        }
      }
      // Gemini streamGenerateContent: candidates[0].content.parts[] —
      // text parts (thought parts are reasoning, excluded) and complete
      // functionCall parts (args is an object, not fragments). A blocked
      // prompt returns HTTP 200 with promptFeedback.blockReason and no
      // candidates; that is an error outcome, not an empty answer.
      const candidates = j["candidates"] as Array<Record<string, unknown>> | undefined;
      const candidate = Array.isArray(candidates) ? candidates[0] : undefined;
      if (candidate && typeof candidate === "object") {
        const parts = (candidate["content"] as Record<string, unknown> | undefined)?.["parts"] as
          Array<Record<string, unknown>> | undefined;
        if (Array.isArray(parts)) {
          for (const part of parts) {
            if (part === null || typeof part !== "object") continue;
            if (typeof part["text"] === "string" && part["thought"] !== true) content += part["text"];
            const fc = part["functionCall"] as Record<string, unknown> | undefined;
            if (fc && typeof fc === "object") {
              const slot = toolSlot(`gem:${toolCalls.length}`);
              if (typeof fc["name"] === "string" && fc["name"]) slot.name = fc["name"];
              slot.arguments = typeof fc["args"] === "string"
                ? fc["args"] : JSON.stringify(fc["args"] ?? {});
            }
          }
        }
        if (typeof candidate["finishReason"] === "string") finishReason = candidate["finishReason"];
      }
      const blockReason = (j["promptFeedback"] as Record<string, unknown> | undefined)?.["blockReason"];
      if (typeof blockReason === "string" && blockReason) error = `prompt blocked: ${blockReason}`;
      const usageMeta = j["usageMetadata"] as Record<string, unknown> | undefined;
      if (usageMeta && typeof usageMeta === "object") {
        // Map to the input_tokens/output_tokens keys usage accounting
        // reads; promptTokenCount alone would silently drop token cost.
        // Per Google's UsageMetadata definition, totalTokenCount =
        // prompt + candidates + toolUsePrompt + thoughts:
        // candidatesTokenCount excludes thinking tokens, so output is
        // candidates + thoughts (as OpenAI/Anthropic output_tokens
        // already include reasoning), and toolUsePromptTokenCount
        // (tool results fed back to the model) is input-side.
        // cachedContentTokenCount is a subset of promptTokenCount and
        // must not be added again. Malformed components (non-integer,
        // negative) are ignored rather than poisoning the sum.
        const count = (v: unknown): number | undefined =>
          typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
        const mapped: Record<string, number> = {};
        geminiPrompt = count(usageMeta["promptTokenCount"]) ?? geminiPrompt;
        geminiCandidates = count(usageMeta["candidatesTokenCount"]) ?? geminiCandidates;
        geminiThoughts = count(usageMeta["thoughtsTokenCount"]) ?? geminiThoughts;
        geminiToolUsePrompt = count(usageMeta["toolUsePromptTokenCount"]) ?? geminiToolUsePrompt;
        if (geminiPrompt !== undefined || geminiToolUsePrompt !== undefined) {
          mapped["input_tokens"] = (geminiPrompt ?? 0) + (geminiToolUsePrompt ?? 0);
        }
        if (geminiCandidates !== undefined || geminiThoughts !== undefined) {
          mapped["output_tokens"] = (geminiCandidates ?? 0) + (geminiThoughts ?? 0);
        }
        if (Object.keys(mapped).length) usage = { ...(usage ?? {}), ...mapped };
      }
      // OpenAI Responses: typed events, `delta` is a plain string.
      // function_call / custom_tool_call items announce their name in
      // output_item.added; argument/input fragments key by output_index
      // (item_id is a random provider id, used only as a grouping key
      // fallback and never stored). output_item.done repeats the complete
      // arguments — take them only when no fragments were seen, or the
      // arguments would double.
      const type = typeof j["type"] === "string" ? j["type"] : "";
      if ((type === "response.output_text.delta" || type === "response.refusal.delta") &&
          typeof j["delta"] === "string") {
        content += j["delta"];
      }
      const respSlot = (): SseToolCall => toolSlot(
        `resp:${typeof j["output_index"] === "number" ? j["output_index"]
          : typeof j["item_id"] === "string" ? j["item_id"] : toolCalls.length}`);
      if ((type === "response.function_call_arguments.delta" ||
           type === "response.custom_tool_call_input.delta") && typeof j["delta"] === "string") {
        respSlot().arguments += j["delta"];
      }
      if (type === "response.output_item.added" || type === "response.output_item.done") {
        const item = j["item"] as Record<string, unknown> | undefined;
        if (item && (item["type"] === "function_call" || item["type"] === "custom_tool_call")) {
          const slot = respSlot();
          if (typeof item["name"] === "string" && item["name"]) slot.name = item["name"];
          const whole = item["type"] === "function_call" ? item["arguments"] : item["input"];
          if (type === "response.output_item.done" && !slot.arguments && typeof whole === "string") {
            slot.arguments = whole;
          }
        }
      }
      if (type === "response.completed" || type === "response.incomplete" || type === "response.failed") {
        const resp = j["response"] as Record<string, unknown> | undefined;
        const incomplete = (resp?.["incomplete_details"] as Record<string, unknown> | undefined)?.["reason"];
        if (typeof incomplete === "string") finishReason = incomplete;
        else if (typeof resp?.["status"] === "string") finishReason = resp["status"];
        const respError = resp?.["error"] as Record<string, unknown> | undefined;
        if (type === "response.failed") {
          error = typeof respError?.["message"] === "string" ? respError["message"] : "response failed";
        }
      }
      const d = j["delta"] as Record<string, unknown> | undefined;
      if (typeof d?.["text"] === "string") content += d["text"];
      if (typeof d?.["partial_json"] === "string") {
        toolInputJson += d["partial_json"];
        toolSlot(`ant:${typeof j["index"] === "number" ? j["index"] : toolCalls.length}`)
          .arguments += d["partial_json"];
      }
      if (typeof d?.["stop_reason"] === "string") finishReason = d["stop_reason"];
      if (j["type"] === "error" || j["error"] !== undefined) {
        const e = j["error"] as Record<string, unknown> | string | undefined;
        // Responses error events carry `message` at the top level.
        error = typeof e === "string" ? e
          : typeof e?.["message"] === "string" ? e["message"]
          : typeof j["message"] === "string" ? j["message"] : "inline stream error";
      }
      const u = (j["usage"] ?? (j["message"] as Record<string, unknown> | undefined)?.["usage"] ??
        (j["response"] as Record<string, unknown> | undefined)?.["usage"]) as
        Record<string, number> | undefined;
      if (u && typeof u === "object") usage = { ...(usage ?? {}), ...u };
    } catch { /* non-JSON data line: counted, not aggregated */ }
  }
  return {
    content, chunks,
    ...(toolInputJson ? { toolInputJson } : {}),
    ...(toolCalls.length ? { toolCalls } : {}),
    ...(finishReason ? { finishReason } : {}),
    ...(usage ? { usage } : {}),
    ...(error ? { error } : {}),
  };
}

const SECRET_SCAN = new RegExp(
  SECRET_VALUE.source.replaceAll("{8,}","{16,}").replaceAll("{10,}","{20,}").replaceAll("{12,}","{16,}")
    // Slack/npm tokens are short by design; keep the redaction threshold.
    .replace(String.raw`xox[baprs]-[A-Za-z0-9\-]{16,}`, String.raw`xox[baprs]-[A-Za-z0-9\-]{8,}`)
    .replace(String.raw`npm_[A-Za-z0-9]{16,}`, String.raw`npm_[A-Za-z0-9]{8,}`)
    .replace(String.raw`(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}`, String.raw`(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}`)
    .replace(String.raw`whsec_[A-Za-z0-9]{16,}`, String.raw`whsec_[A-Za-z0-9]{8,}`)
    .replace(String.raw`ya29\.[A-Za-z0-9_\-]{16,}`, String.raw`ya29\.[A-Za-z0-9_\-]{8,}`),
  "g");

/** Scan a serialized trace for un-redacted secrets (pre-commit / verify). */
export function scanSecrets(text: string): string[] {
  // A cassette is JSON: "sk-\u0061bc..." parses to a real secret while the
  // raw bytes hide it from pattern matching. Scan the decoded form too.
  const decoded = text.replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) =>
    String.fromCharCode(parseInt(h, 16)));
  const haystack = decoded === text ? text : `${text}\n${decoded}`;
  return [...haystack.matchAll(SECRET_SCAN)]
    .filter((m) => !m[0].includes("[REDACTED:"))
    .map((m) => `${m[0].slice(0, 6)}…(${m[0].length} chars)`);
}

const PLACEHOLDER = /^\[REDACTED:[0-9a-f]{8}\]$/;

/**
 * Find secret-named keys whose value is not a redaction placeholder.
 * `scanSecrets` only sees secret-*shaped* values (sk-…, Bearer …); a
 * cassette carrying {"apiKey":"hunter2hunter2"} has no recognizable
 * shape yet is exactly what `verify` exists to catch before commit.
 * Returns dotted paths (never the values). Placeholder values, nulls
 * and empty strings are clean; header {name:"Authorization",value:…}
 * structures are checked via their sibling name, mirroring redactValue.
 */
export function scanSecretKeys(value: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown, path: string, depth: number, seen: Set<object>): void => {
    if (v === null || typeof v !== "object" || depth > MAX_DEPTH || seen.has(v)) return;
    seen.add(v);
    try {
      if (Array.isArray(v)) {
        v.forEach((x, i) => walk(x, `${path}.${i}`, depth + 1, seen));
        return;
      }
      const entries = Object.entries(v as Record<string, unknown>);
      const nameVal = entries.find(([k]) => k === "name" || k === "key")?.[1];
      const siblingSecret = typeof nameVal === "string" && isSecretKey(nameVal.trim());
      for (const [k, val] of entries) {
        const p = path ? `${path}.${k}` : k;
        const secretKey = isSecretKey(k) || (siblingSecret && k === "value");
        if (secretKey && val !== null && val !== undefined && val !== "" &&
            !(typeof val === "string" && PLACEHOLDER.test(val))) {
          out.push(p);
          continue; // whole subtree is the finding; don't descend into it
        }
        walk(val, p, depth + 1, seen);
      }
    } finally { seen.delete(v); }
  };
  walk(value, "", 0, new Set());
  return out;
}
