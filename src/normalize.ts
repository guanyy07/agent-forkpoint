import { createHash } from "node:crypto";

/** Deterministic JSON: sorted keys, undefined dropped. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(",")}}`;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const SECRET_KEY = /^(authorization|api[-_]?key|apikey|token|access[-_]?token|refresh[-_]?token|password|secret|cookie|x-api-key)$/i;
const SECRET_VALUE = /(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}|sk-[A-Za-z0-9_\-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{12,}/g;

/**
 * Redact secrets with a stable, distinguishing placeholder:
 * `[REDACTED:<sha256(value)[:8]>]` — two different secrets stay
 * distinguishable in diffs/match keys, the value itself never lands on disk.
 */
export function redactValue(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(SECRET_VALUE, (m, prefix: string | undefined) =>
      `${prefix ?? ""}[REDACTED:${sha256(m).slice(0, 8)}]`);
  }
  if (Array.isArray(value)) return value.map(redactValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY.test(k) && typeof v === "string"
        ? `[REDACTED:${sha256(v).slice(0, 8)}]`
        : redactValue(v);
    }
    return out;
  }
  return value;
}

const NOISE_KEY = /^(request[-_]?id|x-request-id|trace[-_]?id|span[-_]?id|timestamp|created[-_]?at|id)$/i;

/** Strip volatile noise (ids, timestamps) that would make fingerprints drift. */
export function stripNoise(value: unknown, ignorePaths: string[] = [], path = ""): unknown {
  if (Array.isArray(value)) return value.map((v, i) => stripNoise(v, ignorePaths, `${path}.${i}`));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const p = path ? `${path}.${k}` : k;
      if (k.startsWith("__")) continue;
      if (NOISE_KEY.test(k) && path === "") continue;
      if (ignorePaths.includes(p) || ignorePaths.includes(k)) continue;
      out[k] = stripNoise(v, ignorePaths, p);
    }
    return out;
  }
  return value;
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
  if (canonical(a) === canonical(b)) return [];
  if (depth > 3 || a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return [path || "(root)"];
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(ao), ...Object.keys(bo)]);
  const out: string[] = [];
  for (const k of keys) out.push(...differingPaths(ao[k], bo[k], path ? `${path}.${k}` : k, depth + 1));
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

const SECRET_SCAN = /Bearer\s+[A-Za-z0-9._\-+/=]{16,}|sk-[A-Za-z0-9_\-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}/g;

/** Scan a serialized trace for un-redacted secrets (pre-commit / verify). */
export function scanSecrets(text: string): string[] {
  return [...text.matchAll(SECRET_SCAN)].map((m) => `${m[0].slice(0, 6)}…(${m[0].length} chars)`);
}
