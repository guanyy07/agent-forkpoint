import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FlightRecorder, aggregateSSE, diffTraces, matrixHtml, matrixReport,
  parseTrace, redactValue, scanSecrets, serializeTrace, verifyTraceText,
  wrapFetch, wrapMcpClient,
} from "../src/index.js";
import type { Trace, TraceEvent } from "../src/index.js";

function ev(partial: Partial<TraceEvent> = {}): TraceEvent {
  return {
    type: "event", seq: 0, kind: "llm", model: "m1", matchKey: "k0",
    occurrence: 0, request: {}, response: {}, status: "ok", durationMs: 1,
    ...partial,
  };
}
function trace(events: TraceEvent[], header: Partial<Trace["header"]> = {}): Trace {
  return {
    header: { type: "header", schemaVersion: 2, traceId: "t", createdAt: "2026-12-31", ...header },
    events,
  };
}
const sse = (objs: unknown[]) =>
  objs.map((o) => `data: ${JSON.stringify(o)}\n\n`).join("") + "data: [DONE]\n\n";

// --- aggregateSSE: streamed tool calls are semantics, not noise ---

test("aggregateSSE: OpenAI tool_calls fragments grouped by index, interleaved", () => {
  const agg = aggregateSSE(sse([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_a", function: { name: "search", arguments: "{\"q\":" } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 1, id: "call_b", function: { name: "read_file", arguments: "{\"path\":" } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "\"tokyo\"}" } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: "\"a.txt\"}" } }] }, finish_reason: "tool_calls" }] },
  ]));
  assert.deepEqual(agg.toolCalls, [
    { name: "search", arguments: "{\"q\":\"tokyo\"}" },
    { name: "read_file", arguments: "{\"path\":\"a.txt\"}" },
  ]);
  assert.equal(agg.finishReason, "tool_calls");
  assert.ok(!JSON.stringify(agg).includes("call_a"), "random provider ids are dropped");
});

test("aggregateSSE: name arriving after arguments, empty arguments, legacy function_call", () => {
  const late = aggregateSSE(sse([
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "{}" } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "ping" } }] } }] },
  ]));
  assert.deepEqual(late.toolCalls, [{ name: "ping", arguments: "{}" }]);
  const legacy = aggregateSSE(sse([
    { choices: [{ delta: { function_call: { name: "search", arguments: "{\"q\":1}" } } }] },
  ]));
  assert.deepEqual(legacy.toolCalls, [{ name: "search", arguments: "{\"q\":1}" }]);
});

test("aggregateSSE: Anthropic tool_use blocks keyed by content-block index", () => {
  const agg = aggregateSSE(sse([
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "checking" } },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "search" } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"q\":" } },
    { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_2", name: "delete_file" } },
    { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"path\":\"x\"}" } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "\"osaka\"}" } },
    { type: "message_delta", delta: { stop_reason: "tool_use" } },
  ]));
  assert.equal(agg.content, "checking");
  assert.deepEqual(agg.toolCalls, [
    { name: "search", arguments: "{\"q\":\"osaka\"}" },
    { name: "delete_file", arguments: "{\"path\":\"x\"}" },
  ]);
  assert.equal(agg.finishReason, "tool_use");
});

// --- aggregateSSE: Gemini + OpenAI Responses shapes must not aggregate
// to empty (diff would compare two empty aggregates and call a changed
// text / write_file path "identical") ---

const geminiChunk = (parts: unknown[], extra: Record<string, unknown> = {}) => ({
  candidates: [{ content: { role: "model", parts }, index: 0, ...extra }],
});

test("aggregateSSE: Gemini text, functionCall parts, finishReason, usageMetadata", () => {
  const agg = aggregateSSE(sse([
    geminiChunk([{ text: "thinking out loud", thought: true }, { text: "hel" }]),
    { ...geminiChunk([{ text: "lo" }]),
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 } },
    { ...geminiChunk([
        { functionCall: { name: "write_file", args: { path: "a.txt", content: "x" } } },
        { functionCall: { name: "read_file", args: { path: "b.txt" } } },
      ], { finishReason: "STOP" }),
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 9, totalTokenCount: 19 } },
  ]));
  assert.equal(agg.content, "hello", "thought parts are reasoning, not content");
  assert.deepEqual(agg.toolCalls, [
    { name: "write_file", arguments: "{\"path\":\"a.txt\",\"content\":\"x\"}" },
    { name: "read_file", arguments: "{\"path\":\"b.txt\"}" },
  ]);
  assert.equal(agg.finishReason, "STOP");
  assert.deepEqual(agg.usage, { input_tokens: 10, output_tokens: 9 },
    "usageMetadata maps to the keys token accounting reads");
});

test("aggregateSSE: Gemini blocked prompt is an error, not an empty answer", () => {
  const agg = aggregateSSE(sse([
    { promptFeedback: { blockReason: "SAFETY" } },
  ]));
  assert.equal(agg.content, "");
  assert.equal(agg.error, "prompt blocked: SAFETY");
});

