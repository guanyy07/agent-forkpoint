import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  diffReport, diffSarif, diffTraces, matrixReport, matrixSarif, serializeTrace,
} from "../src/index.js";
import type { DiffReport, MatrixRow, Trace, TraceEvent } from "../src/index.js";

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

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

/** Hand-rolled GitHub code-scanning requirements check (zero deps):
 * the properties GitHub's SARIF support doc marks required —
 * $schema/version/runs, driver name + rules (id, short/full
 * description, help), per-result message, a physical location with
 * artifact URI + region, and partialFingerprints — plus ruleId /
 * ruleIndex consistency and no raw control characters. */
function parseSarif(text: string): Any {
  assert.ok(text.endsWith("\n"), "trailing newline");
  // eslint-disable-next-line no-control-regex
  assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text),
    "no raw control characters outside JSON string escapes");
  const log = JSON.parse(text) as Any;
  assert.equal(log.$schema, "https://json.schemastore.org/sarif-2.1.0.json");
  assert.equal(log.version, "2.1.0");
  assert.equal(log.runs.length, 1);
  const run = log.runs[0];
  assert.equal(run.tool.driver.name, "agent-forkpoint");
  const rules = run.tool.driver.rules;
  assert.ok(Array.isArray(rules) && rules.length > 0, "rules present");
  const ids = new Set<string>();
  for (const r of rules) {
    assert.ok(typeof r.id === "string" && r.id.length > 0, "rule id");
    assert.ok(!ids.has(r.id), `duplicate rule id ${r.id}`);
    ids.add(r.id);
    assert.ok(r.shortDescription.text.length > 0, "shortDescription");
    assert.ok(r.shortDescription.text.length <= 1024, "shortDescription limit");
    assert.ok(r.fullDescription.text.length > 0, "fullDescription");
    assert.ok(r.fullDescription.text.length <= 1024, "fullDescription limit");
    assert.ok(r.help.text.length > 0, "help text");
    assert.ok(!("security-severity" in (r.properties ?? {})),
      "drift is not a vulnerability: no security-severity");
  }
  assert.ok(Array.isArray(run.results), "results array");
  for (const res of run.results) {
    assert.ok(ids.has(res.ruleId), `result ruleId ${res.ruleId} has a rule`);
    assert.equal(rules[res.ruleIndex].id, res.ruleId, "ruleIndex points at ruleId");
    assert.ok(["error", "warning", "note", "none"].includes(res.level), "level");
    assert.ok(typeof res.message.text === "string" && res.message.text.length > 0,
      "message text");
    assert.equal(res.locations.length, 1, "one location");
    const loc = res.locations[0].physicalLocation;
    assert.ok(typeof loc.artifactLocation.uri === "string" &&
      loc.artifactLocation.uri.length > 0, "artifact uri");
    assert.ok(!/[\s#]/.test(loc.artifactLocation.uri),
      `uri is encoded: ${loc.artifactLocation.uri}`);
    assert.ok(Number.isInteger(loc.region.startLine) && loc.region.startLine >= 1,
      "region startLine");
    assert.ok(typeof res.partialFingerprints.primaryLocationLineHash === "string" &&
      res.partialFingerprints.primaryLocationLineHash.length > 0,
      "primaryLocationLineHash for dedupe");
  }
  return log;
}
const resultsOf = (text: string): Any[] => parseSarif(text).runs[0].results;
const levelsOf = (text: string): string[] => resultsOf(text).map((r) => r.level);

const writeDrift = () => report(
  trace([ev({ tool: "write_file", request: { path: "a.md" } })]),
  trace([ev({ tool: "write_file", request: { path: "b.md" } })]));
const searchDrift = () => report(
  trace([ev({ tool: "search", request: { q: "tokyo" } })]),
  trace([ev({ tool: "search", request: { q: "osaka" } })]));

