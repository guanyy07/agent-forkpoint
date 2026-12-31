import { canonical, differingPaths } from "./normalize.js";
import type { Trace, TraceEvent } from "./types.js";

export type DiffStatus = "same" | "arg-drift" | "output-drift" | "added" | "removed";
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

function label(e: TraceEvent): string {
  return e.kind === "mcp" ? `mcp:${e.tool ?? "?"}` : `${e.kind}:${e.model ?? "?"}`;
}
function alignKey(e: TraceEvent): string { return label(e); }

/** LCS alignment over (kind, tool/model) — DeepSeek draft, hardened in review. */
function lcsPairs(a: TraceEvent[], b: TraceEvent[]): Array<[number, number]> {
  const n = a.length, m = b.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = alignKey(a[i]!) === alignKey(b[j]!)
        ? dp[i + 1]![j + 1]! + 1
        : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (alignKey(a[i]!) === alignKey(b[j]!)) { pairs.push([i, j]); i++; j++; }
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
    else j++;
  }
  return pairs;
}

export function diffTraces(a: Trace, b: Trace, opts: { writeTools?: string[] } = {}): TraceDiff {
  const isWrite = (e: TraceEvent) =>
    e.kind === "mcp" && e.tool !== undefined &&
    ((opts.writeTools ?? []).includes(e.tool) || WRITE_HINT.test(e.tool));
  const pairs = lcsPairs(a.events, b.events);
  const pairedA = new Map(pairs);
  const pairedB = new Map(pairs.map(([x, y]) => [y, x]));
  const entries: DiffEntry[] = [];

  let ai = 0, bi = 0;
  const pushPair = (x: number, y: number) => {
    const ea = a.events[x]!, eb = b.events[y]!;
    const reqSame = canonical(ea.request) === canonical(eb.request);
    const resSame = canonical(ea.response) === canonical(eb.response);
    const status: DiffStatus = !reqSame ? "arg-drift" : !resSame ? "output-drift" : "same";
    entries.push({
      status,
      severity: status === "same" ? "info" : isWrite(ea) ? "fatal" : "warn",
      label: label(ea), aIndex: x, bIndex: y, downstream: false,
      ...(status !== "same"
        ? { differingPaths: differingPaths(reqSame ? ea.response : ea.request, reqSame ? eb.response : eb.request) }
        : {}),
    });
  };
  while (ai < a.events.length || bi < b.events.length) {
    if (ai < a.events.length && pairedA.get(ai) === bi) { pushPair(ai, bi); ai++; bi++; }
    else if (ai < a.events.length && !pairedA.has(ai)) {
      const e = a.events[ai]!;
      entries.push({ status: "removed", severity: isWrite(e) ? "fatal" : "warn", label: label(e), aIndex: ai, downstream: false });
      ai++;
    } else if (bi < b.events.length && !pairedB.has(bi)) {
      const e = b.events[bi]!;
      entries.push({ status: "added", severity: isWrite(e) ? "fatal" : "warn", label: label(e), bIndex: bi, downstream: false });
      bi++;
    } else { pushPair(ai, bi); ai++; bi++; }
  }

  const firstFork = entries.findIndex((e) => e.status !== "same");
  entries.forEach((e, i) => { e.downstream = firstFork !== -1 && i > firstFork && e.status !== "same"; });
  const summary: Record<DiffStatus, number> = { same: 0, "arg-drift": 0, "output-drift": 0, added: 0, removed: 0 };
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

export function diffMarkdown(diff: TraceDiff, aName = "baseline", bName = "candidate"): string {
  const lines: string[] = [];
  lines.push(`## Trajectory diff: ${aName} → ${bName}`);
  lines.push("");
  if (diff.firstFork === null) {
    lines.push(`✅ **Identical trajectory** (${diff.summary.same} steps). No fork point.`);
  } else {
    const fork = diff.entries[diff.firstFork]!;
    lines.push(`🔀 **First fork at step ${diff.firstFork}**: \`${fork.label}\` — ${fork.status}` +
      (fork.differingPaths?.length ? ` (differs at ${fork.differingPaths.map((p) => `\`${p}\``).join(", ")})` : "") +
      ` [${fork.severity.toUpperCase()}]`);
    lines.push("");
    lines.push(`Verdict: **${diff.verdict}** · same ${diff.summary.same} · arg-drift ${diff.summary["arg-drift"]} · ` +
      `output-drift ${diff.summary["output-drift"]} · added ${diff.summary.added} · removed ${diff.summary.removed}` +
      (diff.tokenDeltaPct !== null ? ` · tokens ${diff.tokenDeltaPct >= 0 ? "+" : ""}${diff.tokenDeltaPct}%` : ""));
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

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Single self-contained HTML report — no server, no external assets. */
export function diffHtml(diff: TraceDiff, a: Trace, b: Trace): string {
  const rows = diff.entries.map((e, i) => {
    const cls = e.status === "same" ? "same" : e.severity;
    const fork = i === diff.firstFork ? " ⬅ FIRST FORK" : e.downstream ? " (downstream)" : "";
    return `<tr class="${cls}"><td>${i}</td><td><code>${esc(e.label)}</code></td><td>${e.status}${fork}</td>` +
      `<td>${e.severity}</td><td>${esc((e.differingPaths ?? []).join(", "))}</td></tr>`;
  }).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Trajectory diff — ${esc(diff.verdict)}</title>
<style>body{font-family:system-ui,sans-serif;margin:2rem;background:#0d1117;color:#e6edf3}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #30363d;padding:.4rem .6rem;text-align:left}
tr.fatal{background:#3d1418}tr.warn{background:#33270a}tr.same{opacity:.55}code{color:#79c0ff}</style></head>
<body><h1>Trajectory diff</h1>
<p>Baseline <code>${esc(a.header.traceId)}</code> (${a.events.length} steps) → candidate <code>${esc(b.header.traceId)}</code> (${b.events.length} steps).
Verdict: <strong>${esc(diff.verdict)}</strong>${diff.firstFork !== null ? `, first fork at step ${diff.firstFork}` : ""}.</p>
<table><tr><th>#</th><th>step</th><th>status</th><th>severity</th><th>differing paths</th></tr>
${rows}</table></body></html>\n`;
}
