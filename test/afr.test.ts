import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FlightRecorder, ReplayMissError, aggregateSSE, canonical, diffHtml, diffMarkdown,
  diffTraces, parseTrace, redactValue, scanSecrets, serializeTrace, wrapFetch, wrapMcpClient,
} from "../src/index.js";

async function recordBaseline() {
  const rec = new FlightRecorder({ mode: "record", traceId: "base" });
  await rec.llm({ model: "m1", messages: [{ role: "user", content: "hi" }] },
    async () => ({ text: "hello", usage: { prompt_tokens: 3, completion_tokens: 2 } }));
  await rec.tool("search", { q: "tokyo" }, async () => ({ hits: [1] }));
  await rec.tool("write_file", { path: "a.txt", content: "x" }, async () => ({ ok: true }));
  return rec.trace();
}

test("canonical is key-order independent", () => {
  assert.equal(canonical({ b: 1, a: [2, { d: 4, c: 3 }] }), canonical({ a: [2, { c: 3, d: 4 }], b: 1 }));
});

test("redaction is stable and distinguishing (no collision)", () => {
  const a = redactValue({ token: "sk-aaaaaaaaaaaa", to: "userA" }) as Record<string, string>;
  const b = redactValue({ token: "sk-bbbbbbbbbbbb", to: "userA" }) as Record<string, string>;
  assert.notEqual(a["token"], b["token"]);
  assert.match(a["token"]!, /^\[REDACTED:[0-9a-f]{8}\]$/);
  assert.match(redactValue("Bearer abcdefghijklmnop") as string, /^Bearer \[REDACTED:[0-9a-f]{8}\]$/);
});

test("record then strict-replay reproduces identical trajectory, zero live calls", async () => {
  const baseline = await recordBaseline();
  let live = 0;
  const replay = new FlightRecorder({ mode: "strict-replay", baseline });
  const out = await replay.llm({ model: "m1", messages: [{ role: "user", content: "hi" }] },
    async () => { live++; return { text: "live" }; });
  assert.equal((out as { text: string }).text, "hello");
  await replay.tool("search", { q: "tokyo" }, async () => { live++; return {}; });
  await replay.tool("write_file", { path: "a.txt", content: "x" }, async () => { live++; return {}; });
  assert.equal(live, 0);
  assert.equal(diffTraces(baseline, replay.trace()).verdict, "identical");
});

test("frozen-tools: LLM live, MCP frozen; drifted tool args fail closed", async () => {
  const baseline = await recordBaseline();
  const rec = new FlightRecorder({ mode: "frozen-tools", baseline });
  let llmLive = false;
  await rec.llm({ model: "m2", messages: [{ role: "user", content: "new prompt" }] },
    async () => { llmLive = true; return { text: "new" }; });
  assert.equal(llmLive, true);
  await assert.rejects(
    rec.tool("write_file", { path: "b.txt", content: "x" }, async () => ({ ok: true })),
    (err: unknown) => err instanceof ReplayMissError && /Fail-closed/.test(err.message),
  );
});

test("replay miss reports closest candidate differing paths", async () => {
  const baseline = await recordBaseline();
  const rec = new FlightRecorder({ mode: "strict-replay", baseline });
  await assert.rejects(
    rec.tool("search", { q: "osaka" }, async () => ({})),
    (err: unknown) => err instanceof ReplayMissError &&
      err.candidates[0]?.differingPaths.includes("q") === true,
  );
});

test("polling: same args, pending -> done consumed in occurrence order", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  let n = 0;
  const poll = () => rec.tool("job_status", { id: 1 }, async () => ({ state: ++n === 1 ? "pending" : "done" }));
  assert.deepEqual(await poll(), { state: "pending" });
  assert.deepEqual(await poll(), { state: "done" });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  assert.deepEqual(await replay.tool("job_status", { id: 1 }, async () => ({})), { state: "pending" });
  assert.deepEqual(await replay.tool("job_status", { id: 1 }, async () => ({})), { state: "done" });
});

test("noise + ignorePaths: request_id and date do not break matching", async () => {
  const rec = new FlightRecorder({ mode: "record", ignorePaths: ["date"] });
  await rec.llm({ model: "m", request_id: "r1", date: "2026-12-31", messages: [] }, async () => ({ text: "x" }));
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace(), ignorePaths: ["date"] });
  const out = await replay.llm({ model: "m", request_id: "r2", date: "2027-01-01", messages: [] },
    async () => ({ text: "live" }));
  assert.equal((out as { text: string }).text, "x");
});

test("secrets never land in the serialized trace; verify scans clean", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.llm({ model: "m", apiKey: "sk-supersecretvalue123", messages: [] }, async () => ({ text: "ok" }));
  const text = serializeTrace(rec.trace());
  assert.ok(!text.includes("supersecretvalue"));
  assert.deepEqual(scanSecrets(text), []);
  assert.equal(scanSecrets("key sk-abcdefghijklmnop1234").length, 1);
});

test("JSONL round-trip", async () => {
  const baseline = await recordBaseline();
  assert.deepEqual(parseTrace(serializeTrace(baseline)).events.length, 3);
});