test("diffSarif: fatal first fork is one error result anchored to the candidate cassette", () => {
  const log = parseSarif(diffSarif(writeDrift(), {
    baselineLabel: "traces/base.jsonl", candidateLabel: "traces/cand.jsonl",
    toolVersion: "0.5.0", category: "agent-forkpoint/diff",
  }));
  const run = log.runs[0];
  assert.equal(run.tool.driver.semanticVersion, "0.5.0");
  assert.equal(run.automationDetails.id, "agent-forkpoint/diff/",
    "category normalized to category/ form");
  assert.equal(run.properties["forkpoint/verdict"], "fatal-drift");
  assert.equal(run.properties["forkpoint/baseline"], "traces/base.jsonl");
  assert.equal(run.results.length, 1);
  const [res] = run.results;
  assert.equal(res.ruleId, "forkpoint/arg-drift");
  assert.equal(res.level, "error");
  assert.match(res.message.text,
    /^Step 0: mcp:write_file — arg-drift \[fatal\] \(first fork\)\. Differs at: path\./);
  // Whole-cassette anchor: step is in the message/properties, never
  // dressed up as a source line.
  assert.equal(res.locations[0].physicalLocation.artifactLocation.uri, "traces/cand.jsonl");
  assert.equal(res.locations[0].physicalLocation.region.startLine, 1);
  assert.equal(res.properties["forkpoint/step"], 0);
  assert.equal(res.properties["forkpoint/firstFork"], true);
  assert.deepEqual(res.properties["forkpoint/differingPaths"], ["path"]);
  assert.equal(res.partialFingerprints["forkpoint/v1"],
    res.partialFingerprints.primaryLocationLineHash);
});

test("diffSarif: error exactly at/above fail-on, warning below, empty results when identical", () => {
  assert.deepEqual(levelsOf(diffSarif(writeDrift())), ["error"]);
  assert.deepEqual(levelsOf(diffSarif(writeDrift(), { failOn: "warn" })), ["error"]);
  assert.deepEqual(levelsOf(diffSarif(writeDrift(), { failOn: "never" })), ["warning"]);
  assert.deepEqual(levelsOf(diffSarif(searchDrift())), ["warning"],
    "warn drift below the default fatal gate");
  assert.deepEqual(levelsOf(diffSarif(searchDrift(), { failOn: "warn" })), ["error"]);
  assert.deepEqual(levelsOf(diffSarif(searchDrift(), { failOn: "never" })), ["warning"]);
  // Identical: empty results (an empty upload closes old alerts),
  // rules still declared so the run is a valid code-scanning run.
  const same = trace([ev({}), ev({ seq: 1, matchKey: "k1" })]);
  const clean = parseSarif(diffSarif(report(same, same)));
  assert.deepEqual(clean.runs[0].results, []);
  assert.ok(clean.runs[0].tool.driver.rules.length > 0);
  assert.equal(clean.runs[0].properties["forkpoint/verdict"], "identical");
  assert.throws(() => diffSarif(writeDrift(), { failOn: "bogus" as never }),
    /failOn must be/);
  assert.throws(() => diffSarif(writeDrift(), { toolVersion: "v1" }),
    /toolVersion must be a semantic version/);
  assert.throws(() => diffSarif(writeDrift(), { category: "a\nb" }),
    /category must be/);
  assert.throws(() => diffSarif(writeDrift(), { category: "" }), /category must be/);
});

test("diffSarif: one result per drifted entry, rule per status, downstream marked", () => {
  const a = trace([
    ev({ tool: "search", request: { q: 1 } }),
    ev({ seq: 1, matchKey: "k1", tool: "read_file", request: { p: "x" } }),
    ev({ seq: 2, matchKey: "k2", tool: "summarize", request: {} }),
  ]);
  const b = trace([
    ev({ tool: "search", request: { q: 2 } }),
    ev({ seq: 1, matchKey: "k1", tool: "read_file", request: { p: "x" } }),
    ev({ seq: 2, matchKey: "k3", tool: "translate", request: {} }),
  ]);
  const results = resultsOf(diffSarif(report(a, b)));
  assert.deepEqual(results.map((r) => r.ruleId),
    ["forkpoint/arg-drift", "forkpoint/added", "forkpoint/removed"]);
  assert.equal(results[0].properties["forkpoint/firstFork"], true);
  assert.equal(results[1].properties["forkpoint/downstream"], true);
  assert.match(results[1].message.text, /downstream of first fork/);
  assert.ok(!("forkpoint/baselineStep" in results[1].properties),
    "added step has no baseline step");
  assert.ok(!("forkpoint/candidateStep" in results[2].properties),
    "removed step has no candidate step");
});

