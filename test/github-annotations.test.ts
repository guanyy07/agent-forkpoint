import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GITHUB_ANNOTATION_CAP, diffGithubAnnotations, diffReport, diffTraces,
  matrixGithubAnnotations, matrixReport, serializeTrace,
} from "../src/index.js";
import type { DiffEntry, DiffReport, MatrixRow, Trace, TraceEvent } from "../src/index.js";

function ev(partial: Partial<TraceEvent> = {}): TraceEvent {
  return {
    type: "event", seq: 0, kind: "mcp", tool: "read_file", matchKey: "k0",
    occurrence: 0, request: {}, response: {}, status: "ok", durationMs: 1,
    ...partial,
  };
}
function trace(events: TraceEvent[], traceId = "t"): Trace {
  return {
    header: { type: "header", schemaVersion: 2, traceId, createdAt: "2026-12-31" },
    events,
  };
}
function report(a: Trace, b: Trace): DiffReport {
  return diffReport(diffTraces(a, b), a, b);
}

/** Every output line is exactly one workflow command we emitted:
 * no raw CR, no control chars, title property with no raw `:`/`,`
 * (they delimit properties), and the message after the final `::`. */
function assertAnnotationLines(out: string): string[] {
  assert.ok(out.endsWith("\n"), "trailing newline");
  assert.ok(!out.includes("\r"), "no raw CR anywhere");
  // eslint-disable-next-line no-control-regex
  assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(out),
    "no raw control characters");
  const lines = out.slice(0, -1).split("\n");
  for (const line of lines) {
    const m = line.match(/^::(error|warning|notice) title=([^:]*)::(.*)$/);
    assert.ok(m, `one well-formed annotation per line: ${JSON.stringify(line)}`);
    assert.ok(!m[2]!.includes(","), "title property has no raw comma");
  }
  return lines;
}
const levelsOf = (out: string) =>
  assertAnnotationLines(out).map((l) => l.match(/^::(\w+)/)![1]);

const writeDrift = () => report(
  trace([ev({ tool: "write_file", request: { path: "a.md" } })]),
  trace([ev({ tool: "write_file", request: { path: "b.md" } })]));
const searchDrift = () => report(
  trace([ev({ tool: "search", request: { q: "tokyo" } })]),
  trace([ev({ tool: "search", request: { q: "osaka" } })]));

test("diffGithubAnnotations: fatal first fork is ::error with step/tool/paths in message", () => {
  const out = diffGithubAnnotations(writeDrift(),
    { baselineLabel: "base.jsonl", candidateLabel: "cand.jsonl" });
  const lines = assertAnnotationLines(out);
  assert.equal(lines.length, 1);
  // Title carries fork status + severity; its colon is property-escaped.
  assert.ok(lines[0]!.startsWith(
    "::error title=forkpoint first fork%3A arg-drift [fatal]::"), lines[0]);
  assert.match(lines[0]!, /step 0: mcp:write_file — arg-drift \[fatal\] \(first fork\)/);
  assert.match(lines[0]!, /differs at: path/);
  assert.match(lines[0]!, /verdict: fatal-drift · fail-on: fatal/);
});

