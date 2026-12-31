import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FlightRecorder, canonical, diffHtml, diffReport, diffTraces, inspectTrace,
  matrixHtml, matrixReport, parseTrace, scanSecretKeys, serializeTrace,
  verifyTrace, verifyTraceText,
} from "../src/index.js";
import type { Trace, TraceEvent } from "../src/index.js";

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

// --- canonical: non-JSON values must not collide (fingerprint forgery) ---

test("canonical: NaN/Infinity/-0/Date/BigInt are distinct, Map/Set rejected", () => {
  assert.notEqual(canonical({ x: NaN }), canonical({ x: null }));
  assert.notEqual(canonical({ x: Infinity }), canonical({ x: -Infinity }));
  assert.notEqual(canonical({ x: -0 }), canonical({ x: 0 }));
  assert.notEqual(canonical({ x: new Date(0) }), canonical({ x: {} }));
  assert.notEqual(canonical({ x: 10n }), canonical({ x: 10 }));
  assert.throws(() => canonical({ x: new Map([["a", 1]]) }), /not JSON-shaped/);
  assert.throws(() => canonical({ x: new Set([1]) }), /not JSON-shaped/);
  // Ordinary JSON canonicalization is unchanged.
  assert.equal(canonical({ b: 1, a: [2] }), '{"a":[2],"b":1}');
});

// --- parseTrace uniqueness invariants ---

test("parseTrace: duplicate seq/occurrence/identity rejected as corrupt", () => {
  const header = JSON.stringify(trace([]).header);
  const line = (e: TraceEvent) => JSON.stringify(e);
  const dupSeq = [header, line(ev({ seq: 0 })), line(ev({ seq: 0, matchKey: "k1" }))].join("\n");
  assert.throws(() => parseTrace(dupSeq), /duplicate seq/);
  const dupOcc = [header, line(ev({ seq: 0 })), line(ev({ seq: 1 }))].join("\n");
  assert.throws(() => parseTrace(dupOcc), /duplicate matchKey\+occurrence/);
  const dupId = [header,
    line(ev({ seq: 0, callId: "c1", attempt: 0 })),
    line(ev({ seq: 1, callId: "c1", attempt: 0, matchKey: "k1" }))].join("\n");
  assert.throws(() => parseTrace(dupId), /duplicate call identity/);
  // Same callId, different attempt (a retry) is legitimate.
  const retry = [header,
    line(ev({ seq: 0, callId: "c1", attempt: 0 })),
    line(ev({ seq: 1, callId: "c1", attempt: 1, matchKey: "k1" }))].join("\n");
  assert.equal(parseTrace(retry).events.length, 2);
  // Truncated final line / garbage line: located error, never silent drop.
  assert.throws(() => parseTrace(header + "\n{\"seq\":3,\"tool\":\"re"), /invalid JSON at line 2/);
  assert.throws(() => parseTrace(""), /empty trace/);
});

// --- inspect / verify programmatic APIs ---

test("inspectTrace: aggregates kinds, labels, durations, tokens; empty-safe", () => {
  const t = trace([
    ev({ seq: 0, kind: "llm", model: "m1", durationMs: 100, usage: { inputTokens: 10, outputTokens: 5 } }),
    ev({ seq: 1, tool: "search", matchKey: "k1", durationMs: 10 }),
    ev({ seq: 2, tool: "search", matchKey: "k2", durationMs: 30, status: "error", replayed: true, callId: "c1", parallelGroupId: "g1" }),
  ]);
  const info = inspectTrace(t);
  assert.equal(info.events, 3);
  assert.deepEqual(info.byKind, { llm: 1, mcp: 2, http: 0 });
  assert.equal(info.byStatus.error, 1);
  assert.equal(info.byLabel[0]!.label, "mcp:search");
  assert.equal(info.tokens.total, 15);
  assert.equal(info.durationMs.max, 100);
  assert.equal(info.replayed, 1);
  assert.equal(info.withCallId, 1);
  assert.equal(info.parallelGroups, 1);
  const empty = inspectTrace(trace([]));
  assert.equal(empty.events, 0);
  assert.equal(empty.durationMs.p95, 0);
});