test("diffSarif: fingerprints stable across step shifts and renames, distinct per occurrence", () => {
  const fp = (text: string) => resultsOf(text)
    .map((r) => r.partialFingerprints.primaryLocationLineHash);
  // Same drift, same labels: byte-identical report.
  assert.equal(diffSarif(writeDrift()), diffSarif(writeDrift()));
  // An unrelated identical step inserted before the fork (step 0 -> 1)
  // and a renamed candidate file must not reopen the alert.
  const shifted = report(
    trace([ev({ tool: "search", request: { q: 1 } }),
      ev({ seq: 1, matchKey: "k1", tool: "write_file", request: { path: "a.md" } })]),
    trace([ev({ tool: "search", request: { q: 1 } }),
      ev({ seq: 1, matchKey: "k1", tool: "write_file", request: { path: "b.md" } })]));
  assert.deepEqual(
    fp(diffSarif(shifted, { candidateLabel: "renamed.jsonl" })),
    fp(diffSarif(writeDrift(), { candidateLabel: "other.jsonl" })));
  // Two copies of the same drift are two alerts, not one.
  const twice = report(
    trace([ev({ tool: "search", request: { q: 1 } }),
      ev({ seq: 1, matchKey: "k1", tool: "search", request: { q: 1 } })]),
    trace([ev({ tool: "search", request: { q: 2 } }),
      ev({ seq: 1, matchKey: "k1", tool: "search", request: { q: 2 } })]));
  const fps = fp(diffSarif(twice));
  assert.equal(fps.length, 2);
  assert.notEqual(fps[0], fps[1], "identical drift occurrences stay distinct");
  // A different differing path is a different finding.
  const otherPath = report(
    trace([ev({ tool: "write_file", request: { path: "a.md", content: "x" } })]),
    trace([ev({ tool: "write_file", request: { path: "a.md", content: "y" } })]));
  assert.notDeepEqual(fp(diffSarif(otherPath)), fp(diffSarif(writeDrift())));
});

test("diffSarif: crafted cassette strings cannot reshape the report or the URI", () => {
  const evilTool = "evil\n::error::forged\r\n\u001b[31m\u0007\ud800";
  const a = trace([ev({ tool: evilTool, request: { "a\nb": 1 } })]);
  const b = trace([ev({ tool: evilTool, request: { "a\nb": 2 } })]);
  const log = parseSarif(diffSarif(report(a, b), {
    candidateLabel: "./traces/my cand#1?.jsonl",
    baselineLabel: "base\nline.jsonl",
  }));
  const [res] = log.runs[0].results;
  assert.ok(!res.message.text.includes("\n"), "message is one line");
  assert.ok(!res.message.text.includes("\u001b"), "no terminal escapes");
  assert.ok(res.message.text.includes("�"), "lone surrogate becomes U+FFFD");
  assert.equal(res.locations[0].physicalLocation.artifactLocation.uri,
    "traces/my%20cand%231%3F.jsonl", "./ dropped, segment percent-encoded");
  // Windows-style separators normalize to URI slashes.
  const win = resultsOf(diffSarif(writeDrift(),
    { candidateLabel: "traces\\cand.jsonl" }));
  assert.equal(win[0].locations[0].physicalLocation.artifactLocation.uri,
    "traces/cand.jsonl");
  // Over-long labels truncate visibly instead of bloating the alert.
  const long = resultsOf(diffSarif(report(
    trace([ev({ tool: "x".repeat(500), request: { q: 1 } })]),
    trace([ev({ tool: "x".repeat(500), request: { q: 2 } })]))));
  assert.match(long[0].message.text, /\[truncated \d+ chars\]/);
});

