import type { DiffEntry, DiffReport, FailOn } from "./diff.js";
import type { MatrixRow } from "./matrix.js";
import { sha256 } from "./normalize.js";

/**
 * SARIF 2.1.0 reporters (`forkpoint diff --sarif out.sarif`,
 * `forkpoint matrix --sarif out.sarif`) for code-scanning consumers
 * (GitHub code scanning via `github/codeql-action/upload-sarif`, and
 * any other SARIF ingester) — the persistent-alert counterpart of
 * the JUnit reporters (test-report UIs) and the GitHub Actions
 * annotations (per-run log lines): uploaded results become alerts
 * that dedupe across runs via `partialFingerprints`, can be triaged
 * / dismissed, and close when a later upload under the same category
 * no longer reports them.
 *
 * Gate semantics mirror the CLI exit code exactly, as with `--junit`
 * and `--github`: drift at/above `failOn` is level `"error"`, drift
 * below the gate is `"warning"`, so `"error"` results exist exactly
 * when the CLI exits 1 under the same `--fail-on` (matrix keeps its
 * warn-only default — warnings only, exit 0). The SARIF file itself
 * never changes the exit code. An identical diff / all-identical
 * matrix is an empty `results` array — deliberately not a synthetic
 * "clean" result, because an empty upload under the same category
 * is how code scanning closes previously reported alerts.
 *
 * Location honesty: SARIF consumers (GitHub included) require a
 * physical location to display a result, but a cassette step is not
 * a source line — the same reason `--github` emits no `file=`/`line=`.
 * So every result anchors to the whole candidate cassette artifact
 * (`artifactLocation.uri` = the candidate label as a URI, region
 * line 1) and carries the step number, tool/model label, differing
 * paths and verdict in the message and `properties` instead of
 * pretending step N is line N of anything. Pass a repo-relative
 * candidate path for the alert to land on a file GitHub can show.
 * No request/response bodies are included (the diff report and
 * matrix rows carry none), and no `security-severity` is emitted:
 * trajectory drift is a correctness signal, not a vulnerability.
 */

export interface DiffSarifOptions {
  /**
   * Gate threshold, same semantics as the CLI `--fail-on` (default
   * `"fatal"`): drift at/above it becomes level `"error"`, drift
   * below it `"warning"`. `"error"` therefore exists exactly when
   * `forkpoint diff --fail-on <same>` exits 1.
   */
  failOn?: FailOn;
  /** Recorded in run properties (never in result identity). */
  baselineLabel?: string;
  /**
   * Candidate cassette path, used as the results' artifact URI
   * (repo-relative paths display best in code scanning) and recorded
   * in run properties. Default `"candidate.jsonl"`.
   */
  candidateLabel?: string;
  /** Tool version for `tool.driver.semanticVersion` (must be semver). */
  toolVersion?: string;
  /**
   * Code-scanning category (`run.automationDetails.id`): uploads
   * under one category replace each other, so give each distinct
   * diff/matrix its own. Omit to let the uploader assign one
   * (e.g. `upload-sarif`'s `category` input).
   */
  category?: string;
}

export interface MatrixSarifOptions {
  /**
   * Gate threshold, same semantics as the CLI `matrix --fail-on`
   * (default `"never"` — matrix is warn-only sampling unless the
   * caller explicitly opts into a gate): variants at/above it become
   * level `"error"`, drifted variants below it `"warning"`.
   * `"error"` therefore exists exactly when
   * `forkpoint matrix --fail-on <same>` exits 1 — never, by default.
   */
  failOn?: FailOn;
  /** Recorded in run properties (never in result identity). */
  baselineLabel?: string;
  /**
   * Candidate trace path per variant label, used as that variant's
   * artifact URI. Variants without one anchor to
   * `agent-forkpoint/<label>.jsonl`.
   */
  candidateLabels?: Readonly<Record<string, string>>;
  /** Tool version for `tool.driver.semanticVersion` (must be semver). */
  toolVersion?: string;
  /** Code-scanning category; see {@link DiffSarifOptions.category}. */
  category?: string;
}

