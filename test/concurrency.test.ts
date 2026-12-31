import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FlightRecorder, ReplayMissError, diffTraces, migrateTrace, parseTrace, serializeTrace,
} from "../src/index.js";
import type { Trace, TraceEvent } from "../src/index.js";

/**
 * Phase 2.1 concurrency determinism.
 *
 * Rules pinned here (see docs/ROADMAP.md Phase 2.1):
 *  - seq/startSeq = initiation order, endSeq = completion order, header v2.
 *  - occurrence N replays recorded occurrence N, however completion shuffled.
 *  - (parentId, callId, attempt) identity matching is fail-closed; the only
 *    fallback to occurrence matching is a legacy baseline with no identity
 *    events at all.
 *  - scope() propagates parentId via AsyncLocalStorage; parallel siblings may
 *    reorder without diff drift, unmarked identity reorder is order-drift.
 *
 * All concurrency is driven by deferred promises resolved in an explicit
 * order — never by random timers — so these tests cannot flake on timing.
 */

// ---------------------------------------------------------------- helpers

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/**
 * Let every started call actually park on its live promise before we resolve
 * anything. Without this flush, resolving deferreds whose live() has not been
 * awaited yet would make completion order collapse back to start order and
 * the endSeq assertions below would test nothing.
 */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Deterministic PRNG (mulberry32) so shuffles are reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: readonly T[], rng: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Live fn for replay: counts invocations so fail-closed is provable. */
function liveSpy<T>(value: T): { live: () => Promise<T>; calls: () => number } {
  let calls = 0;
  return {
    live: async () => { calls++; return value; },
    calls: () => calls,
  };
}

function byCallId(trace: Trace, callId: string): TraceEvent {
  const event = trace.events.find((e) => e.callId === callId);
  assert.ok(event, `expected an event with callId=${callId}`);
  return event;
}

/**
 * Downgrade a recorded trace to a legacy v1 cassette by mutation (never by
 * hand-writing matchKey — that must stay whatever the recorder computes):
 * header back to schemaVersion 1, identity/seq-semantics fields stripped.
 */
function toV1(trace: Trace): Trace {
  const clone = structuredClone(trace) as unknown as {
    header: Record<string, unknown>;
    events: Array<Record<string, unknown>>;
  };
  clone.header["schemaVersion"] = 1;
  delete clone.header["seqSemantics"];
  for (const event of clone.events) {
    delete event["startSeq"];
    delete event["endSeq"];
    delete event["callId"];
    delete event["parentId"];
    delete event["attempt"];
    delete event["parallelGroupId"];
  }
  return clone as unknown as Trace;
}

async function assertReplayMiss(promise: Promise<unknown>): Promise<void> {
  await assert.rejects(promise, (err: unknown) => err instanceof ReplayMissError);
}

// ------------------------------------------------- header & seq semantics

test("header is schemaVersion 2 with seqSemantics=start", async () => {
  const rec = new FlightRecorder({ mode: "record", traceId: "v2" });
  await rec.tool("lookup", { q: 1 }, async () => ({ r: 1 }));
  const { header } = rec.trace();
  assert.equal(header.schemaVersion, 2);
  assert.equal(header.seqSemantics, "start");
});

test("sequential calls: seq === startSeq, endSeq increases with completion", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  for (let i = 0; i < 3; i++) {
    await rec.tool("lookup", { q: i }, async () => ({ r: i }));
  }
  const events = rec.trace().events;
  assert.equal(events.length, 3);
  for (let i = 0; i < events.length; i++) {
    assert.equal(events[i]!.startSeq, events[i]!.seq);
    if (i > 0) {
      assert.ok(events[i]!.seq > events[i - 1]!.seq, "seq is start order");
      assert.ok(events[i]!.endSeq! > events[i - 1]!.endSeq!, "endSeq is completion order");
    }
  }
  assert.equal(new Set(events.map((e) => e.endSeq)).size, 3, "endSeq values are distinct");
});

test("concurrent calls resolved in reverse: events sorted by seq, endSeq shows completion order", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  const gates = [deferred<{ r: number }>(), deferred<{ r: number }>(), deferred<{ r: number }>()];
  const pending = gates.map((gate, i) =>
    rec.tool("lookup", { q: i }, () => gate.promise, { callId: `c${i}` }));
  await flush();
  // Complete in exact reverse of start order: c2, c1, c0.
  gates[2]!.resolve({ r: 2 });
  gates[1]!.resolve({ r: 1 });
  gates[0]!.resolve({ r: 0 });
  assert.deepEqual(await Promise.all(pending), [{ r: 0 }, { r: 1 }, { r: 2 }]);

  const trace = rec.trace();
  assert.deepEqual(trace.events.map((e) => e.callId), ["c0", "c1", "c2"],
    "trace().events is sorted by seq (start order), not completion order");
  assert.deepEqual(trace.events.map((e) => e.seq),
    [...trace.events.map((e) => e.seq)].sort((x, y) => x - y));
  for (const event of trace.events) assert.equal(event.startSeq, event.seq);
  const completionOrder = [...trace.events]
    .sort((x, y) => x.endSeq! - y.endSeq!)
    .map((e) => e.callId);
  assert.deepEqual(completionOrder, ["c2", "c1", "c0"], "endSeq is completion order");
});