test("matrixSarif: warn-only default, gate levels, per-variant URI and identity", () => {
  const base = trace([ev({ tool: "search", request: { q: 1 } }),
    ev({ seq: 1, matchKey: "k1", tool: "write_file", request: { path: "a" } })]);
  const rows = matrixReport(base, [
    { label: "same", trace: base },
    { label: "warned", trace: trace([ev({ tool: "search", request: { q: 2 } }),
      ev({ seq: 1, matchKey: "k1", tool: "write_file", request: { path: "a" } })]) },
    { label: "fataled", trace: trace([ev({ tool: "search", request: { q: 1 } }),
      ev({ seq: 1, matchKey: "k1", tool: "write_file", request: { path: "b" } })]) },
  ]);
  const opts = { baselineLabel: "base.jsonl",
    candidateLabels: { warned: "traces/warned.jsonl", fataled: "traces/fataled.jsonl" } };
  // Warn-only default: warnings only, identical variant absent.
  const dflt = resultsOf(matrixSarif(rows, opts));
  assert.deepEqual(dflt.map((r) => r.level), ["warning", "warning"]);
  assert.deepEqual(dflt.map((r) => r.properties["forkpoint/variant"]),
    ["warned", "fataled"]);
  assert.equal(dflt[0].ruleId, "forkpoint/matrix-variant-drift");
  assert.equal(dflt[1].locations[0].physicalLocation.artifactLocation.uri,
    "traces/fataled.jsonl");
  assert.match(dflt[1].message.text, /Variant fataled: fatal-drift\. First fork: step 1/);
  assert.deepEqual(levelsOf(matrixSarif(rows, { ...opts, failOn: "fatal" })),
    ["warning", "error"]);
  assert.deepEqual(levelsOf(matrixSarif(rows, { ...opts, failOn: "warn" })),
    ["error", "error"]);
  // All identical / empty: empty results, still a valid run.
  assert.deepEqual(resultsOf(matrixSarif(rows.slice(0, 1))), []);
  assert.deepEqual(resultsOf(matrixSarif([])), []);
  assert.throws(() => matrixSarif(rows, { failOn: "bogus" as never }),
    /failOn must be/);
  // Same drift under two variant labels: two distinct alerts.
  const row = (label: string): MatrixRow => ({
    label, verdict: "drift", firstFork: 0,
    firstForkLabel: "mcp:search (arg-drift)",
    summary: { same: 0, "arg-drift": 1, "output-drift": 0, added: 0, removed: 0, "order-drift": 0 },
    tokens: 10, tokenDeltaPct: null,
  });
  const fps = resultsOf(matrixSarif([row("v1"), row("v2")]))
    .map((r) => r.partialFingerprints.primaryLocationLineHash);
  assert.notEqual(fps[0], fps[1]);
  // No candidate path recorded: synthetic per-variant anchor, and a
  // __proto__ label must not resolve through Object.prototype.
  const proto = resultsOf(matrixSarif([row("__proto__")], { candidateLabels: {} }));
  assert.equal(proto[0].locations[0].physicalLocation.artifactLocation.uri,
    "agent-forkpoint/__proto__.jsonl");
});

