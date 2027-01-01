import {
  diffTraces, mdSafe, xmlAttr, xmlText, type FailOn, type TraceDiff,
} from "./diff.js";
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

export interface MatrixJunitOptions {
  /**
   * Gate threshold, same semantics as the CLI `matrix --fail-on`
   * (default "never" — matrix is warn-only sampling unless the caller
   * explicitly opts into a gate, unlike `diff` whose default is
   * "fatal"): a variant at/above it becomes a JUnit `<failure>`, a
   * drifted variant below it stays a passing testcase annotated in
   * `<system-out>`. Failures therefore exist exactly when the CLI
   * would exit 1.
   */
  failOn?: FailOn;
  /** Testsuite name. Default "agent-forkpoint trajectory matrix". */
  suiteName?: string;
  /** Recorded as a testsuite property (never in testcase identity). */
  baselineLabel?: string;
  /**
   * Candidate trace path per variant label, recorded in that
   * variant's failure/system-out detail (never in testcase identity,
   * so renaming a file does not reset CI history for the variant).
   */
  candidateLabels?: Readonly<Record<string, string>>;
}

/**
 * JUnit XML projection of matrix rows — the matrix counterpart of
 * diffJunit, with the same structure and gate semantics so CI
 * tooling sees one dialect: a single testsuite, one testcase per
 * variant (name = variant label, classname "agent-forkpoint.matrix";
 * no timestamps or hashes, so history/flaky detection key on the
 * label the caller chose). One suite with per-variant testcases —
 * rather than a testsuite per variant — because variants are the
 * comparable units a matrix run is judged on, exactly as diff entries
 * are for a diff run; it also keeps suite counts meaningful in
 * GitLab/Jenkins report UIs that aggregate per suite.
 *
 * Gate semantics mirror the CLI exit code exactly, including the
 * warn-only default: `failOn` defaults to "never", so a plain
 * `matrix --junit` report has zero failures and exits 0 even when
 * variants drifted — the drift is still reported, as a *passing*
 * testcase with the detail in `<system-out>`, never `<skipped>`
 * (the variant was compared). With `--fail-on warn` any non-identical
 * variant is a `<failure>`; with `--fail-on fatal` only
 * `fatal-drift` variants are. So `failures > 0` iff
 * `forkpoint matrix --fail-on <same>` exits 1. `errors`/`skipped`
 * are always 0 and `time` is 0, as in diffJunit. Token counts and
 * Δ tokens ride in the per-variant detail; no request/response
 * bodies are included (matrix rows carry none).
 */
export function matrixJunit(rows: MatrixRow[], opts: MatrixJunitOptions = {}): string {
  const failOn = opts.failOn ?? "never";
  if (failOn !== "fatal" && failOn !== "warn" && failOn !== "never") {
    throw new Error(`matrixJunit: failOn must be fatal|warn|never, got "${String(failOn)}"`);
  }
  const gated = (r: MatrixRow): boolean =>
    failOn === "warn" ? r.verdict !== "identical"
    : failOn === "fatal" ? r.verdict === "fatal-drift"
    : false;
  const detail = (r: MatrixRow): string[] => {
    const driftSteps = r.summary["arg-drift"] + r.summary["output-drift"] +
      r.summary.added + r.summary.removed + r.summary["order-drift"];
    // typeof guard: a label like "__proto__"/"constructor" must not
    // resolve through Object.prototype when no path was recorded.
    const candidate = opts.candidateLabels?.[r.label];
    return [
      `variant: ${r.label}`,
      ...(typeof candidate === "string" ? [`candidate: ${candidate}`] : []),
      `verdict: ${r.verdict} · fail-on: ${failOn}`,
      r.firstFork === null
        ? "first fork: none"
        : `first fork: #${r.firstFork}${r.firstForkLabel ? ` ${r.firstForkLabel}` : ""}`,
      `drift steps: ${driftSteps} (same ${r.summary.same} · arg-drift ${r.summary["arg-drift"]} · ` +
        `output-drift ${r.summary["output-drift"]} · added ${r.summary.added} · ` +
        `removed ${r.summary.removed} · order-drift ${r.summary["order-drift"]})`,
      `tokens: ${r.tokens} · Δ tokens: ` +
        (r.tokenDeltaPct === null || !Number.isFinite(r.tokenDeltaPct)
          ? "—"
          : `${r.tokenDeltaPct >= 0 ? "+" : ""}${r.tokenDeltaPct.toFixed(1)}%`),
    ];
  };
  interface JunitCase { name: string; failure?: { message: string; type: string; body: string }; systemOut?: string }
  const cases: JunitCase[] = rows.map((r) => {
    if (gated(r)) {
      return { name: r.label, failure: {
        message: `${r.label}: ${r.verdict}` +
          (r.firstFork === null ? "" :
            `, first fork #${r.firstFork}${r.firstForkLabel ? ` ${r.firstForkLabel}` : ""}`),
        type: r.verdict,
        body: detail(r).join("\n"),
      } };
    }
    return { name: r.label, systemOut: r.verdict === "identical"
      ? `Identical to baseline.\n${detail(r).join("\n")}`
      : `Drift below the fail-on gate (fail-on=${failOn}): reported, not failing.\n` +
        detail(r).join("\n") };
  });
  if (cases.length === 0) {
    // No variants (library callers only; the CLI requires ≥1): one
    // passing testcase, so CI reporters never see a zero-test suite.
    cases.push({ name: "matrix (no variants)",
      systemOut: "No variants to compare against the baseline." });
  }
  // Counts are derived from the final testcase nodes, never tallied
  // separately where they could drift from the emitted XML.
  const failures = cases.filter((c) => c.failure !== undefined).length;
  const counts = `tests="${cases.length}" failures="${failures}" errors="0" skipped="0" time="0"`;
  const properties: Array<[string, string]> = [
    ["fail-on", failOn],
    ...(opts.baselineLabel !== undefined ? [["baseline", opts.baselineLabel] as [string, string]] : []),
    ["variants", String(rows.length)],
    ["identical", String(rows.filter((r) => r.verdict === "identical").length)],
    ["drift", String(rows.filter((r) => r.verdict === "drift").length)],
    ["fatal-drift", String(rows.filter((r) => r.verdict === "fatal-drift").length)],
  ];
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuites ${counts}>`,
    `  <testsuite name="${xmlAttr(opts.suiteName ?? "agent-forkpoint trajectory matrix")}" ${counts}>`,
    `    <properties>`,
    ...properties.map(([k, v]) => `      <property name="${xmlAttr(k)}" value="${xmlAttr(v)}"/>`),
    `    </properties>`,
  ];
  for (const c of cases) {
    const open = `    <testcase name="${xmlAttr(c.name)}" classname="agent-forkpoint.matrix" time="0"`;
    if (c.failure) {
      lines.push(`${open}>`,
        `      <failure message="${xmlAttr(c.failure.message)}" type="${xmlAttr(c.failure.type)}">${xmlText(c.failure.body)}</failure>`,
        `    </testcase>`);
    } else {
      lines.push(`${open}>`,
        `      <system-out>${xmlText(c.systemOut ?? "")}</system-out>`,
        `    </testcase>`);
    }
  }
  lines.push(`  </testsuite>`, `</testsuites>`);
  return lines.join("\n") + "\n";
}
