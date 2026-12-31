#!/usr/bin/env node

// src/cli.ts
import { copyFileSync, readFileSync as readFileSync2, writeFileSync as writeFileSync2 } from "node:fs";

// src/normalize.ts
function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const obj = value;
  const keys = Object.keys(obj).filter((k) => obj[k] !== void 0).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(",")}}`;
}
function differingPaths(a, b, path = "", depth = 0) {
  if (canonical(a) === canonical(b)) return [];
  if (depth > 3 || a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return [path || "(root)"];
  }
  const ao = a;
  const bo = b;
  const keys = /* @__PURE__ */ new Set([...Object.keys(ao), ...Object.keys(bo)]);
  const out = [];
  for (const k of keys) out.push(...differingPaths(ao[k], bo[k], path ? `${path}.${k}` : k, depth + 1));
  return out.slice(0, 12);
}
var SECRET_SCAN = /Bearer\s+[A-Za-z0-9._\-+/=]{16,}|sk-[A-Za-z0-9_\-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}/g;
function scanSecrets(text) {
  return [...text.matchAll(SECRET_SCAN)].map((m) => `${m[0].slice(0, 6)}\u2026(${m[0].length} chars)`);
}

// src/diff.ts
var WRITE_HINT = /(write|delete|remove|create|update|insert|send|exec|run|push|deploy|transfer|pay)/i;
function label(e) {
  return e.kind === "mcp" ? `mcp:${e.tool ?? "?"}` : `${e.kind}:${e.model ?? "?"}`;
}
function alignKey(e) {
  return label(e);
}
function identityKey(e) {
  return e.callId === void 0 ? null : `${e.parentId ?? ""}\0${e.callId}\0${e.attempt ?? 0}`;
}
function lcsPairs(a, b) {
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i2 = n - 1; i2 >= 0; i2--) {
    for (let j2 = m - 1; j2 >= 0; j2--) {
      dp[i2][j2] = alignKey(a[i2]) === alignKey(b[j2]) ? dp[i2 + 1][j2 + 1] + 1 : Math.max(dp[i2 + 1][j2], dp[i2][j2 + 1]);
    }
  }
  const pairs = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (alignKey(a[i]) === alignKey(b[j])) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  return pairs;
}
function diffTraces(a, b, opts = {}) {
  const isWrite = (e) => e.kind === "mcp" && e.tool !== void 0 && ((opts.writeTools ?? []).includes(e.tool) || WRITE_HINT.test(e.tool));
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
  const entries = [];
  for (const [x, y] of pairs) {
    const ea = a.events[x], eb = b.events[y];
    const reqSame = canonical(ea.request) === canonical(eb.request);
    const resSame = canonical(ea.response) === canonical(eb.response);
    const status = !reqSame ? "arg-drift" : !resSame ? "output-drift" : reordered.has(x) ? "order-drift" : "same";
    entries.push({
      status,
      severity: status === "same" ? "info" : status === "order-drift" ? "warn" : isWrite(ea) ? "fatal" : "warn",
      label: label(ea),
      aIndex: x,
      bIndex: y,
      downstream: false,
      ...status === "arg-drift" || status === "output-drift" ? { differingPaths: differingPaths(reqSame ? ea.response : ea.request, reqSame ? eb.response : eb.request) } : {}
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
  const sortKey = (e) => {
    if (e.aIndex !== void 0) return e.aIndex;
    const before = pairs.filter(([, bj]) => bj < (e.bIndex ?? 0)).length;
    return before - 0.5 + (e.bIndex ?? 0) / 1e4;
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
function diffMarkdown(diff, aName = "baseline", bName = "candidate") {
  const lines = [];
  lines.push(`## Trajectory diff: ${aName} \u2192 ${bName}`);
  lines.push("");
  if (diff.firstFork === null) {
    lines.push(`\u2705 **Identical trajectory** (${diff.summary.same} steps). No fork point.`);
  } else {
    const fork = diff.entries[diff.firstFork];
    lines.push(`\u{1F500} **First fork at step ${diff.firstFork}**: \`${fork.label}\` \u2014 ${fork.status}` + (fork.differingPaths?.length ? ` (differs at ${fork.differingPaths.map((p) => `\`${p}\``).join(", ")})` : "") + ` [${fork.severity.toUpperCase()}]`);
    lines.push("");
    lines.push(`Verdict: **${diff.verdict}** \xB7 same ${diff.summary.same} \xB7 arg-drift ${diff.summary["arg-drift"]} \xB7 output-drift ${diff.summary["output-drift"]} \xB7 added ${diff.summary.added} \xB7 removed ${diff.summary.removed}` + (diff.summary["order-drift"] ? ` \xB7 order-drift ${diff.summary["order-drift"]}` : "") + (diff.tokenDeltaPct !== null ? ` \xB7 tokens ${diff.tokenDeltaPct >= 0 ? "+" : ""}${diff.tokenDeltaPct}%` : ""));
    lines.push("");
    lines.push("| # | step | status | severity | note |");
    lines.push("|---|------|--------|----------|------|");
    diff.entries.forEach((e, i) => {
      if (e.status === "same" && i !== diff.firstFork) return;
      lines.push(`| ${i} | \`${e.label}\` | ${e.status} | ${e.severity} | ${i === diff.firstFork ? "**ROOT FORK**" : e.downstream ? "downstream" : ""} |`);
    });
  }
  return lines.join("\n") + "\n";
}
function esc(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function diffHtml(diff, a, b) {
  const rows = diff.entries.map((e, i) => {
    const cls = e.status === "same" ? "same" : e.severity;
    const fork = i === diff.firstFork ? " \u2B05 FIRST FORK" : e.downstream ? " (downstream)" : "";
    return `<tr class="${cls}"><td>${i}</td><td><code>${esc(e.label)}</code></td><td>${e.status}${fork}</td><td>${e.severity}</td><td>${esc((e.differingPaths ?? []).join(", "))}</td></tr>`;
  }).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Trajectory diff \u2014 ${esc(diff.verdict)}</title>
<style>body{font-family:system-ui,sans-serif;margin:2rem;background:#0d1117;color:#e6edf3}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #30363d;padding:.4rem .6rem;text-align:left}
tr.fatal{background:#3d1418}tr.warn{background:#33270a}tr.same{opacity:.55}code{color:#79c0ff}</style></head>
<body><h1>Trajectory diff</h1>
<p>Baseline <code>${esc(a.header.traceId)}</code> (${a.events.length} steps) \u2192 candidate <code>${esc(b.header.traceId)}</code> (${b.events.length} steps).
Verdict: <strong>${esc(diff.verdict)}</strong>${diff.firstFork !== null ? `, first fork at step ${diff.firstFork}` : ""}.</p>
<table><tr><th>#</th><th>step</th><th>status</th><th>severity</th><th>differing paths</th></tr>
${rows}</table></body></html>
`;
}

// src/store.ts
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
function serializeTrace(trace) {
  return [JSON.stringify(trace.header), ...trace.events.map((e) => JSON.stringify(e))].join("\n") + "\n";
}
function parseTrace(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) throw new Error("empty trace");
  const header = JSON.parse(lines[0]);
  if (header.type !== "header") throw new Error('invalid trace header (expected type "header")');
  if (header.schemaVersion !== 1 && header.schemaVersion !== 2) {
    throw new Error(
      `unsupported trace schemaVersion ${String(header.schemaVersion)} (this forkpoint reads 1-2; upgrade agent-forkpoint to read this cassette)`
    );
  }
  const events = lines.slice(1).map((l, i) => {
    const e = JSON.parse(l);
    if (e.type !== "event" || typeof e.matchKey !== "string") throw new Error(`invalid event at line ${i + 2}`);
    return e;
  });
  return { header, events };
}
function migrateTrace(trace) {
  if (trace.header.schemaVersion === 2) return trace;
  return {
    header: { ...trace.header, schemaVersion: 2, seqSemantics: "completion" },
    events: trace.events.map((e) => ({ ...e, endSeq: e.endSeq ?? e.seq }))
  };
}
function readTrace(path) {
  return parseTrace(readFileSync(path, "utf8"));
}

// src/cli.ts
var HELP = `forkpoint \u2014 Agent Flight Recorder

Usage:
  forkpoint diff <baseline.jsonl> <candidate.jsonl> [--md] [--html <out.html>] [--fail-on fatal|warn|never]
  forkpoint inspect <trace.jsonl>
  forkpoint verify <trace.jsonl>          Scan for un-redacted secrets (pre-commit)
  forkpoint accept <candidate.jsonl> <baseline.jsonl>   Promote candidate to baseline
  forkpoint migrate <trace.jsonl> [out.jsonl]   Upgrade a v1 cassette to schema v2 (default: in place)

Exit codes: 0 = identical / ok, 1 = drift at/above --fail-on (default: fatal), 2 = usage or IO error.
`;
function fail(msg) {
  console.error(msg);
  process.exit(2);
}
function main(argv) {
  const [cmd, ...rest] = argv;
  const positional = rest.filter((a) => !a.startsWith("--"));
  const flag = (name) => {
    const i = rest.indexOf(name);
    return i === -1 ? void 0 : rest[i + 1];
  };
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(HELP);
    return;
  }
  try {
    if (cmd === "diff") {
      const [aPath, bPath] = positional;
      if (!aPath || !bPath) fail("usage: forkpoint diff <baseline.jsonl> <candidate.jsonl>");
      const a = readTrace(aPath), b = readTrace(bPath);
      const diff = diffTraces(a, b);
      const htmlOut = flag("--html");
      if (htmlOut) writeFileSync2(htmlOut, diffHtml(diff, a, b));
      if (rest.includes("--md") || !htmlOut) process.stdout.write(diffMarkdown(diff, aPath, bPath));
      if (htmlOut) console.error(`HTML report written to ${htmlOut}`);
      const failOn = flag("--fail-on") ?? "fatal";
      const bad = failOn === "never" ? false : failOn === "warn" ? diff.verdict !== "identical" : diff.verdict === "fatal-drift";
      process.exit(bad ? 1 : 0);
    } else if (cmd === "inspect") {
      const [path] = positional;
      if (!path) fail("usage: forkpoint inspect <trace.jsonl>");
      const trace = readTrace(path);
      console.log(`trace ${trace.header.traceId} \xB7 schema v${trace.header.schemaVersion} \xB7 ${trace.events.length} events \xB7 created ${trace.header.createdAt}`);
      if (trace.header.toolSchemasHash) console.log(`toolSchemasHash ${trace.header.toolSchemasHash.slice(0, 12)}\u2026`);
      for (const e of trace.events) {
        console.log(`#${e.seq} ${e.kind}${e.tool ? `:${e.tool}` : e.model ? `:${e.model}` : ""} ${e.status}${e.replayed ? " (replayed)" : ""} ${e.durationMs}ms key=${e.matchKey.slice(0, 8)} occ=${e.occurrence}${e.callId ? ` call=${e.parentId ? `${e.parentId}/` : ""}${e.callId}#${e.attempt ?? 0}` : ""}${e.parallelGroupId ? ` \u2225${e.parallelGroupId}` : ""}`);
      }
    } else if (cmd === "verify") {
      const [path] = positional;
      if (!path) fail("usage: forkpoint verify <trace.jsonl>");
      const found = scanSecrets(readFileSync2(path, "utf8"));
      if (found.length) {
        console.error(`\u2717 ${found.length} possible un-redacted secret(s) in ${path}: ${found.join(", ")}`);
        process.exit(1);
      }
      console.log(`\u2713 no un-redacted secrets found in ${path}`);
    } else if (cmd === "accept") {
      const [candidate, baseline] = positional;
      if (!candidate || !baseline) fail("usage: forkpoint accept <candidate.jsonl> <baseline.jsonl>");
      readTrace(candidate);
      copyFileSync(candidate, baseline);
      console.log(`baseline updated: ${baseline} \u2190 ${candidate} (review the diff before committing)`);
    } else if (cmd === "migrate") {
      const [path, out] = positional;
      if (!path) fail("usage: forkpoint migrate <trace.jsonl> [out.jsonl]");
      const trace = readTrace(path);
      if (trace.header.schemaVersion === 2) {
        console.log(`${path} is already schema v2`);
        return;
      }
      writeFileSync2(out ?? path, serializeTrace(migrateTrace(trace)));
      console.log(`migrated ${path} schema v1 -> v2${out ? ` (${out})` : ""}; seq semantics annotated as completion order`);
    } else {
      fail(`unknown command "${cmd}"

${HELP}`);
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}
main(process.argv.slice(2));
