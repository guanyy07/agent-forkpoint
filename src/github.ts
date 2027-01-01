import type { DiffEntry, DiffReport, FailOn } from "./diff.js";
import type { MatrixRow } from "./matrix.js";

/**
 * GitHub Actions workflow-command annotations (`::error` / `::warning`
 * / `::notice`) for `forkpoint diff --github` and
 * `forkpoint matrix --github` — the GitHub-native counterpart of the
 * JUnit reporters, with the same gate semantics: drift at/above
 * `failOn` is an `::error`, drift below the gate is a `::warning`,
 * and a clean run is a single `::notice`. So `::error` lines exist
 * exactly when the CLI exits 1 under the same `--fail-on`; the
 * annotations themselves never change the exit code (GitHub does not
 * fail a job for an `::error` line — the exit code does).
 *
 * No `file=`/`line=` properties are emitted: cassette steps are not
 * source lines, and inventing a location would send reviewers to the
 * wrong place. The step number, tool/model label, status, severity
 * and differing paths ride in the title/message instead. No
 * request/response bodies are included (the diff report has none).
 *
 * Every cassette- or caller-controlled string is workflow-command
 * escaped before interpolation, so a crafted tool name containing a
 * newline cannot forge a second command (e.g. a fake `::error`, or
 * worse, `::add-mask::` / `::set-output`-style lines) in the log.
 */

/** Default cap on per-entry / per-variant annotations. GitHub renders
 * only a limited number of annotations per step, and a 500-step
 * cascade annotated line-by-line buries the first fork; overflow is
 * summarized in one extra line, never silently dropped. */
export const GITHUB_ANNOTATION_CAP = 20;

export interface DiffGithubOptions {
  /**
   * Gate threshold, same semantics as the CLI `--fail-on` (default
   * "fatal"): drift at/above it becomes `::error`, drift below it
   * `::warning`. `::error` therefore exists exactly when
   * `forkpoint diff --fail-on <same>` exits 1.
   */
  failOn?: FailOn;
  /** Recorded in the clean-run notice / first-fork message. */
  baselineLabel?: string;
  candidateLabel?: string;
  /**
   * Max per-entry annotations (default {@link GITHUB_ANNOTATION_CAP}).
   * The first fork and gated (error) entries are kept first; any
   * overflow adds one summary annotation naming how many drifted
   * steps were not annotated, by severity.
   */
  maxAnnotations?: number;
}

export interface MatrixGithubOptions {
  /**
   * Gate threshold, same semantics as the CLI `matrix --fail-on`
   * (default "never" — matrix is warn-only sampling unless the caller
   * explicitly opts into a gate): variants at/above it become
   * `::error`, drifted variants below it `::warning`. `::error`
   * therefore exists exactly when `forkpoint matrix --fail-on <same>`
   * exits 1 — never, by default.
   */
  failOn?: FailOn;
  /** Recorded in the clean-run notice. */
  baselineLabel?: string;
  /** Candidate trace path per variant label, in that variant's message. */
  candidateLabels?: Readonly<Record<string, string>>;
  /** Max per-variant annotations; overflow is summarized, not dropped. */
  maxAnnotations?: number;
}

function checkedFailOn(failOn: FailOn | undefined, fallback: FailOn, who: string): FailOn {
  const v = failOn ?? fallback;
  if (v !== "fatal" && v !== "warn" && v !== "never") {
    throw new Error(`${who}: failOn must be fatal|warn|never, got "${String(v)}"`);
  }
  return v;
}

function checkedCap(max: number | undefined, who: string): number {
  const v = max ?? GITHUB_ANNOTATION_CAP;
  if (!Number.isInteger(v) || v < 1) {
    throw new Error(`${who}: maxAnnotations must be a positive integer, got "${String(v)}"`);
  }
  return v;
}

/** Truncate by code points (never split a surrogate pair), before
 * escaping (never cut a `%XX` sequence). Marker keeps it visible. */
function truncateCodePoints(s: string, cap: number): string {
  if (s.length <= cap) return s;
  const pts = Array.from(s);
  if (pts.length <= cap) return s;
  return `${pts.slice(0, cap).join("")}… [truncated ${pts.length - cap} chars]`;
}

/**
 * Neutralize characters GitHub's escaping does not cover: other C0/C1
 * controls and DEL (terminal-escape injection into CI logs — the same
 * concern as the CLI's inspect output) become "?", lone surrogates
 * become U+FFFD. Tab, CR and LF pass through to the escapers below
 * (CR/LF become %0D/%0A; tab is inert in a log line).
 */
function sanitize(s: string): string {
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff) out += "�";
    else if ((cp < 0x20 && cp !== 0x9 && cp !== 0xa && cp !== 0xd) ||
             (cp >= 0x7f && cp <= 0x9f)) out += "?";
    else out += ch;
  }
  return out;
}

