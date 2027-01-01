#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { diffHtml, diffJunit, diffMarkdown, diffReport, diffTraces, firstDivergence, formatFirstDivergence } from "./diff.js";
import { inspectTrace, verifyTraceText } from "./inspect.js";
import { atomicWriteFile, migrateTrace, readTrace, serializeTrace } from "./store.js";
import { matrixHtml, matrixJunit, matrixMarkdown, matrixReport } from "./matrix.js";
import { diffGithubAnnotations, matrixGithubAnnotations } from "./github.js";
import { diffSarif, matrixSarif } from "./sarif.js";
import { traceToOtlp } from "./otel.js";

/** Kept in sync with package.json by test/cli-interface.test.ts (the
 * bundled Action has no package.json beside it to read at runtime). */
const VERSION = "0.5.0";

const HELP = `forkpoint — Pin the tools. Catch the exact turn your agent changed its mind.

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
                                                --fail-on — so none by default;
                                                --junit writes JUnit XML, one testcase per variant,
                                                failures = variants at/above --fail-on, same gate
                                                as exit 1 — so none by default;
                                                --sarif writes SARIF 2.1.0, one result per
                                                drifted variant, level error = variants
                                                at/above --fail-on — so none by default)
  forkpoint export-otel <trace.jsonl> [--service <name>] [--out <file.otlp.json>]
                                                Export as OTLP/JSON spans (GenAI core
                                                attributes) for an OTel Collector;
                                                stdout when --out is omitted

  forkpoint --version                    Print version
  forkpoint <command> --help             Show this help

Exit codes: 0 = identical / ok, 1 = drift at/above --fail-on (default: fatal), 2 = usage or IO error.
`;

function fail(msg: string): never {
  console.error(msg);
  process.exit(2);
}

const ALLOWED_FLAGS: Record<string, { bool: string[]; value: string[] }> = {
  diff: { bool: ["--md", "--json", "--github", "--first-divergence", "--first-fork"], value: ["--html", "--junit", "--sarif", "--fail-on", "--write-tools"] },
  fork: { bool: ["--json"], value: ["--fail-on", "--write-tools"] },
  inspect: { bool: ["--json"], value: [] },
  verify: { bool: [], value: [] },
  accept: { bool: ["--allow-secrets"], value: [] },
  migrate: { bool: [], value: [] },
  matrix: { bool: ["--json", "--github"], value: ["--fail-on", "--html", "--junit", "--sarif"] },
  "export-otel": { bool: [], value: ["--service", "--out"] },
};

function sameFile(a: string, b: string): boolean {
  const ra = existsSync(a) ? realpathSync(a) : resolve(a);
  const rb = existsSync(b) ? realpathSync(b) : resolve(b);
  return ra === rb;
}

/** Cassette-controlled strings must not inject terminal escapes into CI logs. */
function termSafe(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
}