function checkedFailOn(failOn: FailOn | undefined, fallback: FailOn, who: string): FailOn {
  const v = failOn ?? fallback;
  if (v !== "fatal" && v !== "warn" && v !== "never") {
    throw new Error(`${who}: failOn must be fatal|warn|never, got "${String(v)}"`);
  }
  return v;
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function checkedToolVersion(v: string | undefined, who: string): string | undefined {
  if (v === undefined) return undefined;
  if (!SEMVER.test(v)) {
    throw new Error(`${who}: toolVersion must be a semantic version, got "${v}"`);
  }
  return v;
}

function checkedCategory(v: string | undefined, who: string): string | undefined {
  if (v === undefined) return undefined;
  // automationDetails.id is "category/run-id"; a trailing slash makes
  // the whole string the category. Control characters would corrupt
  // the identity code scanning matches uploads by — refuse them.
  // eslint-disable-next-line no-control-regex
  if (v.length === 0 || /[\u0000-\u001f\u007f-\u009f]/.test(v)) {
    throw new Error(`${who}: category must be a non-empty string without control characters`);
  }
  return v.endsWith("/") ? v : `${v}/`;
}

/** Truncate by code points (never split a surrogate pair). */
function truncateCodePoints(s: string, cap: number): string {
  if (s.length <= cap) return s;
  const pts = Array.from(s);
  if (pts.length <= cap) return s;
  return `${pts.slice(0, cap).join("")}… [truncated ${pts.length - cap} chars]`;
}

/**
 * Cassette/caller-controlled text for messages and properties:
 * control characters (incl. CR/LF — a crafted tool name must not
 * reshape the alert title) become spaces, lone surrogates become
 * U+FFFD so the JSON stays well-formed for strict consumers.
 */
function clean(s: string, cap: number): string {
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff) out += "�";
    else if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) out += " ";
    else out += ch;
  }
  return truncateCodePoints(out, cap);
}

const LABEL_CAP = 200;
const PATH_CAP = 120;
const MAX_PATHS_SHOWN = 10;

/**
 * A cassette path as a SARIF artifact URI: backslashes become
 * slashes, a leading `./` is dropped (GitHub matches relative URIs
 * against the repository root), and each segment is percent-encoded
 * so spaces, `#`, `?` or a crafted newline in a path cannot change
 * what the URI points at. Absolute paths stay absolute — only the
 * caller knows the repository root to relativize against.
 */
function artifactUri(label: string | undefined, fallback: string): string {
  let p = (label ?? "").trim().replace(/\\/g, "/");
  while (p.startsWith("./")) p = p.slice(2);
  if (p === "" || p === ".") return fallback;
  return p.split("/").map((seg) => encodeURIComponent(clean(seg, 1024))).join("/");
}

interface SarifRule {
  id: string;
  name: string;
  short: string;
  full: string;
  help: string;
}

