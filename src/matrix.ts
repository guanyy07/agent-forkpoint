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
