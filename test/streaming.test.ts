import { test } from "node:test";
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import { FlightRecorder, wrapFetch, diffTraces, aggregateSSE } from "../src/index.js";

const OPENAI_URL = "https://api.openai.com/v1/chat/completions";
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const body = JSON.stringify({ model: "m1", stream: true, messages: [] });

function sseResponse(chunks: string[], status = 200): Response {
  const enc = new TextEncoder();
  return new Response(new ReadableStream({
    start(c) { for (const ch of chunks) c.enqueue(enc.encode(ch)); c.close(); },
  }), { status, headers: { "content-type": "text/event-stream" } });
}

test("streaming TTFT: first chunk reaches caller before stream ends", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const enc = new TextEncoder();
  const fakeFetch = async () => new Response(new ReadableStream({
    async start(c) {
      c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"he"}}]}\n\n'));
      await gate;
      c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"llo"}}]}\n\ndata: [DONE]\n\n'));
      c.close();
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
  const rec = new FlightRecorder({ mode: "record" });
  const res = await wrapFetch(rec, fakeFetch as never)(OPENAI_URL, { method: "POST", body });
  const reader = res.body!.getReader();
  const first = await reader.read(); // must not wait for gate
  assert.match(new TextDecoder().decode(first.value), /he/);
  release();
  let rest = "";
  for (;;) { const { done, value } = await reader.read(); if (done) break; rest += new TextDecoder().decode(value); }
  assert.match(rest, /llo/);
  await rec.flush();
  const ev = rec.trace().events[0]!;
  assert.equal(ev.status, "ok");
  const payload = (ev.response as { payload: { chunks: string[]; sse: { content: string } } }).payload;
  assert.equal(payload.sse.content, "hello");
  assert.ok(payload.chunks.length >= 2);
});

test("streaming replay preserves recorded chunk boundaries, zero live calls", async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
    "data: [DONE]\n\n",
  ];
  let calls = 0;
  const fakeFetch = async () => { calls++; return sseResponse(chunks); };
  const rec = new FlightRecorder({ mode: "record" });
  const live = await wrapFetch(rec, fakeFetch as never)(OPENAI_URL, { method: "POST", body });
  assert.equal(await live.text(), chunks.join(""));
  await rec.flush();
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  const res = await wrapFetch(replay, fakeFetch as never)(OPENAI_URL, { method: "POST", body });
  assert.equal(calls, 1);
  const reader = res.body!.getReader();
  const got: string[] = [];
  for (;;) { const { done, value } = await reader.read(); if (done) break; got.push(new TextDecoder().decode(value)); }
  assert.deepEqual(got, chunks);
});

test("abort mid-stream: recorded aborted with partial chunks, replay errors after partial", async () => {
  const enc = new TextEncoder();
  const ac = new AbortController();
  const fakeFetch = async (_url: string, init?: RequestInit) => new Response(new ReadableStream({
    start(c) {
      c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"par"}}]}\n\n'));
      init?.signal?.addEventListener("abort", () => {
        c.error(new DOMException("The operation was aborted", "AbortError"));
      });
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
  const rec = new FlightRecorder({ mode: "record" });
  const res = await wrapFetch(rec, fakeFetch as never)(OPENAI_URL,
    { method: "POST", body, signal: ac.signal });
  const reader = res.body!.getReader();
  const first = await reader.read();
  assert.match(new TextDecoder().decode(first.value), /par/);
  ac.abort();
  await assert.rejects(reader.read(), (e: Error) => e.name === "AbortError");
  await rec.flush();
  const ev = rec.trace().events[0]!;
  assert.equal(ev.status, "aborted");
  const payload = (ev.response as { payload: { sse: { content: string } } }).payload;
  assert.equal(payload.sse.content, "par");

  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  const r2 = await wrapFetch(replay, fakeFetch as never)(OPENAI_URL, { method: "POST", body });
  const reader2 = r2.body!.getReader();
  const p1 = await reader2.read();
  assert.match(new TextDecoder().decode(p1.value), /par/);
  await assert.rejects(reader2.read(), (e: Error) => e.name === "AbortError");
});

test("abort before headers: status aborted, rethrown", async () => {
  const fakeFetch = async () => { throw new DOMException("The operation was aborted", "AbortError"); };
  const rec = new FlightRecorder({ mode: "record" });
  await assert.rejects(
    wrapFetch(rec, fakeFetch as never)(OPENAI_URL, { method: "POST", body }),
    (e: Error) => e.name === "AbortError");
  assert.equal(rec.trace().events[0]!.status, "aborted");
});