const RULES: SarifRule[] = [
  {
    id: "forkpoint/arg-drift", name: "TrajectoryArgDrift",
    short: "Agent step changed its request or tool-call arguments",
    full: "A trajectory step's request (LLM prompt/model/params or MCP tool-call arguments) differs from the baseline cassette at the aligned step.",
    help: "Fix the first fork first; downstream drift is likely cascade. Re-run `forkpoint diff <baseline> <candidate> --md` for the full diff, or `forkpoint fork` for the first divergence only. If the change is intended, review it and promote the candidate with `forkpoint accept`.",
  },
  {
    id: "forkpoint/output-drift", name: "TrajectoryOutputDrift",
    short: "Agent step returned a different response",
    full: "A trajectory step sent the same request as the baseline but the recorded response (or event status) differs.",
    help: "Same request, different response — output moved. Check whether the tool/model behind this step changed, then fix the first fork first; downstream drift is likely cascade.",
  },
  {
    id: "forkpoint/added", name: "TrajectoryAddedStep",
    short: "Candidate trajectory took an extra step",
    full: "The candidate trajectory contains a step with no counterpart in the baseline cassette.",
    help: "The candidate took an extra step here. If it is a write tool, treat it as fatal until reviewed; if intended, promote the candidate with `forkpoint accept` after review.",
  },
  {
    id: "forkpoint/removed", name: "TrajectoryRemovedStep",
    short: "Candidate trajectory skipped a baseline step",
    full: "A baseline step has no counterpart in the candidate trajectory — the agent skipped it.",
    help: "The candidate skipped this step. If it was a write tool, treat it as fatal until reviewed; if intended, promote the candidate with `forkpoint accept` after review.",
  },
  {
    id: "forkpoint/order-drift", name: "TrajectoryOrderDrift",
    short: "Agent steps executed in a different order",
    full: "Aligned trajectory steps changed their relative order (outside an explicitly marked parallel group).",
    help: "Order can carry write-then-read semantics. Pin identity with callId / parallel groups if the reordering is benign concurrency, otherwise fix the first fork first.",
  },
  {
    id: "forkpoint/matrix-variant-drift", name: "TrajectoryMatrixVariantDrift",
    short: "Matrix variant trajectory drifted from the baseline",
    full: "A multi-variant matrix candidate (model/prompt variant recorded with frozen tools) forked from the baseline trajectory.",
    help: "Matrix reds are sampling signals, not a deterministic gate: re-run the variant, and use `forkpoint diff <baseline> <candidate> --md` for the step-level diff. The deterministic gate remains strict-replay / `forkpoint diff`.",
  },
];

function ruleIndex(id: string): number {
  return RULES.findIndex((r) => r.id === id);
}

function sarifLog(
  results: unknown[],
  runProperties: Record<string, unknown>,
  toolVersion: string | undefined,
  category: string | undefined,
): string {
  const log = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [{
      tool: {
        driver: {
          name: "agent-forkpoint",
          ...(toolVersion !== undefined ? { semanticVersion: toolVersion } : {}),
          informationUri: "https://github.com/guanyy07/agent-forkpoint",
          rules: RULES.map((r) => ({
            id: r.id,
            name: r.name,
            shortDescription: { text: r.short },
            fullDescription: { text: r.full },
            help: {
              text: r.help,
              markdown: `${r.help}\n\nSee [SARIF reporting in the agent-forkpoint README](https://github.com/guanyy07/agent-forkpoint#sarif-for-code-scanning).`,
            },
            defaultConfiguration: { level: "warning" },
            properties: {
              tags: ["agent-forkpoint", "trajectory-drift"],
              precision: "high",
              "problem.severity": "warning",
            },
          })),
        },
      },
      ...(category !== undefined ? { automationDetails: { id: category } } : {}),
      results,
      properties: runProperties,
    }],
  };
  return JSON.stringify(log, null, 2) + "\n";
}

/** Whole-cassette anchor; see the location-honesty note above. */
function location(uri: string): unknown[] {
  return [{
    physicalLocation: {
      artifactLocation: { uri },
      region: { startLine: 1, startColumn: 1, endColumn: 2 },
    },
  }];
}

/**
 * Stable result identity for code-scanning dedupe. Deliberately
 * excludes the absolute step number and the cassette labels (an
 * unrelated step inserted earlier, or a renamed file, must not
 * reopen every alert), and includes an occurrence ordinal among
 * otherwise-identical drift so two copies of the same drift stay
 * two alerts instead of collapsing into one. `primaryLocationLineHash`
 * is the key GitHub code scanning matches on; it carries this
 * finding hash (there is no source line to hash), and
 * `forkpoint/v1` carries the same value for other consumers.
 */
function partialFingerprints(seed: string): Record<string, string> {
  const hash = sha256(seed);
  return { primaryLocationLineHash: hash, "forkpoint/v1": hash };
}