// ------------------------------------------------ occurrence exact matching

test("identical args, completion shuffled: occurrence N replays recorded occurrence N", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  const gates = [deferred<{ r: number }>(), deferred<{ r: number }>(), deferred<{ r: number }>()];
  // Same tool, same args, three different responses. Start order defines
  // occurrence; completion order is reversed on purpose.
  const pending = gates.map((gate) => rec.tool("job_status", { id: 1 }, () => gate.promise));
  await flush();
  gates[2]!.resolve({ r: 2 });
  gates[1]!.resolve({ r: 1 });
  gates[0]!.resolve({ r: 0 });
  assert.deepEqual(await Promise.all(pending), [{ r: 0 }, { r: 1 }, { r: 2 }]);

  const baseline = rec.trace();
  assert.deepEqual(baseline.events.map((e) => e.occurrence), [0, 1, 2]);
  assert.deepEqual(baseline.events.map((e) => (e.response as { r: number }).r), [0, 1, 2],
    "occurrence is assigned at start, so event order keeps each caller's own response");

  const spy = liveSpy({ r: -1 });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline });
  assert.deepEqual(await replay.tool("job_status", { id: 1 }, spy.live), { r: 0 });
  assert.deepEqual(await replay.tool("job_status", { id: 1 }, spy.live), { r: 1 });
  assert.deepEqual(await replay.tool("job_status", { id: 1 }, spy.live), { r: 2 });
  assert.equal(spy.calls(), 0);
  assert.equal(diffTraces(baseline, replay.trace()).verdict, "identical");
});

test("occurrence exhaustion fails closed: extra replay call is a ReplayMissError, live not called", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.tool("job_status", { id: 1 }, async () => ({ state: "pending" }));
  await rec.tool("job_status", { id: 1 }, async () => ({ state: "done" }));

  const spy = liveSpy({ state: "live" });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  assert.deepEqual(await replay.tool("job_status", { id: 1 }, spy.live), { state: "pending" });
  assert.deepEqual(await replay.tool("job_status", { id: 1 }, spy.live), { state: "done" });
  await assertReplayMiss(replay.tool("job_status", { id: 1 }, spy.live));
  assert.equal(spy.calls(), 0);
});

test("v1 cassette with shuffled event array: occurrence matching is exact, not positional", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  for (let i = 0; i < 3; i++) {
    await rec.tool("job_status", { id: 1 }, async () => ({ r: i }));
  }
  await rec.tool("lookup", { q: "tokyo" }, async () => ({ hits: ["tokyo"] }));

  const v1 = toV1(rec.trace());
  v1.events.reverse(); // cassette lines out of order; seq/occurrence intact
  assert.equal(v1.header.schemaVersion, 1);
  assert.ok(v1.events.every((e) => e.callId === undefined), "fixture really is legacy");

  // Round-trip through the JSONL parser too: shuffled lines on disk.
  const baseline = parseTrace(serializeTrace(v1));
  const spy = liveSpy({ r: -1 });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline });
  assert.deepEqual(await replay.tool("job_status", { id: 1 }, spy.live), { r: 0 });
  assert.deepEqual(await replay.tool("job_status", { id: 1 }, spy.live), { r: 1 });
  assert.deepEqual(await replay.tool("job_status", { id: 1 }, spy.live), { r: 2 });
  assert.deepEqual(await replay.tool("lookup", { q: "tokyo" }, spy.live), { hits: ["tokyo"] });
  assert.equal(spy.calls(), 0);
});

// --------------------------------------------------- opts & attempt defaults

test("opts are recorded verbatim on the event (tool and llm)", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.tool("lookup", { q: 1 }, async () => ({ r: 1 }),
    { callId: "t1", parentId: "p1", attempt: 3, parallelGroupId: "g1" });
  await rec.llm({ model: "m1", messages: [{ role: "user", content: "hi" }] },
    async () => ({ text: "hello" }),
    { callId: "l1", parentId: "p1", attempt: 0, parallelGroupId: "g1" });

  const [toolEvent, llmEvent] = rec.trace().events;
  assert.equal(toolEvent!.callId, "t1");
  assert.equal(toolEvent!.parentId, "p1");
  assert.equal(toolEvent!.attempt, 3);
  assert.equal(toolEvent!.parallelGroupId, "g1");
  assert.equal(llmEvent!.callId, "l1");
  assert.equal(llmEvent!.parentId, "p1");
  assert.equal(llmEvent!.attempt, 0);
  assert.equal(llmEvent!.parallelGroupId, "g1");
});