test("diffGithubAnnotations: ::error exactly at/above fail-on, ::warning below, ::notice clean", () => {
  // Fatal drift: error under fatal/warn gates, warning under never.
  assert.deepEqual(levelsOf(diffGithubAnnotations(writeDrift())), ["error"]);
  assert.deepEqual(levelsOf(diffGithubAnnotations(writeDrift(), { failOn: "warn" })), ["error"]);
  assert.deepEqual(levelsOf(diffGithubAnnotations(writeDrift(), { failOn: "never" })), ["warning"]);
  // Warn drift: below the default fatal gate, at the warn gate.
  assert.deepEqual(levelsOf(diffGithubAnnotations(searchDrift())), ["warning"]);
  assert.deepEqual(levelsOf(diffGithubAnnotations(searchDrift(), { failOn: "warn" })), ["error"]);
  assert.deepEqual(levelsOf(diffGithubAnnotations(searchDrift(), { failOn: "never" })), ["warning"]);
  // Identical: one clean ::notice, labels carried, no error/warning.
  const same = trace([ev({}), ev({ seq: 1, matchKey: "k1" })]);
  const clean = diffGithubAnnotations(report(same, same),
    { baselineLabel: "base.jsonl", candidateLabel: "cand.jsonl" });
  assert.deepEqual(levelsOf(clean), ["notice"]);
  assert.match(clean, /base\.jsonl → cand\.jsonl: no fork — 2 step\(s\) identical/);
  assert.throws(() => diffGithubAnnotations(writeDrift(), { failOn: "bogus" as never }),
    /failOn must be/);
  assert.throws(() => diffGithubAnnotations(writeDrift(), { maxAnnotations: 0 }),
    /maxAnnotations must be a positive integer/);
  assert.throws(() => diffGithubAnnotations(writeDrift(), { maxAnnotations: 1.5 }),
    /maxAnnotations must be a positive integer/);
});

test("diffGithubAnnotations: crafted cassette strings cannot forge workflow commands", () => {
  // A tool name / differing path / label trying to break out of the
  // message onto a new log line as its own command, plus a literal
  // %0A that must stay literal, CR, ESC and other controls.
  const evilTool = "evil\n::error title=pwned::forged\r\n::add-mask::secret%0A100%";
  const a = trace([ev({ tool: evilTool, request: { "a\n::warning::x": 1 } })]);
  const b = trace([ev({ tool: evilTool, request: { "a\n::warning::x": 2 } })]);
  const out = diffGithubAnnotations(report(a, b), { failOn: "never" });
  const lines = assertAnnotationLines(out);
  assert.equal(lines.length, 1, "forged commands never reach their own line");
  assert.ok(lines[0]!.startsWith("::warning "), "level is ours, not the cassette's");
  assert.ok(lines[0]!.includes("%0A::error title=pwned::forged%0D%0A::add-mask::secret"),
    "newlines are %0A/%0D-escaped inside the message");
  assert.ok(lines[0]!.includes("%250A100%25"),
    "literal % is %25-escaped first, so %0A in cassette text stays text");
  // Control characters are neutralized, not passed to the log.
  const ctrl = diffGithubAnnotations(report(
    trace([ev({ tool: "x\u001b[31m\u0007y", request: { q: 1 } })]),
    trace([ev({ tool: "x\u001b[31m\u0007y", request: { q: 2 } })])));
  assertAnnotationLines(ctrl);
  assert.ok(ctrl.includes("x?[31m?y"), "ESC/BEL become visible ?");
  // Labels on the clean notice are escaped the same way.
  const same = trace([ev({})]);
  const clean = diffGithubAnnotations(report(same, same),
    { baselineLabel: "a\n::error::x.jsonl", candidateLabel: "b\rc.jsonl" });
  assert.equal(assertAnnotationLines(clean).length, 1);
  assert.ok(clean.includes("a%0A::error::x.jsonl → b%0Dc.jsonl"));
});