test("aggregateSSE: OpenAI Responses text/refusal deltas, function_call items, terminal usage", () => {
  const agg = aggregateSSE(sse([
    { type: "response.created", response: { id: "resp_1", status: "in_progress", usage: null } },
    { type: "response.reasoning_summary_text.delta", delta: "secret reasoning" },
    { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, delta: "hel" },
    { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, delta: "lo" },
    { type: "response.output_item.added", output_index: 1,
      item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "write_file", arguments: "" } },
    { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 1, delta: "{\"path\":" },
    { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 1, delta: "\"a.txt\"}" },
    { type: "response.output_item.done", output_index: 1,
      item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "write_file", arguments: "{\"path\":\"a.txt\"}" } },
    { type: "response.completed",
      response: { id: "resp_1", status: "completed", usage: { input_tokens: 10, output_tokens: 7 } } },
  ]));
  assert.equal(agg.content, "hello", "reasoning summary is not content");
  assert.deepEqual(agg.toolCalls, [{ name: "write_file", arguments: "{\"path\":\"a.txt\"}" }],
    "output_item.done must not double the streamed arguments");
  assert.equal(agg.finishReason, "completed");
  assert.deepEqual(agg.usage, { input_tokens: 10, output_tokens: 7 });
  assert.ok(!JSON.stringify(agg).includes("call_1"), "provider ids are dropped");

  const refusal = aggregateSSE(sse([
    { type: "response.refusal.delta", output_index: 0, delta: "I can't help with that." },
    { type: "response.completed", response: { status: "completed" } },
  ]));
  assert.equal(refusal.content, "I can't help with that.", "a refusal replacing an answer is drift");

  const custom = aggregateSSE(sse([
    { type: "response.output_item.added", output_index: 0,
      item: { type: "custom_tool_call", id: "ctc_1", call_id: "call_2", name: "apply_patch", input: "" } },
    { type: "response.custom_tool_call_input.delta", item_id: "ctc_1", output_index: 0, delta: "*** Begin Patch" },
    { type: "response.incomplete",
      response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } },
  ]));
  assert.deepEqual(custom.toolCalls, [{ name: "apply_patch", arguments: "*** Begin Patch" }]);
  assert.equal(custom.finishReason, "max_output_tokens");

  const failed = aggregateSSE(sse([
    { type: "response.failed",
      response: { status: "failed", error: { code: "server_error", message: "boom" } } },
  ]));
  assert.equal(failed.error, "boom");
  assert.equal(failed.finishReason, "failed");

  const errEvent = aggregateSSE(sse([
    { type: "error", code: "rate_limit", message: "slow down", param: null },
  ]));
  assert.equal(errEvent.error, "slow down");
});

test("aggregateSSE: Chat Completions refusal delta is content", () => {
  const agg = aggregateSSE(sse([
    { choices: [{ delta: { refusal: "I can't" }, finish_reason: null }] },
    { choices: [{ delta: { refusal: " help." }, finish_reason: "stop" }] },
  ]));
  assert.equal(agg.content, "I can't help.");
});

test("diff: Gemini stream text/tool-call drift is output-drift, not identical", async () => {
  const record = async (text: string, path: string) => {
    const rec = new FlightRecorder({ mode: "record" });
    const payload = sse([
      geminiChunk([{ text }]),
      { ...geminiChunk([{ functionCall: { name: "write_file", args: { path } } }],
          { finishReason: "STOP" }),
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 9 } },
    ]);
    const res = await wrapFetch(rec, (async () => new Response(payload, {
      status: 200, headers: { "content-type": "text/event-stream" },
    })) as never)(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-x:streamGenerateContent?alt=sse",
      { method: "POST", body: JSON.stringify({ contents: [{ parts: [{ text: "go" }] }] }) });
    await res.text();
    await rec.flush();
    return rec.trace();
  };
  const a = await record("hello", "a.txt");
  const b = await record("goodbye", "b.txt");
  assert.deepEqual(a.events[0]!.usage, { inputTokens: 10, outputTokens: 9 },
    "recorded event carries Gemini token usage");
  const d = diffTraces(a, b);
  assert.equal(d.verdict, "drift");
  assert.equal(d.entries[0]!.status, "output-drift");
  assert.equal(diffTraces(a, await record("hello", "a.txt")).verdict, "identical",
    "same Gemini stream stays identical (no false drift)");
});

test("non-streaming Gemini: usageMetadata recorded; usage-only change is not output-drift", async () => {
  const record = async (text: string, promptTokens: number, candTokens: number) => {
    const rec = new FlightRecorder({ mode: "record" });
    const res = await wrapFetch(rec, (async () => new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text }], role: "model" }, finishReason: "STOP" }],
      usageMetadata: {
        promptTokenCount: promptTokens, candidatesTokenCount: candTokens,
        totalTokenCount: promptTokens + candTokens,
      },
    }), { status: 200, headers: { "content-type": "application/json" } })) as never)(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-x:generateContent",
      { method: "POST", body: JSON.stringify({ contents: [{ parts: [{ text: "hi" }] }] }) });
    await res.text();
    return rec.trace();
  };
  const a = await record("hello", 10, 3);
  assert.deepEqual(a.events[0]!.usage, { inputTokens: 10, outputTokens: 3 },
    "generateContent token cost must not silently vanish");
  const usageOnly = diffTraces(a, await record("hello", 10, 99));
  assert.equal(usageOnly.verdict, "identical",
    "pure token-count change is cost drift, not trajectory drift (as for usage)");
  assert.ok(usageOnly.tokenDeltaPct !== null && usageOnly.tokenDeltaPct > 0,
    "token delta is reported from the recorded usage");
  assert.equal(diffTraces(a, await record("goodbye", 10, 3)).entries[0]!.status, "output-drift",
    "real content change still drifts");
});

