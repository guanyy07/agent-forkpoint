/**
 * Real-SDK smoke tests (Roadmap Phase 1.1).
 *
 * These run the actual published SDKs — openai, @anthropic-ai/sdk,
 * @modelcontextprotocol/sdk (devDependencies only; the package itself
 * keeps zero runtime deps) — against local mock endpoints / an in-memory
 * MCP transport. No real API keys, no network beyond loopback.
 *
 * What they prove that unit tests cannot:
 *  - SDKs accept our wrapped fetch and parse replayed responses.
 *  - The official MCP Client (a class instance) works through
 *    wrapMcpClient, including listTools schema hashing.
 *  - API keys never land in the cassette.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import OpenAI from "openai";
import { z } from "zod";
import {
  FlightRecorder, ReplayMissError, diffTraces, scanSecrets, serializeTrace,
  wrapFetch, wrapMcpClient,
} from "../src/index.js";

const SECRET = "sk-smoke-secret-value-1234567890";

async function mockEndpoint(handler: (url: string, body: string) => { status?: number; type?: string; body: string }) {
  const hits: string[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      hits.push(`${req.method} ${req.url}`);
      const out = handler(req.url ?? "", raw);
      res.writeHead(out.status ?? 200, { "content-type": out.type ?? "application/json" });
      res.end(out.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address() as { port: number };
  return {
    base: `http://127.0.0.1:${addr.port}`,
    hits,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

test("smoke: OpenAI SDK record -> strict-replay with endpoint down", async () => {
  const mock = await mockEndpoint((url) => {
    assert.match(url, /\/v1\/chat\/completions/);
    return { body: JSON.stringify({
      id: "chatcmpl-smoke", object: "chat.completion", created: 1, model: "gpt-smoke",
      choices: [{ index: 0, message: { role: "assistant", content: "hello from mock" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    }) };
  });
  try {
    const rec = new FlightRecorder({ mode: "record" });
    const client = new OpenAI({
      apiKey: SECRET, baseURL: `${mock.base}/v1`,
      fetch: wrapFetch(rec, globalThis.fetch) as never,
    });
    const live = await client.chat.completions.create({
      model: "gpt-smoke", messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(live.choices[0]?.message.content, "hello from mock");
    assert.equal(mock.hits.length, 1);
    const cassette = serializeTrace(rec.trace());
    assert.ok(!cassette.includes(SECRET), "api key must not land in cassette");
    assert.deepEqual(scanSecrets(cassette), []);

    // Replay: same SDK, endpoint now unreachable-by-design (fetch would
    // hit the mock again and be counted if we fell through live).
    const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
    const client2 = new OpenAI({
      apiKey: SECRET, baseURL: `${mock.base}/v1`,
      fetch: wrapFetch(replay, globalThis.fetch) as never,
    });
    const out = await client2.chat.completions.create({
      model: "gpt-smoke", messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(out.choices[0]?.message.content, "hello from mock");
    assert.equal(mock.hits.length, 1, "replay must not call the live endpoint");
    assert.equal(diffTraces(rec.trace(), replay.trace()).verdict, "identical");
  } finally { await mock.close(); }
});

test("smoke: OpenAI SDK streaming record -> synthesized SSE replay parses", async () => {
  const sse =
    'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-smoke","choices":[{"index":0,"delta":{"role":"assistant","content":"he"},"finish_reason":null}]}\n\n' +
    'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-smoke","choices":[{"index":0,"delta":{"content":"llo"},"finish_reason":"stop"}]}\n\n' +
    "data: [DONE]\n\n";
  const mock = await mockEndpoint(() => ({ type: "text/event-stream", body: sse }));
  try {
    const rec = new FlightRecorder({ mode: "record" });
    const client = new OpenAI({
      apiKey: SECRET, baseURL: `${mock.base}/v1`,
      fetch: wrapFetch(rec, globalThis.fetch) as never,
    });
    let liveText = "";
    for await (const chunk of await client.chat.completions.create({
      model: "gpt-smoke", stream: true, messages: [{ role: "user", content: "hi" }],
    })) liveText += chunk.choices[0]?.delta.content ?? "";
    assert.equal(liveText, "hello");

    const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
    const client2 = new OpenAI({
      apiKey: SECRET, baseURL: `${mock.base}/v1`,
      fetch: wrapFetch(replay, globalThis.fetch) as never,
    });
    let replayText = "";
    for await (const chunk of await client2.chat.completions.create({
      model: "gpt-smoke", stream: true, messages: [{ role: "user", content: "hi" }],
    })) replayText += chunk.choices[0]?.delta.content ?? "";
    assert.equal(replayText, "hello");
    assert.equal(mock.hits.length, 1);
  } finally { await mock.close(); }
});

test("smoke: Anthropic SDK record -> strict-replay, key never in cassette", async () => {
  const mock = await mockEndpoint((url) => {
    assert.match(url, /\/v1\/messages/);
    return { body: JSON.stringify({
      id: "msg_smoke", type: "message", role: "assistant", model: "claude-smoke",
      content: [{ type: "text", text: "bonjour from mock" }],
      stop_reason: "end_turn", stop_sequence: null,
      usage: { input_tokens: 4, output_tokens: 3 },
    }) };
  });
  try {
    const rec = new FlightRecorder({ mode: "record" });
    const client = new Anthropic({
      apiKey: SECRET, baseURL: mock.base,
      fetch: wrapFetch(rec, globalThis.fetch) as never,
    });
    const live = await client.messages.create({
      model: "claude-smoke", max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(live.content[0]?.type, "text");
    assert.match(JSON.stringify(live.content), /bonjour/);
    const cassette = serializeTrace(rec.trace());
    assert.ok(!cassette.includes(SECRET));
    // anthropic-version is semantic and belongs in the fingerprint:
    assert.match(cassette, /anthropic-version/);

    const replay = new FlightRecorder({ mode: "strict-replay", baseline: rec.trace() });
    const client2 = new Anthropic({
      apiKey: SECRET, baseURL: mock.base,
      fetch: wrapFetch(replay, globalThis.fetch) as never,
    });
    const out = await client2.messages.create({
      model: "claude-smoke", max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    assert.match(JSON.stringify(out.content), /bonjour/);
    assert.equal(mock.hits.length, 1, "replay must not call the live endpoint");
  } finally { await mock.close(); }
});

async function mcpPair() {
  const server = new McpServer({ name: "smoke-server", version: "0.0.1" });
  let writes = 0;
  server.registerTool("search",
    { description: "search things", inputSchema: { q: z.string() } },
    async ({ q }) => ({ content: [{ type: "text" as const, text: `hits for ${q}` }] }));
  server.registerTool("write_file",
    { description: "write a file", inputSchema: { path: z.string(), content: z.string() } },
    async ({ path }) => { writes++; return { content: [{ type: "text" as const, text: `wrote ${path}` }] }; });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "smoke-client", version: "0.0.1" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client, writes: () => writes };
}

test("smoke: official MCP SDK client record -> frozen-tools replay, server closed", async () => {
  const { server, client, writes } = await mcpPair();
  const rec = new FlightRecorder({ mode: "record", writeTools: ["write_file"] });
  const wrapped = wrapMcpClient(rec, client as never) as typeof client;
  const tools = await wrapped.listTools();
  assert.deepEqual(tools.tools.map((t) => t.name).sort(), ["search", "write_file"]);
  assert.ok(rec.trace().header.toolSchemasHash, "listTools must hash schemas into header");
  const found = await wrapped.callTool({ name: "search", arguments: { q: "tokyo" } });
  assert.match(JSON.stringify(found.content), /hits for tokyo/);
  await wrapped.callTool({ name: "write_file", arguments: { path: "a.txt", content: "x" } });
  assert.equal(writes(), 1);
  const baseline = rec.trace();
  await client.close(); await server.close();

  // Frozen replay against a fresh pair: identical calls served from
  // cassette, the real server must see zero writes.
  const pair2 = await mcpPair();
  try {
    const frozen = new FlightRecorder({ mode: "frozen-tools", baseline, writeTools: ["write_file"] });
    const wrapped2 = wrapMcpClient(frozen, pair2.client as never) as typeof pair2.client;
    const found2 = await wrapped2.callTool({ name: "search", arguments: { q: "tokyo" } });
    assert.match(JSON.stringify(found2.content), /hits for tokyo/);
    await wrapped2.callTool({ name: "write_file", arguments: { path: "a.txt", content: "x" } });
    assert.equal(pair2.writes(), 0, "frozen write must not reach the server");

    // Drifted write args fail closed — and still never reach the server.
    await assert.rejects(
      wrapped2.callTool({ name: "write_file", arguments: { path: "b.txt", content: "x" } }),
      (err: unknown) => err instanceof ReplayMissError && /Fail-closed/.test(err.message),
    );
    assert.equal(pair2.writes(), 0);
  } finally { await pair2.client.close(); await pair2.server.close(); }
});