test("diffGithubAnnotations: cap keeps first fork + gated, summarizes overflow by severity", () => {
  const base = writeDrift();
  const entry = (partial: Partial<DiffEntry>): DiffEntry => ({
    status: "arg-drift", severity: "warn", label: "mcp:search",
    downstream: true, ...partial,
  });
  // Step 0 warn first fork, steps 1..9 warn cascade, step 10 fatal.
  const entries: DiffEntry[] = [
    entry({ severity: "warn", downstream: false }),
    ...Array.from({ length: 9 }, () => entry({})),
    entry({ severity: "fatal", label: "mcp:write_file" }),
  ];
  const big: DiffReport = {
    ...base, entries, firstFork: 0, verdict: "fatal-drift",
    summary: { same: 0, "arg-drift": 11, "output-drift": 0, added: 0, removed: 0, "order-drift": 0 },
  };
  const out = diffGithubAnnotations(big, { maxAnnotations: 3 });
  const lines = assertAnnotationLines(out);
  assert.equal(lines.length, 4, "3 kept + 1 overflow summary, nothing silently dropped");
  assert.match(lines[0]!, /step 0: .*\(first fork\)/, "first fork always kept");
  assert.ok(lines.some((l) => l.includes("step 10: mcp:write_file")),
    "gated fatal kept ahead of warn cascade");
  assert.deepEqual(levelsOf(out).slice(0, 3).sort(), ["error", "warning", "warning"]);
  assert.match(lines[3]!, /8 more drifted step\(s\) not annotated \(cap 3\): 0 fatal · 8 warn · 0 info/);
  assert.ok(lines[3]!.startsWith("::warning "), "only warnings omitted -> warning summary");
  // When a gated entry is among the omitted, the summary is ::error
  // so the red signal survives the cap.
  const capped = diffGithubAnnotations(big, { maxAnnotations: 1 });
  const cappedLines = assertAnnotationLines(capped);
  assert.equal(cappedLines.length, 2);
  assert.match(cappedLines[1]!, /10 more drifted step\(s\) not annotated \(cap 1\): 1 fatal · 9 warn/);
  assert.ok(cappedLines[1]!.startsWith("::error "), "gated omission -> error summary");
  // Default cap is the exported constant.
  assert.equal(GITHUB_ANNOTATION_CAP, 20);
  const many: DiffReport = {
    ...big,
    entries: Array.from({ length: 25 }, (_, i) =>
      entry({ downstream: i !== 0, severity: i === 0 ? "fatal" : "warn" })),
    summary: { same: 0, "arg-drift": 25, "output-drift": 0, added: 0, removed: 0, "order-drift": 0 },
  };
  const dflt = assertAnnotationLines(diffGithubAnnotations(many));
  assert.equal(dflt.length, GITHUB_ANNOTATION_CAP + 1);
  assert.match(dflt.at(-1)!, /5 more drifted step\(s\) not annotated \(cap 20\)/);
  // Differing paths are capped with a visible remainder, labels truncate visibly.
  const paths: DiffReport = {
    ...base, firstFork: 0,
    entries: [entry({
      severity: "fatal", downstream: false, label: `mcp:${"x".repeat(500)}`,
      differingPaths: Array.from({ length: 15 }, (_, i) => `p${i}`),
    })],
  };
  const pOut = diffGithubAnnotations(paths);
  assertAnnotationLines(pOut);
  assert.match(pOut, /… and 5 more/);
  assert.match(pOut, /\[truncated \d+ chars\]/);
});

