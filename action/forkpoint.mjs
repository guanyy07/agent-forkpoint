#!/usr/bin/env node

// src/cli.ts
import { existsSync, readFileSync as readFileSync2, realpathSync as realpathSync2 } from "node:fs";
import { resolve as resolve2 } from "node:path";

// src/normalize.ts
import { createHash } from "node:crypto";
var MAX_DEPTH = 256;
function guardDepth(depth) {
  if (depth > MAX_DEPTH) throw new Error(`value nested deeper than ${MAX_DEPTH} levels (refusing to process)`);
}
function canonical(value) {
  return canonicalInner(value, 0, /* @__PURE__ */ new Set());
}
function canonicalInner(value, depth, seen) {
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
  const proto = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) {
    throw new Error(
      `canonical: ${value.constructor?.name ?? "non-plain object"} is not JSON-shaped; convert it to plain data before recording`
    );
  }
  if (seen.has(value)) throw new Error("circular structure cannot be canonicalized");
  seen.add(value);
  try {
    if (Array.isArray(value)) return `[${value.map((v) => canonicalInner(v, depth + 1, seen)).join(",")}]`;
    const obj = value;
    let keys = Object.keys(obj);
    let sorted = true;
    for (let i = 0; i < keys.length; i++) {
      if (obj[keys[i]] === void 0 || i > 0 && keys[i - 1] > keys[i]) {
        sorted = false;
        break;
      }
    }
    if (!sorted) keys = keys.filter((k) => obj[k] !== void 0).sort();
    let out = "{";
    for (let i = 0; i < keys.length; i++) {
      if (i > 0) out += ",";
      out += `${JSON.stringify(keys[i])}:${canonicalInner(obj[keys[i]], depth + 1, seen)}`;
    }
    return out + "}";
  } finally {
    seen.delete(value);
  }
}
function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}
var SECRET_KEY = /^(authorization|proxy-authorization|api[-_]?key|apikey|x-api-key|x-goog-api-key|ocp-apim-subscription-key|subscription[-_]?key|x-auth-token|token|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|password|passwd|secret|client[-_]?secret|aws[-_]?secret[-_]?access[-_]?key|private[-_]?key|cookie|set-cookie|session|session[-_]?id|credential|credentials|auth)$/i;
var SECRET_KEY_SUFFIX = /(^|[-_])(api[-_]?key|auth[-_]?token|access[-_]?token|refresh[-_]?token)$/i;
function isSecretKey(k) {
  return SECRET_KEY.test(k) || SECRET_KEY_SUFFIX.test(k);
}
var SECRET_VALUE = new RegExp([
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
  String.raw`([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+@`
].join("|"), "g");
function placeholder(secret) {
  return `[REDACTED:${sha256(secret).slice(0, 8)}]`;
}
function setOwn(out, k, v) {
  if (k === "__proto__" || k === "constructor" || k === "prototype") {
    Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  } else out[k] = v;
}
function redactValue(value) {
  return redactInner(value, 0, /* @__PURE__ */ new Set());
}
function redactInner(value, depth, seen) {
  if (typeof value === "string") {
    return value.replace(SECRET_VALUE, (m, authPrefix, urlPrefix) => authPrefix ? `${authPrefix}${placeholder(m)}` : urlPrefix ? `${urlPrefix}${placeholder(m.slice(urlPrefix.length, -1))}@` : placeholder(m));
  }
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return value;
  guardDepth(depth);
  if (seen.has(value)) throw new Error("circular structure cannot be redacted");
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((v) => redactInner(v, depth + 1, seen));
    const out = {};
    const entries = Object.entries(value);
    const nameVal = entries.find(([k]) => k === "name" || k === "key")?.[1];
    const siblingSecret = typeof nameVal === "string" && isSecretKey(nameVal.trim());
    for (const [k, v] of entries) {
      const secret = (isSecretKey(k) || siblingSecret && k === "value") && v !== null && v !== void 0;
      setOwn(out, k, secret ? placeholder(typeof v === "string" ? v : canonical(v)) : redactInner(v, depth + 1, seen));
    }
    return out;
  } finally {
    seen.delete(value);
  }
}
function differingPaths(a, b, path = "", depth = 0) {
  if (a === b) return [];
  if (depth > 3 || a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return canonical(a) === canonical(b) ? [] : [path || "(root)"];
  }
  const ao = a;
  const bo = b;
  const keys = /* @__PURE__ */ new Set([...Object.keys(ao), ...Object.keys(bo)]);
  const out = [];
  for (const k of keys) {
    out.push(...differingPaths(ao[k], bo[k], path ? `${path}.${k}` : k, depth + 1));
    if (out.length >= 12) break;
  }
  return out.slice(0, 12);
}
var SECRET_SCAN = new RegExp(
  SECRET_VALUE.source.replaceAll("{8,}", "{16,}").replaceAll("{10,}", "{20,}").replaceAll("{12,}", "{16,}").replace(String.raw`xox[baprs]-[A-Za-z0-9\-]{16,}`, String.raw`xox[baprs]-[A-Za-z0-9\-]{8,}`).replace(String.raw`npm_[A-Za-z0-9]{16,}`, String.raw`npm_[A-Za-z0-9]{8,}`).replace(String.raw`(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}`, String.raw`(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}`).replace(String.raw`whsec_[A-Za-z0-9]{16,}`, String.raw`whsec_[A-Za-z0-9]{8,}`).replace(String.raw`ya29\.[A-Za-z0-9_\-]{16,}`, String.raw`ya29\.[A-Za-z0-9_\-]{8,}`),
  "g"
);
function scanSecrets(text) {
  const decoded = text.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  const haystack = decoded === text ? text : `${text}
${decoded}`;
  return [...haystack.matchAll(SECRET_SCAN)].filter((m) => !m[0].includes("[REDACTED:")).map((m) => `${m[0].slice(0, 6)}\u2026(${m[0].length} chars)`);
}
var PLACEHOLDER = /^\[REDACTED:[0-9a-f]{8}\]$/;
function scanSecretKeys(value) {
  const out = [];
  const walk = (v, path, depth, seen) => {
    if (v === null || typeof v !== "object" || depth > MAX_DEPTH || seen.has(v)) return;
    seen.add(v);
    try {
      if (Array.isArray(v)) {
        v.forEach((x, i) => walk(x, `${path}.${i}`, depth + 1, seen));
        return;
      }
      const entries = Object.entries(v);
      const nameVal = entries.find(([k]) => k === "name" || k === "key")?.[1];
      const siblingSecret = typeof nameVal === "string" && isSecretKey(nameVal.trim());
      for (const [k, val] of entries) {
        const p = path ? `${path}.${k}` : k;
        const secretKey = isSecretKey(k) || siblingSecret && k === "value";
        if (secretKey && val !== null && val !== void 0 && val !== "" && !(typeof val === "string" && PLACEHOLDER.test(val))) {
          out.push(p);
          continue;
        }
        walk(val, p, depth + 1, seen);
      }
    } finally {
      seen.delete(v);
    }
  };
  walk(value, "", 0, /* @__PURE__ */ new Set());
  return out;
}