test("attempt auto-increments per (parentId, callId) and resets for other identities", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  // Same identity three times (retries): attempts step by exactly 1.
  // The spec does not pin the base (0- vs 1-based), so assert relative steps.
  await rec.tool("lookup", { q: 1 }, async () => ({ r: 0 }), { callId: "job", parentId: "p" });
  await rec.tool("lookup", { q: 1 }, async () => ({ r: 1 }), { callId: "job", parentId: "p" });
  await rec.tool("lookup", { q: 1 }, async () => ({ r: 2 }), { callId: "job", parentId: "p" });
  // Different callId, and same callId under a different parent: fresh counters.
  await rec.tool("lookup", { q: 1 }, async () => ({ r: 3 }), { callId: "other", parentId: "p" });
  await rec.tool("lookup", { q: 1 }, async () => ({ r: 4 }), { callId: "job", parentId: "q" });

  const attempts = rec.trace().events.map((e) => e.attempt);
  assert.ok(attempts.every((a) => typeof a === "number"), "identity events carry attempt");
  assert.equal(attempts[1], attempts[0]! + 1);
  assert.equal(attempts[2], attempts[1]! + 1);
  assert.equal(attempts[3], attempts[0], "different callId starts from the base attempt");
  assert.equal(attempts[4], attempts[0], "same callId under another parent starts from base");
});

test("retry: first attempt fails, second succeeds; replay reproduces both via auto attempt", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await assert.rejects(
    rec.tool("flaky_lookup", { q: 1 }, async () => { throw new Error("boom"); }, { callId: "job" }),
    /boom/,
  );
  assert.deepEqual(
    await rec.tool("flaky_lookup", { q: 1 }, async () => ({ ok: true }), { callId: "job" }),
    { ok: true },
  );
  const baseline = rec.trace();
  assert.deepEqual(baseline.events.map((e) => e.status), ["error", "ok"]);
  assert.equal(baseline.events[1]!.attempt, baseline.events[0]!.attempt! + 1);

  const spy = liveSpy({ ok: false });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline });
  await assert.rejects(replay.tool("flaky_lookup", { q: 1 }, spy.live, { callId: "job" }), /boom/);
  assert.deepEqual(await replay.tool("flaky_lookup", { q: 1 }, spy.live, { callId: "job" }),
    { ok: true });
  assert.equal(spy.calls(), 0);
});

test("explicit attempt pins identity: replay out of order hits, unknown attempt misses", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.tool("lookup", { q: 1 }, async () => ({ r: "attempt-2" }), { callId: "job", attempt: 2 });
  await rec.tool("lookup", { q: 1 }, async () => ({ r: "attempt-5" }), { callId: "job", attempt: 5 });

  const spy = liveSpy({ r: "live" });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  assert.deepEqual(await replay.tool("lookup", { q: 1 }, spy.live, { callId: "job", attempt: 5 }),
    { r: "attempt-5" });
  assert.deepEqual(await replay.tool("lookup", { q: 1 }, spy.live, { callId: "job", attempt: 2 }),
    { r: "attempt-2" });
  await assertReplayMiss(replay.tool("lookup", { q: 1 }, spy.live, { callId: "job", attempt: 3 }));
  assert.equal(spy.calls(), 0);
});

// ------------------------------------------------------- identity matching

test("identity matching: shuffled replay start order, each caller gets its own response", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  // Identical args on purpose: only identity can tell these apart.
  const gates = [deferred<{ r: string }>(), deferred<{ r: string }>(), deferred<{ r: string }>()];
  const ids = ["alpha", "beta", "gamma"];
  const pending = ids.map((callId, i) =>
    rec.tool("lookup", { q: "same" }, () => gates[i]!.promise, { callId, parentId: "batch" }));
  await flush();
  gates[2]!.resolve({ r: "gamma" });
  gates[0]!.resolve({ r: "alpha" });
  gates[1]!.resolve({ r: "beta" });
  assert.deepEqual((await Promise.all(pending)).map((v) => v.r), ["alpha", "beta", "gamma"]);

  const spy = liveSpy({ r: "live" });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  const replayed = await Promise.all(["gamma", "alpha", "beta"].map((callId) =>
    replay.tool("lookup", { q: "same" }, spy.live, { callId, parentId: "batch" })));
  assert.deepEqual(replayed.map((v) => v.r), ["gamma", "alpha", "beta"]);
  assert.equal(spy.calls(), 0);
});

test("identity is (parentId, callId, attempt): same callId under different parents stays separate", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.tool("lookup", { q: "same" }, async () => ({ r: "from-p1" }),
    { callId: "step", parentId: "p1" });
  await rec.tool("lookup", { q: "same" }, async () => ({ r: "from-p2" }),
    { callId: "step", parentId: "p2" });

  const spy = liveSpy({ r: "live" });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  assert.deepEqual(await replay.tool("lookup", { q: "same" }, spy.live,
    { callId: "step", parentId: "p2" }), { r: "from-p2" });
  assert.deepEqual(await replay.tool("lookup", { q: "same" }, spy.live,
    { callId: "step", parentId: "p1" }), { r: "from-p1" });
  // A third parent with the same callId is a different identity: fail closed.
  await assertReplayMiss(replay.tool("lookup", { q: "same" }, spy.live,
    { callId: "step", parentId: "p3" }));
  assert.equal(spy.calls(), 0);
});