test("matrixGithubAnnotations: warn-only default, gate levels, clean notice, cap summary", () => {
  const mk = (q: number, path: string) => trace([
    ev({ tool: "search", request: { q } }),
    ev({ seq: 1, matchKey: "k1", tool: "write_file", request: { path } }),
  ]);
  const rows = matrixReport(mk(1, "a"), [
    { label: "same", trace: mk(1, "a") },
    { label: "warned", trace: mk(2, "a") },
    { label: "fataled", trace: mk(1, "b") },
  ]);
  // Default never: drifted variants are warnings, identical counted not annotated.
  const dflt = matrixGithubAnnotations(rows, {
    baselineLabel: "base.jsonl",
    candidateLabels: { fataled: "fataled.jsonl" },
  });
  assert.deepEqual(levelsOf(dflt), ["warning", "warning"]);
  assert.match(dflt, /variant warned: drift/);
  assert.match(dflt, /variant fataled: fatal-drift; candidate: fataled\.jsonl; first fork: step 1 mcp:write_file \(arg-drift\)/);
  assert.ok(!dflt.includes("variant same"), "identical variants are not annotated");
  assert.deepEqual(levelsOf(matrixGithubAnnotations(rows, { failOn: "fatal" })),
    ["warning", "error"]);
  assert.deepEqual(levelsOf(matrixGithubAnnotations(rows, { failOn: "warn" })),
    ["error", "error"]);
  // All identical / no variants: single ::notice.
  const clean = matrixGithubAnnotations(rows.slice(0, 1), { baselineLabel: "base.jsonl" });
  assert.deepEqual(levelsOf(clean), ["notice"]);
  assert.match(clean, /all 1 variant\(s\) identical to baseline vs base\.jsonl/);
  assert.deepEqual(levelsOf(matrixGithubAnnotations([])), ["notice"]);
  assert.throws(() => matrixGithubAnnotations(rows, { failOn: "bogus" as never }),
    /failOn must be/);
  assert.throws(() => matrixGithubAnnotations(rows, { maxAnnotations: -1 }),
    /maxAnnotations must be a positive integer/);
  // Cap: gated variants kept first, overflow summarized by verdict.
  const row = (label: string, verdict: MatrixRow["verdict"]): MatrixRow => ({
    label, verdict, firstFork: 0, firstForkLabel: "mcp:search (arg-drift)",
    summary: { same: 0, "arg-drift": 1, "output-drift": 0, added: 0, removed: 0, "order-drift": 0 },
    tokens: 0, tokenDeltaPct: null,
  });
  const many = [row("d1", "drift"), row("d2", "drift"), row("f1", "fatal-drift"), row("d3", "drift")];
  const capped = matrixGithubAnnotations(many, { failOn: "fatal", maxAnnotations: 2 });
  const lines = assertAnnotationLines(capped);
  assert.equal(lines.length, 3, "2 kept + 1 summary");
  assert.ok(lines[0]!.includes("variant d1"), "input order preserved among kept");
  assert.ok(lines[1]!.includes("variant f1") && lines[1]!.startsWith("::error "),
    "gated variant kept ahead of drift");
  assert.match(lines[2]!, /2 more drifted variant\(s\) not annotated \(cap 2\): 0 fatal-drift · 2 drift/);
});

test("matrixGithubAnnotations: crafted labels/paths cannot forge workflow commands", () => {
  const rows: MatrixRow[] = [{
    label: "v\n::error::forged%0A", verdict: "drift", firstFork: 0,
    firstForkLabel: "mcp:evil\r\n::warning::x (arg-drift)",
    summary: { same: 0, "arg-drift": 1, "output-drift": 0, added: 0, removed: 0, "order-drift": 0 },
    tokens: 0, tokenDeltaPct: null,
  }, {
    label: "__proto__", verdict: "drift", firstFork: 0,
    firstForkLabel: "mcp:search (arg-drift)",
    summary: { same: 0, "arg-drift": 1, "output-drift": 0, added: 0, removed: 0, "order-drift": 0 },
    tokens: 0, tokenDeltaPct: null,
  }];
  const out = matrixGithubAnnotations(rows, {
    candidateLabels: { "v\n::error::forged%0A": "x\n::notice::y.jsonl" },
  });
  const lines = assertAnnotationLines(out);
  assert.equal(lines.length, 2, "one annotation per variant, no forged lines");
  assert.ok(lines.every((l) => l.startsWith("::warning ")), "warn-only default holds");
  assert.ok(lines[0]!.includes("v%0A::error::forged%250A"));
  assert.ok(lines[0]!.includes("candidate: x%0A::notice::y.jsonl"));
  assert.ok(!out.includes("[object Object]"), "__proto__ must not resolve via prototype");
});