test("diff: first fork, downstream marking, write drift is fatal", async () => {
  const baseline = await recordBaseline();
  const cand = structuredClone(baseline);
  cand.events[1]!.request = { q: "osaka" };
  cand.events[2]!.request = { path: "b.txt", content: "x" };
  const diff = diffTraces(baseline, cand);
  assert.equal(diff.firstFork, 1);
  assert.equal(diff.entries[1]!.status, "arg-drift");
  assert.equal(diff.entries[2]!.downstream, true);
  assert.equal(diff.verdict, "fatal-drift"); // write_file drift
  assert.match(diffMarkdown(diff), /ROOT FORK/);
  assert.match(diffHtml(diff, baseline, cand), /FIRST FORK/);
});

test("diff: added/removed steps via LCS alignment", async () => {
  const baseline = await recordBaseline();
  const cand = structuredClone(baseline);
  cand.events.splice(1, 0, { ...cand.events[1]!, seq: 99, tool: "extra_tool" });
  const diff = diffTraces(baseline, cand);
  assert.equal(diff.summary.added, 1);
  assert.equal(diff.entries[diff.firstFork!]!.status, "added");
});

test("wrapFetch records and replays an LLM endpoint; non-LLM passes through", async () => {
  let calls = 0;
  const fakeFetch = async (url: string) => {
    calls++;
    if (url.includes("example.com")) return new Response("plain", { status: 200 });
    return new Response(JSON.stringify({ choices: [{ message: { content: "yo" } }] }),
      { status: 200, headers: { "content-type": "application/json" } });
  };
  const rec = new FlightRecorder({ mode: "record" });
  const f1 = wrapFetch(rec, fakeFetch as never);
  const body = JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }] });
  const r1 = await f1("https://api.openai.com/v1/chat/completions", { method: "POST", body });
  assert.equal(((await r1.json()) as { choices: unknown[] }).choices.length, 1);
  await f1("https://example.com/health");
  assert.equal(calls, 2);
  assert.equal(rec.trace().events.length, 1); // health check not recorded

  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  const f2 = wrapFetch(replay, fakeFetch as never);
  const r2 = await f2("https://api.openai.com/v1/chat/completions", { method: "POST", body });
  assert.equal(calls, 2); // no new live call
  assert.match(await r2.text(), /yo/);
});

test("wrapFetch streaming: SSE aggregated on record, synthesized on replay", async () => {
  const sse = 'data: {"choices":[{"delta":{"content":"he"}}]}\n\ndata: {"choices":[{"delta":{"content":"llo"}}]}\n\ndata: [DONE]\n\n';
  assert.deepEqual(aggregateSSE(sse), { content: "hello", chunks: 2 });
  const fakeFetch = async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  const rec = new FlightRecorder({ mode: "record" });
  const body = JSON.stringify({ model: "m1", stream: true, messages: [] });
  const live = await wrapFetch(rec, fakeFetch as never)("https://api.openai.com/v1/chat/completions", { method: "POST", body });
  assert.match(await live.text(), /"he"/);
  await rec.flush();
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  const res = await wrapFetch(replay, fakeFetch as never)(
    "https://api.openai.com/v1/chat/completions", { method: "POST", body });
  assert.match(await res.text(), /"llo"/);
});

test("wrapMcpClient: callTool shapes + listTools schema hash", async () => {
  const client = {
    async listTools() { return { tools: [{ name: "search", inputSchema: { type: "object" } }] }; },
    async callTool(req: { name: string; arguments: unknown }) { return { echo: req }; },
  };
  const rec = new FlightRecorder({ mode: "record" });
  const wrapped = wrapMcpClient(rec, client);
  await wrapped.listTools();
  await wrapped.callTool({ name: "search", arguments: { q: "x" } });
  assert.ok(rec.trace().header.toolSchemasHash);
  const replay = new FlightRecorder({ mode: "frozen-tools", baseline: rec.trace() });
  const frozen = wrapMcpClient(replay, client);
  assert.deepEqual(await frozen.callTool({ name: "search", arguments: { q: "x" } }),
    { echo: { name: "search", arguments: { q: "x" } } });
});

test("wrapMcpClient preserves prototype methods of class-instance clients", async () => {
  class FakeClient {
    async callTool(req: { name: string; arguments: unknown }) { return { echo: req }; }
    async listTools() { return { tools: [] }; }
    async ping() { return "pong"; }
  }
  const rec = new FlightRecorder({ mode: "record" });
  const wrapped = wrapMcpClient(rec, new FakeClient() as never) as FakeClient;
  assert.equal(await wrapped.ping(), "pong");
  assert.deepEqual(await wrapped.callTool({ name: "search", arguments: {} }),
    { echo: { name: "search", arguments: {} } });
});

test("recorded errors replay as errors", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await assert.rejects(rec.tool("flaky", {}, async () => { throw new Error("boom"); }), /boom/);
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  await assert.rejects(replay.tool("flaky", {}, async () => ({ ok: true })), /boom/);
});
