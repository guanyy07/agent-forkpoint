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
 * as diffHtml): one row per variant, verdict-colored, with search,
 * click-to-sort columns and a theme toggle, for CI artifacts where a
 * Markdown table is not rendered. Sorting is view-only; the recorded
 * report order (input order) is the initial render.
 */
export function matrixHtml(rows: MatrixRow[], baselineLabel = "baseline"): string {
  const body = rows.map((r) => {
    const drift = r.summary["arg-drift"] + r.summary["output-drift"] +
      r.summary.added + r.summary.removed + r.summary["order-drift"];
    const search = `${r.label} ${r.verdict} ${r.firstForkLabel ?? ""}`.toLowerCase();
    return `<tr class="${escHtml(r.verdict)}" data-search="${escHtml(search)}"` +
      ` data-label="${escHtml(r.label)}" data-verdict="${escHtml(r.verdict)}"` +
      ` data-fork="${r.firstFork ?? ""}" data-drift="${drift}" data-tokens="${r.tokens}"` +
      ` data-delta="${r.tokenDeltaPct ?? ""}">` +
      `<td><code>${escHtml(r.label)}</code></td>` +
      `<td>${escHtml(r.verdict)}</td>` +
      `<td>${r.firstFork === null ? "—" : `#${r.firstFork} ${escHtml(r.firstForkLabel ?? "")}`}</td>` +
      `<td>${drift}</td><td>${r.tokens}</td>` +
      `<td>${r.tokenDeltaPct === null ? "—" : `${r.tokenDeltaPct >= 0 ? "+" : ""}${r.tokenDeltaPct.toFixed(1)}%`}</td></tr>`;
  }).join("\n");
  const counts = {
    identical: rows.filter((r) => r.verdict === "identical").length,
    drift: rows.filter((r) => r.verdict === "drift").length,
    fatal: rows.filter((r) => r.verdict === "fatal-drift").length,
  };
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Trajectory matrix — ${escHtml(baselineLabel)}</title>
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
<p class="sub">Baseline <code>${escHtml(baselineLabel)}</code> · ${rows.length} variant(s): ${counts.identical} identical · ${counts.drift} drift · ${counts.fatal} fatal-drift · warn-only by default: matrix reds are sampling signals, not a gate.</p>
<div class="controls" role="search">
<input type="search" id="q" placeholder="Filter variants…" aria-label="Filter variants">
<button type="button" id="theme" aria-label="Toggle color theme">◐ theme</button>
<span class="sub" id="count" aria-live="polite"></span>
</div>
<table><thead><tr>${[["label", "variant"], ["verdict", "verdict"], ["fork", "first fork"], ["drift", "drift steps"], ["tokens", "tokens"], ["delta", "Δ tokens"]]
    .map(([k, label]) => `<th aria-sort="none"><button type="button" data-sort="${k}">${label} ↕</button></th>`).join("")}</tr></thead>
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
btn.textContent=btn.textContent.replace(/[↕↑↓]$/,"")+(dir[key]==="asc"?"↑":"↓");
});});
document.getElementById("theme").addEventListener("click",function(){
var cur=document.documentElement.getAttribute("data-theme");
var dark=cur?cur==="dark":window.matchMedia("(prefers-color-scheme: dark)").matches;
document.documentElement.setAttribute("data-theme",dark?"light":"dark");});
apply();
})();
</script>
</body></html>\n`;
}