test("diff: non-streaming provider envelope/call ids are noise, not output-drift", async () => {
  // Streaming aggregation already drops random provider ids; the
  // non-streaming path kept them, so two live recordings of the exact
  // same answer (frozen-tools candidate vs baseline) always forked at
  // the first LLM step on chatcmpl-/call_ ids and `created`.
  const record = async (suffix: string, path: string) => {
    const rec = new FlightRecorder({ mode: "record" });
    const res = await wrapFetch(rec, (async () => new Response(JSON.stringify({
      id: `chatcmpl-${suffix}`, object: "chat.completion", created: suffix === "a" ? 1000 : 2000,
      model: "m1", system_fingerprint: `fp_${suffix}`,
      choices: [{ index: 0, finish_reason: "tool_calls", message: {
        role: "assistant", content: null,
        tool_calls: [{ id: `call_${suffix}`, type: "function",
          function: { name: "read_file", arguments: JSON.stringify({ path }) } }],
      } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }), { status: 200, headers: { "content-type": "application/json" } })) as never)(
      "https://api.openai.com/v1/chat/completions",
      { method: "POST", body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "go" }] }) });
    await res.text();
    return rec.trace();
  };
  const a = await record("a", "a.txt");
  assert.equal(diffTraces(a, await record("b", "a.txt")).verdict, "identical",
    "only envelope/call ids and created differ — same trajectory");
  assert.equal(diffTraces(a, await record("b", "b.txt")).entries[0]!.status, "output-drift",
    "a changed tool argument still drifts (ids stripped, semantics kept)");

  // Same for the other provider envelopes: Anthropic tool_use id,
  // Gemini responseId/functionCall id, Responses output id/call_id.
  const shapes: Array<(suffix: string) => unknown> = [
    (s) => ({ status: 200, payload: { id: `msg_${s}`, type: "message", role: "assistant", model: "m1",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: `toolu_${s}`, name: "read_file", input: { path: "a.txt" } }] } }),
    (s) => ({ status: 200, payload: { responseId: `resp-${s}`, createTime: `2027-01-0${s === "a" ? 1 : 2}`,
      candidates: [{ finishReason: "STOP", content: { role: "model", parts: [
        { functionCall: { id: `fc-${s}`, name: "read_file", args: { path: "a.txt" } },
          thoughtSignature: `sig-${s}` }] } }] } }),
    (s) => ({ status: 200, payload: { id: `resp_${s}`, object: "response", created_at: s === "a" ? 1 : 2,
      status: "completed",
      output: [{ type: "function_call", id: `fc_${s}`, call_id: `call_${s}`,
        name: "read_file", arguments: "{\"path\":\"a.txt\"}" }] } }),
  ];
  for (const shape of shapes) {
    const d = diffTraces(
      trace([ev({ response: shape("a") })]),
      trace([ev({ response: shape("b") })]));
    assert.equal(d.verdict, "identical",
      `provider ids only: ${JSON.stringify(shape("a")).slice(0, 60)}…`);
  }
});