test("llm identity matching: shuffled start order, each prompt gets its own completion", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  const ask = (content: string) => ({ model: "m1", messages: [{ role: "user", content }] });
  await rec.llm(ask("first"), async () => ({ text: "one" }), { callId: "turn-1" });
  await rec.llm(ask("second"), async () => ({ text: "two" }), { callId: "turn-2" });

  const spy = liveSpy({ text: "live" });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  assert.deepEqual(await replay.llm(ask("second"), spy.live, { callId: "turn-2" }), { text: "two" });
  assert.deepEqual(await replay.llm(ask("first"), spy.live, { callId: "turn-1" }), { text: "one" });
  assert.equal(spy.calls(), 0);
});

test("identity hit but args drifted: ReplayMissError, fail-closed, live not called", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.tool("lookup", { q: "tokyo" }, async () => ({ hits: [1] }), { callId: "search-1" });
  await rec.llm({ model: "m1", messages: [{ role: "user", content: "hi" }] },
    async () => ({ text: "hello" }), { callId: "turn-1" });

  const spy = liveSpy({ hits: [] });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  await assertReplayMiss(replay.tool("lookup", { q: "osaka" }, spy.live, { callId: "search-1" }));
  await assertReplayMiss(replay.llm(
    { model: "m1", messages: [{ role: "user", content: "bye" }] },
    async () => { throw new Error("live must not run"); },
    { callId: "turn-1" },
  ));
  assert.equal(spy.calls(), 0);
});

test("baseline has identity events but not this identity: miss, no occurrence fallback", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.tool("lookup", { q: "tokyo" }, async () => ({ hits: [1] }), { callId: "known" });

  const spy = liveSpy({ hits: [] });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  // Args match the recorded event exactly — occurrence matching would hit.
  // Identity mode must refuse instead of silently falling back.
  await assertReplayMiss(replay.tool("lookup", { q: "tokyo" }, spy.live, { callId: "unknown" }));
  assert.equal(spy.calls(), 0);
});

test("mixed baseline (some identity, some plain): unknown identity still misses, no fallback", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.tool("lookup", { q: "tokyo" }, async () => ({ hits: ["identity"] }), { callId: "known" });
  await rec.tool("lookup", { q: "tokyo" }, async () => ({ hits: ["plain"] }));

  const spy = liveSpy({ hits: [] });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  await assertReplayMiss(replay.tool("lookup", { q: "tokyo" }, spy.live, { callId: "unknown" }));
  assert.equal(spy.calls(), 0);
});

test("identity is consumed: second auto-attempt replay of a single recorded attempt misses", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.tool("lookup", { q: 1 }, async () => ({ r: 1 }), { callId: "once" });

  const spy = liveSpy({ r: -1 });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  assert.deepEqual(await replay.tool("lookup", { q: 1 }, spy.live, { callId: "once" }), { r: 1 });
  // Auto attempt increments on replay too, so this asks for an attempt the
  // baseline never recorded.
  await assertReplayMiss(replay.tool("lookup", { q: 1 }, spy.live, { callId: "once" }));
  assert.equal(spy.calls(), 0);
});

test("legacy v1 baseline (no identity events) + callId: falls back to occurrence matching", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.tool("job_status", { id: 1 }, async () => ({ state: "pending" }));
  await rec.tool("job_status", { id: 1 }, async () => ({ state: "done" }));

  const baseline = toV1(rec.trace());
  assert.ok(baseline.events.every((e) => e.callId === undefined),
    "guard: fallback is only legal when the baseline has zero identity events");

  const spy = liveSpy({ state: "live" });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline });
  assert.deepEqual(await replay.tool("job_status", { id: 1 }, spy.live, { callId: "poll" }),
    { state: "pending" });
  assert.deepEqual(await replay.tool("job_status", { id: 1 }, spy.live, { callId: "poll" }),
    { state: "done" });
  assert.equal(spy.calls(), 0);
});

test("v2 cassette with shuffled event array: identity matching is order-independent", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.tool("lookup", { q: "same" }, async () => ({ r: "a" }), { callId: "a" });
  await rec.tool("lookup", { q: "same" }, async () => ({ r: "b" }), { callId: "b" });

  const baseline = structuredClone(rec.trace());
  baseline.events.reverse();

  const spy = liveSpy({ r: "live" });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline });
  assert.deepEqual(await replay.tool("lookup", { q: "same" }, spy.live, { callId: "b" }), { r: "b" });
  assert.deepEqual(await replay.tool("lookup", { q: "same" }, spy.live, { callId: "a" }), { r: "a" });
  assert.equal(spy.calls(), 0);
});