/** Closest candidate within edit distance 2, for typo suggestions. */
function suggest(input: string, candidates: string[]): string | undefined {
  const dist = (a: string, b: string): number => {
    const dp = Array.from({ length: a.length + 1 }, (_, i) => i);
    for (let j = 1; j <= b.length; j++) {
      let prev = dp[0]!; dp[0] = j;
      for (let i = 1; i <= a.length; i++) {
        const cur = dp[i]!;
        dp[i] = Math.min(dp[i]! + 1, dp[i - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = cur;
      }
    }
    return dp[a.length]!;
  };
  let best: string | undefined, bestD = 3;
  for (const c of candidates) { const d = dist(input, c); if (d < bestD) { bestD = d; best = c; } }
  return best;
}

function main(argv: string[]): void {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") { console.log(HELP); return; }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") { console.log(`agent-forkpoint ${VERSION}`); return; }
  if (cmd in ALLOWED_FLAGS && (rest[0] === "--help" || rest[0] === "-h")) { console.log(HELP); return; }
  // Strict flag parsing: a typo'd --fial-on must fail loudly (exit 2),
  // never silently downgrade a CI gate to warn-only.
  const spec = cmd ? ALLOWED_FLAGS[cmd] : undefined;
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  if (spec) {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "--") { positional.push(...rest.slice(i + 1)); break; }
      if (spec.bool.includes(a)) {
        if (flags.has(a)) fail(`duplicate flag ${a}`);
        flags.set(a, true);
      } else if (spec.value.includes(a)) {
        if (flags.has(a)) fail(`duplicate flag ${a}`);
        const v = rest[i + 1];
        if (v === undefined || v.startsWith("--")) fail(`flag ${a} needs a value`);
        flags.set(a, v); i++;
      } else if (a.startsWith("-") && a !== "-") {
        const near = suggest(a, [...spec.bool, ...spec.value]);
        fail(`unknown flag ${a} for command "${cmd}"${near ? ` (did you mean ${near}?)` : ""} (typo? refusing to guess; use -- before paths starting with -)`);
      } else positional.push(a);
    }
  }
  const flag = (name: string) => {
    const v = flags.get(name);
    return typeof v === "string" ? v : undefined;
  };
  const failOnChecked = (fallback: string): string => {
    const v = flag("--fail-on") ?? fallback;
    if (v !== "fatal" && v !== "warn" && v !== "never") {
      fail(`--fail-on must be fatal|warn|never, got "${v}"`);
    }
    return v;
  };

  // Exact positional arity: a stray extra path (inspect a.jsonl b.jsonl)
  // used to be silently ignored, so CI could gate on the wrong file.
  const arity = (n: number, usage: string): void => {
    if (positional.length !== n) fail(`usage: ${usage}`);
  };
  const writeTools = (): string[] | undefined => {
    const v = flag("--write-tools");
    if (v === undefined) return undefined;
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
      const [aPath, bPath] = positional as [string, string];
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
      // All clobber checks before any write: a refused output must
      // not leave a fresh sibling report behind.
      for (const [xName, x, yName, y] of [
        ["--html", htmlOut, "--junit", junitOut],
        ["--html", htmlOut, "--sarif", sarifOut],
        ["--junit", junitOut, "--sarif", sarifOut],
      ] as const) {
        if (x && y && sameFile(x, y)) {
          fail(`${xName} and ${yName} outputs must be different files`);
        }
      }
      if (htmlOut) atomicWriteFile(htmlOut, diffHtml(diff, a, b, {
        baselineLabel: aPath, candidateLabel: bPath, ...(wt ? { writeTools: wt } : {}),
      }));
      if (junitOut) atomicWriteFile(junitOut, diffJunit(diffReport(diff, a, b), {
        failOn: failOn as "fatal" | "warn" | "never", baselineLabel: aPath, candidateLabel: bPath,
      }));
      if (sarifOut) atomicWriteFile(sarifOut, diffSarif(diffReport(diff, a, b), {
        failOn: failOn as "fatal" | "warn" | "never", baselineLabel: aPath,
        candidateLabel: bPath, toolVersion: VERSION,
      }));
      if (flags.has("--github"))
        process.stdout.write(diffGithubAnnotations(diffReport(diff, a, b), {
          failOn: failOn as "fatal" | "warn" | "never", baselineLabel: aPath, candidateLabel: bPath,
        }));
      else if (flags.has("--json") && firstOnly)
        console.log(JSON.stringify({
          verdict: diff.verdict, summary: diff.summary,
          firstDivergence: firstDivergence(diff, a, b),
        }, null, 2));
      else if (flags.has("--json")) console.log(JSON.stringify(diffReport(diff, a, b), null, 2));
      else if (firstOnly) process.stdout.write(formatFirstDivergence(diff, a, b, aPath, bPath));
      else if (flags.has("--md") || (!htmlOut && !junitOut && !sarifOut)) process.stdout.write(diffMarkdown(diff, aPath, bPath));
      if (htmlOut) console.error(`HTML report written to ${htmlOut}`);
      if (junitOut) console.error(`JUnit report written to ${junitOut}`);
      if (sarifOut) console.error(`SARIF report written to ${sarifOut}`);
      const bad = failOn === "never" ? false
        : failOn === "warn" ? diff.verdict !== "identical"
        : diff.verdict === "fatal-drift";
      process.exit(bad ? 1 : 0);
    } else if (cmd === "inspect") {
      arity(1, "forkpoint inspect <trace.jsonl>");
      const [path] = positional as [string];
      const trace = readTrace(path);
      if (flags.has("--json")) { console.log(JSON.stringify(inspectTrace(trace), null, 2)); return; }
      console.log(`trace ${termSafe(trace.header.traceId)} · schema v${trace.header.schemaVersion} · ${trace.events.length} events · created ${termSafe(trace.header.createdAt)}`);
      if (trace.header.toolSchemasHash) console.log(`toolSchemasHash ${termSafe(trace.header.toolSchemasHash.slice(0, 12))}…`);
      for (const e of trace.events) {
        console.log(`#${e.seq} ${e.kind}${e.tool ? `:${termSafe(e.tool)}` : e.model ? `:${termSafe(e.model)}` : ""} ` +
          `${e.status}${e.replayed ? " (replayed)" : ""} ${e.durationMs}ms key=${termSafe(e.matchKey.slice(0, 8))} occ=${e.occurrence}` +
          `${e.callId ? ` call=${e.parentId ? `${termSafe(e.parentId)}/` : ""}${termSafe(e.callId)}#${e.attempt ?? 0}` : ""}` +
          `${e.parallelGroupId ? ` ∥${termSafe(e.parallelGroupId)}` : ""}`);
      }
    } else if (cmd === "verify") {
      arity(1, "forkpoint verify <trace.jsonl>");
      const [path] = positional as [string];
      const result = verifyTraceText(readFileSync(path, "utf8"));
      if (!result.ok) {
        const parts = [
          ...result.secretShapes.map((x) => `secret-shaped value ${x}`),
          ...result.secretKeys.map((x) => `un-redacted secret key at ${x}`),
        ];
        console.error(`✗ ${parts.length} possible un-redacted secret(s) in ${path}: ${parts.join(", ")}`);
        process.exit(1);
      }
      console.log(`✓ no un-redacted secrets found in ${path}`);
    } else if (cmd === "accept") {
      arity(2, "forkpoint accept <candidate.jsonl> <baseline.jsonl>");
      const [candidate, baseline] = positional as [string, string];
      if (sameFile(candidate, baseline)) fail("accept: candidate and baseline are the same file");
      readTrace(candidate); // validate before promoting
      // Accept is the last gate before a cassette enters git as the
      // baseline: refuse un-redacted secrets unless explicitly waived.
      if (!flags.has("--allow-secrets")) {
        const check = verifyTraceText(readFileSync(candidate, "utf8"));
        if (!check.ok) {
          const parts = [
            ...check.secretShapes.map((x) => `secret-shaped value ${x}`),
            ...check.secretKeys.map((x) => `un-redacted secret key at ${x}`),
          ];
          console.error(`✗ refusing to accept ${candidate}: ${parts.length} possible un-redacted secret(s): ${parts.join(", ")}`);
          console.error("Re-record with redaction on, or pass --allow-secrets if this baseline stays private.");
          process.exit(1);
        }
      }
      atomicWriteFile(baseline, readFileSync(candidate));
      console.log(`baseline updated: ${baseline} ← ${candidate} (review the diff before committing)`);
    } else if (cmd === "migrate") {
      if (positional.length < 1 || positional.length > 2) fail("usage: forkpoint migrate <trace.jsonl> [out.jsonl]");
      const [path, out] = positional as [string, string?];
      const trace = readTrace(path);
      if (trace.header.schemaVersion === 2 && !out) { console.log(`${path} is already schema v2`); return; }
      const target = out ?? path;
      atomicWriteFile(target, serializeTrace(migrateTrace(trace)));
      console.log(trace.header.schemaVersion === 2
        ? `${path} is already schema v2; wrote ${target}`
        : `migrated ${path} schema v1 -> v2${out ? ` (${out})` : ""}; seq semantics annotated as completion order`);
    } else if (cmd === "matrix") {
      if (flags.has("--github") && flags.has("--json")) fail("--github and --json are mutually exclusive (both write stdout; pick one)");
      const [basePath, ...specs] = positional;
      if (!basePath || specs.length === 0) {
        fail("usage: forkpoint matrix <baseline.jsonl> <label=candidate.jsonl>...");
      }
      const failOn = failOnChecked("never");
      const baseline = readTrace(basePath);
      const seenLabels = new Set<string>();
      const candidates = specs.map((spec) => {
        const eq = spec.indexOf("=");
        if (eq <= 0) fail(`matrix candidate must be label=path, got "${spec}"`);
        const label = spec.slice(0, eq);
        if (seenLabels.has(label)) fail(`matrix duplicate label "${label}" (rows would be indistinguishable)`);
        seenLabels.add(label);
        return { label, path: spec.slice(eq + 1), trace: readTrace(spec.slice(eq + 1)) };
      });
      const rows = matrixReport(baseline, candidates.map(({ label, trace }) => ({ label, trace })));
      const matrixHtmlOut = flag("--html");
      const matrixJunitOut = flag("--junit");
      const matrixSarifOut = flag("--sarif");
      // All clobber checks before any write, as in diff: a refused
      // --junit must not leave a fresh --html behind (or vice versa).
      if (matrixHtmlOut &&
          (sameFile(matrixHtmlOut, basePath) || candidates.some((c) => sameFile(matrixHtmlOut, c.path)))) {
        fail("--html output must not overwrite an input trace");
      }
      if (matrixJunitOut &&
          (sameFile(matrixJunitOut, basePath) || candidates.some((c) => sameFile(matrixJunitOut, c.path)))) {
        fail("--junit output must not overwrite an input trace");
      }
      if (matrixSarifOut &&
          (sameFile(matrixSarifOut, basePath) || candidates.some((c) => sameFile(matrixSarifOut, c.path)))) {
        fail("--sarif output must not overwrite an input trace");
      }
      for (const [xName, x, yName, y] of [
        ["--html", matrixHtmlOut, "--junit", matrixJunitOut],
        ["--html", matrixHtmlOut, "--sarif", matrixSarifOut],
        ["--junit", matrixJunitOut, "--sarif", matrixSarifOut],
      ] as const) {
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
          failOn: failOn as "fatal" | "warn" | "never",
          baselineLabel: basePath,
          candidateLabels: Object.fromEntries(candidates.map((c) => [c.label, c.path])),
        }));
        console.error(`JUnit report written to ${matrixJunitOut}`);
      }
      if (matrixSarifOut) {
        atomicWriteFile(matrixSarifOut, matrixSarif(rows, {
          failOn: failOn as "fatal" | "warn" | "never",
          baselineLabel: basePath,
          candidateLabels: Object.fromEntries(candidates.map((c) => [c.label, c.path])),
          toolVersion: VERSION,
        }));
        console.error(`SARIF report written to ${matrixSarifOut}`);
      }
      if (flags.has("--json")) console.log(JSON.stringify(rows, null, 2));
      else if (flags.has("--github"))
        process.stdout.write(matrixGithubAnnotations(rows, {
          failOn: failOn as "fatal" | "warn" | "never",
          baselineLabel: basePath,
          candidateLabels: Object.fromEntries(candidates.map((c) => [c.label, c.path])),
        }));
      else if (!matrixHtmlOut && !matrixJunitOut && !matrixSarifOut) process.stdout.write(matrixMarkdown(rows, basePath));
      const bad = failOn === "warn" ? rows.some((r) => r.verdict !== "identical")
        : failOn === "fatal" ? rows.some((r) => r.verdict === "fatal-drift")
        : false;
      process.exit(bad ? 1 : 0);
    } else if (cmd === "export-otel") {
      arity(1, "forkpoint export-otel <trace.jsonl>");
      const path = positional[0]!;
      const payload = JSON.stringify(
        traceToOtlp(readTrace(path), flag("--service") ? { serviceName: flag("--service")! } : {}), null, 2) + "\n";
      const out = flag("--out");
      if (out) {
        if (sameFile(out, path)) fail("--out must not overwrite the input trace");
        atomicWriteFile(out, payload);
        console.error(`OTLP/JSON written to ${out} (POST it to a Collector's /v1/traces)`);
      } else process.stdout.write(payload);
    } else {
      const near = suggest(cmd!, Object.keys(ALLOWED_FLAGS));
      fail(`unknown command "${cmd}"${near ? ` (did you mean "${near}"?)` : ""}\n\n${HELP}`);
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

main(process.argv.slice(2));
