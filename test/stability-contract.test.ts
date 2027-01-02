import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FlightRecorder, diffHtml, diffReport, diffTraces, wrapFetch,
} from "../src/index.js";
import type { Trace, TraceEvent } from "../src/index.js";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- interceptors: error semantics ---

test("interceptor: async rejection swallowed + warned once, agent unaffected", async () => {
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
  try {
    const rec = new FlightRecorder({
      mode: "record",
      interceptors: [{ name: "async-broken", onEvent: async () => { throw new Error("sink down"); } }],
    });
    assert.equal(await rec.tool("search", { q: 1 }, async () => "ok"), "ok");
    assert.equal(await rec.tool("search", { q: 2 }, async () => "ok2"), "ok2");
    await delay(10); // let the swallowed rejections settle
    assert.equal(rec.trace().events.length, 2);
    assert.equal(warnings.filter((w) => w.includes("async-broken")).length, 1,
      "warned exactly once, no unhandled rejection");
  } finally { console.warn = origWarn; }
});

test("interceptor: mutating observed copy cannot reach the cassette (uncloneable values)", async () => {
  const rec = new FlightRecorder({
    mode: "record",
    interceptors: [{
      onEvent: (e) => {
        (e.request as { q: string }).q = "MUTATED";
        (e.response as { hits: string[] }).hits.push("MUTATED");
      },
    }],
  });
  // A function value makes structuredClone throw; the JSON fallback must
  // still hand the interceptor a deep copy, not shared references.
  await rec.tool("search", { q: "tokyo", fn: () => 1 } as never,
    async () => ({ hits: ["a"] }));
  const ev = rec.trace().events[0]!;
  assert.equal((ev.request as { q: string }).q, "tokyo");
  assert.deepEqual((ev.response as { hits: string[] }).hits, ["a"]);
});

// --- wrapTool / wrapLlm error semantics ---

test("wrapTool: sync throw and non-Error rejection recorded, original value rethrown", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  const syncBoom = rec.wrapTool("search", (() => { throw new Error("sync boom"); }) as never);
  await assert.rejects(() => (syncBoom as (x: unknown) => Promise<unknown>)({}), /sync boom/);
  const stringBoom = rec.wrapTool("search", async (_args: unknown) => { throw "plain string failure"; });
  await assert.rejects(() => stringBoom({}),
    (e: unknown) => e === "plain string failure");
  const events = rec.trace().events;
  assert.deepEqual(events.map((e) => e.status), ["error", "error"]);
  assert.match((events[0]!.response as { error: string }).error, /sync boom/);
});

test("recording failure after live success is distinct and warns against blind retry", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  let writes = 0;
  // Circular response: the write happens, then prepare() cannot record it.
  const circular: Record<string, unknown> = { ok: true };
  circular["self"] = circular;
  await assert.rejects(
    () => rec.tool("write_file", { path: "x" }, async () => { writes++; return circular; }),
    /live mcp call succeeded but recording it failed.*do not retry blindly/s);
  assert.equal(writes, 1);
  assert.equal(rec.trace().events.length, 0,
    "no half-recorded event masquerading as a live-call error");
});

// --- timeout / interrupt ---

test("signal: pre-aborted call never executes, consumes nothing, records nothing", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.tool("write_file", { path: "x" }, async () => ({ ok: true }));
  const baseline = rec.trace();

  let live = 0;
  const ctl = new AbortController();
  ctl.abort();
  const replay = new FlightRecorder({ mode: "strict-replay", baseline });
  await assert.rejects(
    () => replay.tool("write_file", { path: "x" },
      async () => { live++; return {}; }, { signal: ctl.signal }),
    (e: unknown) => e instanceof Error && e.name === "AbortError");
  assert.equal(live, 0);
  assert.equal(replay.remainingBaseline, 1, "baseline not consumed by an aborted call");
  assert.equal(replay.trace().events.length, 0);
  // And the same call without the signal still replays afterwards.
  assert.deepEqual(
    await replay.tool("write_file", { path: "x" }, async () => { live++; return {}; }),
    { ok: true });
  replay.assertExhausted();
});