// ------------------------------------------------------------------- scope

test("scope: calls inside inherit parentId; parallel:true also sets parallelGroupId=parentId", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.tool("lookup", { q: "outside" }, async () => ({ r: 0 }), { callId: "outside" });
  await rec.scope("plain", async () => {
    await rec.tool("lookup", { q: "in-plain" }, async () => ({ r: 1 }), { callId: "in-plain" });
  });
  await rec.scope("batch", async () => {
    await rec.tool("lookup", { q: "in-batch" }, async () => ({ r: 2 }), { callId: "in-batch" });
    await rec.llm({ model: "m1", messages: [] }, async () => ({ text: "x" }), { callId: "llm-batch" });
  }, { parallel: true });

  const trace = rec.trace();
  assert.equal(byCallId(trace, "outside").parentId, undefined);
  assert.equal(byCallId(trace, "in-plain").parentId, "plain");
  assert.equal(byCallId(trace, "in-plain").parallelGroupId, undefined,
    "without parallel:true the scope is not an unordered sibling group");
  assert.equal(byCallId(trace, "in-batch").parentId, "batch");
  assert.equal(byCallId(trace, "in-batch").parallelGroupId, "batch");
  assert.equal(byCallId(trace, "llm-batch").parentId, "batch");
  assert.equal(byCallId(trace, "llm-batch").parallelGroupId, "batch");
});

test("scope: nested scope overrides parentId, outer scope is restored afterwards", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.scope("outer", async () => {
    await rec.tool("lookup", { q: 1 }, async () => ({ r: 1 }), { callId: "a" });
    await rec.scope("inner", async () => {
      await flush(); // parentId must survive await boundaries
      await rec.tool("lookup", { q: 2 }, async () => ({ r: 2 }), { callId: "b" });
    });
    await rec.tool("lookup", { q: 3 }, async () => ({ r: 3 }), { callId: "c" });
  });
  await rec.tool("lookup", { q: 4 }, async () => ({ r: 4 }), { callId: "d" });

  const trace = rec.trace();
  assert.equal(byCallId(trace, "a").parentId, "outer");
  assert.equal(byCallId(trace, "b").parentId, "inner");
  assert.equal(byCallId(trace, "c").parentId, "outer");
  assert.equal(byCallId(trace, "d").parentId, undefined);
});

test("scope: concurrent scopes do not bleed parentId into each other", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  const branch = (parentId: string, q: number) => rec.scope(parentId, async () => {
    await flush();
    await rec.tool("lookup", { q }, async () => ({ r: q }), { callId: `call-${q}` });
    await flush();
    await rec.tool("lookup", { q: q + 100 }, async () => ({ r: q + 100 }),
      { callId: `call-${q + 100}` });
  });
  await Promise.all([branch("p1", 1), branch("p2", 2)]);

  const trace = rec.trace();
  assert.equal(byCallId(trace, "call-1").parentId, "p1");
  assert.equal(byCallId(trace, "call-101").parentId, "p1");
  assert.equal(byCallId(trace, "call-2").parentId, "p2");
  assert.equal(byCallId(trace, "call-102").parentId, "p2");
});

test("scope: identity matching on replay uses the scope parentId", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.scope("batch", async () => {
    await Promise.all([
      rec.tool("lookup", { q: "same" }, async () => ({ r: "a" }), { callId: "a" }),
      rec.tool("lookup", { q: "same" }, async () => ({ r: "b" }), { callId: "b" }),
    ]);
  }, { parallel: true });

  const spy = liveSpy({ r: "live" });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  let replayed: Array<{ r: string }> = [];
  await replay.scope("batch", async () => {
    replayed = await Promise.all([
      replay.tool("lookup", { q: "same" }, spy.live, { callId: "b" }),
      replay.tool("lookup", { q: "same" }, spy.live, { callId: "a" }),
    ]);
  }, { parallel: true });
  assert.deepEqual(replayed.map((v) => v.r), ["b", "a"]);
  assert.equal(spy.calls(), 0);
  assert.equal(diffTraces(rec.trace(), replay.trace()).verdict, "identical",
    "parallel siblings started in the other order are not drift");
});

// -------------------------------------------------------------------- diff

async function recordBatch(order: string[], parallel: boolean): Promise<Trace> {
  const rec = new FlightRecorder({ mode: "record" });
  const run = async () => {
    for (const callId of order) {
      await rec.tool("lookup", { q: callId }, async () => ({ r: callId }), { callId });
    }
  };
  if (parallel) await rec.scope("batch", run, { parallel: true });
  else await rec.scope("batch", run);
  return rec.trace();
}

test("diff: same parallelGroupId siblings reordered => identical", async () => {
  const a = await recordBatch(["a", "b", "c"], true);
  const b = await recordBatch(["c", "a", "b"], true);
  assert.ok(a.events.every((e) => e.parallelGroupId === "batch"));
  const diff = diffTraces(a, b);
  assert.equal(diff.verdict, "identical");
  assert.ok(diff.entries.every((e) => e.status === "same"));
});