// src/store.ts
import {
  appendFileSync,
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
function serializeTrace(trace) {
  const events = [...trace.events].sort((x, y) => x.seq - y.seq);
  return [JSON.stringify(trace.header), ...events.map((e) => JSON.stringify(e))].join("\n") + "\n";
}
var KINDS = /* @__PURE__ */ new Set(["llm", "mcp", "http"]);
var STATUSES = /* @__PURE__ */ new Set(["ok", "error", "aborted", "denied"]);
function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
function nonNegInt(v) {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}
function optString(v) {
  return v === void 0 || typeof v === "string" && v.length <= 4096;
}
function parseTrace(text, opts = {}) {
  const maxEvents = opts.maxEvents ?? 1e6;
  const maxLineBytes = opts.maxLineBytes ?? 16 * 1024 * 1024;
  const maxTotalBytes = opts.maxTotalBytes ?? 256 * 1024 * 1024;
  if (Buffer.byteLength(text, "utf8") > maxTotalBytes) {
    throw new Error(`trace exceeds ${maxTotalBytes} bytes (refusing to parse; raise maxTotalBytes if this is a legit long run)`);
  }
  const rawLines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const lines = [];
  rawLines.forEach((l, i) => {
    if (l.trim().length > 0) lines.push({ text: l, lineNo: i + 1 });
  });
  if (lines.length === 0) throw new Error("empty trace");
  if (lines.length - 1 > maxEvents) {
    throw new Error(`trace has ${lines.length - 1} events, over the ${maxEvents} ceiling (raise maxEvents if legit)`);
  }
  const parseLine = (l) => {
    if (Buffer.byteLength(l.text, "utf8") > maxLineBytes) {
      throw new Error(`line ${l.lineNo} exceeds ${maxLineBytes} bytes (refusing to parse)`);
    }
    try {
      return JSON.parse(l.text);
    } catch {
      throw new Error(`invalid JSON at line ${l.lineNo}`);
    }
  };
  const headerRaw = parseLine(lines[0]);
  if (!isPlainObject(headerRaw) || headerRaw["type"] !== "header") {
    throw new Error('invalid trace header (expected type "header")');
  }
  const header = headerRaw;
  if (header.schemaVersion !== 1 && header.schemaVersion !== 2) {
    throw new Error(
      `unsupported trace schemaVersion ${String(header.schemaVersion)} (this forkpoint reads 1-2; upgrade agent-forkpoint to read this cassette)`
    );
  }
  if (typeof header.traceId !== "string" || header.traceId.length === 0 || header.traceId.length > 4096 || typeof header.createdAt !== "string" || header.createdAt.length > 4096 || !optString(header.toolSchemasHash) || !optString(header.systemPromptHash) || !optString(header.gitSha) || !optString(header.dirtyTreeHash) || header.seqSemantics !== void 0 && header.seqSemantics !== "start" && header.seqSemantics !== "completion") {
    throw new Error("invalid trace header fields (traceId/createdAt must be strings)");
  }
  const events = lines.slice(1).map((l) => {
    const raw = parseLine(l);
    const bad = () => {
      throw new Error(`invalid event at line ${l.lineNo}`);
    };
    if (!isPlainObject(raw)) bad();
    const e = raw;
    if (e.type !== "event" || typeof e.matchKey !== "string" || e.matchKey.length === 0 || e.matchKey.length > 4096 || !nonNegInt(e.seq) || e.startSeq !== void 0 && !nonNegInt(e.startSeq) || e.endSeq !== void 0 && !nonNegInt(e.endSeq) || typeof e.kind !== "string" || !KINDS.has(e.kind) || !STATUSES.has(e.status) || !nonNegInt(e.occurrence) || typeof e.durationMs !== "number" || !Number.isFinite(e.durationMs) || e.durationMs < 0 || !optString(e.tool) || !optString(e.model) || !optString(e.callId) || !optString(e.parentId) || !optString(e.parallelGroupId) || e.attempt !== void 0 && !nonNegInt(e.attempt) || e.usage !== void 0 && (!isPlainObject(e.usage) || e.usage.inputTokens !== void 0 && !nonNegInt(e.usage.inputTokens) || e.usage.outputTokens !== void 0 && !nonNegInt(e.usage.outputTokens)) || !("request" in e) || !("response" in e)) {
      bad();
    }
    return e;
  });
  const seenSeq = /* @__PURE__ */ new Set();
  const seenStart = /* @__PURE__ */ new Set();
  const seenEnd = /* @__PURE__ */ new Set();
  const seenOccurrence = /* @__PURE__ */ new Set();
  const seenIdentity = /* @__PURE__ */ new Set();
  for (const e of events) {
    if (seenSeq.has(e.seq)) throw new Error(`duplicate seq ${e.seq} in trace (corrupt cassette)`);
    seenSeq.add(e.seq);
    if (e.startSeq !== void 0) {
      if (seenStart.has(e.startSeq)) throw new Error(`duplicate startSeq ${e.startSeq} in trace (corrupt cassette)`);
      seenStart.add(e.startSeq);
    }
    if (e.endSeq !== void 0) {
      if (seenEnd.has(e.endSeq)) throw new Error(`duplicate endSeq ${e.endSeq} in trace (corrupt cassette)`);
      seenEnd.add(e.endSeq);
    }
    if (e.callId !== void 0) {
      const k = `${e.parentId ?? ""}\0${e.callId}\0${e.attempt ?? 0}`;
      if (seenIdentity.has(k)) {
        throw new Error(`duplicate call identity (parentId=${e.parentId ?? "-"}, callId=${e.callId}, attempt=${e.attempt ?? 0}) in trace (corrupt cassette)`);
      }
      seenIdentity.add(k);
    } else {
      const k = `${e.matchKey}\0${e.occurrence}`;
      if (seenOccurrence.has(k)) {
        throw new Error(`duplicate matchKey+occurrence (${e.matchKey.slice(0, 8)}\u2026 #${e.occurrence}) in trace (corrupt cassette)`);
      }
      seenOccurrence.add(k);
    }
  }
  events.sort((x, y) => x.seq - y.seq);
  return { header, events };
}
function migrateTrace(trace) {
  if (trace.header.schemaVersion === 2) return trace;
  return {
    header: { ...trace.header, schemaVersion: 2, seqSemantics: "completion" },
    events: trace.events.map((e) => ({ ...e, endSeq: e.endSeq ?? e.seq }))
  };
}
function atomicWriteFile(path, data, opts = {}) {
  let target = path;
  try {
    if (lstatSync(path).isSymbolicLink()) target = realpathSync(path);
  } catch {
  }
  const dir = dirname(resolve(target));
  if (opts.createParents) mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(target)}.forkpoint-tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  let fd;
  try {
    fd = openSync(tmp, "wx", 438);
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    for (let off = 0; off < buf.length; ) off += writeSync(fd, buf, off, buf.length - off);
    fsyncSync(fd);
    closeSync(fd);
    fd = void 0;
    try {
      chmodSync(tmp, statSync(target).mode & 511);
    } catch {
    }
    renameSync(tmp, target);
  } catch (err) {
    if (fd !== void 0) {
      try {
        closeSync(fd);
      } catch {
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
    }
    throw err;
  }
}
function readTrace(path, opts = {}) {
  const maxTotalBytes = opts.maxTotalBytes ?? 256 * 1024 * 1024;
  const size = statSync(path).size;
  if (size > maxTotalBytes) {
    throw new Error(`${path} is ${size} bytes, over the ${maxTotalBytes} ceiling (refusing to read)`);
  }
  return parseTrace(readFileSync(path, "utf8"), opts);
}

// src/inspect.ts
function percentile(sorted, q) {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}
function inspectTrace(trace) {
  const byKind = { llm: 0, mcp: 0, http: 0 };
  const byStatus = { ok: 0, error: 0, aborted: 0, denied: 0 };
  const labels = /* @__PURE__ */ new Map();
  const durations = [];
  const groups = /* @__PURE__ */ new Set();
  let replayed = 0, withCallId = 0, input = 0, output = 0;
  for (const e of trace.events) {
    byKind[e.kind]++;
    byStatus[e.status]++;
    const label2 = e.kind === "mcp" ? `mcp:${e.tool ?? "?"}` : `${e.kind}:${e.model ?? "?"}`;
    labels.set(label2, (labels.get(label2) ?? 0) + 1);
    durations.push(e.durationMs);
    if (e.replayed) replayed++;
    if (e.callId !== void 0) withCallId++;
    if (e.parallelGroupId !== void 0) groups.add(e.parallelGroupId);
    input += e.usage?.inputTokens ?? 0;
    output += e.usage?.outputTokens ?? 0;
  }
  durations.sort((x, y) => x - y);
  return {
    traceId: trace.header.traceId,
    schemaVersion: trace.header.schemaVersion,
    createdAt: trace.header.createdAt,
    events: trace.events.length,
    byKind,
    byStatus,
    byLabel: [...labels.entries()].map(([label2, count]) => ({ label: label2, count })).sort((x, y) => y.count - x.count || x.label.localeCompare(y.label)),
    replayed,
    durationMs: {
      total: durations.reduce((s, d) => s + d, 0),
      max: durations[durations.length - 1] ?? 0,
      p50: percentile(durations, 0.5),
      p95: percentile(durations, 0.95)
    },
    tokens: { input, output, total: input + output },
    withCallId,
    parallelGroups: groups.size,
    ...trace.header.toolSchemasHash ? { toolSchemasHash: trace.header.toolSchemasHash } : {},
    ...trace.header.gitSha ? { gitSha: trace.header.gitSha } : {}
  };
}
function verifyTrace(trace) {
  const secretShapes = scanSecrets(serializeTrace(trace));
  const secretKeys = [];
  if (trace.header.toolSchemas !== void 0) {
    for (const p of scanSecretKeys(trace.header.toolSchemas)) {
      secretKeys.push(`header.toolSchemas.${p}`);
    }
  }
  trace.events.forEach((e, i) => {
    for (const p of scanSecretKeys(e.request)) secretKeys.push(`events[${i}].request.${p}`);
    for (const p of scanSecretKeys(e.response)) secretKeys.push(`events[${i}].response.${p}`);
  });
  return { ok: secretShapes.length === 0 && secretKeys.length === 0, secretShapes, secretKeys };
}
function verifyTraceText(text) {
  const trace = parseTrace(text);
  const result = verifyTrace(trace);
  const rawShapes = scanSecrets(text).filter((s) => !result.secretShapes.includes(s));
  const secretShapes = [...result.secretShapes, ...rawShapes];
  return { ok: secretShapes.length === 0 && result.secretKeys.length === 0, secretShapes, secretKeys: result.secretKeys };
}

// src/diff.ts
var WRITE_HINT = /(write|delete|remove|create|update|insert|send|exec|run|push|deploy|transfer|pay)/i;
function normalizeToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls)) return toolCalls;
  return toolCalls.map((tc) => {
    if (tc === null || typeof tc !== "object") return tc;
    const t = tc;
    let args = t["arguments"];
    if (typeof args === "string" && args.trim()) {
      try {
        args = JSON.parse(args);
      } catch {
      }
    }
    return { ...t["name"] !== void 0 ? { name: t["name"] } : {}, arguments: args };
  });
}
var CALL_ID_BLOCK_TYPES = /* @__PURE__ */ new Set([
  "tool_use",
  "server_tool_use",
  "tool_result",
  "web_search_tool_result",
  "web_fetch_tool_result",
  "code_execution_tool_result",
  "bash_code_execution_tool_result",
  "text_editor_code_execution_tool_result",
  "tool_search_tool_result",
  "function_call",
  "custom_tool_call",
  "function_call_output",
  "custom_tool_call_output",
  "reasoning"
]);
function stripProviderCallIds(value, depth = 0) {
  if (depth > 300 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => stripProviderCallIds(v, depth + 1));
  const obj = value;
  const type = typeof obj["type"] === "string" ? obj["type"] : void 0;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === "thoughtSignature" || k === "previous_response_id") continue;
    if (k === "signature" && type === "thinking") continue;
    if (k === "encrypted_content" && type === "reasoning") continue;
    if ((k === "id" || k === "call_id" || k === "tool_use_id") && type !== void 0 && CALL_ID_BLOCK_TYPES.has(type)) continue;
    if (k === "id" && type === "message" && Array.isArray(obj["content"])) continue;
    if (k === "tool_call_id") continue;
    if ((k === "functionCall" || k === "functionResponse") && v !== null && typeof v === "object" && !Array.isArray(v)) {
      const { id: _id, ...rest } = v;
      out[k] = stripProviderCallIds(rest, depth + 1);
      continue;
    }
    if (k === "tool_calls" && Array.isArray(v)) {
      out[k] = v.map((tc) => {
        if (tc === null || typeof tc !== "object" || Array.isArray(tc)) {
          return stripProviderCallIds(tc, depth + 1);
        }
        const { id: _id, ...rest } = tc;
        return stripProviderCallIds(rest, depth + 1);
      });
      continue;
    }
    out[k] = stripProviderCallIds(v, depth + 1);
  }
  return out;
}
var PROVIDER_ENVELOPE_KEYS = /* @__PURE__ */ new Set([
  "id",
  "created",
  "created_at",
  "completed_at",
  "responseId",
  "createTime",
  "system_fingerprint"
]);
function stripProviderEnvelope(payload) {
  const out = {};
  for (const [k, v] of Object.entries(payload)) {
    if (!PROVIDER_ENVELOPE_KEYS.has(k)) out[k] = v;
  }
  return stripProviderCallIds(out);
}
function isProviderResponseShape(r) {
  return "choices" in r || "candidates" in r || "output" in r || r["type"] === "message" && Array.isArray(r["content"]);
}
function semanticResponse(response, kind) {
  if (response === null || typeof response !== "object") return response;
  const r = response;
  const payload = r["payload"];
  if (payload && typeof payload === "object" && "sse" in payload) {
    const sse = payload["sse"];
    return {
      status: r["status"],
      sse: {
        content: sse["content"],
        ...sse["toolInputJson"] !== void 0 ? { toolInputJson: sse["toolInputJson"] } : {},
        // Streamed tool calls are trajectory semantics: a fork in tool
        // name/arguments must surface even when text content is identical.
        ...sse["toolCalls"] !== void 0 ? { toolCalls: normalizeToolCalls(sse["toolCalls"]) } : {},
        ...sse["finishReason"] !== void 0 ? { finishReason: sse["finishReason"] } : {}
      }
    };
  }
  if (payload && typeof payload === "object" && ("chunks" in payload || "rawText" in payload)) {
    const { chunks: _c, chunkDelaysMs: _d, usage: _u, usageMetadata: _um, ...rest } = payload;
    return {
      status: r["status"],
      payload: kind === "mcp" ? rest : stripProviderEnvelope(rest)
    };
  }
  if (typeof r["status"] === "number" && "payload" in r) {
    const p = r["payload"];
    const cleanPayload = p !== null && typeof p === "object" && ("usage" in p || "usageMetadata" in p) ? { ...p, usage: void 0, usageMetadata: void 0 } : p;
    return {
      status: r["status"],
      payload: kind !== "mcp" && cleanPayload !== null && typeof cleanPayload === "object" && !Array.isArray(cleanPayload) ? stripProviderEnvelope(cleanPayload) : cleanPayload
    };
  }
  if ("usage" in r || "usageMetadata" in r) {
    const clean2 = { ...r, usage: void 0, usageMetadata: void 0 };
    if (kind === "mcp") return clean2;
    return isProviderResponseShape(r) ? stripProviderEnvelope(clean2) : stripProviderCallIds(clean2);
  }
  if (kind !== "mcp" && isProviderResponseShape(r)) return stripProviderEnvelope(r);
  return kind === "mcp" ? response : stripProviderCallIds(response);
}
function alignLegacyToolCalls(semA, semB) {
  const sseOf = (v) => v !== null && typeof v === "object" ? v["sse"] : void 0;
  const a = sseOf(semA), b = sseOf(semB);
  if (!a || !b) return [semA, semB];
  const aHas = "toolCalls" in a, bHas = "toolCalls" in b;
  if (aHas === bHas) return [semA, semB];
  const strip = (v) => {
    const copy = { ...v };
    const sse = { ...copy["sse"] };
    delete sse["toolCalls"];
    copy["sse"] = sse;
    return copy;
  };
  return [aHas ? strip(semA) : semA, bHas ? strip(semB) : semB];
}
function label(e) {
  return e.kind === "mcp" ? `mcp:${e.tool ?? "?"}` : `${e.kind}:${e.model ?? "?"}`;
}
function alignKey(e) {
  return label(e);
}
function identityKey(e) {
  return e.callId === void 0 ? null : `${e.parentId ?? ""}\0${e.callId}\0${e.attempt ?? 0}`;
}
function lcsPairs(a0, b0) {
  let lo = 0;
  while (lo < a0.length && lo < b0.length && alignKey(a0[lo]) === alignKey(b0[lo])) lo++;
  let hiA = a0.length, hiB = b0.length;
  while (hiA > lo && hiB > lo && alignKey(a0[hiA - 1]) === alignKey(b0[hiB - 1])) {
    hiA--;
    hiB--;
  }
  const head = Array.from({ length: lo }, (_, i2) => [i2, i2]);
  const tail = [];
  for (let i2 = hiA, j2 = hiB; i2 < a0.length; i2++, j2++) tail.push([i2, j2]);
  const a = a0.slice(lo, hiA), b = b0.slice(lo, hiB);
  const n = a.length, m = b.length;
  if (n * m > 4e6) {
    const queues = /* @__PURE__ */ new Map();
    b.forEach((e, j2) => {
      const q = queues.get(alignKey(e)) ?? [];
      q.push(j2);
      queues.set(alignKey(e), q);
    });
    const greedy = [...head];
    let lastJ = -1;
    a.forEach((e, i2) => {
      const q = queues.get(alignKey(e));
      while (q && q.length > 0 && q[0] <= lastJ) q.shift();
      if (q && q.length > 0) {
        lastJ = q.shift();
        greedy.push([lo + i2, lo + lastJ]);
      }
    });
    greedy.push(...tail);
    return greedy;
  }
  const aKeys = a.map(alignKey), bKeys = b.map(alignKey);
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i2 = n - 1; i2 >= 0; i2--) {
    for (let j2 = m - 1; j2 >= 0; j2--) {
      dp[i2][j2] = aKeys[i2] === bKeys[j2] ? dp[i2 + 1][j2 + 1] + 1 : Math.max(dp[i2 + 1][j2], dp[i2][j2 + 1]);
    }
  }
  const pairs = [...head];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (aKeys[i] === bKeys[j]) {
      pairs.push([lo + i, lo + j]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  pairs.push(...tail);
  return pairs;
}
function diffTraces(a, b, opts = {}) {
  const writeSet = new Set(opts.writeTools ?? []);
  const isWrite = (e) => e.kind === "mcp" && e.tool !== void 0 && (writeSet.has(e.tool) || WRITE_HINT.test(e.tool));
  const pairs = [];
  const pairedA = /* @__PURE__ */ new Set();
  const pairedB = /* @__PURE__ */ new Set();
  const bByIdentity = /* @__PURE__ */ new Map();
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
      const j = q.shift();
      pairs.push([i, j]);
      pairedA.add(i);
      pairedB.add(j);
    }
  });
  const restA = a.events.map((e, i) => [e, i]).filter(([, i]) => !pairedA.has(i));
  const restB = b.events.map((e, j) => [e, j]).filter(([, j]) => !pairedB.has(j));
  for (const [x, y] of lcsPairs(restA.map(([e]) => e), restB.map(([e]) => e))) {
    const i = restA[x][1], j = restB[y][1];
    pairs.push([i, j]);
    pairedA.add(i);
    pairedB.add(j);
  }
  pairs.sort((p, q) => p[0] - q[0]);
  const reordered = /* @__PURE__ */ new Set();
  const anyParallel = pairs.some(([ai, bi]) => a.events[ai].parallelGroupId !== void 0 || b.events[bi].parallelGroupId !== void 0);
  if (!anyParallel) {
    const prefixMax = [];
    let run = -Infinity;
    for (const [, bi] of pairs) {
      prefixMax.push(run);
      run = Math.max(run, bi);
    }
    run = Infinity;
    const suffixMin = new Array(pairs.length);
    for (let i = pairs.length - 1; i >= 0; i--) {
      suffixMin[i] = run;
      run = Math.min(run, pairs[i][1]);
    }
    pairs.forEach(([ai, bi], i) => {
      if (prefixMax[i] > bi || suffixMin[i] < bi) reordered.add(ai);
    });
  } else {
    for (let p = 0; p < pairs.length; p++) {
      for (let q = p + 1; q < pairs.length; q++) {
        const [ai, bi] = pairs[p], [aj, bj] = pairs[q];
        if (bi < bj) continue;
        const ea1 = a.events[ai], ea2 = a.events[aj];
        const eb1 = b.events[bi], eb2 = b.events[bj];
        const exempt = ea1.parallelGroupId !== void 0 && ea1.parallelGroupId === ea2.parallelGroupId && eb1.parallelGroupId === ea1.parallelGroupId && eb2.parallelGroupId === ea1.parallelGroupId;
        if (!exempt) {
          reordered.add(ai);
          reordered.add(aj);
        }
      }
    }
  }
  const entries = [];
  for (const [x, y] of pairs) {
    const ea = a.events[x], eb = b.events[y];
    const reqA = ea.kind === "mcp" ? ea.request : stripProviderCallIds(ea.request);
    const reqB = eb.kind === "mcp" ? eb.request : stripProviderCallIds(eb.request);
    const reqSame = canonical(reqA) === canonical(reqB);
    const [semA, semB] = alignLegacyToolCalls(
      semanticResponse(ea.response, ea.kind),
      semanticResponse(eb.response, eb.kind)
    );
    const resSame = ea.status === eb.status && canonical(semA) === canonical(semB);
    const labelSame = label(ea) === label(eb);
    const status = !labelSame || !reqSame ? "arg-drift" : !resSame ? "output-drift" : reordered.has(x) ? "order-drift" : "same";
    entries.push({
      status,
      severity: status === "same" ? "info" : status === "order-drift" ? "warn" : isWrite(ea) || isWrite(eb) ? "fatal" : "warn",
      label: label(ea),
      aIndex: x,
      bIndex: y,
      downstream: false,
      ...status === "arg-drift" || status === "output-drift" ? { differingPaths: !labelSame ? ["tool"] : ea.status !== eb.status && reqSame ? ["status"] : differingPaths(reqSame ? semA : reqA, reqSame ? semB : reqB) } : {}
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
  const sortedB = pairs.map(([, bj]) => bj).sort((x, y) => x - y);
  const sortKey = (e) => {
    if (e.aIndex !== void 0) return e.aIndex;
    const target = e.bIndex ?? 0;
    let lo = 0, hi = sortedB.length;
    while (lo < hi) {
      const mid = lo + hi >> 1;
      if (sortedB[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    return lo - 0.5 + Math.min(target, 4999) / 1e4;
  };
  entries.sort((x, y) => sortKey(x) - sortKey(y));
  const firstFork = entries.findIndex((e) => e.status !== "same");
  entries.forEach((e, i) => {
    e.downstream = firstFork !== -1 && i > firstFork && e.status !== "same";
  });
  const summary = {
    same: 0,
    "arg-drift": 0,
    "output-drift": 0,
    added: 0,
    removed: 0,
    "order-drift": 0
  };
  for (const e of entries) summary[e.status]++;
  const tokens = (t) => t.events.reduce((s, e) => s + (e.usage?.inputTokens ?? 0) + (e.usage?.outputTokens ?? 0), 0);
  const ta = tokens(a), tb = tokens(b);
  return {
    entries,
    firstFork: firstFork === -1 ? null : firstFork,
    verdict: entries.some((e) => e.severity === "fatal" && e.status !== "same") ? "fatal-drift" : firstFork === -1 ? "identical" : "drift",
    summary,
    tokenDeltaPct: ta > 0 ? Math.round((tb - ta) / ta * 1e3) / 10 : null
  };
}
function snippet(value, cap = 240) {
  let text;
  try {
    text = JSON.stringify(redactValue(value)) ?? "null";
  } catch {
    text = "(unserializable)";
  }
  text = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
  return text.length > cap ? `${text.slice(0, cap)}\u2026` : text;
}
function firstDivergence(diff, a, b) {
  if (diff.firstFork === null) return null;
  const step = diff.firstFork;
  const entry = diff.entries[step];
  const ea = entry.aIndex !== void 0 ? a.events[entry.aIndex] : void 0;
  const eb = entry.bIndex !== void 0 ? b.events[entry.bIndex] : void 0;
  const kind = (eb ?? ea)?.kind;
  const attribution = (
    // A guard denial on exactly one side is a policy change, not the
    // model changing its mind — naming it output-drift would send the
    // reader hunting through prompts for a fork policy caused.
    ea?.status === "denied" !== (eb?.status === "denied") ? "policy-fork" : entry.status === "added" ? "added-step" : entry.status === "removed" ? "removed-step" : entry.status === "order-drift" ? "order-drift" : entry.status === "output-drift" ? "output-drift" : kind === "mcp" ? "tool-call-drift" : "request-drift"
  );
  const pick = (e) => e === void 0 ? null : snippet(entry.status === "output-drift" ? e.response : e.request);
  return {
    step,
    status: entry.status,
    severity: entry.severity,
    label: entry.label,
    attribution,
    differingPaths: entry.differingPaths ?? [],
    sharedPrefix: diff.entries.slice(0, step).filter((e) => e.status === "same").length,
    downstreamDrift: diff.entries.slice(step + 1).filter((e) => e.status !== "same").length,
    verdict: diff.verdict,
    baselineIndex: entry.aIndex ?? null,
    candidateIndex: entry.bIndex ?? null,
    baseline: pick(ea),
    candidate: pick(eb)
  };
}
var ATTRIBUTION_TEXT = {
  "request-drift": "the LLM request changed first (prompt / model / params) \u2014 input moved",
  "tool-call-drift": "same prefix, same tool returns \u2014 the agent changed its mind",
  "output-drift": "same request, different response \u2014 output moved",
  "policy-fork": "an interceptor guard denied this call on one side only \u2014 policy moved, not the model",
  "added-step": "the candidate took an extra step here",
  "removed-step": "the candidate skipped this step",
  "order-drift": "steps reordered here (order can carry write-then-read semantics)"
};
function formatFirstDivergence(diff, a, b, aName = "baseline", bName = "candidate") {
  const safe = (x) => x.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
  const fork = firstDivergence(diff, a, b);
  if (!fork)
    return `\u2705 No fork: ${safe(aName)} \u2192 ${safe(bName)} are identical (${diff.summary.same} steps).
`;
  const lines = [
    `\u{1F500} First fork at step ${fork.step}: ${safe(fork.label)} \u2014 ${fork.status} [${fork.severity.toUpperCase()}]`,
    `   shared prefix: ${fork.sharedPrefix} identical step(s) before the fork`,
    `   attribution: ${fork.attribution} \u2014 ${ATTRIBUTION_TEXT[fork.attribution]}`
  ];
  if (fork.differingPaths.length)
    lines.push(`   differs at: ${fork.differingPaths.map(safe).join(", ")}`);
  if (fork.baseline !== null) lines.push(`   baseline : ${fork.baseline}`);
  if (fork.candidate !== null) lines.push(`   candidate: ${fork.candidate}`);
  lines.push(
    `   downstream: ${fork.downstreamDrift} drifted step(s) after the fork (likely cascade)`,
    `   verdict: ${fork.verdict} \xB7 same ${diff.summary.same} \xB7 arg-drift ${diff.summary["arg-drift"]} \xB7 output-drift ${diff.summary["output-drift"]} \xB7 added ${diff.summary.added} \xB7 removed ${diff.summary.removed}` + (diff.summary["order-drift"] ? ` \xB7 order-drift ${diff.summary["order-drift"]}` : ""),
    `   full diff: forkpoint diff ${safe(aName)} ${safe(bName)} --md`
  );
  return lines.join("\n") + "\n";
}
function mdSafe(s) {
  return s.replace(/[\r\n]+/g, " ").replace(/`/g, "'").replace(/\|/g, "\\|").replace(/\[/g, "\\[").replace(/\]/g, "\\]").slice(0, 300);
}
function diffMarkdown(diff, aName = "baseline", bName = "candidate") {
  const lines = [];
  lines.push(`## Trajectory diff: ${mdSafe(aName)} \u2192 ${mdSafe(bName)}`);
  lines.push("");
  if (diff.firstFork === null) {
    lines.push(`\u2705 **Identical trajectory** (${diff.summary.same} steps). No fork point.`);
  } else {
    const fork = diff.entries[diff.firstFork];
    lines.push(`\u{1F500} **First fork at step ${diff.firstFork}**: \`${mdSafe(fork.label)}\` \u2014 ${fork.status}` + (fork.differingPaths?.length ? ` (differs at ${fork.differingPaths.map((p) => `\`${mdSafe(p)}\``).join(", ")})` : "") + ` [${fork.severity.toUpperCase()}]`);
    lines.push("");
    lines.push(`Verdict: **${diff.verdict}** \xB7 same ${diff.summary.same} \xB7 arg-drift ${diff.summary["arg-drift"]} \xB7 output-drift ${diff.summary["output-drift"]} \xB7 added ${diff.summary.added} \xB7 removed ${diff.summary.removed}` + (diff.summary["order-drift"] ? ` \xB7 order-drift ${diff.summary["order-drift"]}` : "") + (diff.tokenDeltaPct !== null ? ` \xB7 tokens ${diff.tokenDeltaPct >= 0 ? "+" : ""}${diff.tokenDeltaPct}%` : ""));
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
function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function diffReport(diff, a, b) {
  return {
    verdict: diff.verdict,
    firstFork: diff.firstFork,
    summary: diff.summary,
    tokenDeltaPct: diff.tokenDeltaPct,
    baseline: inspectTrace(a),
    candidate: inspectTrace(b),
    entries: diff.entries
  };
}
var XML_ATTR_CAP = 512;
var XML_TEXT_CAP = 4096;
function xmlChars(s) {
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    out += cp === 9 || cp === 10 || cp === 13 || cp >= 32 && cp <= 55295 || cp >= 57344 && cp <= 65533 || cp >= 65536 ? ch : "\uFFFD";
  }
  return out;
}
function truncateCodePoints(s, cap) {
  if (s.length <= cap) return s;
  const pts = Array.from(s);
  if (pts.length <= cap) return s;
  return `${pts.slice(0, cap).join("")}\u2026 [truncated ${pts.length - cap} chars]`;
}
function xmlAttr(s, cap = XML_ATTR_CAP) {
  return truncateCodePoints(xmlChars(s).replace(/[\r\n\t]+/g, " "), cap).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function xmlText(s, cap = XML_TEXT_CAP) {
  return truncateCodePoints(xmlChars(s), cap).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r/g, "&#13;");
}
function diffJunit(report, opts = {}) {
  const failOn = opts.failOn ?? "fatal";
  if (failOn !== "fatal" && failOn !== "warn" && failOn !== "never") {
    throw new Error(`diffJunit: failOn must be fatal|warn|never, got "${String(failOn)}"`);
  }
  const gated = (e) => e.status !== "same" && (failOn === "warn" || failOn === "fatal" && e.severity === "fatal");
  const pathsText3 = (e) => {
    const paths = e.differingPaths ?? [];
    const shown = paths.slice(0, 50).map((p) => truncateCodePoints(xmlChars(p), 200));
    return shown.join(", ") + (paths.length > 50 ? `, \u2026 and ${paths.length - 50} more` : "");
  };
  const detail = (e, step) => [
    `step ${step}: ${e.label} \u2014 ${e.status} [${e.severity}]` + (step === report.firstFork ? " (first fork)" : e.downstream ? " (downstream of first fork)" : ""),
    `baseline step: ${e.aIndex ?? "\u2014"} \xB7 candidate step: ${e.bIndex ?? "\u2014"}`,
    ...(e.differingPaths?.length ?? 0) > 0 ? [`differs at: ${pathsText3(e)}`] : [],
    `verdict: ${report.verdict} \xB7 fail-on: ${failOn}`,
    ...step === report.firstFork ? ["Fix the first fork first; downstream drift is likely cascade."] : e.downstream ? ["Downstream of the first fork \u2014 likely cascade; fix the fork first."] : []
  ];
  const cases = report.entries.map((e, step) => {
    const kind = e.label.split(":", 1)[0];
    const base = {
      name: e.label,
      classname: `agent-forkpoint.${kind === "llm" || kind === "mcp" || kind === "http" ? kind : "step"}`
    };
    if (e.status === "same") return base;
    if (gated(e)) {
      return { ...base, failure: {
        message: `step ${step}: ${e.label} ${e.status} [${e.severity}]` + (step === report.firstFork ? " (first fork)" : "") + ((e.differingPaths?.length ?? 0) > 0 ? ` differs at ${pathsText3(e)}` : ""),
        type: e.status,
        body: detail(e, step).join("\n")
      } };
    }
    return { ...base, systemOut: `Drift below the fail-on gate (fail-on=${failOn}): reported, not failing.
` + detail(e, step).join("\n") };
  });
  if (cases.length === 0) {
    cases.push({
      name: "trajectory (no steps)",
      classname: "agent-forkpoint.trajectory",
      systemOut: "Both trajectories are empty; nothing to compare."
    });
  }
  const failures = cases.filter((c) => c.failure !== void 0).length;
  const counts = `tests="${cases.length}" failures="${failures}" errors="0" skipped="0" time="0"`;
  const properties = [
    ["verdict", report.verdict],
    ["fail-on", failOn],
    ["first-fork", report.firstFork === null ? "none" : String(report.firstFork)],
    ...opts.baselineLabel !== void 0 ? [["baseline", opts.baselineLabel]] : [],
    ...opts.candidateLabel !== void 0 ? [["candidate", opts.candidateLabel]] : [],
    ...report.tokenDeltaPct !== null ? [["token-delta-pct", String(report.tokenDeltaPct)]] : []
  ];
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuites ${counts}>`,
    `  <testsuite name="${xmlAttr(opts.suiteName ?? "agent-forkpoint trajectory diff")}" ${counts}>`,
    `    <properties>`,
    ...properties.map(([k, v]) => `      <property name="${xmlAttr(k)}" value="${xmlAttr(v)}"/>`),
    `    </properties>`
  ];
  for (const c of cases) {
    const open = `    <testcase name="${xmlAttr(c.name)}" classname="${xmlAttr(c.classname)}" time="0"`;
    if (c.failure) {
      lines.push(
        `${open}>`,
        `      <failure message="${xmlAttr(c.failure.message)}" type="${xmlAttr(c.failure.type)}">${xmlText(c.failure.body)}</failure>`,
        `    </testcase>`
      );
    } else if (c.systemOut !== void 0) {
      lines.push(
        `${open}>`,
        `      <system-out>${xmlText(c.systemOut)}</system-out>`,
        `    </testcase>`
      );
    } else {
      lines.push(`${open}/>`);
    }
  }
  lines.push(`  </testsuite>`, `</testsuites>`);
  return lines.join("\n") + "\n";
}
function prettyTruncated(value, cap = 2e3) {
  let text;
  try {
    text = JSON.stringify(redactValue(value), null, 2) ?? "null";
  } catch {
    text = "(unserializable)";
  }
  return text.length > cap ? `${text.slice(0, cap)}
\u2026 [truncated ${text.length - cap} chars]` : text;
}
function diffHtml(diff, a, b, opts = {}) {
  const maxRows = opts.maxRows ?? 2e3;
  const title = opts.title ?? "Trajectory diff";
  const aLabel = opts.baselineLabel ?? a.header.traceId;
  const bLabel = opts.candidateLabel ?? b.header.traceId;
  const shown = diff.entries.map((e, i) => [e, i]).filter(([, i]) => i < maxRows || i === diff.firstFork);
  const hiddenCount = diff.entries.length - shown.length;
  const downstreamCount = diff.entries.filter((e) => e.downstream).length;
  const report = diffReport(diff, a, b);
  const reportJson = JSON.stringify(report, null, 2);
  const embedJson = reportJson.length <= 65536;
  const stat = (k, v) => `<div class="stat"><span class="stat-v">${esc(String(v))}</span><span class="stat-k">${esc(k)}</span></div>`;
  const writeSet = new Set(opts.writeTools ?? []);
  const isWriteEvent = (ev) => ev !== void 0 && ev.kind === "mcp" && ev.tool !== void 0 && (writeSet.has(ev.tool) || WRITE_HINT.test(ev.tool));
  const rows = shown.map(([e, i]) => {
    const isFork = i === diff.firstFork;
    const ea = e.aIndex !== void 0 ? a.events[e.aIndex] : void 0;
    const eb = e.bIndex !== void 0 ? b.events[e.bIndex] : void 0;
    const isWrite = isWriteEvent(ea) || isWriteEvent(eb);
    const forkState = isFork ? "first-fork" : e.downstream ? "downstream" : e.status === "same" ? "same" : "drift";
    const detail = e.status === "same" ? "" : `<details><summary>request / response (redacted)</summary><div class="cols"><div><h4>baseline</h4><pre>${esc(prettyTruncated(ea ? { request: ea.request, response: ea.response, status: ea.status } : null))}</pre></div><div><h4>candidate</h4><pre>${esc(prettyTruncated(eb ? { request: eb.request, response: eb.response, status: eb.status } : null))}</pre></div></div></details>`;
    const search = `${e.label} ${e.status} ${e.severity} ${forkState}${isWrite ? " write" : ""} ${(e.differingPaths ?? []).join(" ")}`.toLowerCase();
    return `<tr tabindex="0" id="row-${i}" class="${e.status === "same" ? "same" : e.severity}${isFork ? " fork" : ""}${e.downstream ? " downstream" : ""}" data-status="${esc(e.status)}" data-severity="${esc(e.severity)}" data-write="${isWrite}" data-fork-state="${forkState}" data-search="${esc(search)}"><td>${i}</td><td><code>${esc(e.label)}</code>${isFork ? ' <span class="badge fork-badge">\u2B05 FIRST FORK</span>' : ""}${isWrite ? ' <span class="badge write-badge">write</span>' : ""}${e.downstream ? ' <span class="badge">downstream</span>' : ""}${detail}</td><td>${esc(e.status)}</td><td><span class="sev sev-${esc(e.severity)}">${esc(e.severity)}</span></td><td>${esc((e.differingPaths ?? []).join(", "))}</td></tr>`;
  }).join("\n");
  const forkEntry = diff.firstFork !== null ? diff.entries[diff.firstFork] : null;
  return `<!doctype html>
<html lang="en"${opts.theme && opts.theme !== "auto" ? ` data-theme="${opts.theme}"` : ""}><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<title>${esc(title)} \u2014 ${esc(diff.verdict)}</title>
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
<p class="sub">Baseline <code>${esc(aLabel)}</code> (${a.events.length} steps) \u2192 candidate <code>${esc(bLabel)}</code> (${b.events.length} steps) \xB7 generated by agent-forkpoint \xB7 self-contained, no external assets</p>
<div class="banner ${esc(diff.verdict)}" role="status"><strong>Verdict: ${esc(diff.verdict)}</strong>${forkEntry && diff.firstFork !== null ? ` \u2014 first fork at step <a href="#row-${diff.firstFork}">${diff.firstFork}</a>: <code>${esc(forkEntry.label)}</code> ${esc(forkEntry.status)} [${esc(forkEntry.severity.toUpperCase())}]` + (forkEntry.differingPaths?.length ? `, differs at ${esc(forkEntry.differingPaths.join(", "))}` : "") + (downstreamCount ? `. ${downstreamCount} downstream step(s) after the fork are likely cascade \u2014 fix the fork first.` : "") : " \u2014 trajectories are identical. No fork point."}</div>
<div class="stats">
${stat("steps", diff.entries.length)}${stat("same", diff.summary.same)}${stat("arg-drift", diff.summary["arg-drift"])}${stat("output-drift", diff.summary["output-drift"])}${stat("added", diff.summary.added)}${stat("removed", diff.summary.removed)}${stat("order-drift", diff.summary["order-drift"])}${stat("tokens \u0394", diff.tokenDeltaPct === null ? "\u2014" : `${diff.tokenDeltaPct >= 0 ? "+" : ""}${diff.tokenDeltaPct}%`)}${stat("candidate tokens", report.candidate.tokens.total)}${stat("candidate errors", report.candidate.byStatus.error + report.candidate.byStatus.aborted)}${report.candidate.byStatus.denied ? stat("candidate denied", report.candidate.byStatus.denied) : ""}
</div>
<noscript><p class="sub">Filters and search need JavaScript; the full report below is readable without it.</p></noscript>
<div class="controls" role="search">
<input type="search" id="q" placeholder="Search tool name / differing path\u2026  ( / to focus )" aria-label="Search steps by tool name or differing path">
<select id="f-status" aria-label="Filter by status"><option value="">all statuses</option>${["same", "arg-drift", "output-drift", "added", "removed", "order-drift"].map((s) => `<option value="${s}">${s}</option>`).join("")}</select>
<select id="f-sev" aria-label="Filter by severity"><option value="">all severities</option><option value="fatal">fatal</option><option value="warn">warn</option><option value="info">info</option></select>
<select id="f-write" aria-label="Filter by write operation"><option value="">write + non-write</option><option value="true">write operations only</option><option value="false">non-write only</option></select>
<select id="f-fork" aria-label="Filter by fork state"><option value="">all fork states</option><option value="first-fork">first fork only</option><option value="downstream">downstream cascade</option><option value="drift">all drift (fork + downstream)</option><option value="same">same only</option></select>
${diff.firstFork !== null ? `<a class="jump" id="jump-fork" href="#row-${diff.firstFork}">\u2B05 jump to first fork (step ${diff.firstFork})</a>` : ""}
<label><input type="checkbox" id="hide-same"> hide same</label>
${downstreamCount ? `<button type="button" id="toggle-cascade" aria-expanded="true">Collapse downstream cascade (${downstreamCount})</button>` : ""}
<button type="button" id="expand-all">Expand all details</button>
<button type="button" id="collapse-all">Collapse details</button>
<button type="button" id="theme" aria-label="Toggle color theme">\u25D0 theme</button>
<span class="sub" id="count" aria-live="polite"></span>
</div>
<p class="sub">Keyboard: <span class="kbd">/</span> search \xB7 <span class="kbd">j</span>/<span class="kbd">k</span> move between rows \xB7 <span class="kbd">Enter</span> expand row details${diff.firstFork !== null ? ` \xB7 <span class="kbd">f</span> jump to first fork` : ""}</p>
<table><thead><tr><th>#</th><th>step</th><th>status</th><th>severity</th><th>differing paths</th></tr></thead>
<tbody>
${rows}
</tbody></table>
<p class="sub" id="no-rows" hidden>No rows match the current filters.</p>
${hiddenCount > 0 ? `<p class="sub">\u2026 ${hiddenCount} more row(s) not rendered (maxRows=${maxRows}); use --json / diffReport for the full entry list.</p>` : ""}
${embedJson ? `<details id="json-report"><summary>JSON report (diffReport \u2014 same shape as <code>forkpoint diff --json</code>)</summary><p><button type="button" id="copy-json">Copy JSON</button> <span class="sub" id="copy-status" aria-live="polite"></span></p><pre id="json-report-body">${esc(reportJson)}</pre></details>` : `<p class="sub">JSON report omitted from this page (${reportJson.length} chars); use <code>forkpoint diff --json</code>.</p>`}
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
function done(ok){status.textContent=ok?"copied":"copy failed \u2014 select the text manually";}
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
</body></html>
`;
}

// src/matrix.ts
function matrixReport(baseline, candidates) {
  return candidates.map(({ label: label2, trace }) => {
    const diff = diffTraces(baseline, trace);
    const fork = diff.firstFork === null ? void 0 : diff.entries[diff.firstFork];
    return {
      label: label2,
      verdict: diff.verdict,
      firstFork: diff.firstFork,
      firstForkLabel: fork ? `${fork.label} (${fork.status})` : null,
      summary: diff.summary,
      tokens: trace.events.reduce(
        (s, e) => s + (e.usage?.inputTokens ?? 0) + (e.usage?.outputTokens ?? 0),
        0
      ),
      tokenDeltaPct: diff.tokenDeltaPct
    };
  });
}
function matrixMarkdown(rows, baselineLabel = "baseline") {
  const icon = (v) => v === "identical" ? "\u2705" : v === "fatal-drift" ? "\u{1F6D1}" : "\u26A0\uFE0F";
  const lines = [
    `## Trajectory matrix vs \`${mdSafe(baselineLabel)}\``,
    "",
    "| variant | verdict | first fork | drift steps | tokens | \u0394 tokens |",
    "|---|---|---|---|---|---|"
  ];
  for (const r of rows) {
    const driftSteps = r.summary["arg-drift"] + r.summary["output-drift"] + r.summary.added + r.summary.removed + r.summary["order-drift"];
    lines.push(
      `| ${mdSafe(r.label)} | ${icon(r.verdict)} ${r.verdict} | ${r.firstFork === null ? "\u2014" : `#${r.firstFork} ${mdSafe(r.firstForkLabel ?? "")}`} | ${driftSteps} | ${r.tokens} | ${r.tokenDeltaPct === null ? "\u2014" : `${r.tokenDeltaPct >= 0 ? "+" : ""}${r.tokenDeltaPct.toFixed(1)}%`} |`
    );
  }
  lines.push("", "_Warn-only by default: matrix reds are sampling signals, not a gate._", "");
  return lines.join("\n");
}
function escHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function matrixHtml(rows, baselineLabel = "baseline") {
  const body = rows.map((r) => {
    const drift = r.summary["arg-drift"] + r.summary["output-drift"] + r.summary.added + r.summary.removed + r.summary["order-drift"];
    const search = `${r.label} ${r.verdict} ${r.firstForkLabel ?? ""}`.toLowerCase();
    return `<tr class="${escHtml(r.verdict)}" data-search="${escHtml(search)}" data-label="${escHtml(r.label)}" data-verdict="${escHtml(r.verdict)}" data-fork="${r.firstFork ?? ""}" data-drift="${drift}" data-tokens="${r.tokens}" data-delta="${r.tokenDeltaPct ?? ""}"><td><code>${escHtml(r.label)}</code></td><td>${escHtml(r.verdict)}</td><td>${r.firstFork === null ? "\u2014" : `#${r.firstFork} ${escHtml(r.firstForkLabel ?? "")}`}</td><td>${drift}</td><td>${r.tokens}</td><td>${r.tokenDeltaPct === null ? "\u2014" : `${r.tokenDeltaPct >= 0 ? "+" : ""}${r.tokenDeltaPct.toFixed(1)}%`}</td></tr>`;
  }).join("\n");
  const counts = {
    identical: rows.filter((r) => r.verdict === "identical").length,
    drift: rows.filter((r) => r.verdict === "drift").length,
    fatal: rows.filter((r) => r.verdict === "fatal-drift").length
  };
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Trajectory matrix \u2014 ${escHtml(baselineLabel)}</title>
<style>
:root{--bg:#fff;--fg:#1a1d21;--muted:#5b6470;--border:#d6dce2;--card:#f4f6f8;--code:#0b5cad;--focus:#0b5cad}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#0d1117;--fg:#e6edf3;--muted:#9aa7b4;--border:#30363d;--card:#161b22;--code:#79c0ff;--focus:#79c0ff}}
:root[data-theme="dark"]{--bg:#0d1117;--fg:#e6edf3;--muted:#9aa7b4;--border:#30363d;--card:#161b22;--code:#79c0ff;--focus:#79c0ff}
*{box-sizing:border-box}body{font-family:system-ui,-apple-system,sans-serif;margin:0 auto;max-width:900px;padding:1.5rem 1rem;background:var(--bg);color:var(--fg);line-height:1.45}
table{border-collapse:collapse;width:100%}td,th{border:1px solid var(--border);padding:.45rem .6rem;text-align:left}
th button{all:unset;cursor:pointer;font-weight:650}th button:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
tr.fatal-drift{background:#fdecec}tr.drift{background:#fff4d6}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) tr.fatal-drift{background:#3d1418}:root:not([data-theme="light"]) tr.drift{background:#33270a}}
:root[data-theme="dark"] tr.fatal-drift{background:#3d1418}:root[data-theme="dark"] tr.drift{background:#33270a}
code{color:var(--code);word-break:break-all}.sub{color:var(--muted)}
.controls{display:flex;flex-wrap:wrap;gap:.6rem;align-items:center;margin:1rem 0}
.controls input[type=search]{flex:1 1 12rem;padding:.45rem .6rem;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg)}
.controls button{padding:.45rem .6rem;border:1px solid var(--border);border-radius:6px;background:var(--card);color:var(--fg);cursor:pointer}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
[hidden]{display:none!important}
@media print{.controls{display:none}}
</style></head>
<body><h1>Trajectory matrix</h1>
<p class="sub">Baseline <code>${escHtml(baselineLabel)}</code> \xB7 ${rows.length} variant(s): ${counts.identical} identical \xB7 ${counts.drift} drift \xB7 ${counts.fatal} fatal-drift \xB7 warn-only by default: matrix reds are sampling signals, not a gate.</p>
<div class="controls" role="search">
<input type="search" id="q" placeholder="Filter variants\u2026" aria-label="Filter variants">
<button type="button" id="theme" aria-label="Toggle color theme">\u25D0 theme</button>
<span class="sub" id="count" aria-live="polite"></span>
</div>
<table><thead><tr>${[["label", "variant"], ["verdict", "verdict"], ["fork", "first fork"], ["drift", "drift steps"], ["tokens", "tokens"], ["delta", "\u0394 tokens"]].map(([k, label2]) => `<th aria-sort="none"><button type="button" data-sort="${k}">${label2} \u2195</button></th>`).join("")}</tr></thead>
<tbody>
${body}
</tbody></table>
<script>
(function(){
"use strict";
var tbody=document.querySelector("tbody");
var rows=[].slice.call(tbody.querySelectorAll("tr"));
var q=document.getElementById("q"),count=document.getElementById("count");
function apply(){var needle=q.value.trim().toLowerCase(),n=0;
rows.forEach(function(r){var show=!needle||r.dataset.search.indexOf(needle)>=0;
r.hidden=!show;if(show)n++;});
count.textContent=n+" / "+rows.length+" variants";}
q.addEventListener("input",apply);
var dir={};
document.querySelectorAll("[data-sort]").forEach(function(btn){
btn.addEventListener("click",function(){
var key=btn.dataset.sort;dir[key]=dir[key]==="asc"?"desc":"asc";
var numeric=key!=="label"&&key!=="verdict";
rows.sort(function(x,y){
var a=x.dataset[key],b=y.dataset[key];
var cmp=numeric?((a===""?Infinity:Number(a))-(b===""?Infinity:Number(b))):String(a).localeCompare(String(b));
return dir[key]==="asc"?cmp:-cmp;});
rows.forEach(function(r){tbody.appendChild(r);});
document.querySelectorAll("th").forEach(function(th){th.setAttribute("aria-sort","none");});
btn.closest("th").setAttribute("aria-sort",dir[key]==="asc"?"ascending":"descending");
btn.textContent=btn.textContent.replace(/[\u2195\u2191\u2193]$/,"")+(dir[key]==="asc"?"\u2191":"\u2193");
});});
document.getElementById("theme").addEventListener("click",function(){
var cur=document.documentElement.getAttribute("data-theme");
var dark=cur?cur==="dark":window.matchMedia("(prefers-color-scheme: dark)").matches;
document.documentElement.setAttribute("data-theme",dark?"light":"dark");});
apply();
})();
</script>
</body></html>
`;
}
function matrixJunit(rows, opts = {}) {
  const failOn = opts.failOn ?? "never";
  if (failOn !== "fatal" && failOn !== "warn" && failOn !== "never") {
    throw new Error(`matrixJunit: failOn must be fatal|warn|never, got "${String(failOn)}"`);
  }
  const gated = (r) => failOn === "warn" ? r.verdict !== "identical" : failOn === "fatal" ? r.verdict === "fatal-drift" : false;
  const detail = (r) => {
    const driftSteps = r.summary["arg-drift"] + r.summary["output-drift"] + r.summary.added + r.summary.removed + r.summary["order-drift"];
    const candidate = opts.candidateLabels?.[r.label];
    return [
      `variant: ${r.label}`,
      ...typeof candidate === "string" ? [`candidate: ${candidate}`] : [],
      `verdict: ${r.verdict} \xB7 fail-on: ${failOn}`,
      r.firstFork === null ? "first fork: none" : `first fork: #${r.firstFork}${r.firstForkLabel ? ` ${r.firstForkLabel}` : ""}`,
      `drift steps: ${driftSteps} (same ${r.summary.same} \xB7 arg-drift ${r.summary["arg-drift"]} \xB7 output-drift ${r.summary["output-drift"]} \xB7 added ${r.summary.added} \xB7 removed ${r.summary.removed} \xB7 order-drift ${r.summary["order-drift"]})`,
      `tokens: ${r.tokens} \xB7 \u0394 tokens: ` + (r.tokenDeltaPct === null || !Number.isFinite(r.tokenDeltaPct) ? "\u2014" : `${r.tokenDeltaPct >= 0 ? "+" : ""}${r.tokenDeltaPct.toFixed(1)}%`)
    ];
  };
  const cases = rows.map((r) => {
    if (gated(r)) {
      return { name: r.label, failure: {
        message: `${r.label}: ${r.verdict}` + (r.firstFork === null ? "" : `, first fork #${r.firstFork}${r.firstForkLabel ? ` ${r.firstForkLabel}` : ""}`),
        type: r.verdict,
        body: detail(r).join("\n")
      } };
    }
    return { name: r.label, systemOut: r.verdict === "identical" ? `Identical to baseline.
${detail(r).join("\n")}` : `Drift below the fail-on gate (fail-on=${failOn}): reported, not failing.
` + detail(r).join("\n") };
  });
  if (cases.length === 0) {
    cases.push({
      name: "matrix (no variants)",
      systemOut: "No variants to compare against the baseline."
    });
  }
  const failures = cases.filter((c) => c.failure !== void 0).length;
  const counts = `tests="${cases.length}" failures="${failures}" errors="0" skipped="0" time="0"`;
  const properties = [
    ["fail-on", failOn],
    ...opts.baselineLabel !== void 0 ? [["baseline", opts.baselineLabel]] : [],
    ["variants", String(rows.length)],
    ["identical", String(rows.filter((r) => r.verdict === "identical").length)],
    ["drift", String(rows.filter((r) => r.verdict === "drift").length)],
    ["fatal-drift", String(rows.filter((r) => r.verdict === "fatal-drift").length)]
  ];
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuites ${counts}>`,
    `  <testsuite name="${xmlAttr(opts.suiteName ?? "agent-forkpoint trajectory matrix")}" ${counts}>`,
    `    <properties>`,
    ...properties.map(([k, v]) => `      <property name="${xmlAttr(k)}" value="${xmlAttr(v)}"/>`),
    `    </properties>`
  ];
  for (const c of cases) {
    const open = `    <testcase name="${xmlAttr(c.name)}" classname="agent-forkpoint.matrix" time="0"`;
    if (c.failure) {
      lines.push(
        `${open}>`,
        `      <failure message="${xmlAttr(c.failure.message)}" type="${xmlAttr(c.failure.type)}">${xmlText(c.failure.body)}</failure>`,
        `    </testcase>`
      );
    } else {
      lines.push(
        `${open}>`,
        `      <system-out>${xmlText(c.systemOut ?? "")}</system-out>`,
        `    </testcase>`
      );
    }
  }
  lines.push(`  </testsuite>`, `</testsuites>`);
  return lines.join("\n") + "\n";
}

// src/github.ts
var GITHUB_ANNOTATION_CAP = 20;
function checkedFailOn(failOn, fallback, who) {
  const v = failOn ?? fallback;
  if (v !== "fatal" && v !== "warn" && v !== "never") {
    throw new Error(`${who}: failOn must be fatal|warn|never, got "${String(v)}"`);
  }
  return v;
}
function checkedCap(max, who) {
  const v = max ?? GITHUB_ANNOTATION_CAP;
  if (!Number.isInteger(v) || v < 1) {
    throw new Error(`${who}: maxAnnotations must be a positive integer, got "${String(v)}"`);
  }
  return v;
}
function truncateCodePoints2(s, cap) {
  if (s.length <= cap) return s;
  const pts = Array.from(s);
  if (pts.length <= cap) return s;
  return `${pts.slice(0, cap).join("")}\u2026 [truncated ${pts.length - cap} chars]`;
}
function sanitize(s) {
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp >= 55296 && cp <= 57343) out += "\uFFFD";
    else if (cp < 32 && cp !== 9 && cp !== 10 && cp !== 13 || cp >= 127 && cp <= 159) out += "?";
    else out += ch;
  }
  return out;
}
function escapeData(s) {
  return sanitize(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}
function escapeProperty(s) {
  return escapeData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
}
function annotation(level, title, message) {
  return `::${level} title=${escapeProperty(truncateCodePoints2(title, 200))}::` + escapeData(message);
}
var LABEL_CAP = 200;
var PATH_CAP = 120;
var MAX_PATHS_SHOWN = 10;
function pathsText(e) {
  const paths = e.differingPaths ?? [];
  const shown = paths.slice(0, MAX_PATHS_SHOWN).map((p) => truncateCodePoints2(p, PATH_CAP));
  return shown.join(", ") + (paths.length > MAX_PATHS_SHOWN ? `, \u2026 and ${paths.length - MAX_PATHS_SHOWN} more` : "");
}
function diffGithubAnnotations(report, opts = {}) {
  const failOn = checkedFailOn(opts.failOn, "fatal", "diffGithubAnnotations");
  const cap = checkedCap(opts.maxAnnotations, "diffGithubAnnotations");
  const gated = (e) => e.status !== "same" && (failOn === "warn" || failOn === "fatal" && e.severity === "fatal");
  if (report.firstFork === null) {
    const where = opts.baselineLabel !== void 0 || opts.candidateLabel !== void 0 ? `${truncateCodePoints2(opts.baselineLabel ?? "baseline", LABEL_CAP)} \u2192 ${truncateCodePoints2(opts.candidateLabel ?? "candidate", LABEL_CAP)}: ` : "";
    return annotation(
      "notice",
      "forkpoint: identical trajectory",
      `${where}no fork \u2014 ${report.summary.same} step(s) identical, verdict identical (fail-on: ${failOn}).`
    ) + "\n";
  }
  const drifted = report.entries.map((entry, step) => ({ entry, step })).filter(({ entry }) => entry.status !== "same");
  const rank = ({ entry, step }) => step === report.firstFork ? 0 : gated(entry) ? 1 : 2;
  const kept = [...drifted].sort((x, y) => rank(x) - rank(y) || x.step - y.step).slice(0, cap).sort((x, y) => x.step - y.step);
  const omitted = drifted.length - kept.length;
  const lines = kept.map(({ entry: e, step }) => {
    const isFork = step === report.firstFork;
    const title = isFork ? `forkpoint first fork: ${e.status} [${e.severity}]` : `forkpoint drift: ${e.status} [${e.severity}]${e.downstream ? " (downstream)" : ""}`;
    const parts = [
      `step ${step}: ${truncateCodePoints2(e.label, LABEL_CAP)} \u2014 ${e.status} [${e.severity}]` + (isFork ? " (first fork)" : e.downstream ? " (downstream of first fork)" : ""),
      ...(e.differingPaths?.length ?? 0) > 0 ? [`differs at: ${pathsText(e)}`] : [],
      `baseline step: ${e.aIndex ?? "\u2014"} \xB7 candidate step: ${e.bIndex ?? "\u2014"}`,
      ...isFork ? [`verdict: ${report.verdict} \xB7 fail-on: ${failOn} \xB7 first fork at step ${report.firstFork}; fix the first fork first, downstream drift is likely cascade`] : []
    ];
    return annotation(gated(e) ? "error" : "warning", title, parts.join("; ") + ".");
  });
  if (omitted > 0) {
    const keptSteps = new Set(kept.map(({ step }) => step));
    const rest = drifted.filter(({ step }) => !keptSteps.has(step));
    const bySeverity = (sev) => rest.filter(({ entry }) => entry.severity === sev).length;
    const gatedOmitted = rest.some(({ entry }) => gated(entry));
    lines.push(annotation(
      gatedOmitted ? "error" : "warning",
      "forkpoint: more drift not annotated",
      `${omitted} more drifted step(s) not annotated (cap ${cap}): ${bySeverity("fatal")} fatal \xB7 ${bySeverity("warn")} warn \xB7 ${bySeverity("info")} info; first fork at step ${report.firstFork}, verdict ${report.verdict} (fail-on: ${failOn}). Run forkpoint diff --md or --json for the full list.`
    ));
  }
  return lines.join("\n") + "\n";
}
function matrixGithubAnnotations(rows, opts = {}) {
  const failOn = checkedFailOn(opts.failOn, "never", "matrixGithubAnnotations");
  const cap = checkedCap(opts.maxAnnotations, "matrixGithubAnnotations");
  const gated = (r) => failOn === "warn" ? r.verdict !== "identical" : failOn === "fatal" ? r.verdict === "fatal-drift" : false;
  const drifted = rows.map((row, index) => ({ row, index })).filter(({ row }) => row.verdict !== "identical");
  if (drifted.length === 0) {
    const where = opts.baselineLabel !== void 0 ? ` vs ${truncateCodePoints2(opts.baselineLabel, LABEL_CAP)}` : "";
    return annotation(
      "notice",
      "forkpoint matrix: no drift",
      rows.length === 0 ? `no variants to compare${where} (fail-on: ${failOn}).` : `all ${rows.length} variant(s) identical to baseline${where} (fail-on: ${failOn}).`
    ) + "\n";
  }
  const kept = [...drifted].sort((x, y) => Number(gated(y.row)) - Number(gated(x.row)) || x.index - y.index).slice(0, cap).sort((x, y) => x.index - y.index);
  const omitted = drifted.length - kept.length;
  const lines = kept.map(({ row: r }) => {
    const driftSteps = r.summary["arg-drift"] + r.summary["output-drift"] + r.summary.added + r.summary.removed + r.summary["order-drift"];
    const candidate = opts.candidateLabels?.[r.label];
    const parts = [
      `variant ${truncateCodePoints2(r.label, LABEL_CAP)}: ${r.verdict}`,
      ...typeof candidate === "string" ? [`candidate: ${truncateCodePoints2(candidate, LABEL_CAP)}`] : [],
      r.firstFork === null ? "first fork: none" : `first fork: step ${r.firstFork}` + (r.firstForkLabel ? ` ${truncateCodePoints2(r.firstForkLabel, LABEL_CAP)}` : ""),
      `drift steps: ${driftSteps} (same ${r.summary.same} \xB7 arg-drift ${r.summary["arg-drift"]} \xB7 output-drift ${r.summary["output-drift"]} \xB7 added ${r.summary.added} \xB7 removed ${r.summary.removed} \xB7 order-drift ${r.summary["order-drift"]})`,
      `tokens: ${r.tokens} \xB7 \u0394 tokens: ` + (r.tokenDeltaPct === null || !Number.isFinite(r.tokenDeltaPct) ? "\u2014" : `${r.tokenDeltaPct >= 0 ? "+" : ""}${r.tokenDeltaPct.toFixed(1)}%`),
      `fail-on: ${failOn}`
    ];
    return annotation(
      gated(r) ? "error" : "warning",
      `forkpoint matrix: ${r.verdict} variant`,
      parts.join("; ") + "."
    );
  });
  if (omitted > 0) {
    const keptIdx = new Set(kept.map(({ index }) => index));
    const rest = drifted.filter(({ index }) => !keptIdx.has(index));
    const gatedOmitted = rest.some(({ row }) => gated(row));
    lines.push(annotation(
      gatedOmitted ? "error" : "warning",
      "forkpoint matrix: more variants not annotated",
      `${omitted} more drifted variant(s) not annotated (cap ${cap}): ${rest.filter(({ row }) => row.verdict === "fatal-drift").length} fatal-drift \xB7 ${rest.filter(({ row }) => row.verdict === "drift").length} drift (fail-on: ${failOn}). Run forkpoint matrix --json for the full table.`
    ));
  }
  return lines.join("\n") + "\n";
}

// src/sarif.ts
function checkedFailOn2(failOn, fallback, who) {
  const v = failOn ?? fallback;
  if (v !== "fatal" && v !== "warn" && v !== "never") {
    throw new Error(`${who}: failOn must be fatal|warn|never, got "${String(v)}"`);
  }
  return v;
}
var SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
function checkedToolVersion(v, who) {
  if (v === void 0) return void 0;
  if (!SEMVER.test(v)) {
    throw new Error(`${who}: toolVersion must be a semantic version, got "${v}"`);
  }
  return v;
}
function checkedCategory(v, who) {
  if (v === void 0) return void 0;
  if (v.length === 0 || /[\u0000-\u001f\u007f-\u009f]/.test(v)) {
    throw new Error(`${who}: category must be a non-empty string without control characters`);
  }
  return v.endsWith("/") ? v : `${v}/`;
}
function truncateCodePoints3(s, cap) {
  if (s.length <= cap) return s;
  const pts = Array.from(s);
  if (pts.length <= cap) return s;
  return `${pts.slice(0, cap).join("")}\u2026 [truncated ${pts.length - cap} chars]`;
}
function clean(s, cap) {
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp >= 55296 && cp <= 57343) out += "\uFFFD";
    else if (cp < 32 || cp >= 127 && cp <= 159) out += " ";
    else out += ch;
  }
  return truncateCodePoints3(out, cap);
}
var LABEL_CAP2 = 200;
var PATH_CAP2 = 120;
var MAX_PATHS_SHOWN2 = 10;
function artifactUri(label2, fallback) {
  let p = (label2 ?? "").trim().replace(/\\/g, "/");
  while (p.startsWith("./")) p = p.slice(2);
  if (p === "" || p === ".") return fallback;
  return p.split("/").map((seg) => encodeURIComponent(clean(seg, 1024))).join("/");
}
var RULES = [
  {
    id: "forkpoint/arg-drift",
    name: "TrajectoryArgDrift",
    short: "Agent step changed its request or tool-call arguments",
    full: "A trajectory step's request (LLM prompt/model/params or MCP tool-call arguments) differs from the baseline cassette at the aligned step.",
    help: "Fix the first fork first; downstream drift is likely cascade. Re-run `forkpoint diff <baseline> <candidate> --md` for the full diff, or `forkpoint fork` for the first divergence only. If the change is intended, review it and promote the candidate with `forkpoint accept`."
  },
  {
    id: "forkpoint/output-drift",
    name: "TrajectoryOutputDrift",
    short: "Agent step returned a different response",
    full: "A trajectory step sent the same request as the baseline but the recorded response (or event status) differs.",
    help: "Same request, different response \u2014 output moved. Check whether the tool/model behind this step changed, then fix the first fork first; downstream drift is likely cascade."
  },
  {
    id: "forkpoint/added",
    name: "TrajectoryAddedStep",
    short: "Candidate trajectory took an extra step",
    full: "The candidate trajectory contains a step with no counterpart in the baseline cassette.",
    help: "The candidate took an extra step here. If it is a write tool, treat it as fatal until reviewed; if intended, promote the candidate with `forkpoint accept` after review."
  },
  {
    id: "forkpoint/removed",
    name: "TrajectoryRemovedStep",
    short: "Candidate trajectory skipped a baseline step",
    full: "A baseline step has no counterpart in the candidate trajectory \u2014 the agent skipped it.",
    help: "The candidate skipped this step. If it was a write tool, treat it as fatal until reviewed; if intended, promote the candidate with `forkpoint accept` after review."
  },
  {
    id: "forkpoint/order-drift",
    name: "TrajectoryOrderDrift",
    short: "Agent steps executed in a different order",
    full: "Aligned trajectory steps changed their relative order (outside an explicitly marked parallel group).",
    help: "Order can carry write-then-read semantics. Pin identity with callId / parallel groups if the reordering is benign concurrency, otherwise fix the first fork first."
  },
  {
    id: "forkpoint/matrix-variant-drift",
    name: "TrajectoryMatrixVariantDrift",
    short: "Matrix variant trajectory drifted from the baseline",
    full: "A multi-variant matrix candidate (model/prompt variant recorded with frozen tools) forked from the baseline trajectory.",
    help: "Matrix reds are sampling signals, not a deterministic gate: re-run the variant, and use `forkpoint diff <baseline> <candidate> --md` for the step-level diff. The deterministic gate remains strict-replay / `forkpoint diff`."
  }
];
function ruleIndex(id) {
  return RULES.findIndex((r) => r.id === id);
}
function sarifLog(results, runProperties, toolVersion, category) {
  const log = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [{
      tool: {
        driver: {
          name: "agent-forkpoint",
          ...toolVersion !== void 0 ? { semanticVersion: toolVersion } : {},
          informationUri: "https://github.com/guanyy07/agent-forkpoint",
          rules: RULES.map((r) => ({
            id: r.id,
            name: r.name,
            shortDescription: { text: r.short },
            fullDescription: { text: r.full },
            help: {
              text: r.help,
              markdown: `${r.help}

See [SARIF reporting in the agent-forkpoint README](https://github.com/guanyy07/agent-forkpoint#sarif-for-code-scanning).`
            },
            defaultConfiguration: { level: "warning" },
            properties: {
              tags: ["agent-forkpoint", "trajectory-drift"],
              precision: "high",
              "problem.severity": "warning"
            }
          }))
        }
      },
      ...category !== void 0 ? { automationDetails: { id: category } } : {},
      results,
      properties: runProperties
    }]
  };
  return JSON.stringify(log, null, 2) + "\n";
}
function location(uri) {
  return [{
    physicalLocation: {
      artifactLocation: { uri },
      region: { startLine: 1, startColumn: 1, endColumn: 2 }
    }
  }];
}
function partialFingerprints(seed) {
  const hash = sha256(seed);
  return { primaryLocationLineHash: hash, "forkpoint/v1": hash };
}
function pathsText2(e) {
  const paths = e.differingPaths ?? [];
  const shown = paths.slice(0, MAX_PATHS_SHOWN2).map((p) => clean(p, PATH_CAP2));
  return shown.join(", ") + (paths.length > MAX_PATHS_SHOWN2 ? `, \u2026 and ${paths.length - MAX_PATHS_SHOWN2} more` : "");
}
function diffSarif(report, opts = {}) {
  const failOn = checkedFailOn2(opts.failOn, "fatal", "diffSarif");
  const toolVersion = checkedToolVersion(opts.toolVersion, "diffSarif");
  const category = checkedCategory(opts.category, "diffSarif");
  const gated = (e) => e.status !== "same" && (failOn === "warn" || failOn === "fatal" && e.severity === "fatal");
  const uri = artifactUri(opts.candidateLabel, "candidate.jsonl");
  const seen = /* @__PURE__ */ new Map();
  const results = report.entries.map((entry, step) => ({ entry, step })).filter(({ entry }) => entry.status !== "same").map(({ entry: e, step }) => {
    const ruleId = `forkpoint/${e.status}`;
    const paths = (e.differingPaths ?? []).slice(0, MAX_PATHS_SHOWN2).map((p) => clean(p, PATH_CAP2));
    const seedBase = ["diff", ruleId, e.label, ...e.differingPaths ?? []].join("\0");
    const occurrence = seen.get(seedBase) ?? 0;
    seen.set(seedBase, occurrence + 1);
    const isFork = step === report.firstFork;
    const message = `Step ${step}: ${clean(e.label, LABEL_CAP2)} \u2014 ${e.status} [${e.severity}]${isFork ? " (first fork)" : e.downstream ? " (downstream of first fork)" : ""}.${paths.length > 0 ? ` Differs at: ${pathsText2(e)}.` : ""} Baseline step: ${e.aIndex ?? "\u2014"} \xB7 candidate step: ${e.bIndex ?? "\u2014"}. Verdict: ${report.verdict} \xB7 fail-on: ${failOn}.` + (isFork ? " Fix the first fork first; downstream drift is likely cascade." : e.downstream ? " Downstream of the first fork \u2014 likely cascade; fix the fork first." : "");
    return {
      ruleId,
      ruleIndex: ruleIndex(ruleId),
      level: gated(e) ? "error" : "warning",
      message: { text: message },
      locations: location(uri),
      partialFingerprints: partialFingerprints(`${seedBase}\0${occurrence}`),
      properties: {
        "forkpoint/step": step,
        "forkpoint/status": e.status,
        "forkpoint/severity": e.severity,
        "forkpoint/firstFork": isFork,
        "forkpoint/downstream": e.downstream,
        ...e.aIndex !== void 0 ? { "forkpoint/baselineStep": e.aIndex } : {},
        ...e.bIndex !== void 0 ? { "forkpoint/candidateStep": e.bIndex } : {},
        ...paths.length > 0 ? { "forkpoint/differingPaths": paths } : {}
      }
    };
  });
  return sarifLog(results, {
    "forkpoint/verdict": report.verdict,
    "forkpoint/failOn": failOn,
    "forkpoint/firstFork": report.firstFork,
    "forkpoint/summary": report.summary,
    ...report.tokenDeltaPct !== null ? { "forkpoint/tokenDeltaPct": report.tokenDeltaPct } : {},
    ...opts.baselineLabel !== void 0 ? { "forkpoint/baseline": clean(opts.baselineLabel, LABEL_CAP2) } : {},
    ...opts.candidateLabel !== void 0 ? { "forkpoint/candidate": clean(opts.candidateLabel, LABEL_CAP2) } : {}
  }, toolVersion, category);
}
function matrixSarif(rows, opts = {}) {
  const failOn = checkedFailOn2(opts.failOn, "never", "matrixSarif");
  const toolVersion = checkedToolVersion(opts.toolVersion, "matrixSarif");
  const category = checkedCategory(opts.category, "matrixSarif");
  const gated = (r) => failOn === "warn" ? r.verdict !== "identical" : failOn === "fatal" ? r.verdict === "fatal-drift" : false;
  const ruleId = "forkpoint/matrix-variant-drift";
  const results = rows.filter((r) => r.verdict !== "identical").map((r) => {
    const candidate = opts.candidateLabels?.[r.label];
    const uri = artifactUri(
      typeof candidate === "string" ? candidate : void 0,
      `agent-forkpoint/${encodeURIComponent(clean(r.label, LABEL_CAP2))}.jsonl`
    );
    const driftSteps = r.summary["arg-drift"] + r.summary["output-drift"] + r.summary.added + r.summary.removed + r.summary["order-drift"];
    const message = `Variant ${clean(r.label, LABEL_CAP2)}: ${r.verdict}.` + (r.firstFork === null ? " First fork: none." : ` First fork: step ${r.firstFork}${r.firstForkLabel ? ` ${clean(r.firstForkLabel, LABEL_CAP2)}` : ""}.`) + ` Drift steps: ${driftSteps} (same ${r.summary.same} \xB7 arg-drift ${r.summary["arg-drift"]} \xB7 output-drift ${r.summary["output-drift"]} \xB7 added ${r.summary.added} \xB7 removed ${r.summary.removed} \xB7 order-drift ${r.summary["order-drift"]}). Tokens: ${r.tokens} \xB7 \u0394 tokens: ` + (r.tokenDeltaPct === null || !Number.isFinite(r.tokenDeltaPct) ? "\u2014" : `${r.tokenDeltaPct >= 0 ? "+" : ""}${r.tokenDeltaPct.toFixed(1)}%`) + `. Fail-on: ${failOn}.`;
    return {
      ruleId,
      ruleIndex: ruleIndex(ruleId),
      level: gated(r) ? "error" : "warning",
      message: { text: message },
      locations: location(uri),
      // Variant label is the identity (matrix rows are keyed by it);
      // first-fork label/paths are detail that may move as the
      // variant evolves without reopening the alert.
      partialFingerprints: partialFingerprints(
        ["matrix", ruleId, r.label].join("\0")
      ),
      properties: {
        "forkpoint/variant": clean(r.label, LABEL_CAP2),
        "forkpoint/verdict": r.verdict,
        "forkpoint/firstFork": r.firstFork,
        ...r.firstForkLabel !== null ? { "forkpoint/firstForkLabel": clean(r.firstForkLabel, LABEL_CAP2) } : {},
        "forkpoint/driftSteps": driftSteps,
        "forkpoint/tokens": r.tokens,
        ...r.tokenDeltaPct !== null && Number.isFinite(r.tokenDeltaPct) ? { "forkpoint/tokenDeltaPct": r.tokenDeltaPct } : {}
      }
    };
  });
  return sarifLog(results, {
    "forkpoint/failOn": failOn,
    "forkpoint/variants": rows.length,
    "forkpoint/identical": rows.filter((r) => r.verdict === "identical").length,
    "forkpoint/drift": rows.filter((r) => r.verdict === "drift").length,
    "forkpoint/fatalDrift": rows.filter((r) => r.verdict === "fatal-drift").length,
    ...opts.baselineLabel !== void 0 ? { "forkpoint/baseline": clean(opts.baselineLabel, LABEL_CAP2) } : {}
  }, toolVersion, category);
}