test("signal: pre-aborted wrapFetch never executes, consumes nothing, records nothing", async () => {
  const url = "https://api.example.com/v1/chat/completions";
  const plainBody = JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] });
  const streamBody = JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] });
  let live = 0;
  const fakeFetch = async (_input: string | URL | Request, init?: RequestInit) => {
    live++;
    const streaming = String(init?.body ?? "").includes('"stream":true');
    return streaming
      ? new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
          { status: 200, headers: { "content-type": "application/json" } });
  };

  const rec = new FlightRecorder({ mode: "record" });
  const recording = wrapFetch(rec, fakeFetch);
  await (await recording(url, { method: "POST", body: plainBody })).text();
  await (await recording(url, { method: "POST", body: streamBody })).text();
  const baseline = rec.trace();
  assert.equal(baseline.events.length, 2);
  live = 0;

  const ctl = new AbortController();
  ctl.abort();
  const replay = new FlightRecorder({ mode: "strict-replay", baseline });
  const replaying = wrapFetch(replay, fakeFetch);
  for (const body of [plainBody, streamBody]) {
    await assert.rejects(
      () => replaying(url, { method: "POST", body, signal: ctl.signal }),
      (e: unknown) => e instanceof Error && e.name === "AbortError");
  }
  assert.equal(live, 0, "live fetch never invoked for a pre-aborted call");
  assert.equal(replay.remainingBaseline, 2, "baseline not consumed by aborted calls");
  assert.equal(replay.trace().events.length, 0, "aborted calls record nothing");
  // The same calls without the signal still replay afterwards.
  await (await replaying(url, { method: "POST", body: plainBody })).text();
  await (await replaying(url, { method: "POST", body: streamBody })).text();
  replay.assertExhausted();

  // Live mode: the underlying fetch must not run at all, even if a
  // custom fetch implementation would ignore the signal itself.
  const liveRec = new FlightRecorder({ mode: "record" });
  await assert.rejects(
    () => wrapFetch(liveRec, fakeFetch)(url, { method: "POST", body: plainBody, signal: ctl.signal }),
    (e: unknown) => e instanceof Error && e.name === "AbortError");
  assert.equal(live, 0);
  assert.equal(liveRec.trace().events.length, 0);
});

test("timeoutMs: hanging live call records aborted, throws TimeoutError, late settlement swallowed", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  let lateSettled = false;
  await assert.rejects(
    () => rec.tool("search", { q: "slow" }, async () => {
      await delay(60);
      lateSettled = true;
      throw new Error("late failure");
    }, { timeoutMs: 10 }),
    (e: unknown) => e instanceof Error && e.name === "TimeoutError");
  assert.equal(rec.trace().events.length, 1);
  assert.equal(rec.trace().events[0]!.status, "aborted");
  await delay(90); // late rejection must not double-record or crash
  assert.equal(lateSettled, true);
  assert.equal(rec.trace().events.length, 1, "exactly one event per call");
  await assert.rejects(
    () => rec.tool("search", {}, async () => 1, { timeoutMs: Number.NaN }),
    /timeoutMs/);
});

test("signal: abort mid-live-call records aborted exactly once", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  const ctl = new AbortController();
  const pending = rec.tool("search", { q: "x" }, async () => {
    await delay(50);
    return { hits: [] };
  }, { signal: ctl.signal });
  setTimeout(() => ctl.abort(), 10);
  await assert.rejects(() => pending,
    (e: unknown) => e instanceof Error && e.name === "AbortError");
  await delay(70);
  assert.equal(rec.trace().events.length, 1);
  assert.equal(rec.trace().events[0]!.status, "aborted");
});

// --- concurrency consistency / reference isolation ---