test("verify: secret-named keys caught even without secret shape", () => {
  const dirty = trace([ev({ request: { apiKey: "hunter2hunter2", q: "tokyo" } })]);
  const result = verifyTrace(dirty);
  assert.equal(result.ok, false);
  assert.deepEqual(result.secretKeys, ["events[0].request.apiKey"]);
  assert.ok(!JSON.stringify(result).includes("hunter2"), "finding must not echo the value");
  const clean = trace([ev({ request: { apiKey: "[REDACTED:abcd1234]", tokenCount: 42 } })]);
  assert.equal(verifyTrace(clean).ok, true);
  assert.deepEqual(scanSecretKeys({ headers: [{ name: "Authorization", value: "raw-value" }] }),
    ["headers.0.value"]);
  // Raw-text verify: unicode-escaped secret shape still caught; corrupt input throws.
  const text = serializeTrace(trace([ev({ request: { x: "sk-" + "abcdefgh12345678" } })]));
  assert.equal(verifyTraceText(text).ok, false);
  assert.throws(() => verifyTraceText("not a cassette"), Error);
});

// --- HTML report: interactive, self-contained, XSS-safe ---

test("diffHtml: stats, filters, cascade, theme, CSP; payloads escaped + re-redacted", () => {
  const evil = '<img src=x onerror=alert(1)>';
  const a = trace([
    ev({ seq: 0, tool: "search", request: { q: "tokyo" }, response: { hits: 1 } }),
    ev({ seq: 1, tool: evil, matchKey: "k1", request: { path: "a.txt", apiKey: "hunter2hunter2" } }),
    ev({ seq: 2, tool: "read_file", matchKey: "k2", request: { path: "x" } }),
  ], "base");
  const b = trace([
    ev({ seq: 0, tool: "search", request: { q: "tokyo" }, response: { hits: 1 } }),
    ev({ seq: 1, tool: evil, matchKey: "k1", request: { path: "b.txt", apiKey: "hunter2hunter2" } }),
    ev({ seq: 2, tool: "read_file", matchKey: "k2", request: { path: "y" } }),
  ], "cand");
  const html = diffHtml(diffTraces(a, b), a, b);
  for (const marker of ["Content-Security-Policy", "default-src 'none'", 'id="q"', 'id="f-status"',
    'id="hide-same"', 'id="toggle-cascade"', 'id="theme"', "FIRST FORK", "downstream",
    "prefers-color-scheme", "@media (max-width:640px)", "aria-live"]) {
    assert.ok(html.includes(marker), `missing ${marker}`);
  }
  assert.ok(!html.includes("<img src=x"), "tool name must be escaped");
  assert.ok(html.includes("&lt;img"), "escaped form present");
  assert.ok(!html.includes("hunter2hunter2"), "details re-redacted before display");
  assert.ok(!/src="http|href="http|@import|url\(http/.test(html), "no external assets");
  // Exactly one script block: the static filter logic, no cassette data in it.
  assert.equal(html.match(/<script>/g)?.length, 1);
  assert.ok(!html.slice(html.indexOf("<script>")).includes("onerror"));
});

test("diffHtml: maxRows caps rendering but keeps the fork; identical verdict renders", () => {
  const mk = (n: number, driftAt = -1) => trace(Array.from({ length: n }, (_, i) =>
    ev({ seq: i, matchKey: `k${i}`, request: { i: i === driftAt ? 999 : i } })));
  const a = mk(50), b = mk(50, 49);
  const html = diffHtml(diffTraces(a, b), a, b, { maxRows: 5 });
  assert.ok(html.includes("FIRST FORK"));
  assert.ok(html.includes("not rendered"));
  const same = diffHtml(diffTraces(a, a), a, a);
  assert.ok(same.includes("identical"));
  assert.ok(!same.includes("id=\"toggle-cascade\""));
});

test("diffReport + matrixHtml: structured, escaped", () => {
  const a = trace([ev({ request: { q: 1 } })]);
  const b = trace([ev({ request: { q: 2 } })]);
  const report = diffReport(diffTraces(a, b), a, b);
  assert.equal(report.verdict, "drift");
  assert.equal(report.baseline.events, 1);
  assert.equal(JSON.parse(JSON.stringify(report)).firstFork, 0);
  const rows = matrixReport(a, [{ label: "<b>variant</b>", trace: b }]);
  const html = matrixHtml(rows, "base");
  assert.ok(html.includes("&lt;b&gt;variant"));
  assert.ok(html.includes("Content-Security-Policy"));
});

// --- Interceptors + adapters ---

test("interceptor: observes redacted copies, cannot mutate or break the agent", async () => {
  const seen: string[] = [];
  const rec = new FlightRecorder({
    mode: "record",
    interceptors: [
      { name: "metrics", onEvent: (e) => { seen.push(`${e.tool}:${JSON.stringify(e.request)}`); (e as TraceEvent).tool = "hacked"; } },
      { name: "broken", onEvent: () => { throw new Error("metrics down"); } },
    ],
  });
  const out = await rec.tool("search", { q: "tokyo", apiKey: "hunter2hunter2" }, async () => ({ hits: 1 }));
  assert.deepEqual(out, { hits: 1 });
  assert.equal(seen.length, 1);
  assert.ok(!seen[0]!.includes("hunter2"), "observer sees redacted request");
  assert.equal(rec.trace().events[0]!.tool, "search", "observer mutation does not reach cassette");
});

test("wrapTool/wrapLlm adapters record and replay fail-closed", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  const search = rec.wrapTool("search", async (q: string) => ({ hits: [q] }));
  const llm = rec.wrapLlm(async (req: { model: string }) => ({ text: req.model }));
  assert.deepEqual(await search("tokyo"), { hits: ["tokyo"] });
  assert.deepEqual(await llm({ model: "m1" }), { text: "m1" });
  const baseline = rec.trace();
  let liveCalls = 0;
  const replay = new FlightRecorder({ mode: "strict-replay", baseline });
  const search2 = replay.wrapTool("search", async (q: string) => { liveCalls++; return { hits: [q] }; });
  assert.deepEqual(await search2("tokyo"), { hits: ["tokyo"] });
  assert.equal(liveCalls, 0);
  await assert.rejects(() => search2("osaka"), /replay miss/);
  assert.equal(liveCalls, 0, "drifted adapter call never runs live");
});