// src/otel.ts
var attrs = (entries) => entries.filter(([, v]) => v !== void 0).map(([key, v]) => ({
  key,
  value: typeof v === "string" ? { stringValue: v } : typeof v === "boolean" ? { boolValue: v } : { intValue: String(Math.trunc(v)) }
}));
function hexId(seed, chars) {
  const hex = sha256(seed).slice(0, chars);
  return /^0+$/.test(hex) ? `${hex.slice(0, -1)}1` : hex;
}
var OPERATION = {
  llm: "chat",
  mcp: "execute_tool",
  http: "http"
};
function spanName(e) {
  if (e.kind === "mcp") return `execute_tool ${e.tool ?? "unknown"}`;
  if (e.kind === "llm") return `chat ${e.model ?? "unknown"}`;
  return "http";
}
function traceToOtlp(trace, opts = {}) {
  const traceId = hexId(`trace:${trace.header.traceId}`, 32);
  const rootId = hexId(`root:${trace.header.traceId}`, 16);
  const baseMs = Date.parse(trace.header.createdAt);
  const base = Number.isFinite(baseMs) ? baseMs : 0;
  const nano = (ms) => String(BigInt(Math.round(ms)) * 1000000n);
  const ordered = [...trace.events].sort(
    (a, b) => (a.startSeq ?? a.seq) - (b.startSeq ?? b.seq)
  );
  let cursor = base;
  const placed = ordered.map((e) => {
    const start = cursor;
    const duration = Number.isFinite(e.durationMs) ? Math.max(0, e.durationMs) : 0;
    cursor = start + duration;
    return { e, start, end: cursor };
  });
  const scopeIds = /* @__PURE__ */ new Map();
  for (const { e } of placed)
    if (e.parentId !== void 0 && !scopeIds.has(e.parentId))
      scopeIds.set(e.parentId, hexId(`scope:${trace.header.traceId}:${e.parentId}`, 16));
  const spans = [{
    traceId,
    spanId: rootId,
    name: "agent.run",
    kind: 1,
    // INTERNAL
    startTimeUnixNano: nano(base),
    endTimeUnixNano: nano(Math.max(cursor, base)),
    attributes: attrs([
      ["forkpoint.trace_id", trace.header.traceId],
      ["forkpoint.schema_version", trace.header.schemaVersion],
      ["forkpoint.event_count", trace.events.length],
      ["forkpoint.timing", "synthetic-sequential"],
      ["forkpoint.git_sha", trace.header.gitSha],
      ["forkpoint.system_prompt_hash", trace.header.systemPromptHash],
      ["forkpoint.tool_schemas_hash", trace.header.toolSchemasHash]
    ]),
    status: { code: trace.events.some((e) => e.status === "error") ? 2 : 1 }
  }];
  for (const [parentId, spanId] of scopeIds) {
    const children = placed.filter(({ e }) => e.parentId === parentId);
    spans.push({
      traceId,
      spanId,
      parentSpanId: rootId,
      name: `scope ${parentId}`,
      kind: 1,
      startTimeUnixNano: nano(Math.min(...children.map((c) => c.start))),
      endTimeUnixNano: nano(Math.max(...children.map((c) => c.end))),
      attributes: attrs([["forkpoint.parent_id", parentId]]),
      status: { code: children.some(({ e }) => e.status === "error") ? 2 : 1 }
    });
  }
  for (const { e, start, end } of placed) {
    spans.push({
      traceId,
      spanId: hexId(`event:${trace.header.traceId}:${e.startSeq ?? e.seq}:${e.matchKey}:${e.occurrence}`, 16),
      parentSpanId: (e.parentId !== void 0 ? scopeIds.get(e.parentId) : void 0) ?? rootId,
      name: spanName(e),
      kind: 3,
      // CLIENT: the agent calling out to a model/tool
      startTimeUnixNano: nano(start),
      endTimeUnixNano: nano(end),
      attributes: attrs([
        ["gen_ai.operation.name", OPERATION[e.kind]],
        ["gen_ai.request.model", e.model],
        ["gen_ai.tool.name", e.tool],
        ["gen_ai.usage.input_tokens", e.usage?.inputTokens],
        ["gen_ai.usage.output_tokens", e.usage?.outputTokens],
        ["forkpoint.kind", e.kind],
        ["forkpoint.seq", e.seq],
        ["forkpoint.start_seq", e.startSeq],
        ["forkpoint.end_seq", e.endSeq],
        ["forkpoint.match_key", e.matchKey],
        ["forkpoint.occurrence", e.occurrence],
        ["forkpoint.call_id", e.callId],
        ["forkpoint.attempt", e.attempt],
        ["forkpoint.parallel_group_id", e.parallelGroupId],
        ["forkpoint.replayed", e.replayed],
        ["forkpoint.status", e.status]
      ]),
      status: e.status === "ok" ? { code: 1 } : { code: 2, message: e.status }
    });
  }
  return {
    resourceSpans: [{
      resource: {
        attributes: attrs([
          ["service.name", opts.serviceName ?? "agent-forkpoint"],
          ["telemetry.sdk.name", "agent-forkpoint"]
        ])
      },
      scopeSpans: [{
        scope: { name: "agent-forkpoint" },
        spans
      }]
    }]
  };
}

