import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FlightRecorder, InterceptorDeniedError, diffTraces, firstDivergence,
  inspectTrace, parseTrace, serializeTrace, wrapFetch,
} from "../src/index.js";
import type { InterceptorRequestContext } from "../src/index.js";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("guard: explicit deny blocks a live write, records a denied event", async () => {
  let live = 0;
  const observed: string[] = [];
  const rec = new FlightRecorder({
    mode: "record",
    writeTools: ["delete_file"],
    interceptors: [{
      name: "no-prod",
      onRequest: (ctx) => ctx.write ? { deny: "writes are frozen in this run" } : undefined,
      onEvent: (e) => { observed.push(e.status); },
    }],
  });
  await assert.rejects(
    () => rec.tool("delete_file", { path: "/prod/db" }, async () => { live++; return "gone"; }),
    (e: unknown) => e instanceof InterceptorDeniedError &&
      e.denial === "explicit" && e.guard === "no-prod" &&
      /writes are frozen/.test(e.reason));
  assert.equal(live, 0, "live write never executed");
  const ev = rec.trace().events[0]!;
  assert.equal(ev.status, "denied");
  assert.deepEqual(ev.response, {
    denied: { guard: "no-prod", reason: "writes are frozen in this run", denial: "explicit" },
  });
  assert.deepEqual(observed, ["denied"], "onEvent observers still see the denial");
  // Round-trips through the cassette format and inspect.
  const parsed = parseTrace(serializeTrace(rec.trace()));
  assert.equal(parsed.events[0]!.status, "denied");
  assert.equal(inspectTrace(parsed).byStatus.denied, 1);
});

test("guard: crash, invalid allow verdict, and timeout all deny (fail-closed)", async () => {
  let live = 0;
  const run = async (interceptors: never[], opts: object = {}) => {
    const rec = new FlightRecorder({ mode: "record", interceptors, ...opts });
    return rec.tool("send_email", { to: "a@b.c" }, async () => { live++; return "sent"; });
  };
  await assert.rejects(
    () => run([{ name: "buggy", onRequest: () => { throw new TypeError("boom"); } }] as never[]),
    (e: unknown) => e instanceof InterceptorDeniedError && e.denial === "crash" &&
      e.cause instanceof TypeError);
  // There is no allow verdict: a policy-engine-shaped {allow:true}
  // must not silently pass the call.
  await assert.rejects(
    () => run([{ onRequest: () => ({ allow: true }) }] as never[]),
    (e: unknown) => e instanceof InterceptorDeniedError && e.denial === "invalid");
  await assert.rejects(
    () => run(
      [{ name: "slow", onRequest: async () => { await delay(60); throw new Error("late"); } }] as never[],
      { interceptorTimeoutMs: 10 }),
    (e: unknown) => e instanceof InterceptorDeniedError && e.denial === "timeout");
  await delay(80); // late guard rejection is swallowed, not unhandled
  assert.equal(live, 0, "no failure mode let the live call through");
});

test("guard: awaited in registration order, first deny short-circuits", async () => {
  const order: string[] = [];
  let live = 0;
  const rec = new FlightRecorder({
    mode: "record",
    interceptors: [
      { name: "first", onRequest: async () => { await delay(15); order.push("first"); } },
      { name: "second", onRequest: () => { order.push("second"); return { deny: "no" }; } },
      { name: "third", onRequest: () => { order.push("third"); } },
    ],
  });
  await assert.rejects(
    () => rec.tool("search", { q: 1 }, async () => { live++; return "ok"; }),
    InterceptorDeniedError);
  assert.deepEqual(order, ["first", "second"], "serial, awaited, short-circuited");
  assert.equal(live, 0);
});

test("guard: sees redacted copy + context, mutation cannot reach cassette", async () => {
  let seen: InterceptorRequestContext | undefined;
  const rec = new FlightRecorder({
    mode: "record",
    interceptors: [{
      onRequest: (ctx) => {
        seen = ctx;
        (ctx.request as { q: string }).q = "MUTATED";
      },
    }],
  });
  const out = await rec.tool("search", { q: "tokyo", apiKey: "hunter2hunter2" },
    async () => ({ hits: 1 }));
  assert.deepEqual(out, { hits: 1 });
  assert.equal(seen!.kind, "mcp");
  assert.equal(seen!.tool, "search");
  assert.equal(seen!.mode, "record");
  assert.equal(seen!.live, true);
  assert.equal(seen!.write, false);
  assert.ok(!JSON.stringify(seen!.request).includes("hunter2"), "guard view is redacted");
  assert.equal((rec.trace().events[0]!.request as { q: string }).q, "tokyo");
});