test("diff: identity calls reordered without parallel marker => drift with order-drift entry", async () => {
  const a = await recordBatch(["a", "b", "c"], false);
  const b = await recordBatch(["c", "a", "b"], false);
  assert.ok(a.events.every((e) => e.parallelGroupId === undefined));
  const diff = diffTraces(a, b);
  assert.equal(diff.verdict, "drift");
  assert.ok(diff.entries.some((e) => e.status === "order-drift"),
    "reorder of unmarked identity calls must surface as order-drift, not arg/output drift");
});

test("diff: identity-aligned pair with drifted args is drift, even when reordered in parallel", async () => {
  const a = await recordBatch(["a", "b"], true);
  const rec = new FlightRecorder({ mode: "record" });
  await rec.scope("batch", async () => {
    await rec.tool("lookup", { q: "b" }, async () => ({ r: "b" }), { callId: "b" });
    await rec.tool("lookup", { q: "CHANGED" }, async () => ({ r: "a" }), { callId: "a" });
  }, { parallel: true });
  const diff = diffTraces(a, rec.trace());
  assert.equal(diff.verdict, "drift");
  assert.ok(diff.entries.some((e) => e.status === "arg-drift"));
});

// --------------------------------------------------------- parse / migrate

test("parseTrace accepts schemaVersion 1 and 2; v2 round-trip preserves identity fields", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.scope("batch", async () => {
    await rec.tool("lookup", { q: 1 }, async () => ({ r: 1 }), { callId: "a" });
  }, { parallel: true });
  const v2 = rec.trace();

  const parsedV2 = parseTrace(serializeTrace(v2));
  assert.equal(parsedV2.header.schemaVersion, 2);
  assert.equal(parsedV2.header.seqSemantics, "start");
  assert.equal(parsedV2.events[0]!.callId, "a");
  assert.equal(parsedV2.events[0]!.parentId, "batch");
  assert.equal(parsedV2.events[0]!.parallelGroupId, "batch");
  assert.equal(parsedV2.events[0]!.startSeq, parsedV2.events[0]!.seq);
  assert.equal(typeof parsedV2.events[0]!.endSeq, "number");
  assert.equal(diffTraces(v2, parsedV2).verdict, "identical");

  const parsedV1 = parseTrace(serializeTrace(toV1(v2)));
  assert.equal(parsedV1.header.schemaVersion, 1);
  assert.equal(parsedV1.events.length, 1);
});

test("parseTrace rejects schemaVersion 3 with an upgrade hint", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.tool("lookup", { q: 1 }, async () => ({ r: 1 }));
  const lines = serializeTrace(rec.trace()).trim().split("\n");
  const header = JSON.parse(lines[0]!) as Record<string, unknown>;
  header["schemaVersion"] = 3;
  const text = [JSON.stringify(header), ...lines.slice(1)].join("\n") + "\n";
  assert.throws(() => parseTrace(text), /upgrade/i);
});

test("migrateTrace: v1 -> v2 header, endSeq backfilled as seq, trace stays replayable", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.tool("job_status", { id: 1 }, async () => ({ state: "pending" }));
  await rec.tool("job_status", { id: 1 }, async () => ({ state: "done" }));
  const v1 = toV1(rec.trace());

  const migrated = migrateTrace(v1);
  assert.equal(migrated.header.schemaVersion, 2);
  // v1 seq was assigned on completion, so the migrated header must say so —
  // relabeling it "start" would lie about what the old seq numbers mean.
  assert.equal(migrated.header.seqSemantics, "completion");
  assert.equal(migrated.events.length, 2);
  for (const event of migrated.events) {
    assert.equal(event.endSeq, event.seq, "v1 had no completion order; endSeq = seq");
  }
  assert.deepEqual(migrated.events.map((e) => (e.response as { state: string }).state),
    ["pending", "done"]);

  // Migrated output serializes/parses as v2 and replays by occurrence.
  const reparsed = parseTrace(serializeTrace(migrated));
  assert.equal(reparsed.header.schemaVersion, 2);
  const spy = liveSpy({ state: "live" });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: migrated });
  assert.deepEqual(await replay.tool("job_status", { id: 1 }, spy.live), { state: "pending" });
  assert.deepEqual(await replay.tool("job_status", { id: 1 }, spy.live), { state: "done" });
  assert.equal(spy.calls(), 0);
});

// ------------------------------------------------- parallel partial failure