test("replay: mutating the returned result rewrites neither baseline nor candidate", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.tool("search", { q: "a" }, async () => ({ hits: ["x"] }));
  const baseline = rec.trace();
  const replay = new FlightRecorder({ mode: "strict-replay", baseline });
  const result = await replay.tool("search", { q: "a" }, async () => ({ hits: [] })) as { hits: string[] };
  result.hits.push("MUTATED");
  assert.deepEqual(
    (baseline.events[0]!.response as { hits: string[] }).hits, ["x"]);
  assert.deepEqual(
    (replay.trace().events[0]!.response as { hits: string[] }).hits, ["x"]);
});

test("concurrency: parallel wrapTool calls with distinct callIds stay consistent under timeouts", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  const search = rec.wrapTool("search", async (q: string) => {
    await delay(q === "slow" ? 40 : 1);
    return { q };
  });
  const results = await Promise.all([
    rec.tool("search", { q: "a" }, async () => ({ q: "a" }), { callId: "c1", timeoutMs: 1000 }),
    rec.tool("search", { q: "b" }, async () => ({ q: "b" }), { callId: "c2", timeoutMs: 1000 }),
    search("fast"),
  ]);
  assert.deepEqual(results, [{ q: "a" }, { q: "b" }, { q: "fast" }]);
  const events = rec.trace().events;
  assert.deepEqual(events.map((e) => e.seq), [0, 1, 2], "start order preserved");
  assert.equal(new Set(events.map((e) => e.endSeq)).size, 3, "unique completion order");
});

// --- diffReport frozen shape + HTML embedding ---

function ev(partial: Partial<TraceEvent> = {}): TraceEvent {
  return {
    type: "event", seq: 0, kind: "mcp", tool: "read_file", matchKey: "k0",
    occurrence: 0, request: {}, response: {}, status: "ok", durationMs: 1,
    ...partial,
  };
}
function trace(events: TraceEvent[]): Trace {
  return {
    header: { type: "header", schemaVersion: 2, traceId: "t", createdAt: "2026-12-31" },
    events,
  };
}

test("diffReport: frozen top-level shape, JSON round-trip, no bodies", () => {
  const a = trace([ev({ request: { path: "secret-path" } })]);
  const b = trace([ev({ request: { path: "other" } })]);
  const report = diffReport(diffTraces(a, b), a, b);
  assert.deepEqual(Object.keys(report).sort(),
    ["baseline", "candidate", "entries", "firstFork", "summary", "tokenDeltaPct", "verdict"]);
  assert.deepEqual(Object.keys(report.summary).sort(),
    ["added", "arg-drift", "order-drift", "output-drift", "removed", "same"]);
  for (const entry of report.entries) {
    for (const key of Object.keys(entry)) {
      assert.ok(["status", "severity", "label", "aIndex", "bIndex", "differingPaths", "downstream"]
        .includes(key), `unexpected entry key ${key} (shape is frozen)`);
    }
  }
  const roundTripped = JSON.parse(JSON.stringify(report)) as typeof report;
  assert.equal(roundTripped.verdict, report.verdict);
  assert.ok(!JSON.stringify(report).includes("secret-path"),
    "report carries no request/response bodies");
});

test("diffHtml: embeds copyable frozen JSON report, escaped, capped", () => {
  const a = trace([ev({ tool: "<script>alert(1)</script>", request: { x: 1 } })]);
  const b = trace([ev({ tool: "<script>alert(1)</script>", request: { x: 2 } })]);
  const html = diffHtml(diffTraces(a, b), a, b);
  assert.match(html, /id="json-report"/);
  assert.match(html, /id="copy-json"/);
  assert.match(html, /&quot;verdict&quot;|\"verdict\"/);
  assert.ok(!html.includes("<script>alert(1)</script>"), "cassette text escaped everywhere");
  // Huge reports are omitted with a pointer to --json, not inlined.
  const many = Array.from({ length: 3000 }, (_, i) =>
    ev({ seq: i, matchKey: `k${i}`, occurrence: 0, request: { x: i } }));
  const manyB = many.map((e, i) => ({ ...e, request: { x: i + 1 } }));
  const bigHtml = diffHtml(diffTraces(trace(many), trace(manyB)), trace(many), trace(manyB));
  assert.match(bigHtml, /JSON report omitted/);
});