test("streaming HTTP error JSON recorded and replayed as JSON with status", async () => {
  const fakeFetch = async () => new Response(
    JSON.stringify({ error: { message: "rate limited", type: "rate_limit" } }),
    { status: 429, headers: { "content-type": "application/json" } });
  const rec = new FlightRecorder({ mode: "record" });
  const live = await wrapFetch(rec, fakeFetch as never)(OPENAI_URL, { method: "POST", body });
  assert.equal(live.status, 429);
  await live.text();
  await rec.flush();
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  const res = await wrapFetch(replay, fakeFetch as never)(OPENAI_URL, { method: "POST", body });
  assert.equal(res.status, 429);
  assert.match(await res.text(), /rate limited/);
});

test("streaming 5xx HTML replayed raw with content-type", async () => {
  const fakeFetch = async () => new Response("<html>bad gateway</html>",
    { status: 502, headers: { "content-type": "text/html" } });
  const rec = new FlightRecorder({ mode: "record" });
  const live = await wrapFetch(rec, fakeFetch as never)(OPENAI_URL, { method: "POST", body });
  await live.text();
  await rec.flush();
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  const res = await wrapFetch(replay, fakeFetch as never)(OPENAI_URL, { method: "POST", body });
  assert.equal(res.status, 502);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  assert.match(await res.text(), /bad gateway/);
});

test("legacy cassette without chunks: Anthropic-shaped synthesis", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.llm({ url: ANTHROPIC_URL, method: "POST", headers: { "anthropic-version": "2023-06-01" }, body: { model: "claude-x", stream: true } },
    async () => ({ status: 200, payload: { sse: { content: "hi there", chunks: 3 }, raw: undefined } }));
  // simulate legacy: strip raw/chunks
  const trace = rec.trace();
  const payload = (trace.events[0]!.response as { payload: Record<string, unknown> }).payload;
  delete payload["raw"];
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: trace });
  const abody = JSON.stringify({ model: "claude-x", stream: true });
  const res = await wrapFetch(replay, (async () => { throw new Error("live!"); }) as never)(
    ANTHROPIC_URL, { method: "POST", body: abody, headers: { "anthropic-version": "2023-06-01" } });
  const text = await res.text();
  for (const t of ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]) {
    assert.match(text, new RegExp(`event: ${t}`));
  }
  assert.match(text, /hi there/);
});

test("aggregateSSE: tool partial_json kept out of content, usage captured", () => {
  const sse = [
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":"}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\\"北京\\"}"}}',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":18}}',
    "",
  ].join("\n\n");
  const agg = aggregateSSE(sse);
  assert.equal(agg.content, "");
  assert.equal(agg.toolInputJson, '{"city":"北京"}');
  assert.equal(agg.finishReason, "tool_use");
  assert.equal(agg.usage?.["output_tokens"], 18);
});

test("diff: chunk-boundary differences are not drift; ok vs aborted is", async () => {
  const mk = async (chunks: string[]) => {
    const rec = new FlightRecorder({ mode: "record" });
    const res = await wrapFetch(rec, (async () => sseResponse(chunks)) as never)(
      OPENAI_URL, { method: "POST", body });
    await res.text();
    await rec.flush();
    return rec.trace();
  };
  const a = await mk(['data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n']);
  const b = await mk([
    'data: {"choices":[{"delta":{"content":"he"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"llo"}}]}\n\ndata: [DONE]\n\n',
  ]);
  assert.equal(diffTraces(a, b).verdict, "identical");
  const c = structuredClone(a);
  c.events[0]!.status = "aborted";
  const d = diffTraces(a, c);
  assert.equal(d.verdict, "drift");
  assert.deepEqual(d.entries[0]!.differingPaths, ["status"]);
});

test("streamTiming opt-in records chunk delays; default absent", async () => {
  const fakeFetch = async () => sseResponse(['data: {"choices":[{"delta":{"content":"x"}}]}\n\ndata: [DONE]\n\n']);
  const rec = new FlightRecorder({ mode: "record", streamTiming: true });
  const res = await wrapFetch(rec, fakeFetch as never)(OPENAI_URL, { method: "POST", body });
  await res.text();
  await rec.flush();
  const payload = (rec.trace().events[0]!.response as { payload: { chunkDelaysMs?: number[] } }).payload;
  assert.ok(Array.isArray(payload.chunkDelaysMs));

  const rec2 = new FlightRecorder({ mode: "record" });
  const res2 = await wrapFetch(rec2, fakeFetch as never)(OPENAI_URL, { method: "POST", body });
  await res2.text();
  await rec2.flush();
  const p2 = (rec2.trace().events[0]!.response as { payload: { chunkDelaysMs?: number[] } }).payload;
  assert.equal(p2.chunkDelaysMs, undefined);
});