test("parallel partial failure: one rejects, one succeeds; replay reproduces both", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  const okGate = deferred<{ r: string }>();
  const badGate = deferred<{ r: string }>();
  let recorded: PromiseSettledResult<{ r: string }>[] = [];
  const recording = rec.scope("batch", async () => {
    recorded = await Promise.allSettled([
      rec.tool("lookup", { q: "ok" }, () => okGate.promise, { callId: "ok" }),
      rec.tool("lookup", { q: "bad" }, () => badGate.promise, { callId: "bad" }),
    ]);
  }, { parallel: true });
  await flush();
  badGate.reject(new Error("boom")); // failure completes first
  okGate.resolve({ r: "good" });
  await recording;

  assert.equal(recorded[0]!.status, "fulfilled");
  assert.equal(recorded[1]!.status, "rejected");
  const baseline = rec.trace();
  assert.equal(byCallId(baseline, "ok").status, "ok");
  assert.equal(byCallId(baseline, "bad").status, "error");
  assert.ok(byCallId(baseline, "bad").endSeq! < byCallId(baseline, "ok").endSeq!,
    "the rejection completed first, so it owns the smaller endSeq");

  const spy = liveSpy({ r: "live" });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline });
  let replayed: PromiseSettledResult<{ r: string }>[] = [];
  await replay.scope("batch", async () => {
    // Start in the opposite order; identity decides who throws.
    replayed = await Promise.allSettled([
      replay.tool("lookup", { q: "bad" }, spy.live, { callId: "bad" }),
      replay.tool("lookup", { q: "ok" }, spy.live, { callId: "ok" }),
    ]);
  }, { parallel: true });
  assert.equal(replayed[0]!.status, "rejected");
  assert.match(String((replayed[0] as PromiseRejectedResult).reason), /boom/);
  assert.deepEqual((replayed[1] as PromiseFulfilledResult<{ r: string }>).value, { r: "good" });
  assert.equal(spy.calls(), 0);
});

test("parallel partial failure without identity: occurrence order decides who throws on replay", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  const gates = [deferred<{ r: string }>(), deferred<{ r: string }>()];
  const pending = Promise.allSettled([
    rec.tool("job_status", { id: 1 }, () => gates[0]!.promise),
    rec.tool("job_status", { id: 1 }, () => gates[1]!.promise),
  ]);
  await flush();
  gates[1]!.resolve({ r: "done" }); // second-started completes first
  gates[0]!.reject(new Error("boom"));
  const recorded = await pending;
  assert.equal(recorded[0]!.status, "rejected");
  assert.equal(recorded[1]!.status, "fulfilled");

  const spy = liveSpy({ r: "live" });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  await assert.rejects(replay.tool("job_status", { id: 1 }, spy.live), /boom/);
  assert.deepEqual(await replay.tool("job_status", { id: 1 }, spy.live), { r: "done" });
  assert.equal(spy.calls(), 0);
});

// ------------------------------------------------------------ property tests

test("property: 100 seeded completion shuffles + shuffled replay start (identity, parallel) stay exact", async () => {
  const N = 6;
  for (let iter = 0; iter < 100; iter++) {
    const rng = mulberry32(0xc0ffee + iter);
    const ids = Array.from({ length: N }, (_, i) => `c${i}`);

    // Record: start c0..c5 inside a parallel scope, complete in shuffled order.
    const rec = new FlightRecorder({ mode: "record" });
    const gates = new Map(ids.map((id) => [id, deferred<{ r: string }>()]));
    let pending: Array<Promise<{ r: string }>> = [];
    const recording = rec.scope("batch", async () => {
      pending = ids.map((callId) =>
        rec.tool("lookup", { q: callId }, () => gates.get(callId)!.promise, { callId }));
      await Promise.allSettled(pending);
    }, { parallel: true });
    await flush();
    const completionOrder = shuffled(ids, rng);
    for (const callId of completionOrder) gates.get(callId)!.resolve({ r: callId });
    await recording;

    const results = await Promise.all(pending);
    assert.deepEqual(results.map((v) => v.r), ids,
      `iter ${iter}: every caller gets its own response`);
    const baseline = rec.trace();
    assert.deepEqual(baseline.events.map((e) => e.callId), ids,
      `iter ${iter}: events sorted by start seq`);
    assert.deepEqual(
      [...baseline.events].sort((x, y) => x.endSeq! - y.endSeq!).map((e) => e.callId),
      completionOrder,
      `iter ${iter}: endSeq order equals shuffled completion order`,
    );
    assert.ok(baseline.events.every((e) => e.parentId === "batch" && e.parallelGroupId === "batch"));

    // Replay: start in a different shuffled order; identity + parallel
    // sibling semantics must still give everyone their own response and an
    // identical diff.
    const spy = liveSpy({ r: "live" });
    const replay = new FlightRecorder({ mode: "strict-replay", baseline });
    const replayOrder = shuffled(ids, rng);
    let replayed: Array<{ r: string }> = [];
    await replay.scope("batch", async () => {
      replayed = await Promise.all(replayOrder.map((callId) =>
        replay.tool("lookup", { q: callId }, spy.live, { callId })));
    }, { parallel: true });
    assert.deepEqual(replayed.map((v) => v.r), replayOrder,
      `iter ${iter}: shuffled replay start still routes by identity`);
    assert.equal(spy.calls(), 0, `iter ${iter}: no live calls during replay`);
    assert.equal(diffTraces(baseline, replay.trace()).verdict, "identical",
      `iter ${iter}: parallel reorder is not drift`);
  }
});