test("cli diff/matrix --github: exit code unchanged, format conflicts are usage errors", () => {
  const cli = new URL("../src/cli.js", import.meta.url).pathname;
  const dir = mkdtempSync(join(tmpdir(), "forkpoint-github-"));
  const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  const write = (name: string, t: Trace) => {
    const p = join(dir, name);
    writeFileSync(p, serializeTrace(t));
    return p;
  };
  const mk = (q: number, path: string) => trace([
    ev({ tool: "search", request: { q } }),
    ev({ seq: 1, matchKey: "k1", tool: "write_file", request: { path } }),
  ]);
  const base = write("base.jsonl", mk(1, "a"));
  const same = write("same.jsonl", mk(1, "a"));
  const warned = write("warned.jsonl", mk(2, "a"));
  const fataled = write("fataled.jsonl", mk(1, "b"));

  // diff: annotations on stdout, exit code is still the --fail-on gate.
  const fatal = run(["diff", base, fataled, "--github"]);
  assert.equal(fatal.status, 1, "fatal drift exits 1 with --github, as without");
  assert.deepEqual(levelsOf(fatal.stdout), ["error"]);
  assert.match(fatal.stdout, /first fork at step 1/);
  const clean = run(["diff", base, same, "--github"]);
  assert.equal(clean.status, 0);
  assert.deepEqual(levelsOf(clean.stdout), ["notice"]);
  const warnOnly = run(["diff", base, fataled, "--github", "--fail-on", "never"]);
  assert.equal(warnOnly.status, 0, "--fail-on never still exits 0");
  assert.deepEqual(levelsOf(warnOnly.stdout), ["warning"],
    "below-gate drift annotates as warning, never error");
  const warnGate = run(["diff", base, warned, "--github", "--fail-on", "warn"]);
  assert.equal(warnGate.status, 1);
  assert.deepEqual(levelsOf(warnGate.stdout), ["error"]);
  // File reporters coexist with the stdout annotations (like --json).
  const junitOut = join(dir, "junit.xml");
  const both = run(["diff", base, fataled, "--github", "--junit", junitOut]);
  assert.equal(both.status, 1);
  assert.deepEqual(levelsOf(both.stdout), ["error"]);
  assert.ok(existsSync(junitOut), "--junit file still written alongside --github");
  // Stdout format conflicts fail loudly (exit 2), never silently pick one.
  for (const extra of [["--json"], ["--md"], ["--first-divergence"]]) {
    const r = run(["diff", base, fataled, "--github", ...extra]);
    assert.equal(r.status, 2, `--github ${extra[0]} is a usage error`);
    assert.match(r.stderr, /mutually exclusive/);
    assert.equal(r.stdout, "", "no partial annotation output on usage error");
  }
  assert.equal(run(["fork", base, fataled, "--github"]).status, 2,
    "--github is a diff/matrix flag, not fork");

  // matrix: warn-only default preserved in annotations and exit code.
  const specs = [`same=${same}`, `warned=${warned}`, `fataled=${fataled}`];
  const mDflt = run(["matrix", base, ...specs, "--github"]);
  assert.equal(mDflt.status, 0, "matrix default exits 0 despite fatal-drift variant");
  assert.deepEqual(levelsOf(mDflt.stdout), ["warning", "warning"]);
  const mFatal = run(["matrix", base, ...specs, "--github", "--fail-on", "fatal"]);
  assert.equal(mFatal.status, 1);
  assert.deepEqual(levelsOf(mFatal.stdout), ["warning", "error"]);
  const mClean = run(["matrix", base, `same=${same}`, "--github"]);
  assert.equal(mClean.status, 0);
  assert.deepEqual(levelsOf(mClean.stdout), ["notice"]);
  const mConflict = run(["matrix", base, ...specs, "--github", "--json"]);
  assert.equal(mConflict.status, 2);
  assert.match(mConflict.stderr, /mutually exclusive/);
  assert.equal(mConflict.stdout, "");
  // --junit file coexists with matrix annotations too.
  const mJunit = join(dir, "matrix-junit.xml");
  const mBoth = run(["matrix", base, ...specs, "--github", "--junit", mJunit]);
  assert.equal(mBoth.status, 0);
  assert.deepEqual(levelsOf(mBoth.stdout), ["warning", "warning"]);
  assert.match(readFileSync(mJunit, "utf8"), /<testsuites/);
});
