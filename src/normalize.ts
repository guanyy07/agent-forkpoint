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

const SECRET_KEY = /^(authorization|proxy-authorization|api[-_]?key|apikey|x-api-key|x-auth-token|token|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|password|passwd|secret|client[-_]?secret|aws[-_]?secret[-_]?access[-_]?key|private[-_]?key|cookie|set-cookie|session|session[-_]?id|credential|credentials|auth)$/i;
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
    const siblingSecret = typeof nameVal === "string" && SECRET_KEY.test(nameVal.trim());
    for (const [k, v] of entries) {
      const secret = (SECRET_KEY.test(k) || (siblingSecret && k === "value")) && v !== null && v !== undefined;
      setOwn(out, k, secret
        ? placeholder(typeof v === "string" ? v : canonical(v))
        : redactInner(v, depth + 1, seen));
    }
    return out;
  } finally { seen.delete(value); }
}

const NOISE_KEY = /^(request[-_]?id|x-request-id|trace[-_]?id|span[-_]?id|timestamp|created[-_]?at|id)$/i;

/** Strip volatile noise (ids, timestamps) that would make fingerprints drift. */
export function stripNoise(value: unknown, ignorePaths: string[] = [], path = ""): unknown {
  return stripInner(value, new Set(ignorePaths), path, 0, new Set());
}
function stripInner(value: unknown, ignore: Set<string>, path: string, depth: number, seen: Set<object>): unknown {
  if (value === null || typeof value !== "object" || value instanceof Date) return value;
  guardDepth(depth);
  if (seen.has(value)) throw new Error("circular structure cannot be stripped");
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((v, i) => stripInner(v, ignore, `${path}.${i}`, depth + 1, seen));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const p = path ? `${path}.${k}` : k;
      if (k.startsWith("__")) continue;
      if (NOISE_KEY.test(k) && path === "") continue;
      if (ignore.has(p) || ignore.has(k)) continue;
      setOwn(out, k, stripInner(v, ignore, p, depth + 1, seen));
    }
    return out;
  } finally { seen.delete(value); }
}

/** Prepare a request for storage + fingerprinting. Redaction happens first. */
export function prepare(value: unknown, opts: { redact?: boolean; ignorePaths?: string[] } = {}): unknown {
  const redacted = opts.redact === false ? value : redactValue(value);
  return stripNoise(redacted, opts.ignorePaths ?? []);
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

export interface SseAggregate {
  content: string;
  chunks: number;
  /** Anthropic input_json_delta fragments, kept out of `content`. */
  toolInputJson?: string;
  finishReason?: string;
  usage?: Record<string, number>;
  /** Inline SSE error event (HTTP 200, then `event: error`). */
  error?: string;
}

/** Aggregate an OpenAI/Anthropic-style SSE stream into its semantic parts. */
export function aggregateSSE(text: string): SseAggregate {
  let content = "";
  let toolInputJson = "";
  let chunks = 0;
  let finishReason: string | undefined;
  let usage: Record<string, number> | undefined;
  let error: string | undefined;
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
      const fr = choices?.[0]?.["finish_reason"];
      if (typeof fr === "string") finishReason = fr;
      const d = j["delta"] as Record<string, unknown> | undefined;
      if (typeof d?.["text"] === "string") content += d["text"];
      if (typeof d?.["partial_json"] === "string") toolInputJson += d["partial_json"];
      if (typeof d?.["stop_reason"] === "string") finishReason = d["stop_reason"];
      if (j["type"] === "error" || j["error"] !== undefined) {
        const e = j["error"] as Record<string, unknown> | string | undefined;
        error = typeof e === "string" ? e
          : typeof e?.["message"] === "string" ? e["message"] : "inline stream error";
      }
      const u = (j["usage"] ?? (j["message"] as Record<string, unknown> | undefined)?.["usage"]) as
        Record<string, number> | undefined;
      if (u && typeof u === "object") usage = { ...(usage ?? {}), ...u };
    } catch { /* non-JSON data line: counted, not aggregated */ }
  }
  return {
    content, chunks,
    ...(toolInputJson ? { toolInputJson } : {}),
    ...(finishReason ? { finishReason } : {}),
    ...(usage ? { usage } : {}),
    ...(error ? { error } : {}),
  };
}

const SECRET_SCAN = new RegExp(
  SECRET_VALUE.source.replaceAll("{8,}","{16,}").replaceAll("{10,}","{20,}").replaceAll("{12,}","{16,}")
    // Slack/npm tokens are short by design; keep the redaction threshold.
    .replace(String.raw`xox[baprs]-[A-Za-z0-9\-]{16,}`, String.raw`xox[baprs]-[A-Za-z0-9\-]{8,}`)
    .replace(String.raw`npm_[A-Za-z0-9]{16,}`, String.raw`npm_[A-Za-z0-9]{8,}`),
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
      const siblingSecret = typeof nameVal === "string" && SECRET_KEY.test(nameVal.trim());
      for (const [k, val] of entries) {
        const p = path ? `${path}.${k}` : k;
        const secretKey = SECRET_KEY.test(k) || (siblingSecret && k === "value");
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