test("cli diff/matrix --sarif: exit code unchanged, clobber refused, stdout rules", () => {
  const cli = new URL("../src/cli.js", import.meta.url).pathname;
  const dir = mkdtempSync(join(tmpdir(), "forkpoint-sarif-"));
  const run = (args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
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

  // diff: file written, Markdown stdout suppressed, gate unchanged.
  const out = join(dir, "diff.sarif");
  const fatal = run(["diff", base, fataled, "--sarif", out]);
  assert.equal(fatal.status, 1, "fatal drift exits 1 with --sarif, as without");
  assert.equal(fatal.stdout, "", "--sarif alone suppresses Markdown stdout");
  assert.match(fatal.stderr, /SARIF report written to/);
  const log = parseSarif(readFileSync(out, "utf8"));
  assert.equal(log.runs[0].tool.driver.semanticVersion, "0.5.0",
    "CLI stamps its version");
  assert.deepEqual(log.runs[0].results.map((r: Any) => r.level), ["error"]);
  assert.equal(log.runs[0].results[0].locations[0]
    .physicalLocation.artifactLocation.uri, fataled,
    "candidate path as given is the artifact URI");
  const cleanOut = join(dir, "clean.sarif");
  assert.equal(run(["diff", base, same, "--sarif", cleanOut]).status, 0);
  assert.deepEqual(resultsOf(readFileSync(cleanOut, "utf8")), []);
  const neverOut = join(dir, "never.sarif");
  assert.equal(run(["diff", base, fataled, "--sarif", neverOut,
    "--fail-on", "never"]).status, 0);
  assert.deepEqual(levelsOf(readFileSync(neverOut, "utf8")), ["warning"]);
  // Stdout formats coexist with the SARIF file.
  const both = run(["diff", base, fataled, "--sarif", join(dir, "both.sarif"),
    "--github"]);
  assert.equal(both.status, 1);
  assert.match(both.stdout, /^::error /m);
  // Clobber refusals: input trace, and sharing another report's path;
  // a refused run leaves no sibling report behind.
  assert.equal(run(["diff", base, fataled, "--sarif", base]).status, 2);
  assert.equal(run(["diff", base, fataled, "--sarif", fataled]).status, 2);
  const shared = join(dir, "shared.out");
  const refused = run(["diff", base, fataled, "--html", shared, "--sarif", shared]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /--html and --sarif outputs must be different files/);
  assert.ok(!existsSync(shared), "no partial report on clobber refusal");
  const shared2 = join(dir, "shared2.out");
  assert.equal(run(["diff", base, fataled, "--junit", shared2,
    "--sarif", shared2]).status, 2);
  assert.ok(!existsSync(shared2));
  assert.equal(run(["fork", base, fataled, "--sarif", out]).status, 2,
    "--sarif is a diff/matrix flag, not fork");

  // matrix: warn-only default in file and exit code.
  const specs = [`same=${same}`, `warned=${warned}`, `fataled=${fataled}`];
  const mOut = join(dir, "matrix.sarif");
  const mDflt = run(["matrix", base, ...specs, "--sarif", mOut]);
  assert.equal(mDflt.status, 0, "matrix default exits 0 despite fatal variant");
  assert.equal(mDflt.stdout, "", "--sarif alone suppresses Markdown stdout");
  assert.deepEqual(levelsOf(readFileSync(mOut, "utf8")), ["warning", "warning"]);
  const mFatalOut = join(dir, "matrix-fatal.sarif");
  assert.equal(run(["matrix", base, ...specs, "--sarif", mFatalOut,
    "--fail-on", "fatal"]).status, 1);
  assert.deepEqual(levelsOf(readFileSync(mFatalOut, "utf8")), ["warning", "error"]);
  // --json still prints alongside; clobber refused before any write.
  const mJson = run(["matrix", base, ...specs, "--sarif",
    join(dir, "matrix-json.sarif"), "--json"]);
  assert.equal(mJson.status, 0);
  assert.ok(Array.isArray(JSON.parse(mJson.stdout)), "matrix --json alongside");
  assert.equal(run(["matrix", base, ...specs, "--sarif", warned]).status, 2,
    "matrix --sarif must not overwrite a candidate trace");
  const mShared = join(dir, "matrix-shared.out");
  assert.equal(run(["matrix", base, ...specs, "--junit", mShared,
    "--sarif", mShared]).status, 2);
  assert.ok(!existsSync(mShared), "no partial matrix report on clobber refusal");
});