function pathsText(e: DiffEntry): string {
  const paths = e.differingPaths ?? [];
  const shown = paths.slice(0, MAX_PATHS_SHOWN).map((p) => clean(p, PATH_CAP));
  return shown.join(", ") +
    (paths.length > MAX_PATHS_SHOWN ? `, … and ${paths.length - MAX_PATHS_SHOWN} more` : "");
}

/**
 * SARIF 2.1.0 projection of a {@link DiffReport} — the same frozen
 * shape behind `diff --json`, never a second verdict computation.
 * One result per drifted entry (identical steps produce none),
 * `ruleId` per drift status, level from the `failOn` gate as
 * described above, empty `results` when identical.
 */
export function diffSarif(report: DiffReport, opts: DiffSarifOptions = {}): string {
  const failOn = checkedFailOn(opts.failOn, "fatal", "diffSarif");
  const toolVersion = checkedToolVersion(opts.toolVersion, "diffSarif");
  const category = checkedCategory(opts.category, "diffSarif");
  const gated = (e: DiffEntry): boolean =>
    e.status !== "same" &&
    (failOn === "warn" || (failOn === "fatal" && e.severity === "fatal"));
  const uri = artifactUri(opts.candidateLabel, "candidate.jsonl");

  const seen = new Map<string, number>();
  const results = report.entries
    .map((entry, step) => ({ entry, step }))
    .filter(({ entry }) => entry.status !== "same")
    .map(({ entry: e, step }) => {
      const ruleId = `forkpoint/${e.status}`;
      const paths = (e.differingPaths ?? []).slice(0, MAX_PATHS_SHOWN)
        .map((p) => clean(p, PATH_CAP));
      // Identity seed: rule + label + differing paths + occurrence
      // among identical drift (see partialFingerprints). Severity is
      // excluded — reclassifying a tool as a write tool must not
      // reopen the same alert as a new one.
      const seedBase = ["diff", ruleId, e.label, ...(e.differingPaths ?? [])].join("\0");
      const occurrence = seen.get(seedBase) ?? 0;
      seen.set(seedBase, occurrence + 1);
      const isFork = step === report.firstFork;
      const message =
        `Step ${step}: ${clean(e.label, LABEL_CAP)} — ${e.status} [${e.severity}]` +
        `${isFork ? " (first fork)" : e.downstream ? " (downstream of first fork)" : ""}.` +
        `${paths.length > 0 ? ` Differs at: ${pathsText(e)}.` : ""}` +
        ` Baseline step: ${e.aIndex ?? "—"} · candidate step: ${e.bIndex ?? "—"}.` +
        ` Verdict: ${report.verdict} · fail-on: ${failOn}.` +
        (isFork
          ? " Fix the first fork first; downstream drift is likely cascade."
          : e.downstream ? " Downstream of the first fork — likely cascade; fix the fork first." : "");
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
          ...(e.aIndex !== undefined ? { "forkpoint/baselineStep": e.aIndex } : {}),
          ...(e.bIndex !== undefined ? { "forkpoint/candidateStep": e.bIndex } : {}),
          ...(paths.length > 0 ? { "forkpoint/differingPaths": paths } : {}),
        },
      };
    });

  return sarifLog(results, {
    "forkpoint/verdict": report.verdict,
    "forkpoint/failOn": failOn,
    "forkpoint/firstFork": report.firstFork,
    "forkpoint/summary": report.summary,
    ...(report.tokenDeltaPct !== null
      ? { "forkpoint/tokenDeltaPct": report.tokenDeltaPct } : {}),
    ...(opts.baselineLabel !== undefined
      ? { "forkpoint/baseline": clean(opts.baselineLabel, LABEL_CAP) } : {}),
    ...(opts.candidateLabel !== undefined
      ? { "forkpoint/candidate": clean(opts.candidateLabel, LABEL_CAP) } : {}),
  }, toolVersion, category);
}

