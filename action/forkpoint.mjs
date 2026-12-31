#!/usr/bin/env node

// src/cli.ts
import { copyFileSync, readFileSync as readFileSync2, writeFileSync as writeFileSync2, realpathSync, existsSync, renameSync } from "node:fs";
import { resolve } from "node:path";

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
var SECRET_KEY = /^(authorization|proxy-authorization|api[-_]?key|apikey|x-api-key|x-auth-token|token|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|password|passwd|secret|client[-_]?secret|aws[-_]?secret[-_]?access[-_]?key|private[-_]?key|cookie|set-cookie|session|session[-_]?id|credential|credentials|auth)$/i;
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
    const siblingSecret = typeof nameVal === "string" && SECRET_KEY.test(nameVal.trim());
    for (const [k, v] of entries) {
      const secret = (SECRET_KEY.test(k) || siblingSecret && k === "value") && v !== null && v !== void 0;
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
  SECRET_VALUE.source.replaceAll("{8,}", "{16,}").replaceAll("{10,}", "{20,}").replaceAll("{12,}", "{16,}").replace(String.raw`xox[baprs]-[A-Za-z0-9\-]{16,}`, String.raw`xox[baprs]-[A-Za-z0-9\-]{8,}`).replace(String.raw`npm_[A-Za-z0-9]{16,}`, String.raw`npm_[A-Za-z0-9]{8,}`),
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
      const siblingSecret = typeof nameVal === "string" && SECRET_KEY.test(nameVal.trim());
      for (const [k, val] of entries) {
        const p = path ? `${path}.${k}` : k;
        const secretKey = SECRET_KEY.test(k) || siblingSecret && k === "value";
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
import { readFileSync, writeFileSync, appendFileSync, statSync } from "node:fs";
function serializeTrace(trace) {
  return [JSON.stringify(trace.header), ...trace.events.map((e) => JSON.stringify(e))].join("\n") + "\n";
}
var KINDS = /* @__PURE__ */ new Set(["llm", "mcp", "http"]);
var STATUSES = /* @__PURE__ */ new Set(["ok", "error", "aborted"]);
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
  const seenOccurrence = /* @__PURE__ */ new Set();
  const seenIdentity = /* @__PURE__ */ new Set();
  for (const e of events) {
    if (seenSeq.has(e.seq)) throw new Error(`duplicate seq ${e.seq} in trace (corrupt cassette)`);
    seenSeq.add(e.seq);
    if (e.startSeq !== void 0) {
      if (seenStart.has(e.startSeq)) throw new Error(`duplicate startSeq ${e.startSeq} in trace (corrupt cassette)`);
      seenStart.add(e.startSeq);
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
  return { header, events };
}
function migrateTrace(trace) {
  if (trace.header.schemaVersion === 2) return trace;
  return {
    header: { ...trace.header, schemaVersion: 2, seqSemantics: "completion" },
    events: trace.events.map((e) => ({ ...e, endSeq: e.endSeq ?? e.seq }))
  };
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
  const byStatus = { ok: 0, error: 0, aborted: 0 };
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
function semanticResponse(response) {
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
        ...sse["finishReason"] !== void 0 ? { finishReason: sse["finishReason"] } : {}
      }
    };
  }
  if (payload && typeof payload === "object" && ("chunks" in payload || "rawText" in payload)) {
    const { chunks: _c, chunkDelaysMs: _d, usage: _u, ...rest } = payload;
    return { status: r["status"], payload: rest };
  }
  if ("usage" in r) return { ...r, usage: void 0 };
  return response;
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
    const reqSame = canonical(ea.request) === canonical(eb.request);
    const semA = semanticResponse(ea.response), semB = semanticResponse(eb.response);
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
      ...status === "arg-drift" || status === "output-drift" ? { differingPaths: !labelSame ? ["tool"] : ea.status !== eb.status && reqSame ? ["status"] : differingPaths(reqSame ? semA : ea.request, reqSame ? semB : eb.request) } : {}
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
  const stat = (k, v) => `<div class="stat"><span class="stat-v">${esc(String(v))}</span><span class="stat-k">${esc(k)}</span></div>`;
  const rows = shown.map(([e, i]) => {
    const isFork = i === diff.firstFork;
    const ea = e.aIndex !== void 0 ? a.events[e.aIndex] : void 0;
    const eb = e.bIndex !== void 0 ? b.events[e.bIndex] : void 0;
    const detail = e.status === "same" ? "" : `<details><summary>request / response (redacted)</summary><div class="cols"><div><h4>baseline</h4><pre>${esc(prettyTruncated(ea ? { request: ea.request, response: ea.response, status: ea.status } : null))}</pre></div><div><h4>candidate</h4><pre>${esc(prettyTruncated(eb ? { request: eb.request, response: eb.response, status: eb.status } : null))}</pre></div></div></details>`;
    const search = `${e.label} ${e.status} ${e.severity} ${(e.differingPaths ?? []).join(" ")}`.toLowerCase();
    return `<tr tabindex="0" id="row-${i}" class="${e.status === "same" ? "same" : e.severity}${isFork ? " fork" : ""}${e.downstream ? " downstream" : ""}" data-status="${esc(e.status)}" data-severity="${esc(e.severity)}" data-search="${esc(search)}"><td>${i}</td><td><code>${esc(e.label)}</code>${isFork ? ' <span class="badge fork-badge">\u2B05 FIRST FORK</span>' : ""}${e.downstream ? ' <span class="badge">downstream</span>' : ""}${detail}</td><td>${esc(e.status)}</td><td><span class="sev sev-${esc(e.severity)}">${esc(e.severity)}</span></td><td>${esc((e.differingPaths ?? []).join(", "))}</td></tr>`;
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
.controls select,.controls button{padding:.45rem .6rem;border:1px solid var(--border);border-radius:6px;background:var(--card);color:var(--fg);cursor:pointer}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
table{border-collapse:collapse;width:100%}td,th{border:1px solid var(--border);padding:.45rem .6rem;text-align:left;vertical-align:top}
tr.fatal{background:var(--fatal-bg)}tr.warn{background:var(--warn-bg)}tr.same{opacity:.55}
tr.fork{box-shadow:inset 4px 0 0 var(--fork);font-weight:600}
.badge{font-size:.72rem;border:1px solid var(--border);border-radius:999px;padding:.05rem .45rem;color:var(--muted);white-space:nowrap}
.fork-badge{color:var(--fork);border-color:var(--fork);font-weight:700}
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
${stat("steps", diff.entries.length)}${stat("same", diff.summary.same)}${stat("arg-drift", diff.summary["arg-drift"])}${stat("output-drift", diff.summary["output-drift"])}${stat("added", diff.summary.added)}${stat("removed", diff.summary.removed)}${stat("order-drift", diff.summary["order-drift"])}${stat("tokens \u0394", diff.tokenDeltaPct === null ? "\u2014" : `${diff.tokenDeltaPct >= 0 ? "+" : ""}${diff.tokenDeltaPct}%`)}${stat("candidate tokens", report.candidate.tokens.total)}${stat("candidate errors", report.candidate.byStatus.error + report.candidate.byStatus.aborted)}
</div>
<div class="controls" role="search">
<input type="search" id="q" placeholder="Filter steps\u2026  ( / to focus )" aria-label="Filter steps">
<select id="f-status" aria-label="Filter by status"><option value="">all statuses</option>${["same", "arg-drift", "output-drift", "added", "removed", "order-drift"].map((s) => `<option value="${s}">${s}</option>`).join("")}</select>
<select id="f-sev" aria-label="Filter by severity"><option value="">all severities</option><option value="fatal">fatal</option><option value="warn">warn</option><option value="info">info</option></select>
<label><input type="checkbox" id="hide-same"> hide same</label>
${downstreamCount ? `<button type="button" id="toggle-cascade" aria-expanded="true">Collapse downstream cascade (${downstreamCount})</button>` : ""}
<button type="button" id="theme" aria-label="Toggle color theme">\u25D0 theme</button>
<span class="sub" id="count" aria-live="polite"></span>
</div>
<p class="sub">Keyboard: <span class="kbd">/</span> search \xB7 <span class="kbd">j</span>/<span class="kbd">k</span> move between rows \xB7 <span class="kbd">Enter</span> expand row details</p>
<table><thead><tr><th>#</th><th>step</th><th>status</th><th>severity</th><th>differing paths</th></tr></thead>
<tbody>
${rows}
</tbody></table>
${hiddenCount > 0 ? `<p class="sub">\u2026 ${hiddenCount} more row(s) not rendered (maxRows=${maxRows}); use --json / diffReport for the full entry list.</p>` : ""}
<script>
(function(){
"use strict";
var rows=[].slice.call(document.querySelectorAll("tbody tr"));
var q=document.getElementById("q"),fs=document.getElementById("f-status"),fv=document.getElementById("f-sev"),
hs=document.getElementById("hide-same"),count=document.getElementById("count"),cascade=true;
function apply(){var needle=q.value.trim().toLowerCase(),n=0;
rows.forEach(function(r){var show=(!needle||r.dataset.search.indexOf(needle)>=0)
&&(!fs.value||r.dataset.status===fs.value)&&(!fv.value||r.dataset.severity===fv.value)
&&!(hs.checked&&r.dataset.status==="same")
&&!(!cascade&&r.classList.contains("downstream"));
r.hidden=!show;if(show)n++;});
count.textContent=n+" / "+rows.length+" rows";}
[q,fs,fv,hs].forEach(function(el){el.addEventListener("input",apply);el.addEventListener("change",apply);});
var tc=document.getElementById("toggle-cascade");
if(tc)tc.addEventListener("click",function(){cascade=!cascade;tc.setAttribute("aria-expanded",String(cascade));
tc.textContent=(cascade?"Collapse":"Expand")+" downstream cascade";apply();});
document.getElementById("theme").addEventListener("click",function(){
var cur=document.documentElement.getAttribute("data-theme");
var dark=cur?cur==="dark":window.matchMedia("(prefers-color-scheme: dark)").matches;
document.documentElement.setAttribute("data-theme",dark?"light":"dark");});
document.addEventListener("keydown",function(ev){
if(ev.key==="/"&&document.activeElement!==q){ev.preventDefault();q.focus();return;}
if(ev.target===q||ev.target.tagName==="SELECT")return;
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
    return `<tr class="${escHtml(r.verdict)}"><td><code>${escHtml(r.label)}</code></td><td>${escHtml(r.verdict)}</td><td>${r.firstFork === null ? "\u2014" : `#${r.firstFork} ${escHtml(r.firstForkLabel ?? "")}`}</td><td>${drift}</td><td>${r.tokens}</td><td>${r.tokenDeltaPct === null ? "\u2014" : `${r.tokenDeltaPct >= 0 ? "+" : ""}${r.tokenDeltaPct.toFixed(1)}%`}</td></tr>`;
  }).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Trajectory matrix \u2014 ${escHtml(baselineLabel)}</title>
<style>
:root{--bg:#fff;--fg:#1a1d21;--border:#d6dce2;--card:#f4f6f8;--code:#0b5cad}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--border:#30363d;--card:#161b22;--code:#79c0ff}}
body{font-family:system-ui,sans-serif;margin:0 auto;max-width:900px;padding:1.5rem 1rem;background:var(--bg);color:var(--fg)}
table{border-collapse:collapse;width:100%}td,th{border:1px solid var(--border);padding:.45rem .6rem;text-align:left}
tr.fatal-drift{background:#fdecec}tr.drift{background:#fff4d6}
@media (prefers-color-scheme:dark){tr.fatal-drift{background:#3d1418}tr.drift{background:#33270a}}
code{color:var(--code);word-break:break-all}.sub{opacity:.75}
</style></head>
<body><h1>Trajectory matrix</h1>
<p class="sub">Baseline <code>${escHtml(baselineLabel)}</code> \xB7 ${rows.length} variant(s) \xB7 warn-only by default: matrix reds are sampling signals, not a gate.</p>
<table><thead><tr><th>variant</th><th>verdict</th><th>first fork</th><th>drift steps</th><th>tokens</th><th>\u0394 tokens</th></tr></thead>
<tbody>
${body}
</tbody></table></body></html>
`;
}

// src/cli.ts
var HELP = `forkpoint \u2014 Agent Flight Recorder

Usage:
  forkpoint diff <baseline.jsonl> <candidate.jsonl> [--md] [--json] [--html <out.html>]
                 [--fail-on fatal|warn|never] [--write-tools tool1,tool2]
  forkpoint inspect <trace.jsonl> [--json]
  forkpoint verify <trace.jsonl>          Scan for un-redacted secrets (pre-commit)
  forkpoint accept <candidate.jsonl> <baseline.jsonl>   Promote candidate to baseline
  forkpoint migrate <trace.jsonl> [out.jsonl]   Upgrade a v1 cassette to schema v2 (default: in place)
  forkpoint matrix <baseline.jsonl> <label=candidate.jsonl>... [--json] [--html <out.html>] [--fail-on never|warn|fatal]
                                                Multi-variant verdict table (warn-only unless --fail-on)

Exit codes: 0 = identical / ok, 1 = drift at/above --fail-on (default: fatal), 2 = usage or IO error.
`;
function fail(msg) {
  console.error(msg);
  process.exit(2);
}
var ALLOWED_FLAGS = {
  diff: { bool: ["--md", "--json"], value: ["--html", "--fail-on", "--write-tools"] },
  inspect: { bool: ["--json"], value: [] },
  verify: { bool: [], value: [] },
  accept: { bool: [], value: [] },
  migrate: { bool: [], value: [] },
  matrix: { bool: ["--json"], value: ["--fail-on", "--html"] }
};
function sameFile(a, b) {
  const ra = existsSync(a) ? realpathSync(a) : resolve(a);
  const rb = existsSync(b) ? realpathSync(b) : resolve(b);
  return ra === rb;
}
function main(argv) {
  const [cmd, ...rest] = argv;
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
      } else if (a.startsWith("--")) {
        fail(`unknown flag ${a} for command "${cmd}" (typo? refusing to guess)`);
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
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(HELP);
    return;
  }
  try {
    if (cmd === "diff") {
      arity(2, "forkpoint diff <baseline.jsonl> <candidate.jsonl>");
      const [aPath, bPath] = positional;
      const failOn = failOnChecked("fatal");
      const a = readTrace(aPath), b = readTrace(bPath);
      const wt = writeTools();
      const diff = diffTraces(a, b, wt ? { writeTools: wt } : {});
      const htmlOut = flag("--html");
      if (htmlOut && (sameFile(htmlOut, aPath) || sameFile(htmlOut, bPath))) {
        fail("--html output must not overwrite an input trace");
      }
      if (htmlOut) writeFileSync2(htmlOut, diffHtml(diff, a, b, { baselineLabel: aPath, candidateLabel: bPath }));
      if (flags.has("--json")) console.log(JSON.stringify(diffReport(diff, a, b), null, 2));
      else if (flags.has("--md") || !htmlOut) process.stdout.write(diffMarkdown(diff, aPath, bPath));
      if (htmlOut) console.error(`HTML report written to ${htmlOut}`);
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
      console.log(`trace ${trace.header.traceId} \xB7 schema v${trace.header.schemaVersion} \xB7 ${trace.events.length} events \xB7 created ${trace.header.createdAt}`);
      if (trace.header.toolSchemasHash) console.log(`toolSchemasHash ${trace.header.toolSchemasHash.slice(0, 12)}\u2026`);
      for (const e of trace.events) {
        console.log(`#${e.seq} ${e.kind}${e.tool ? `:${e.tool}` : e.model ? `:${e.model}` : ""} ${e.status}${e.replayed ? " (replayed)" : ""} ${e.durationMs}ms key=${e.matchKey.slice(0, 8)} occ=${e.occurrence}${e.callId ? ` call=${e.parentId ? `${e.parentId}/` : ""}${e.callId}#${e.attempt ?? 0}` : ""}${e.parallelGroupId ? ` \u2225${e.parallelGroupId}` : ""}`);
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
      copyFileSync(candidate, baseline);
      console.log(`baseline updated: ${baseline} \u2190 ${candidate} (review the diff before committing)`);
    } else if (cmd === "migrate") {
      if (positional.length < 1 || positional.length > 2) fail("usage: forkpoint migrate <trace.jsonl> [out.jsonl]");
      const [path, out] = positional;
      const trace = readTrace(path);
      if (trace.header.schemaVersion === 2) {
        console.log(`${path} is already schema v2`);
        return;
      }
      const target = out ?? path;
      const tmp = `${target}.forkpoint-tmp`;
      writeFileSync2(tmp, serializeTrace(migrateTrace(trace)));
      renameSync(tmp, target);
      console.log(`migrated ${path} schema v1 -> v2${out ? ` (${out})` : ""}; seq semantics annotated as completion order`);
    } else if (cmd === "matrix") {
      const [basePath, ...specs] = positional;
      if (!basePath || specs.length === 0) {
        fail("usage: forkpoint matrix <baseline.jsonl> <label=candidate.jsonl>...");
      }
      const failOn = failOnChecked("never");
      const baseline = readTrace(basePath);
      const candidates = specs.map((spec2) => {
        const eq = spec2.indexOf("=");
        if (eq <= 0) fail(`matrix candidate must be label=path, got "${spec2}"`);
        return { label: spec2.slice(0, eq), trace: readTrace(spec2.slice(eq + 1)) };
      });
      const rows = matrixReport(baseline, candidates);
      const matrixHtmlOut = flag("--html");
      if (matrixHtmlOut) {
        if (sameFile(matrixHtmlOut, basePath)) fail("--html output must not overwrite the baseline trace");
        writeFileSync2(matrixHtmlOut, matrixHtml(rows, basePath));
        console.error(`HTML report written to ${matrixHtmlOut}`);
      }
      if (flags.has("--json")) console.log(JSON.stringify(rows, null, 2));
      else if (!matrixHtmlOut) process.stdout.write(matrixMarkdown(rows, basePath));
      const bad = failOn === "warn" ? rows.some((r) => r.verdict !== "identical") : failOn === "fatal" ? rows.some((r) => r.verdict === "fatal-drift") : false;
      process.exit(bad ? 1 : 0);
    } else {
      fail(`unknown command "${cmd}"

${HELP}`);
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}
main(process.argv.slice(2));