test("Anthropic SDK streaming record -> replay, parser accepts replay", async () => {
  const sse = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-x","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":10,"output_tokens":1}}}',
    'event: ping\ndata: {"type":"ping"}',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"，世界"}}',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}',
    'event: message_stop\ndata: {"type":"message_stop"}',
    "",
  ].join("\n\n");
  let calls = 0;
  const fakeFetch = async () => {
    calls++;
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const rec = new FlightRecorder({ mode: "record" });
  const client = new Anthropic({
    apiKey: "sk-ant-test", baseURL: "https://api.anthropic.com",
    fetch: wrapFetch(rec, fakeFetch as never) as never,
  });
  const stream = client.messages.stream({
    model: "claude-x", max_tokens: 100,
    messages: [{ role: "user", content: "hi" }],
  });
  const final = await stream.finalMessage();
  assert.equal((final.content[0] as { text: string }).text, "你好，世界");
  await rec.flush();
  assert.ok(!JSON.stringify(rec.trace()).includes("sk-ant-test"));

  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  const client2 = new Anthropic({
    apiKey: "sk-ant-test", baseURL: "https://api.anthropic.com",
    fetch: wrapFetch(replay, fakeFetch as never) as never,
  });
  const final2 = await client2.messages.stream({
    model: "claude-x", max_tokens: 100,
    messages: [{ role: "user", content: "hi" }],
  }).finalMessage();
  assert.equal(calls, 1);
  assert.equal((final2.content[0] as { text: string }).text, "你好，世界");
  assert.equal(final2.stop_reason, "end_turn");
});

test("caller cancel stops upstream and records aborted partial", async () => {
  const enc = new TextEncoder();
  let upstreamCancelled = false;
  const fakeFetch = async () => new Response(new ReadableStream({
    start(c) { c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n')); },
    cancel() { upstreamCancelled = true; },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
  const rec = new FlightRecorder({ mode: "record" });
  const res = await wrapFetch(rec, fakeFetch as never)(OPENAI_URL, { method: "POST", body });
  assert.equal(rec.pendingCount, 1);
  const reader = res.body!.getReader();
  await reader.read();
  await reader.cancel();
  await rec.flush();
  assert.equal(upstreamCancelled, true);
  assert.equal(rec.pendingCount, 0);
  assert.equal(rec.trace().events[0]!.status, "aborted");
});

test("secret split across chunk boundaries never lands in cassette", async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"content":"key is sk-12345678"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"90abcdef done"}}]}\n\ndata: [DONE]\n\n',
  ];
  const rec = new FlightRecorder({ mode: "record" });
  const res = await wrapFetch(rec, (async () => sseResponse(chunks)) as never)(
    OPENAI_URL, { method: "POST", body });
  await res.text();
  await rec.flush();
  const serialized = JSON.stringify(rec.trace());
  assert.ok(!serialized.includes("sk-1234567890abcdef"));
  assert.ok(!serialized.includes("12345678"));
  assert.match(serialized, /REDACTED/);
});

test("inline SSE error event records status error with http 200", async () => {
  const chunks = [
    'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
  ];
  const rec = new FlightRecorder({ mode: "record" });
  const res = await wrapFetch(rec, (async () => sseResponse(chunks)) as never)(
    ANTHROPIC_URL, { method: "POST", body: JSON.stringify({ model: "claude-x", stream: true }) });
  await res.text();
  await rec.flush();
  const ev = rec.trace().events[0]!;
  assert.equal(ev.status, "error");
  assert.match(JSON.stringify(ev.response), /Overloaded/);
});

test("flush(timeout) cancels a discarded stream instead of hanging", async () => {
  const enc = new TextEncoder();
  const fakeFetch = async () => new Response(new ReadableStream({
    start(c) { c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n')); },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
  const rec = new FlightRecorder({ mode: "record" });
  await wrapFetch(rec, fakeFetch as never)(OPENAI_URL, { method: "POST", body });
  // caller discards body: never reads, never cancels
  await rec.flush(50);
  assert.equal(rec.pendingCount, 0);
  assert.equal(rec.trace().events[0]!.status, "aborted");
});