/**
 * SARIF 2.1.0 projection of matrix rows — the matrix counterpart of
 * {@link diffSarif}, same dialect and gate semantics, including the
 * warn-only default: with no `failOn`, drifted variants are level
 * `"warning"` and there is no `"error"` (the CLI exits 0). One
 * result per drifted variant; all-identical (or empty) matrices are
 * empty `results`.
 */
export function matrixSarif(rows: MatrixRow[], opts: MatrixSarifOptions = {}): string {
  const failOn = checkedFailOn(opts.failOn, "never", "matrixSarif");
  const toolVersion = checkedToolVersion(opts.toolVersion, "matrixSarif");
  const category = checkedCategory(opts.category, "matrixSarif");
  const gated = (r: MatrixRow): boolean =>
    failOn === "warn" ? r.verdict !== "identical"
    : failOn === "fatal" ? r.verdict === "fatal-drift"
    : false;

  const ruleId = "forkpoint/matrix-variant-drift";
  const results = rows
    .filter((r) => r.verdict !== "identical")
    .map((r) => {
      // typeof guard: a label like "__proto__"/"constructor" must not
      // resolve through Object.prototype when no path was recorded.
      const candidate = opts.candidateLabels?.[r.label];
      const uri = artifactUri(
        typeof candidate === "string" ? candidate : undefined,
        `agent-forkpoint/${encodeURIComponent(clean(r.label, LABEL_CAP))}.jsonl`);
      const driftSteps = r.summary["arg-drift"] + r.summary["output-drift"] +
        r.summary.added + r.summary.removed + r.summary["order-drift"];
      const message =
        `Variant ${clean(r.label, LABEL_CAP)}: ${r.verdict}.` +
        (r.firstFork === null
          ? " First fork: none."
          : ` First fork: step ${r.firstFork}` +
            `${r.firstForkLabel ? ` ${clean(r.firstForkLabel, LABEL_CAP)}` : ""}.`) +
        ` Drift steps: ${driftSteps} (same ${r.summary.same} · arg-drift ${r.summary["arg-drift"]} · ` +
        `output-drift ${r.summary["output-drift"]} · added ${r.summary.added} · ` +
        `removed ${r.summary.removed} · order-drift ${r.summary["order-drift"]}).` +
        ` Tokens: ${r.tokens} · Δ tokens: ` +
        (r.tokenDeltaPct === null || !Number.isFinite(r.tokenDeltaPct)
          ? "—"
          : `${r.tokenDeltaPct >= 0 ? "+" : ""}${r.tokenDeltaPct.toFixed(1)}%`) +
        `. Fail-on: ${failOn}.`;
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
          ["matrix", ruleId, r.label].join("\0")),
        properties: {
          "forkpoint/variant": clean(r.label, LABEL_CAP),
          "forkpoint/verdict": r.verdict,
          "forkpoint/firstFork": r.firstFork,
          ...(r.firstForkLabel !== null
            ? { "forkpoint/firstForkLabel": clean(r.firstForkLabel, LABEL_CAP) } : {}),
          "forkpoint/driftSteps": driftSteps,
          "forkpoint/tokens": r.tokens,
          ...(r.tokenDeltaPct !== null && Number.isFinite(r.tokenDeltaPct)
            ? { "forkpoint/tokenDeltaPct": r.tokenDeltaPct } : {}),
        },
      };
    });

  return sarifLog(results, {
    "forkpoint/failOn": failOn,
    "forkpoint/variants": rows.length,
    "forkpoint/identical": rows.filter((r) => r.verdict === "identical").length,
    "forkpoint/drift": rows.filter((r) => r.verdict === "drift").length,
    "forkpoint/fatalDrift": rows.filter((r) => r.verdict === "fatal-drift").length,
    ...(opts.baselineLabel !== undefined
      ? { "forkpoint/baseline": clean(opts.baselineLabel, LABEL_CAP) } : {}),
  }, toolVersion, category);
}
