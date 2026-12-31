import { diffTraces, mdSafe, type TraceDiff } from "./diff.js";
import type { Trace } from "./types.js";

export interface MatrixCandidate {
  label: string;
  trace: Trace;
}

export interface MatrixRow {
  label: string;
  verdict: TraceDiff["verdict"];
  firstFork: number | null;
  firstForkLabel: string | null;
  summary: TraceDiff["summary"];
  tokens: number;
  tokenDeltaPct: number | null;
}

/**
 * Multi-variant regression matrix (Roadmap Phase 4.2, warn-only by
 * default): one baseline, N candidate traces (model/prompt variants
 * recorded with frozen tools). Report order is input order, regardless
 * of how the candidates were produced. This compares recorded traces;
 * it does not run models — running variants stays in your harness,
 * where budget caps belong.
 */
export function matrixReport(baseline: Trace, candidates: MatrixCandidate[]): MatrixRow[] {
  return candidates.map(({ label, trace }) => {
    const diff = diffTraces(baseline, trace);
    const fork = diff.firstFork === null ? undefined : diff.entries[diff.firstFork];
    return {
      label,
      verdict: diff.verdict,
      firstFork: diff.firstFork,
      firstForkLabel: fork ? `${fork.label} (${fork.status})` : null,
      summary: diff.summary,
      tokens: trace.events.reduce(
        (s, e) => s + (e.usage?.inputTokens ?? 0) + (e.usage?.outputTokens ?? 0), 0),
      tokenDeltaPct: diff.tokenDeltaPct,
    };
  });
}

export function matrixMarkdown(rows: MatrixRow[], baselineLabel = "baseline"): string {
  const icon = (v: MatrixRow["verdict"]) =>
    v === "identical" ? "✅" : v === "fatal-drift" ? "🛑" : "⚠️";
  const lines = [
    `## Trajectory matrix vs \`${mdSafe(baselineLabel)}\``,
    "",
    "| variant | verdict | first fork | drift steps | tokens | Δ tokens |",
    "|---|---|---|---|---|---|",
  ];
  for (const r of rows) {
    const driftSteps = r.summary["arg-drift"] + r.summary["output-drift"] +
      r.summary.added + r.summary.removed + r.summary["order-drift"];
    lines.push(
      `| ${mdSafe(r.label)} | ${icon(r.verdict)} ${r.verdict} | ` +
      `${r.firstFork === null ? "—" : `#${r.firstFork} ${mdSafe(r.firstForkLabel ?? "")}`} | ` +
      `${driftSteps} | ${r.tokens} | ` +
      `${r.tokenDeltaPct === null ? "—" : `${r.tokenDeltaPct >= 0 ? "+" : ""}${r.tokenDeltaPct.toFixed(1)}%`} |`);
  }
  lines.push("", "_Warn-only by default: matrix reds are sampling signals, not a gate._", "");
  return lines.join("\n");
}

function escHtml(s: string): string {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * Self-contained HTML matrix report (same no-CDN / escaped / CSP rules
 * as diffHtml): one row per variant, verdict-colored, for CI artifacts
 * where a Markdown table is not rendered.
 */
export function matrixHtml(rows: MatrixRow[], baselineLabel = "baseline"): string {
  const body = rows.map((r) => {
    const drift = r.summary["arg-drift"] + r.summary["output-drift"] +
      r.summary.added + r.summary.removed + r.summary["order-drift"];
    return `<tr class="${escHtml(r.verdict)}"><td><code>${escHtml(r.label)}</code></td>` +
      `<td>${escHtml(r.verdict)}</td>` +
      `<td>${r.firstFork === null ? "—" : `#${r.firstFork} ${escHtml(r.firstForkLabel ?? "")}`}</td>` +
      `<td>${drift}</td><td>${r.tokens}</td>` +
      `<td>${r.tokenDeltaPct === null ? "—" : `${r.tokenDeltaPct >= 0 ? "+" : ""}${r.tokenDeltaPct.toFixed(1)}%`}</td></tr>`;
  }).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Trajectory matrix — ${escHtml(baselineLabel)}</title>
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
<p class="sub">Baseline <code>${escHtml(baselineLabel)}</code> · ${rows.length} variant(s) · warn-only by default: matrix reds are sampling signals, not a gate.</p>
<table><thead><tr><th>variant</th><th>verdict</th><th>first fork</th><th>drift steps</th><th>tokens</th><th>Δ tokens</th></tr></thead>
<tbody>
${body}
</tbody></table></body></html>\n`;
}