// --- CLI: arity, --json, --write-tools, verify secret keys ---

test("cli: extra positional args exit 2; --json and --write-tools work", () => {
  const cli = new URL("../src/cli.js", import.meta.url).pathname;
  const dir = mkdtempSync(join(tmpdir(), "forkpoint-"));
  const base = join(dir, "base.jsonl"), cand = join(dir, "cand.jsonl");
  // "frobnicate" matches no write hint: only --write-tools makes it fatal.
  writeFileSync(base, serializeTrace(trace([ev({ tool: "frobnicate", request: { x: 1 } })])));
  writeFileSync(cand, serializeTrace(trace([ev({ tool: "frobnicate", request: { x: 2 } })])));
  const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  assert.equal(run(["inspect", base, "extra"]).status, 2);
  assert.equal(run(["diff", base, cand, "extra"]).status, 2);
  assert.equal(run(["verify", base, cand]).status, 2);
  const json = run(["diff", base, cand, "--json"]);
  assert.equal(json.status, 0, "warn drift passes default fatal gate");
  assert.equal(JSON.parse(json.stdout).verdict, "drift");
  assert.equal(run(["diff", base, cand, "--write-tools", "frobnicate"]).status, 1);
  const insp = run(["inspect", base, "--json"]);
  assert.equal(JSON.parse(insp.stdout).events, 1);
  // verify catches a secret-named key with an unrecognizable value.
  const dirty = join(dir, "dirty.jsonl");
  writeFileSync(dirty, serializeTrace(trace([ev({ request: { apiKey: "hunter2hunter2" } })])));
  const v = run(["verify", dirty]);
  assert.equal(v.status, 1);
  assert.match(v.stderr, /secret key/);
  assert.ok(!v.stderr.includes("hunter2"));
  // matrix --html writes a self-contained report.
  const htmlOut = join(dir, "matrix.html");
  assert.equal(run(["matrix", base, `v1=${cand}`, "--html", htmlOut]).status, 0);
  assert.match(readFileSync(htmlOut, "utf8"), /Trajectory matrix/);
  void execFileSync;
});