test("diff: follow-up request echoing provider call ids is not arg-drift; MCP ids stay semantic", () => {
  // The next LLM request echoes the previous response's random call
  // id (assistant tool_calls[].id + tool tool_call_id, Anthropic
  // tool_result.tool_use_id, Responses previous_response_id). With
  // ids compared raw, every multi-turn tool trajectory forked on
  // linkage ids even when tool, arguments and result were identical.
  const request = (s: string) => ({
    url: "https://api.openai.com/v1/chat/completions", method: "POST", headers: {},
    body: { model: "m1", previous_response_id: `resp_${s}`, messages: [
      { role: "assistant", content: null, tool_calls: [{ id: `call_${s}`, type: "function",
        function: { name: "read_file", arguments: "{\"path\":\"a.txt\"}" } }] },
      { role: "tool", tool_call_id: `call_${s}`, content: "file body" },
      { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${s}`, content: "ok" }] },
    ] },
  });
  const response = { status: 200, payload: { choices: [
    { message: { role: "assistant", content: "done" }, finish_reason: "stop" }] } };
  assert.equal(
    diffTraces(trace([ev({ request: request("a"), response })]),
               trace([ev({ request: request("b"), response })])).verdict,
    "identical", "only linkage ids differ");
  const changed = request("b");
  (changed.body.messages[1] as { content: string }).content = "different body";
  assert.equal(
    diffTraces(trace([ev({ request: request("a"), response })]),
               trace([ev({ request: changed, response })])).entries[0]!.status,
    "arg-drift", "a changed tool result still drifts");

  // MCP is the opposite: a tool result's top-level id is data, and a
  // changed id must stay drift (get_user({id}) semantics).
  const mcp = (id: number) => ev({ kind: "mcp", tool: "get_user",
    request: { id }, response: { id, name: "ada" } });
  assert.equal(diffTraces(trace([mcp(1)]), trace([mcp(2)])).verdict, "drift",
    "MCP ids are semantics, never stripped");
});

test("direct llm() Gemini-shaped response: usageMetadata mapped, malformed counts dropped", async () => {
  const record = async (usageMetadata: unknown) => {
    const rec = new FlightRecorder({ mode: "record" });
    await rec.llm({ model: "gemini-x", contents: [] }, async () => ({
      candidates: [{ content: { parts: [{ text: "hello" }] }, finishReason: "STOP" }],
      usageMetadata,
    }));
    return rec.trace();
  };
  const a = await record({ promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 });
  assert.deepEqual(a.events[0]!.usage, { inputTokens: 10, outputTokens: 3 });
  assert.equal(
    diffTraces(a, await record({ promptTokenCount: 10, candidatesTokenCount: 99 })).verdict,
    "identical", "usageMetadata-only change is not output-drift");
  // Malformed provider counts must not land in the cassette, where
  // parseTrace would reject the whole file on read-back.
  const bad = await record({ promptTokenCount: "10", candidatesTokenCount: 2.5 });
  assert.equal(bad.events[0]!.usage, undefined);
  assert.doesNotThrow(() => parseTrace(serializeTrace(bad)));
});

test("Gemini usageMetadata: thoughts count as output, toolUsePrompt as input, cached not double-counted", async () => {
  // Google defines totalTokenCount = prompt + candidates +
  // toolUsePrompt + thoughts; candidatesTokenCount excludes thinking
  // tokens, so mapping output=candidates alone silently dropped the
  // (often dominant) thinking cost from inspect/matrix/tokenDeltaPct.
  // cachedContentTokenCount is a subset of promptTokenCount.
  const meta = {
    promptTokenCount: 10, cachedContentTokenCount: 4,
    candidatesTokenCount: 3, thoughtsTokenCount: 40,
    toolUsePromptTokenCount: 5, totalTokenCount: 58,
  };
  const agg = aggregateSSE(sse([
    { ...geminiChunk([{ text: "hi" }], { finishReason: "STOP" }), usageMetadata: meta },
  ]));
  assert.deepEqual(agg.usage, { input_tokens: 15, output_tokens: 43 },
    "streaming aggregate: input=prompt+toolUsePrompt, output=candidates+thoughts");

  // A later chunk omitting a cumulative field must not reset it.
  const partial = aggregateSSE(sse([
    { ...geminiChunk([{ text: "h" }]), usageMetadata: meta },
    { ...geminiChunk([{ text: "i" }], { finishReason: "STOP" }),
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 6 } },
  ]));
  assert.deepEqual(partial.usage, { input_tokens: 15, output_tokens: 46 });

  // Malformed components drop out instead of poisoning the sum.
  const malformed = aggregateSSE(sse([
    { ...geminiChunk([{ text: "hi" }]),
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, thoughtsTokenCount: -40 } },
  ]));
  assert.deepEqual(malformed.usage, { input_tokens: 10, output_tokens: 3 });

  const record = async (usageMetadata: unknown) => {
    const rec = new FlightRecorder({ mode: "record" });
    await rec.llm({ model: "gemini-x", contents: [] }, async () => ({
      candidates: [{ content: { parts: [{ text: "hello" }] }, finishReason: "STOP" }],
      usageMetadata,
    }));
    return rec.trace();
  };
  const a = await record(meta);
  assert.deepEqual(a.events[0]!.usage, { inputTokens: 15, outputTokens: 43 },
    "non-streaming event usage uses the same mapping");
  const thoughtsOnly = diffTraces(a, await record({ ...meta, thoughtsTokenCount: 400 }));
  assert.equal(thoughtsOnly.verdict, "identical",
    "thinking-token change is cost drift, not trajectory drift");
  assert.ok(thoughtsOnly.tokenDeltaPct !== null && thoughtsOnly.tokenDeltaPct > 0,
    "token delta sees the thoughts change");
});

test("Anthropic usage: cache creation/read are disjoint input addends", async () => {
  const record = async (usage: unknown) => {
    const rec = new FlightRecorder({ mode: "record" });
    await rec.llm({ model: "claude-x", messages: [] }, async () => ({
      content: [{ type: "text", text: "hello" }], usage,
    }));
    return rec.trace();
  };
  const a = await record({
    input_tokens: 10, cache_creation_input_tokens: 100,
    cache_read_input_tokens: 1000, output_tokens: 3,
  });
  assert.deepEqual(a.events[0]!.usage, { inputTokens: 1110, outputTokens: 3 },
    "input_tokens alone is only the uncached part");
  const cacheOnly = diffTraces(a, await record({
    input_tokens: 10, cache_creation_input_tokens: 0,
    cache_read_input_tokens: 2000, output_tokens: 3,
  }));
  assert.equal(cacheOnly.verdict, "identical",
    "cache-hit change is cost drift, not trajectory drift");
  assert.ok(cacheOnly.tokenDeltaPct !== null && cacheOnly.tokenDeltaPct > 0);
  const bad = await record({
    input_tokens: 10, cache_creation_input_tokens: -5,
    cache_read_input_tokens: "lots", output_tokens: 3,
  });
  assert.deepEqual(bad.events[0]!.usage, { inputTokens: 10, outputTokens: 3 },
    "malformed cache components drop out instead of poisoning the sum");
});

function streamedTrace(toolCalls: unknown, extra: Record<string, unknown> = {}): Trace {
  return trace([ev({
    response: {
      status: 200,
      payload: { sse: { content: "hi", chunks: 3, finishReason: "tool_calls", toolCalls, ...extra }, chunks: ["x"] },
    },
  })]);
}

test("diff: streamed tool-call name/argument drift is output-drift, id/key-order is not", () => {
  const base = streamedTrace([{ name: "search", arguments: "{\"q\":\"tokyo\",\"n\":1}" }]);
  const argDrift = streamedTrace([{ name: "search", arguments: "{\"q\":\"osaka\",\"n\":1}" }]);
  const nameDrift = streamedTrace([{ name: "delete_file", arguments: "{\"q\":\"tokyo\",\"n\":1}" }]);
  const reorderedKeys = streamedTrace([{ name: "search", arguments: "{\"n\":1.0,\"q\":\"tokyo\"}" }]);
  assert.equal(diffTraces(base, argDrift).entries[0]!.status, "output-drift");
  assert.equal(diffTraces(base, nameDrift).entries[0]!.status, "output-drift");
  assert.equal(diffTraces(base, reorderedKeys).verdict, "identical",
    "argument JSON key order / 1 vs 1.0 is not drift");
});

test("diff: legacy cassette without toolCalls does not false-flag re-recorded stream", () => {
  const legacy = trace([ev({
    response: { status: 200, payload: { sse: { content: "hi", chunks: 3, finishReason: "tool_calls" }, chunks: ["x"] } },
  })]);
  const modern = streamedTrace([{ name: "search", arguments: "{}" }]);
  assert.equal(diffTraces(legacy, modern).verdict, "identical");
  assert.equal(diffTraces(modern, legacy).verdict, "identical");
});

// --- strict-replay listTools: zero network, fail closed on legacy ---

test("wrapMcpClient: listTools recorded, strict-replay serves it without live call", async () => {
  let live = 0;
  const client = {
    async callTool() { live++; return { content: [] }; },
    async listTools() { live++; return { tools: [{ name: "search", inputSchema: { type: "object" } }] }; },
    async listResources() { live++; return { resources: [] }; },
  };
  const rec = new FlightRecorder({ mode: "record" });
  const wrapped = wrapMcpClient(rec, client);
  await wrapped.listTools();
  const baseline = rec.trace();
  assert.deepEqual(
    (baseline.header.toolSchemas as { tools: unknown[] }).tools.length, 1);
  assert.ok(baseline.header.toolSchemasHash);

  live = 0;
  const replay = new FlightRecorder({ mode: "strict-replay", baseline });
  const wrappedReplay = wrapMcpClient(replay, client);
  assert.deepEqual(await wrappedReplay.listTools(),
    { tools: [{ name: "search", inputSchema: { type: "object" } }] });
  assert.equal(live, 0, "strict-replay listTools must not touch the live server");
  await assert.rejects(() => wrappedReplay.listResources(), /zero-network/);
  assert.equal(live, 0);
});

test("wrapMcpClient: strict-replay listTools on legacy hash-only cassette fails closed", async () => {
  let live = 0;
  const client = {
    async callTool() { live++; return {}; },
    async listTools() { live++; return { tools: [] }; },
  };
  const legacy = trace([], { toolSchemasHash: "abc123" });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: legacy });
  await assert.rejects(() => wrapMcpClient(replay, client).listTools(), /Re-record/);
  assert.equal(live, 0);
});

// --- wrapFetch fidelity ---

const LLM = "https://api.openai.com/v1/chat/completions";

test("wrapFetch: Request object method/body preserved in fingerprint", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  let seenMethod = "";
  const fake = async (input: unknown) => {
    seenMethod = (input as Request).method;
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const req = new Request(LLM, {
    method: "PUT", body: JSON.stringify({ model: "m1", messages: [] }),
    headers: { "content-type": "application/json" },
  });
  await wrapFetch(rec, fake as never)(req);
  assert.equal(seenMethod, "PUT");
  assert.equal((rec.trace().events[0]!.request as { method: string }).method, "PUT",
    "method must not default to POST for Request inputs");
});

test("wrapFetch: non-JSON response replays verbatim with content-type; 204 replays empty", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  const fake = async () => new Response("plain result", {
    status: 200, headers: { "content-type": "text/plain; charset=utf-8", "x-request-id": "req-1" },
  });
  const body = JSON.stringify({ model: "m1", messages: [] });
  await wrapFetch(rec, fake as never)(LLM, { method: "POST", body });
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  const res = await wrapFetch(replay, (async () => { throw new Error("live!"); }) as never)(
    LLM, { method: "POST", body });
  assert.equal(await res.text(), "plain result", "non-JSON body must not be JSON-quoted");
  assert.match(res.headers.get("content-type") ?? "", /text\/plain/);
  assert.equal(res.headers.get("x-request-id"), "req-1");

  const rec204 = new FlightRecorder({ mode: "record" });
  await wrapFetch(rec204, (async () => new Response(null, { status: 204 })) as never)(
    LLM, { method: "POST", body });
  const replay204 = new FlightRecorder({ mode: "strict-replay", baseline: rec204.trace() });
  const res204 = await wrapFetch(replay204, (async () => { throw new Error("live!"); }) as never)(
    LLM, { method: "POST", body });
  assert.equal(res204.status, 204);
  assert.equal(await res204.text(), "");
});

test("wrapFetch: URL lookalikes pass through; Gemini streamGenerateContent streams", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  let live = 0;
  const fake = async () => { live++; return new Response("{}", { status: 200 }); };
  const wrapped = wrapFetch(rec, fake as never);
  await wrapped("https://example.com/api/messages-archive", { method: "GET" });
  await wrapped("https://example.com/messages/123", { method: "GET" });
  assert.equal(rec.trace().events.length, 0, "non-LLM lookalike URLs are not recorded");
  assert.equal(live, 2);

  const sseFake = async () => new Response(
    "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hi\"}]}}]}\n\n",
    { status: 200, headers: { "content-type": "text/event-stream" } });
  const res = await wrapFetch(rec, sseFake as never)(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-x:streamGenerateContent?alt=sse",
    { method: "POST", body: JSON.stringify({ contents: [] }) });
  await res.text();
  await rec.flush();
  assert.equal(rec.trace().events.length, 1, "Gemini streaming endpoint is recorded as a stream");
});

test("wrapFetch: non-string body fails loud before any live call; URLSearchParams recorded", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  let live = 0;
  const fake = async () => { live++; return new Response("{}", { status: 200 }); };
  await assert.rejects(
    () => wrapFetch(rec, fake as never)(LLM, { method: "POST", body: new FormData() }),
    /non-string request body/);
  assert.equal(live, 0);
  await wrapFetch(rec, fake as never)(LLM, {
    method: "POST", body: new URLSearchParams({ model: "m1" }),
  });
  assert.equal((rec.trace().events[0]!.request as { body: string }).body, "model=m1");
});

// --- recorder validation / exhaustion / header identity ---

test("recorder: invalid mode/identity/attempt rejected before counters move", async () => {
  assert.throws(() => new FlightRecorder({ mode: "yolo" as never }), /invalid mode/);
  assert.throws(() => new FlightRecorder({ mode: "record", traceId: "x".repeat(5000) }), /traceId/);
  const rec = new FlightRecorder({ mode: "record" });
  await assert.rejects(() => rec.tool("search", {}, async () => 1, { callId: "" }), /callId/);
  await assert.rejects(() => rec.tool("search", {}, async () => 1, { callId: "c", attempt: -1 }), /attempt/);
  await assert.rejects(() => rec.tool("search", {}, async () => 1, { callId: "c", attempt: 1.5 }), /attempt/);
  await rec.tool("search", {}, async () => 1);
  assert.equal(rec.trace().events[0]!.seq, 0, "rejected calls do not burn seq");
  await assert.rejects(() => rec.flush(Number.NaN), /flush timeoutMs/);
});

test("recorder: header identity stable across trace() calls", () => {
  const rec = new FlightRecorder({ mode: "record" });
  assert.equal(rec.trace().header.traceId, rec.trace().header.traceId);
  assert.equal(rec.trace().header.createdAt, rec.trace().header.createdAt);
});

test("assertExhausted: early-stopping agent fails; full replay passes; record mode errors", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.tool("search", { q: "a" }, async () => ({ hits: 1 }));
  await rec.tool("write_file", { path: "x" }, async () => ({ ok: true }));
  const baseline = rec.trace();

  const partial = new FlightRecorder({ mode: "strict-replay", baseline });
  await partial.tool("search", { q: "a" }, async () => { throw new Error("live!"); });
  assert.equal(partial.remainingBaseline, 1);
  assert.throws(() => partial.assertExhausted(), /never happened.*write_file/s);

  const full = new FlightRecorder({ mode: "strict-replay", baseline });
  await full.tool("search", { q: "a" }, async () => ({}));
  await full.tool("write_file", { path: "x" }, async () => ({}));
  assert.equal(full.remainingBaseline, 0);
  full.assertExhausted(); // must not throw
  assert.throws(() => rec.assertExhausted(), /replay mode/);

  // Mode-aware: frozen-tools keeps the LLM live, so recorded LLM events
  // are not unconsumed; only the frozen tool calls must all happen.
  const rec2 = new FlightRecorder({ mode: "record" });
  await rec2.llm({ model: "m1" }, async () => ({ text: "hi" }));
  await rec2.tool("search", { q: "a" }, async () => ({ hits: 1 }));
  const frozen = new FlightRecorder({ mode: "frozen-tools", baseline: rec2.trace() });
  assert.equal(frozen.remainingBaseline, 1, "only the frozen tool event counts");
  await frozen.tool("search", { q: "a" }, async () => { throw new Error("live!"); });
  frozen.assertExhausted();
});

test("ReplayMissError: candidates are closest-first", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.tool("search", { q: "a", n: 1, lang: "ja", page: 0 }, async () => ({}));
  await rec.tool("search", { q: "tokyo", n: 5, lang: "en", page: 2 }, async () => ({}));
  const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
  const err = await replay.tool("search", { q: "tokyo", n: 5, lang: "en", page: 3 },
    async () => ({})).catch((e: unknown) => e) as { candidates: Array<{ seq: number }> };
  assert.equal(err.candidates[0]!.seq, 1, "one-field-off candidate ranks before four-fields-off");
});

// --- parseTrace ordering / endSeq ---

test("parseTrace: duplicate endSeq rejected; completion-ordered file normalized to seq order", () => {
  const header = JSON.stringify(trace([]).header);
  const line = (e: TraceEvent) => JSON.stringify(e);
  const dupEnd = [header,
    line(ev({ seq: 0, endSeq: 0, matchKey: "a" })),
    line(ev({ seq: 1, endSeq: 0, matchKey: "b" }))].join("\n");
  assert.throws(() => parseTrace(dupEnd), /duplicate endSeq/);
  const shuffled = [header,
    line(ev({ seq: 2, endSeq: 0, matchKey: "c" })),
    line(ev({ seq: 0, endSeq: 2, matchKey: "a" })),
    line(ev({ seq: 1, endSeq: 1, matchKey: "b" }))].join("\n");
  assert.deepEqual(parseTrace(shuffled).events.map((e) => e.seq), [0, 1, 2]);
  // serializeTrace also emits seq order.
  const out = serializeTrace(trace([ev({ seq: 1, matchKey: "b" }), ev({ seq: 0, matchKey: "a" })]));
  assert.deepEqual(parseTrace(out).events.map((e) => e.matchKey), ["a", "b"]);
});

// --- secrets: Stripe/Google shapes + vendor-prefixed key names ---

test("redact/scan: Stripe, webhook and Google OAuth shapes; vendor api-key names", () => {
  const samples = [
    "sk_live_51H7examplevalue123456",
    "rk_test_51H7examplevalue123456",
    "whsec_abcdefghijklmnopqrstuvwxyz",
    "ya29.AHES6ZRnQexampletokenvalue",
  ];
  for (const secret of samples) {
    const redacted = redactValue({ note: `key is ${secret} ok` }) as { note: string };
    assert.ok(!redacted.note.includes(secret), `${secret.slice(0, 8)}… must be redacted`);
    assert.equal(scanSecrets(JSON.stringify({ note: secret })).length, 1,
      `${secret.slice(0, 8)}… must be scanned`);
  }
  // Publishable keys are not secrets; short lookalikes stay readable.
  assert.equal(redactValue("pk_live_51H7examplevalue123456"), "pk_live_51H7examplevalue123456");
  assert.equal(redactValue("sk-abc"), "sk-abc");
  const keyed = redactValue({
    "x-goog-api-key": "hunter2hunter2",
    "openai-api-key": "hunter2hunter2",
    "ocp-apim-subscription-key": "hunter2hunter2",
  }) as Record<string, string>;
  for (const v of Object.values(keyed)) assert.match(v, /^\[REDACTED:/);
  const dirty = trace([ev({ request: { "x-goog-api-key": "hunter2hunter2" } })]);
  assert.equal(verifyTraceText(serializeTrace(dirty)).ok, false);
});

// --- CLI deterministic fixes ---

test("cli: accept refuses secrets, matrix guards, migrate v2+out, inspect sanitizes", () => {
  const cli = new URL("../src/cli.js", import.meta.url).pathname;
  const dir = mkdtempSync(join(tmpdir(), "forkpoint-"));
  const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  const base = join(dir, "base.jsonl"), cand = join(dir, "cand.jsonl");
  writeFileSync(base, serializeTrace(trace([ev({ tool: "read_file", kind: "mcp" })])));
  writeFileSync(cand, serializeTrace(trace([ev({
    tool: "read_file", kind: "mcp",
    request: { note: "sk_live_51H7examplevalue123456" },
  })])));
  const refused = run(["accept", cand, base]);
  assert.equal(refused.status, 1, "accept must refuse un-redacted secrets");
  assert.ok(!readFileSync(base, "utf8").includes("sk_live"), "baseline untouched on refusal");
  assert.equal(run(["accept", cand, base, "--allow-secrets"]).status, 0);

  // matrix --html must not overwrite a candidate; duplicate labels rejected.
  writeFileSync(cand, serializeTrace(trace([ev({ tool: "read_file", kind: "mcp" })])));
  assert.equal(run(["matrix", base, `v1=${cand}`, "--html", cand]).status, 2);
  assert.equal(run(["matrix", base, `v1=${cand}`, `v1=${base}`]).status, 2);

  // migrate already-v2 with an explicit out path writes the file.
  const out = join(dir, "out.jsonl");
  assert.equal(run(["migrate", base, out]).status, 0);
  assert.ok(existsSync(out), "migrate v2 + out must write out");
  assert.equal(parseTrace(readFileSync(out, "utf8")).events.length, 1);

  // inspect neutralizes terminal escapes from cassette-controlled names.
  const evil = join(dir, "evil.jsonl");
  writeFileSync(evil, serializeTrace(trace([ev({
    kind: "mcp", tool: "read\u001b[31mRED\u001b[0m",
  })], { traceId: "t\u001b[2J" })));
  const insp = run(["inspect", evil]);
  assert.equal(insp.status, 0);
  assert.ok(!insp.stdout.includes("\u001b"), "no raw ESC reaches the terminal");

  // diff --json + --md conflict is a usage error, not silent precedence.
  assert.equal(run(["diff", base, cand, "--json", "--md"]).status, 2);
});

// --- matrixHtml interactivity contract ---

test("matrixHtml: search/sort/theme controls, counts, CSP, escaped labels", () => {
  const base = trace([ev({})]);
  const rows = matrixReport(base, [
    { label: "<script>alert(1)</script>", trace: trace([ev({})]) },
    { label: "variant-b", trace: trace([ev({ request: { x: 1 } })]) },
  ]);
  const html = matrixHtml(rows, "base.jsonl");
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /script-src 'unsafe-inline'/);
  assert.match(html, /id="q"/);
  assert.match(html, /data-sort="drift"/);
  assert.match(html, /id="theme"/);
  assert.match(html, /1 identical · 1 drift · 0 fatal-drift/);
  assert.ok(!html.includes("<script>alert(1)</script>"), "labels are escaped");
  assert.ok(!/https?:\/\//.test(html), "no external assets");
});

// --- MCP arguments/results are semantics, not LLM-envelope noise ---

test("tool args: top-level id/timestamp reach the fingerprint (no wrong frozen result)", async () => {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.tool("get_user", { id: 1 }, async () => ({ id: 1, name: "alice" }));
  const baseline = rec.trace();
  // Recorded verbatim, not stripped to {} / {name} as envelope noise.
  assert.deepEqual(baseline.events[0]!.request, { id: 1 });
  assert.deepEqual(baseline.events[0]!.response, { id: 1, name: "alice" });

  // Frozen replay of a different id must miss (fail-closed), never
  // silently serve user 1's recorded result for user 2.
  const frozen = new FlightRecorder({ mode: "frozen-tools", baseline });
  let liveCalled = false;
  await assert.rejects(
    frozen.tool("get_user", { id: 2 }, async () => {
      liveCalled = true;
      return { id: 2, name: "bob" };
    }),
    /replay miss/,
  );
  assert.equal(liveCalled, false, "frozen miss must not execute the live tool");
  // The recorded id still replays.
  const frozen2 = new FlightRecorder({ mode: "frozen-tools", baseline });
  assert.deepEqual(
    await frozen2.tool("get_user", { id: 1 }, async () => ({ id: 1, name: "live" })),
    { id: 1, name: "alice" },
  );

  // Diff sees the id change on both sides instead of "identical".
  const cand = new FlightRecorder({ mode: "record" });
  await cand.tool("get_user", { id: 2, timestamp: "2027-01-02T00:00:00Z" },
    async () => ({ id: 2, name: "alice" }));
  const diff = diffTraces(baseline, cand.trace());
  assert.equal(diff.verdict, "drift");
  assert.equal(diff.entries[0]!.status, "arg-drift");
  assert.ok(diff.entries[0]!.differingPaths?.includes("id"));
});

test("tool args: explicit ignorePaths still opts a field out; LLM envelope noise unchanged", async () => {
  // A caller who knows a tool arg is volatile can still ignore it.
  const rec = new FlightRecorder({ mode: "record", ignorePaths: ["timestamp"] });
  await rec.tool("search", { q: "x", timestamp: "t1" }, async () => ({ hits: 1 }));
  const replay = new FlightRecorder({
    mode: "strict-replay", baseline: rec.trace(), ignorePaths: ["timestamp"],
  });
  assert.deepEqual(
    await replay.tool("search", { q: "x", timestamp: "t2" }, async () => ({ hits: 2 })),
    { hits: 1 },
  );

  // LLM requests/responses keep envelope-noise stripping (provider ids).
  const llm = new FlightRecorder({ mode: "record" });
  await llm.llm({ model: "m", request_id: "r1", messages: [] },
    async () => ({ id: "chatcmpl-1", text: "x" }));
  assert.deepEqual(llm.trace().events[0]!.request, { model: "m", messages: [] });
  assert.deepEqual(llm.trace().events[0]!.response, { text: "x" });
});