// src/cli.ts
var VERSION = "0.5.0";
var HELP = `forkpoint \u2014 Pin the tools. Catch the exact turn your agent changed its mind.

Usage:
  forkpoint fork <baseline.jsonl> <candidate.jsonl> [--json]
                 [--fail-on fatal|warn|never] [--write-tools tool1,tool2]
                                                First divergence only, one screen:
                                                where it forked, what kind of
                                                change, shared prefix, cascade
  forkpoint diff <baseline.jsonl> <candidate.jsonl> [--md] [--json] [--github]
                 [--html <out.html>] [--junit <out.xml>] [--sarif <out.sarif>]
                 [--first-divergence]
                 [--fail-on fatal|warn|never]
                 [--write-tools tool1,tool2]   Full trajectory diff
                                                (--first-divergence = fork;
                                                --github prints GitHub Actions
                                                ::error/::warning annotations,
                                                ::error = drift at/above
                                                --fail-on, same gate as exit 1;
                                                --junit writes JUnit XML for
                                                GitLab/Jenkins test reports,
                                                failures = drift at/above
                                                --fail-on, same gate as exit 1;
                                                --sarif writes SARIF 2.1.0 for
                                                code scanning, level error =
                                                drift at/above --fail-on,
                                                same gate as exit 1)
  forkpoint inspect <trace.jsonl> [--json]
  forkpoint verify <trace.jsonl>          Scan for un-redacted secrets (pre-commit)
  forkpoint accept <candidate.jsonl> <baseline.jsonl> [--allow-secrets]
                                                Promote candidate to baseline (refuses un-redacted secrets)
  forkpoint migrate <trace.jsonl> [out.jsonl]   Upgrade a v1 cassette to schema v2 (default: in place)
  forkpoint matrix <baseline.jsonl> <label=candidate.jsonl>... [--json] [--github]
                 [--html <out.html>] [--junit <out.xml>] [--sarif <out.sarif>]
                 [--fail-on never|warn|fatal]
                                                Multi-variant verdict table (warn-only unless --fail-on;
                                                --github prints GitHub Actions annotations, one per
                                                drifted variant, ::error = variants at/above
                                                --fail-on \u2014 so none by default;
                                                --junit writes JUnit XML, one testcase per variant,
                                                failures = variants at/above --fail-on, same gate
                                                as exit 1 \u2014 so none by default;
                                                --sarif writes SARIF 2.1.0, one result per
                                                drifted variant, level error = variants
                                                at/above --fail-on \u2014 so none by default)
  forkpoint export-otel <trace.jsonl> [--service <name>] [--out <file.otlp.json>]
                                                Export as OTLP/JSON spans (GenAI core
                                                attributes) for an OTel Collector;
                                                stdout when --out is omitted

  forkpoint --version                    Print version
  forkpoint <command> --help             Show this help

Exit codes: 0 = identical / ok, 1 = drift at/above --fail-on (default: fatal), 2 = usage or IO error.
`;
function fail(msg) {
  console.error(msg);
  process.exit(2);
}
var ALLOWED_FLAGS = {
  diff: { bool: ["--md", "--json", "--github", "--first-divergence", "--first-fork"], value: ["--html", "--junit", "--sarif", "--fail-on", "--write-tools"] },
  fork: { bool: ["--json"], value: ["--fail-on", "--write-tools"] },
  inspect: { bool: ["--json"], value: [] },
  verify: { bool: [], value: [] },
  accept: { bool: ["--allow-secrets"], value: [] },
  migrate: { bool: [], value: [] },
  matrix: { bool: ["--json", "--github"], value: ["--fail-on", "--html", "--junit", "--sarif"] },
  "export-otel": { bool: [], value: ["--service", "--out"] }
};
function sameFile(a, b) {
  const ra = existsSync(a) ? realpathSync2(a) : resolve2(a);
  const rb = existsSync(b) ? realpathSync2(b) : resolve2(b);
  return ra === rb;
}
function termSafe(s) {
  return s.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
}
function suggest(input, candidates) {
  const dist = (a, b) => {
    const dp = Array.from({ length: a.length + 1 }, (_, i) => i);
    for (let j = 1; j <= b.length; j++) {
      let prev = dp[0];
      dp[0] = j;
      for (let i = 1; i <= a.length; i++) {
        const cur = dp[i];
        dp[i] = Math.min(dp[i] + 1, dp[i - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = cur;
      }
    }
    return dp[a.length];
  };
  let best, bestD = 3;
  for (const c of candidates) {
    const d = dist(input, c);
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  return best;
}
function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(HELP);
    return;
  }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    console.log(`agent-forkpoint ${VERSION}`);
    return;
  }
  if (cmd in ALLOWED_FLAGS && (rest[0] === "--help" || rest[0] === "-h")) {
    console.log(HELP);
    return;
  }
  const spec = cmd ? ALLOWED_FLAGS[cmd] : void 0;
  const positional = [];
  const flags = /* @__PURE__ */ new Map();
  if (spec) {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--") {
        positional.push(...rest.slice(i + 1));
        break;
      }
      if (spec.bool.includes(a)) {
        if (flags.has(a)) fail(`duplicate flag ${a}`);
        flags.set(a, true);
      } else if (spec.value.includes(a)) {
        if (flags.has(a)) fail(`duplicate flag ${a}`);
        const v = rest[i + 1];
        if (v === void 0 || v.startsWith("--")) fail(`flag ${a} needs a value`);
        flags.set(a, v);
        i++;
      } else if (a.startsWith("-") && a !== "-") {
        const near = suggest(a, [...spec.bool, ...spec.value]);
        fail(`unknown flag ${a} for command "${cmd}"${near ? ` (did you mean ${near}?)` : ""} (typo? refusing to guess; use -- before paths starting with -)`);
      } else positional.push(a);
    }
  }
  const flag = (name) => {
    const v = flags.get(name);
    return typeof v === "string" ? v : void 0;
  };
  const failOnChecked = (fallback) => {
    const v = flag("--fail-on") ?? fallback;
    if (v !== "fatal" && v !== "warn" && v !== "never") {
      fail(`--fail-on must be fatal|warn|never, got "${v}"`);
    }
    return v;
  };
  const arity = (n, usage) => {
    if (positional.length !== n) fail(`usage: ${usage}`);
  };
  const writeTools = () => {
    const v = flag("--write-tools");
    if (v === void 0) return void 0;
    const tools = v.split(",").map((t) => t.trim()).filter(Boolean);
    if (tools.length === 0) fail("--write-tools needs at least one tool name");
    return tools;
  };
  try {
    if (cmd === "diff" || cmd === "fork") {
      arity(2, `forkpoint ${cmd} <baseline.jsonl> <candidate.jsonl>`);
      if (flags.has("--json") && flags.has("--md")) fail("--json and --md are mutually exclusive");
      if (flags.has("--github") && flags.has("--json")) fail("--github and --json are mutually exclusive (both write stdout; pick one)");
      if (flags.has("--github") && flags.has("--md")) fail("--github and --md are mutually exclusive (both write stdout; pick one)");
      const firstOnly = cmd === "fork" || flags.has("--first-divergence") || flags.has("--first-fork");
      if (firstOnly && flags.has("--md")) fail("--first-divergence and --md are mutually exclusive (drop --md, or use plain diff)");
      if (firstOnly && flags.has("--github")) fail("--first-divergence and --github are mutually exclusive (drop --first-divergence, or use plain diff --github)");
      const [aPath, bPath] = positional;
      const failOn = failOnChecked("fatal");
      const a = readTrace(aPath), b = readTrace(bPath);
      const wt = writeTools();
      const diff = diffTraces(a, b, wt ? { writeTools: wt } : {});
      const htmlOut = flag("--html");
      if (htmlOut && (sameFile(htmlOut, aPath) || sameFile(htmlOut, bPath))) {
        fail("--html output must not overwrite an input trace");
      }
      const junitOut = flag("--junit");
      if (junitOut && (sameFile(junitOut, aPath) || sameFile(junitOut, bPath))) {
        fail("--junit output must not overwrite an input trace");
      }
      const sarifOut = flag("--sarif");
      if (sarifOut && (sameFile(sarifOut, aPath) || sameFile(sarifOut, bPath))) {
        fail("--sarif output must not overwrite an input trace");
      }
      for (const [xName, x, yName, y] of [
        ["--html", htmlOut, "--junit", junitOut],
        ["--html", htmlOut, "--sarif", sarifOut],
        ["--junit", junitOut, "--sarif", sarifOut]
      ]) {
        if (x && y && sameFile(x, y)) {
          fail(`${xName} and ${yName} outputs must be different files`);
        }
      }
      if (htmlOut) atomicWriteFile(htmlOut, diffHtml(diff, a, b, {
        baselineLabel: aPath,
        candidateLabel: bPath,
        ...wt ? { writeTools: wt } : {}
      }));
      if (junitOut) atomicWriteFile(junitOut, diffJunit(diffReport(diff, a, b), {
        failOn,
        baselineLabel: aPath,
        candidateLabel: bPath
      }));
      if (sarifOut) atomicWriteFile(sarifOut, diffSarif(diffReport(diff, a, b), {
        failOn,
        baselineLabel: aPath,
        candidateLabel: bPath,
        toolVersion: VERSION
      }));
      if (flags.has("--github"))
        process.stdout.write(diffGithubAnnotations(diffReport(diff, a, b), {
          failOn,
          baselineLabel: aPath,
          candidateLabel: bPath
        }));
      else if (flags.has("--json") && firstOnly)
        console.log(JSON.stringify({
          verdict: diff.verdict,
          summary: diff.summary,
          firstDivergence: firstDivergence(diff, a, b)
        }, null, 2));
      else if (flags.has("--json")) console.log(JSON.stringify(diffReport(diff, a, b), null, 2));
      else if (firstOnly) process.stdout.write(formatFirstDivergence(diff, a, b, aPath, bPath));
      else if (flags.has("--md") || !htmlOut && !junitOut && !sarifOut) process.stdout.write(diffMarkdown(diff, aPath, bPath));
      if (htmlOut) console.error(`HTML report written to ${htmlOut}`);
      if (junitOut) console.error(`JUnit report written to ${junitOut}`);
      if (sarifOut) console.error(`SARIF report written to ${sarifOut}`);
      const bad = failOn === "never" ? false : failOn === "warn" ? diff.verdict !== "identical" : diff.verdict === "fatal-drift";
      process.exit(bad ? 1 : 0);
    } else if (cmd === "inspect") {
      arity(1, "forkpoint inspect <trace.jsonl>");
      const [path] = positional;
      const trace = readTrace(path);
      if (flags.has("--json")) {
        console.log(JSON.stringify(inspectTrace(trace), null, 2));
        return;
      }
      console.log(`trace ${termSafe(trace.header.traceId)} \xB7 schema v${trace.header.schemaVersion} \xB7 ${trace.events.length} events \xB7 created ${termSafe(trace.header.createdAt)}`);
      if (trace.header.toolSchemasHash) console.log(`toolSchemasHash ${termSafe(trace.header.toolSchemasHash.slice(0, 12))}\u2026`);
      for (const e of trace.events) {
        console.log(`#${e.seq} ${e.kind}${e.tool ? `:${termSafe(e.tool)}` : e.model ? `:${termSafe(e.model)}` : ""} ${e.status}${e.replayed ? " (replayed)" : ""} ${e.durationMs}ms key=${termSafe(e.matchKey.slice(0, 8))} occ=${e.occurrence}${e.callId ? ` call=${e.parentId ? `${termSafe(e.parentId)}/` : ""}${termSafe(e.callId)}#${e.attempt ?? 0}` : ""}${e.parallelGroupId ? ` \u2225${termSafe(e.parallelGroupId)}` : ""}`);
      }
    } else if (cmd === "verify") {
      arity(1, "forkpoint verify <trace.jsonl>");
      const [path] = positional;
      const result = verifyTraceText(readFileSync2(path, "utf8"));
      if (!result.ok) {
        const parts = [
          ...result.secretShapes.map((x) => `secret-shaped value ${x}`),
          ...result.secretKeys.map((x) => `un-redacted secret key at ${x}`)
        ];
        console.error(`\u2717 ${parts.length} possible un-redacted secret(s) in ${path}: ${parts.join(", ")}`);
        process.exit(1);
      }
      console.log(`\u2713 no un-redacted secrets found in ${path}`);
    } else if (cmd === "accept") {
      arity(2, "forkpoint accept <candidate.jsonl> <baseline.jsonl>");
      const [candidate, baseline] = positional;
      if (sameFile(candidate, baseline)) fail("accept: candidate and baseline are the same file");
      readTrace(candidate);
      if (!flags.has("--allow-secrets")) {
        const check = verifyTraceText(readFileSync2(candidate, "utf8"));
        if (!check.ok) {
          const parts = [
            ...check.secretShapes.map((x) => `secret-shaped value ${x}`),
            ...check.secretKeys.map((x) => `un-redacted secret key at ${x}`)
          ];
          console.error(`\u2717 refusing to accept ${candidate}: ${parts.length} possible un-redacted secret(s): ${parts.join(", ")}`);
          console.error("Re-record with redaction on, or pass --allow-secrets if this baseline stays private.");
          process.exit(1);
        }
      }
      atomicWriteFile(baseline, readFileSync2(candidate));
      console.log(`baseline updated: ${baseline} \u2190 ${candidate} (review the diff before committing)`);
    } else if (cmd === "migrate") {
      if (positional.length < 1 || positional.length > 2) fail("usage: forkpoint migrate <trace.jsonl> [out.jsonl]");
      const [path, out] = positional;
      const trace = readTrace(path);
      if (trace.header.schemaVersion === 2 && !out) {
        console.log(`${path} is already schema v2`);
        return;
      }
      const target = out ?? path;
      atomicWriteFile(target, serializeTrace(migrateTrace(trace)));
      console.log(trace.header.schemaVersion === 2 ? `${path} is already schema v2; wrote ${target}` : `migrated ${path} schema v1 -> v2${out ? ` (${out})` : ""}; seq semantics annotated as completion order`);
    } else if (cmd === "matrix") {
      if (flags.has("--github") && flags.has("--json")) fail("--github and --json are mutually exclusive (both write stdout; pick one)");
      const [basePath, ...specs] = positional;
      if (!basePath || specs.length === 0) {
        fail("usage: forkpoint matrix <baseline.jsonl> <label=candidate.jsonl>...");
      }
      const failOn = failOnChecked("never");
      const baseline = readTrace(basePath);
      const seenLabels = /* @__PURE__ */ new Set();
      const candidates = specs.map((spec2) => {
        const eq = spec2.indexOf("=");
        if (eq <= 0) fail(`matrix candidate must be label=path, got "${spec2}"`);
        const label2 = spec2.slice(0, eq);
        if (seenLabels.has(label2)) fail(`matrix duplicate label "${label2}" (rows would be indistinguishable)`);
        seenLabels.add(label2);
        return { label: label2, path: spec2.slice(eq + 1), trace: readTrace(spec2.slice(eq + 1)) };
      });
      const rows = matrixReport(baseline, candidates.map(({ label: label2, trace }) => ({ label: label2, trace })));
      const matrixHtmlOut = flag("--html");
      const matrixJunitOut = flag("--junit");
      const matrixSarifOut = flag("--sarif");
      if (matrixHtmlOut && (sameFile(matrixHtmlOut, basePath) || candidates.some((c) => sameFile(matrixHtmlOut, c.path)))) {
        fail("--html output must not overwrite an input trace");
      }
      if (matrixJunitOut && (sameFile(matrixJunitOut, basePath) || candidates.some((c) => sameFile(matrixJunitOut, c.path)))) {
        fail("--junit output must not overwrite an input trace");
      }
      if (matrixSarifOut && (sameFile(matrixSarifOut, basePath) || candidates.some((c) => sameFile(matrixSarifOut, c.path)))) {
        fail("--sarif output must not overwrite an input trace");
      }
      for (const [xName, x, yName, y] of [
        ["--html", matrixHtmlOut, "--junit", matrixJunitOut],
        ["--html", matrixHtmlOut, "--sarif", matrixSarifOut],
        ["--junit", matrixJunitOut, "--sarif", matrixSarifOut]
      ]) {
        if (x && y && sameFile(x, y)) {
          fail(`${xName} and ${yName} outputs must be different files`);
        }
      }
      if (matrixHtmlOut) {
        atomicWriteFile(matrixHtmlOut, matrixHtml(rows, basePath));
        console.error(`HTML report written to ${matrixHtmlOut}`);
      }
      if (matrixJunitOut) {
        atomicWriteFile(matrixJunitOut, matrixJunit(rows, {
          failOn,
          baselineLabel: basePath,
          candidateLabels: Object.fromEntries(candidates.map((c) => [c.label, c.path]))
        }));
        console.error(`JUnit report written to ${matrixJunitOut}`);
      }
      if (matrixSarifOut) {
        atomicWriteFile(matrixSarifOut, matrixSarif(rows, {
          failOn,
          baselineLabel: basePath,
          candidateLabels: Object.fromEntries(candidates.map((c) => [c.label, c.path])),
          toolVersion: VERSION
        }));
        console.error(`SARIF report written to ${matrixSarifOut}`);
      }
      if (flags.has("--json")) console.log(JSON.stringify(rows, null, 2));
      else if (flags.has("--github"))
        process.stdout.write(matrixGithubAnnotations(rows, {
          failOn,
          baselineLabel: basePath,
          candidateLabels: Object.fromEntries(candidates.map((c) => [c.label, c.path]))
        }));
      else if (!matrixHtmlOut && !matrixJunitOut && !matrixSarifOut) process.stdout.write(matrixMarkdown(rows, basePath));
      const bad = failOn === "warn" ? rows.some((r) => r.verdict !== "identical") : failOn === "fatal" ? rows.some((r) => r.verdict === "fatal-drift") : false;
      process.exit(bad ? 1 : 0);
    } else if (cmd === "export-otel") {
      arity(1, "forkpoint export-otel <trace.jsonl>");
      const path = positional[0];
      const payload = JSON.stringify(
        traceToOtlp(readTrace(path), flag("--service") ? { serviceName: flag("--service") } : {}),
        null,
        2
      ) + "\n";
      const out = flag("--out");
      if (out) {
        if (sameFile(out, path)) fail("--out must not overwrite the input trace");
        atomicWriteFile(out, payload);
        console.error(`OTLP/JSON written to ${out} (POST it to a Collector's /v1/traces)`);
      } else process.stdout.write(payload);
    } else {
      const near = suggest(cmd, Object.keys(ALLOWED_FLAGS));
      fail(`unknown command "${cmd}"${near ? ` (did you mean "${near}"?)` : ""}

${HELP}`);
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}
main(process.argv.slice(2));
