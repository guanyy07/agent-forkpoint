import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { traceToOtlp } from "../src/otel.js";
import { serializeTrace } from "../src/store.js";
import type { Trace } from "../src/types.js";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.js");

const trace: Trace = {
  header: {
    type: "header", schemaVersion: 2, seqSemantics: "start",
    traceId: "run-42", createdAt: "2026-12-31T00:00:00.000Z", gitSha: "abc123",
  },
  events: [
    {
      type: "event", seq: 0, startSeq: 0, endSeq: 1, kind: "llm", model: "gpt-x",
      matchKey: "mk-llm", occurrence: 0, parentId: "turn-1",
      request: { prompt: "secret-ish payload" }, response: { text: "hi" },
      status: "ok", durationMs: 120, usage: { inputTokens: 10, outputTokens: 5 },
    },
    {
      type: "event", seq: 1, startSeq: 1, endSeq: 0, kind: "mcp", tool: "search",
      matchKey: "mk-tool", occurrence: 0, parentId: "turn-1",
      request: { q: "payload" }, response: { error: "boom" },
      status: "error", durationMs: 30, replayed: true,
    },
    {
      type: "event", seq: 2, startSeq: 2, endSeq: 2, kind: "http",
      matchKey: "mk-http", occurrence: 0,
      request: {}, response: {}, status: "ok", durationMs: 7,
    },
  ],
};

interface Span {
  traceId: string; spanId: string; parentSpanId?: string; name: string;
  startTimeUnixNano: string; endTimeUnixNano: string;
  attributes: Array<{ key: string; value: Record<string, unknown> }>;
  status: { code: number; message?: string };
}
function spans(payload: Record<string, unknown>): Span[] {
  const rs = (payload.resourceSpans as Array<Record<string, unknown>>)[0]!;
  const ss = (rs.scopeSpans as Array<Record<string, unknown>>)[0]!;
  return ss.spans as Span[];
}
const attr = (s: Span, key: string) =>
  s.attributes.find((a) => a.key === key)?.value;

test("traceToOtlp emits root + scope + event spans with GenAI core attributes", () => {
  const all = spans(traceToOtlp(trace, { serviceName: "my-agent" }));
  assert.equal(all.length, 5); // root, scope turn-1, 3 events
  const [root, scope, llm, tool, http] = all as [Span, Span, Span, Span, Span];
  assert.equal(root.name, "agent.run");
  assert.match(root.traceId, /^[0-9a-f]{32}$/);
  assert.ok(all.every((s) => s.traceId === root.traceId));
  assert.ok(all.every((s) => /^[0-9a-f]{16}$/.test(s.spanId) && !/^0+$/.test(s.spanId)));
  assert.equal(new Set(all.map((s) => s.spanId)).size, all.length);
  assert.equal(attr(root, "forkpoint.timing")?.stringValue, "synthetic-sequential");
  assert.equal(scope.parentSpanId, root.spanId);
  assert.equal(llm.parentSpanId, scope.spanId);
  assert.equal(http.parentSpanId, root.spanId);
  assert.equal(llm.name, "chat gpt-x");
  assert.equal(attr(llm, "gen_ai.operation.name")?.stringValue, "chat");
  assert.equal(attr(llm, "gen_ai.request.model")?.stringValue, "gpt-x");
  assert.equal(attr(llm, "gen_ai.usage.input_tokens")?.intValue, "10");
  assert.equal(attr(llm, "gen_ai.usage.output_tokens")?.intValue, "5");
  assert.equal(tool.name, "execute_tool search");
  assert.equal(attr(tool, "gen_ai.tool.name")?.stringValue, "search");
  assert.equal(attr(tool, "forkpoint.replayed")?.boolValue, true);
  assert.equal(tool.status.code, 2);
  assert.equal(root.status.code, 2); // an event errored
  // Sequential synthetic timeline: llm 120ms, then tool 30ms, then http 7ms.
  const base = BigInt(Date.parse(trace.header.createdAt)) * 1_000_000n;
  assert.equal(BigInt(llm.startTimeUnixNano), base);
  assert.equal(BigInt(llm.endTimeUnixNano) - BigInt(llm.startTimeUnixNano), 120_000_000n);
  assert.equal(BigInt(tool.startTimeUnixNano), BigInt(llm.endTimeUnixNano));
  assert.equal(BigInt(root.endTimeUnixNano) - base, 157_000_000n);
});

test("payloads never enter span attributes; export is deterministic", () => {
  const a = JSON.stringify(traceToOtlp(trace));
  assert.doesNotMatch(a, /secret-ish payload|boom/);
  assert.equal(a, JSON.stringify(traceToOtlp(trace)));
});

test("empty trace still exports a valid root span", () => {
  const all = spans(traceToOtlp({ header: trace.header, events: [] }));
  assert.equal(all.length, 1);
  assert.equal(all[0]!.status.code, 1);
});

test("CLI export-otel writes OTLP/JSON and refuses to overwrite the trace", () => {
  const dir = mkdtempSync(join(tmpdir(), "forkpoint-otel-"));
  const path = join(dir, "trace.jsonl");
  writeFileSync(path, serializeTrace(trace));
  const out = execFileSync("node", [CLI, "export-otel", path, "--service", "svc"], { encoding: "utf8" });
  const payload = JSON.parse(out) as Record<string, unknown>;
  assert.equal(spans(payload).length, 5);
  const rs = (payload.resourceSpans as Array<Record<string, unknown>>)[0]!;
  const resource = rs.resource as { attributes: Array<{ key: string; value: Record<string, unknown> }> };
  assert.equal(resource.attributes.find((a) => a.key === "service.name")?.value.stringValue, "svc");

  const file = join(dir, "out.otlp.json");
  execFileSync("node", [CLI, "export-otel", path, "--out", file], { encoding: "utf8" });
  assert.equal(spans(JSON.parse(readFileSync(file, "utf8"))).length, 5);
  assert.throws(
    () => execFileSync("node", [CLI, "export-otel", path, "--out", path], { encoding: "utf8", stdio: "pipe" }),
    /must not overwrite/,
  );
});