/**
 * Workflow-command data escaping (the message after the final `::`):
 * `%` first (so the `%` of the escapes introduced next is not itself
 * re-escaped, and a literal `%0A` in cassette text stays literal
 * text instead of decoding to a newline), then CR/LF. A newline left
 * raw would let cassette text start a forged command on the next
 * log line.
 */
function escapeData(s: string): string {
  return sanitize(s)
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

/**
 * Workflow-command property escaping (e.g. `title=...`): data escaping
 * plus `:` and `,`, which delimit properties — a raw `:` or `,` in a
 * title could otherwise smuggle extra properties (or end the
 * property list early and shift the message boundary).
 */
function escapeProperty(s: string): string {
  return escapeData(s)
    .replace(/:/g, "%3A")
    .replace(/,/g, "%2C");
}

type Level = "error" | "warning" | "notice";

function annotation(level: Level, title: string, message: string): string {
  return `::${level} title=${escapeProperty(truncateCodePoints(title, 200))}::` +
    escapeData(message);
}

const LABEL_CAP = 200;
const PATH_CAP = 120;
const MAX_PATHS_SHOWN = 10;

function pathsText(e: DiffEntry): string {
  const paths = e.differingPaths ?? [];
  const shown = paths.slice(0, MAX_PATHS_SHOWN)
    .map((p) => truncateCodePoints(p, PATH_CAP));
  return shown.join(", ") +
    (paths.length > MAX_PATHS_SHOWN ? `, … and ${paths.length - MAX_PATHS_SHOWN} more` : "");
}

/**
 * GitHub Actions annotations for a diff — a projection of the frozen
 * {@link DiffReport} behind `diff --json`, never a second verdict
 * computation. One annotation per drifted entry (identical steps are
 * not annotated), capped at `maxAnnotations` with an overflow summary
 * annotation when the cap bites; the first fork is always kept, then
 * gated (`::error`) entries, then the rest in step order, and the
 * kept annotations print in step order. An identical trajectory is a
 * single `::notice` clean signal, so a green run still says so in
 * the checks UI instead of saying nothing.
 */
export function diffGithubAnnotations(
  report: DiffReport, opts: DiffGithubOptions = {},
): string {
  const failOn = checkedFailOn(opts.failOn, "fatal", "diffGithubAnnotations");
  const cap = checkedCap(opts.maxAnnotations, "diffGithubAnnotations");
  const gated = (e: DiffEntry): boolean =>
    e.status !== "same" &&
    (failOn === "warn" || (failOn === "fatal" && e.severity === "fatal"));

  if (report.firstFork === null) {
    const where = opts.baselineLabel !== undefined || opts.candidateLabel !== undefined
      ? `${truncateCodePoints(opts.baselineLabel ?? "baseline", LABEL_CAP)} → ` +
        `${truncateCodePoints(opts.candidateLabel ?? "candidate", LABEL_CAP)}: `
      : "";
    return annotation("notice", "forkpoint: identical trajectory",
      `${where}no fork — ${report.summary.same} step(s) identical, verdict identical ` +
      `(fail-on: ${failOn}).`) + "\n";
  }

  const drifted = report.entries
    .map((entry, step) => ({ entry, step }))
    .filter(({ entry }) => entry.status !== "same");
  // Keep the first fork first, then gated errors, then the rest —
  // each in step order — so the cap can never hide the root fork or
  // a gating failure behind downstream cascade warnings.
  const rank = ({ entry, step }: { entry: DiffEntry; step: number }): number =>
    step === report.firstFork ? 0 : gated(entry) ? 1 : 2;
  const kept = [...drifted]
    .sort((x, y) => rank(x) - rank(y) || x.step - y.step)
    .slice(0, cap)
    .sort((x, y) => x.step - y.step);
  const omitted = drifted.length - kept.length;

  const lines = kept.map(({ entry: e, step }) => {
    const isFork = step === report.firstFork;
    const title = isFork
      ? `forkpoint first fork: ${e.status} [${e.severity}]`
      : `forkpoint drift: ${e.status} [${e.severity}]${e.downstream ? " (downstream)" : ""}`;
    const parts = [
      `step ${step}: ${truncateCodePoints(e.label, LABEL_CAP)} — ${e.status} [${e.severity}]` +
        (isFork ? " (first fork)" : e.downstream ? " (downstream of first fork)" : ""),
      ...((e.differingPaths?.length ?? 0) > 0 ? [`differs at: ${pathsText(e)}`] : []),
      `baseline step: ${e.aIndex ?? "—"} · candidate step: ${e.bIndex ?? "—"}`,
      ...(isFork
        ? [`verdict: ${report.verdict} · fail-on: ${failOn} · ` +
           `first fork at step ${report.firstFork}; fix the first fork first, ` +
           `downstream drift is likely cascade`]
        : []),
    ];
    return annotation(gated(e) ? "error" : "warning", title, parts.join("; ") + ".");
  });

  if (omitted > 0) {
    const keptSteps = new Set(kept.map(({ step }) => step));
    const rest = drifted.filter(({ step }) => !keptSteps.has(step));
    const bySeverity = (sev: DiffEntry["severity"]) =>
      rest.filter(({ entry }) => entry.severity === sev).length;
    const gatedOmitted = rest.some(({ entry }) => gated(entry));
    lines.push(annotation(gatedOmitted ? "error" : "warning",
      "forkpoint: more drift not annotated",
      `${omitted} more drifted step(s) not annotated (cap ${cap}): ` +
      `${bySeverity("fatal")} fatal · ${bySeverity("warn")} warn · ${bySeverity("info")} info; ` +
      `first fork at step ${report.firstFork}, verdict ${report.verdict} (fail-on: ${failOn}). ` +
      `Run forkpoint diff --md or --json for the full list.`));
  }
  return lines.join("\n") + "\n";
}

/**
 * GitHub Actions annotations for a variant matrix — the matrix
 * counterpart of {@link diffGithubAnnotations}, same dialect and
 * gate semantics, including the warn-only default: with no
 * `failOn`, drifted variants are `::warning`s and there is no
 * `::error` (the CLI exits 0). One annotation per drifted variant
 * (identical variants are counted, not annotated), capped with an
 * overflow summary; gated variants are kept first. A matrix with no
 * drift at all (or no variants) is a single `::notice`.
 */
export function matrixGithubAnnotations(
  rows: MatrixRow[], opts: MatrixGithubOptions = {},
): string {
  const failOn = checkedFailOn(opts.failOn, "never", "matrixGithubAnnotations");
  const cap = checkedCap(opts.maxAnnotations, "matrixGithubAnnotations");
  const gated = (r: MatrixRow): boolean =>
    failOn === "warn" ? r.verdict !== "identical"
    : failOn === "fatal" ? r.verdict === "fatal-drift"
    : false;

  const drifted = rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => row.verdict !== "identical");
  if (drifted.length === 0) {
    const where = opts.baselineLabel !== undefined
      ? ` vs ${truncateCodePoints(opts.baselineLabel, LABEL_CAP)}` : "";
    return annotation("notice", "forkpoint matrix: no drift",
      rows.length === 0
        ? `no variants to compare${where} (fail-on: ${failOn}).`
        : `all ${rows.length} variant(s) identical to baseline${where} (fail-on: ${failOn}).`) + "\n";
  }

  const kept = [...drifted]
    .sort((x, y) =>
      Number(gated(y.row)) - Number(gated(x.row)) || x.index - y.index)
    .slice(0, cap)
    .sort((x, y) => x.index - y.index);
  const omitted = drifted.length - kept.length;

  const lines = kept.map(({ row: r }) => {
    const driftSteps = r.summary["arg-drift"] + r.summary["output-drift"] +
      r.summary.added + r.summary.removed + r.summary["order-drift"];
    // typeof guard: a label like "__proto__"/"constructor" must not
    // resolve through Object.prototype when no path was recorded.
    const candidate = opts.candidateLabels?.[r.label];
    const parts = [
      `variant ${truncateCodePoints(r.label, LABEL_CAP)}: ${r.verdict}`,
      ...(typeof candidate === "string"
        ? [`candidate: ${truncateCodePoints(candidate, LABEL_CAP)}`] : []),
      r.firstFork === null
        ? "first fork: none"
        : `first fork: step ${r.firstFork}` +
          (r.firstForkLabel ? ` ${truncateCodePoints(r.firstForkLabel, LABEL_CAP)}` : ""),
      `drift steps: ${driftSteps} (same ${r.summary.same} · arg-drift ${r.summary["arg-drift"]} · ` +
        `output-drift ${r.summary["output-drift"]} · added ${r.summary.added} · ` +
        `removed ${r.summary.removed} · order-drift ${r.summary["order-drift"]})`,
      `tokens: ${r.tokens} · Δ tokens: ` +
        (r.tokenDeltaPct === null || !Number.isFinite(r.tokenDeltaPct)
          ? "—"
          : `${r.tokenDeltaPct >= 0 ? "+" : ""}${r.tokenDeltaPct.toFixed(1)}%`),
      `fail-on: ${failOn}`,
    ];
    return annotation(gated(r) ? "error" : "warning",
      `forkpoint matrix: ${r.verdict} variant`, parts.join("; ") + ".");
  });

  if (omitted > 0) {
    const keptIdx = new Set(kept.map(({ index }) => index));
    const rest = drifted.filter(({ index }) => !keptIdx.has(index));
    const gatedOmitted = rest.some(({ row }) => gated(row));
    lines.push(annotation(gatedOmitted ? "error" : "warning",
      "forkpoint matrix: more variants not annotated",
      `${omitted} more drifted variant(s) not annotated (cap ${cap}): ` +
      `${rest.filter(({ row }) => row.verdict === "fatal-drift").length} fatal-drift · ` +
      `${rest.filter(({ row }) => row.verdict === "drift").length} drift ` +
      `(fail-on: ${failOn}). Run forkpoint matrix --json for the full table.`));
  }
  return lines.join("\n") + "\n";
}