test("property: 100 seeded completion shuffles of identical calls keep occurrence exact", async () => {
  const N = 5;
  for (let iter = 0; iter < 100; iter++) {
    const rng = mulberry32(0x5eed + iter);
    const rec = new FlightRecorder({ mode: "record" });
    const gates = Array.from({ length: N }, () => deferred<{ r: number }>());
    // Identical args, distinct response per start position, no identity:
    // occurrence (assigned at start) is the only thing keeping them apart.
    const pending = gates.map((gate) => rec.tool("job_status", { id: 1 }, () => gate.promise));
    await flush();
    const completionOrder = shuffled(Array.from({ length: N }, (_, i) => i), rng);
    for (const i of completionOrder) gates[i]!.resolve({ r: i });
    assert.deepEqual((await Promise.all(pending)).map((v) => v.r),
      Array.from({ length: N }, (_, i) => i),
      `iter ${iter}: caller i gets response i despite shuffled completion`);

    const baseline = rec.trace();
    assert.deepEqual(baseline.events.map((e) => e.occurrence),
      Array.from({ length: N }, (_, i) => i), `iter ${iter}: occurrence is start order`);
    assert.deepEqual(
      [...baseline.events].sort((x, y) => x.endSeq! - y.endSeq!)
        .map((e) => (e.response as { r: number }).r),
      completionOrder,
      `iter ${iter}: endSeq order equals shuffled completion order`,
    );

    const spy = liveSpy({ r: -1 });
    const replay = new FlightRecorder({ mode: "strict-replay", baseline });
    for (let i = 0; i < N; i++) {
      assert.deepEqual(await replay.tool("job_status", { id: 1 }, spy.live), { r: i },
        `iter ${iter}: occurrence ${i} replays recorded occurrence ${i}`);
    }
    assert.equal(spy.calls(), 0);
    assert.equal(diffTraces(baseline, replay.trace()).verdict, "identical", `iter ${iter}`);
  }
});

// --- Design-review (Gemini round 2) regression tests ---

test("occurrence path never steals an identity-owned baseline event", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.tool("search", { q: "x" }, async () => ({ who: "identity" }), { callId: "c1", parentId: "t" });
  const baseline = rec.trace();
  // Candidate drops the callId: must fail closed, not consume c1's event
  // via occurrence matching (which would double-consume / steal identity).
  const rep = new FlightRecorder({ mode: "frozen-tools", baseline });
  await assert.rejects(
    rep.tool("search", { q: "x" }, async () => ({ who: "live" })),
    ReplayMissError);
  // And the identity call afterwards still finds its event.
  const rep2 = new FlightRecorder({ mode: "frozen-tools", baseline });
  assert.deepEqual(
    await rep2.tool("search", { q: "x" }, async () => ({ who: "live" }), { callId: "c1", parentId: "t" }),
    { who: "identity" });
});

test("parallel same-identity implicit attempt is rejected; explicit attempt works", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  const slow = () => new Promise((r) => setTimeout(() => r({ ok: true }), 20));
  const p1 = rec.tool("poll", {}, slow, { callId: "c1", parentId: "t" });
  await assert.rejects(
    rec.tool("poll", {}, slow, { callId: "c1", parentId: "t" }),
    /explicit \{ attempt \}/);
  await p1;
  // Explicit attempts may overlap (hedging).
  const rec2 = new FlightRecorder({ mode: "record" });
  const both = await Promise.all([
    rec2.tool("poll", {}, slow, { callId: "c1", parentId: "t", attempt: 0 }),
    rec2.tool("poll", {}, slow, { callId: "c1", parentId: "t", attempt: 1 }),
  ]);
  assert.equal(both.length, 2);
  // Sequential implicit retries still auto-increment.
  const rec3 = new FlightRecorder({ mode: "record" });
  await rec3.tool("poll", {}, async () => ({ n: 0 }), { callId: "c1", parentId: "t" });
  await rec3.tool("poll", {}, async () => ({ n: 1 }), { callId: "c1", parentId: "t" });
  assert.deepEqual(rec3.trace().events.map((e) => e.attempt), [0, 1]);
});

test("nested non-parallel scope clears inherited parallel group (branch isolation)", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.scope("turn", async () => {
    await rec.tool("search", { q: "a" }, async () => ({}), { callId: "c1" });
    await rec.scope("branch-1", async () => {
      await rec.tool("search", { q: "b" }, async () => ({}), { callId: "c2" });
    });
  }, { parallel: true });
  const [e1, e2] = rec.trace().events;
  assert.equal(e1!.parallelGroupId, "turn");
  assert.equal(e2!.parentId, "branch-1");
  assert.equal(e2!.parallelGroupId, undefined);
});