test("guard: deny in strict-replay consumes no baseline, but is a recorded step", async () => {
  const base = new FlightRecorder({ mode: "record" });
  await base.tool("delete_file", { path: "/tmp/x" }, async () => "gone");
  let deny = true;
  let live = 0;
  const replay = new FlightRecorder({
    mode: "strict-replay",
    baseline: base.trace(),
    interceptors: [{ onRequest: () => deny ? { deny: "policy changed" } : undefined }],
  });
  await assert.rejects(
    () => replay.tool("delete_file", { path: "/tmp/x" }, async () => { live++; return "live"; }),
    InterceptorDeniedError);
  assert.equal(live, 0);
  assert.equal(replay.remainingBaseline, 1, "baseline event not consumed by the denial");
  assert.equal(replay.trace().events[0]!.status, "denied");
  // The denial is a step in the candidate trajectory (occurrence
  // advances), so an identical retry is occurrence 1 and misses the
  // baseline's occurrence 0: the trajectories have forked at policy,
  // and strict-replay says so instead of silently resyncing.
  deny = false;
  await assert.rejects(
    () => replay.tool("delete_file", { path: "/tmp/x" }, async () => { live++; return "live"; }),
    /replay miss/);
  assert.equal(live, 0, "still fail-closed after the guard passes");
});

test("guard: recorded denial replays as a denial; diff attributes policy-fork", async () => {
  const deniedRec = new FlightRecorder({
    mode: "record",
    interceptors: [{ name: "freeze", onRequest: () => ({ deny: "frozen" }) }],
  });
  await assert.rejects(
    () => deniedRec.tool("delete_file", { path: "/tmp/x" }, async () => "gone"),
    InterceptorDeniedError);
  const deniedTrace = deniedRec.trace();

  const replay = new FlightRecorder({ mode: "strict-replay", baseline: deniedTrace });
  await assert.rejects(
    () => replay.tool("delete_file", { path: "/tmp/x" }, async () => "live"),
    (e: unknown) => e instanceof InterceptorDeniedError && e.denial === "recorded" &&
      e.guard === "freeze");
  assert.equal(replay.trace().events[0]!.status, "denied");
  assert.equal(replay.trace().events[0]!.replayed, true);

  const okRec = new FlightRecorder({ mode: "record" });
  await okRec.tool("delete_file", { path: "/tmp/x" }, async () => "gone");
  const diff = diffTraces(okRec.trace(), deniedTrace);
  assert.equal(diff.verdict, "fatal-drift", "denied write vs executed write is fatal");
  const fork = firstDivergence(diff, okRec.trace(), deniedTrace);
  assert.equal(fork!.attribution, "policy-fork");
});

test("guard: streaming wrapFetch deny never reaches the live fetch", async () => {
  let fetches = 0;
  const rec = new FlightRecorder({
    mode: "record",
    interceptors: [{ onRequest: (ctx) => ctx.kind === "llm" ? { deny: "no llm spend" } : undefined }],
  });
  const fetchFn = wrapFetch(rec, async () => {
    fetches++;
    return new Response("data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  });
  await assert.rejects(
    () => fetchFn("https://api.example.com/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "m1", stream: true, messages: [] }),
    }),
    InterceptorDeniedError);
  assert.equal(fetches, 0);
  assert.equal(rec.trace().events[0]!.status, "denied");
});

test("guard: invalid interceptor shape and timeout rejected at construction", () => {
  assert.throws(
    () => new FlightRecorder({ mode: "record", interceptors: [{ onRequest: "yes" }] as never[] }),
    /interceptor/);
  assert.throws(
    () => new FlightRecorder({ mode: "record", interceptorTimeoutMs: 0 }),
    /interceptorTimeoutMs/);
  assert.throws(
    () => new FlightRecorder({ mode: "record", interceptorTimeoutMs: Number.NaN }),
    /interceptorTimeoutMs/);
});
