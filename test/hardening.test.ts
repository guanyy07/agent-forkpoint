import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  canonical, diffHtml, diffMarkdown, diffTraces, parseTrace, redactValue,
  scanSecrets, serializeTrace,
} from "../src/index.js";
import type { Trace, TraceEvent } from "../src/index.js";

function ev(partial: Partial<TraceEvent> = {}): TraceEvent {
  return {
    type: "event", seq: 0, kind: "mcp", tool: "read_file", matchKey: "k",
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

// --- Redaction completeness (DeepSeek fuzz list, curated) ---

test("redact: secret-named keys redact whole subtree, any type", () => {
  const out = redactValue({
    token: ["bare-secret-value-123456"],
    password: { raw: "bare-secret-value-123456" },
    apiKey: 123456789012,
    client_secret: "bare-secret-123456",
    aws_secret_access_key: "bare-secret-123456",
    "x-auth-token": "bare-secret-123456",
    session: "bare-secret-123456",
    credential: "bare-secret-123456",
    tokenCount: 42,
    secretary: "alice",
  }) as Record<string, unknown>;
  const s = JSON.stringify(out);
  assert.ok(!s.includes("bare-secret"), s);
  assert.ok(!s.includes("123456789012"), s);
  assert.equal(out["tokenCount"], 42);
  assert.equal(out["secretary"], "alice");
});

test("redact+scan: common secret formats never survive", () => {
  const corpus = [
    "Bearer abcdefgh12345678",
    "bearer abcdefgh12345678",
    "Basic dXNlcjpzdXBlcnNlY3JldA==",
    "sk-" + "abcdefgh12345678",
    "gh" + "p_abcdefgh12345678",
    "github_" + "pat_11ABCDEFG0aBcDeFgHiJkLmNoPq",
    "glpat-" + "abcdefgh12345678",
    "AKIA" + "IOSFODNN7EXAMPLE",
    "AIza" + "SyA1234567890abcdefghijklmnopqrstu",
    "xox" + "b-123456789012-abcdefghijklmnop",
    "npm_" + "abcdefgh12345678",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart123",
    "-----BEGIN PRIVATE KEY-----\nMIIabc123\n-----END PRIVATE KEY-----",
    "postgres://user:supersecret@db.internal:5432/prod",
  ];
  for (const secret of corpus) {
    const redacted = redactValue(`prefix ${secret} suffix`) as string;
    assert.ok(redacted.includes("[REDACTED:"), `${secret} not redacted: ${redacted}`);
    assert.ok(scanSecrets(secret).length >= 1, `${secret} not scanned`);
    assert.deepEqual(scanSecrets(redacted), [], `redacted form still scans: ${redacted}`);
  }
});

test("redact: header name/value structure", () => {
  const out = redactValue({
    headers: [
      { name: "Authorization", value: "Basic dXNlcjpzdXBlcnNlY3JldA==" },
      { name: "Cookie", value: "session=bare-secret-123456" },
      { name: "Accept", value: "application/json" },
    ],
  }) as { headers: Array<{ value: string }> };
  assert.ok(!JSON.stringify(out).includes("bare-secret"));
  assert.ok(!JSON.stringify(out).includes("dXNlcj"));
  assert.equal(out.headers[2]!.value, "application/json");
});

test("scanSecrets: JSON unicode escapes cannot hide a secret", () => {
  assert.ok(scanSecrets('{"x":"sk-\\u0061bcdefghijklmnop"}').length >= 1);
  assert.ok(scanSecrets('{"x":"Bearer\\u0020abcdefghijklmnop"}').length >= 1);
});

test("redact/canonical: __proto__ is data, not pollution; cycles and depth rejected", () => {
  const evil = JSON.parse('{"__proto__":{"polluted":true},"a":1}') as unknown;
  const out = redactValue(evil) as Record<string, unknown>;
  assert.equal(({} as Record<string, unknown>)["polluted"], undefined);
  assert.ok(JSON.stringify(out).includes("__proto__"));
  const cyclic: Record<string, unknown> = {};
  cyclic["self"] = cyclic;
  assert.throws(() => canonical(cyclic), /circular/);
  assert.throws(() => redactValue(cyclic), /circular/);
  let deep: unknown = 1;
  for (let i = 0; i < 400; i++) deep = { a: deep };
  assert.throws(() => canonical(deep), /deeper than/);
  assert.throws(() => redactValue(deep), /deeper than/);
});

// --- Malicious cassette parsing ---

test("parseTrace: rejects malformed header/events, accepts BOM", () => {
  const good = serializeTrace(trace([ev()]));
  assert.equal(parseTrace("\uFEFF" + good).events.length, 1);
  const header = JSON.stringify(trace([]).header);
  const bad = [
    "null",
    JSON.stringify({ type: "header", schemaVersion: 2 }),
    header + "\n" + JSON.stringify({ ...ev(), seq: -1 }),
    header + "\n" + JSON.stringify({ ...ev(), seq: 1.5 }),
    header + "\n" + '{"type":"event","matchKey":"k","seq":1e999,"kind":"llm","status":"ok","occurrence":0,"durationMs":1,"request":{},"response":{}}',
    header + "\n" + JSON.stringify({ ...ev(), kind: "evil" }),
    header + "\n" + JSON.stringify({ ...ev(), status: "fine" }),
    header + "\n" + JSON.stringify({ ...ev(), occurrence: -1 }),
    header + "\nnot json",
    header + "\n[]",
  ];
  for (const text of bad) assert.throws(() => parseTrace(text), Error, text.slice(0, 60));
});

test("parseTrace: resource ceilings", () => {
  const many = serializeTrace(trace([ev(), ev({ seq: 1 }), ev({ seq: 2 })]));
  assert.throws(() => parseTrace(many, { maxEvents: 2 }), /ceiling/);
  assert.throws(() => parseTrace(many, { maxLineBytes: 10 }), /exceeds/);
  assert.throws(() => parseTrace(many, { maxTotalBytes: 10 }), /exceeds/);
});

// --- Injection ---

test("diffMarkdown/Html: cassette-controlled text cannot inject", () => {
  const evilTool = "a` [click](https://evil.example) |b\n## Injected";
  const a = trace([ev({ tool: evilTool, request: { x: 1 } })]);
  const b = trace([ev({ tool: evilTool, request: { x: 2 } })]);
  const md = diffMarkdown(diffTraces(a, b), "base\n## Injected", "cand|pipe");
  assert.ok(!md.includes("\n## Injected"), md);
  assert.ok(!md.includes("[click](https://evil.example)"), md);
  const html = diffHtml(diffTraces(a, b), a, b);
  // The report ships one static filter script; cassette text must never
  // reach it unescaped (see report-api.test.ts for the full contract).
  assert.ok(!html.includes("<script>alert"), html);
  assert.ok(!html.slice(html.indexOf("<script>")).includes("Injected"), html);
  const a2 = trace([ev({ tool: "<script>alert(1)</script>", request: { x: 1 } })]);
  const b2 = trace([ev({ tool: "<script>alert(1)</script>", request: { x: 2 } })]);
  assert.ok(!diffHtml(diffTraces(a2, b2), a2, b2).includes("<script>alert"));
});

// --- Seeded fuzz: redact/parse round-trip never leaks or crashes ---

test("fuzz: seeded random values redact + round-trip safely", () => {
  let seed = 0xC0FFEE;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const atoms: unknown[] = [1, "hello", true, null, "sk-" + "abcdefgh12345678", "Bearer abcdefgh12345678", 3.14];
  const keys = ["a", "token", "password", "name", "value", "__proto__", "nested", "apiKey"];
  const gen = (depth: number): unknown => {
    const r = rnd();
    if (depth > 4 || r < 0.4) return atoms[Math.floor(rnd() * atoms.length)];
    if (r < 0.7) return Array.from({ length: Math.floor(rnd() * 4) }, () => gen(depth + 1));
    const o: Record<string, unknown> = {};
    for (let i = 0; i < Math.floor(rnd() * 4); i++) {
      Object.defineProperty(o, keys[Math.floor(rnd() * keys.length)]!, {
        value: gen(depth + 1), enumerable: true, writable: true, configurable: true,
      });
    }
    return o;
  };
  for (let i = 0; i < 500; i++) {
    const v = gen(0);
    const redacted = redactValue(v);
    const s = JSON.stringify(redacted);
    assert.ok(!s.includes("sk-abcdefgh"), s);
    assert.ok(!s.includes("Bearer abcdefgh"), s);
    assert.equal(({} as Record<string, unknown>)["polluted"], undefined);
    const t = trace([ev({ request: redacted, response: redacted })]);
    assert.equal(parseTrace(serializeTrace(t)).events.length, 1);
    assert.equal(canonical(redacted), canonical(JSON.parse(s) as unknown));
  }
});

// --- CLI strictness ---

test("cli: typo flags and bad enums exit 2, never silently pass", () => {
  const cli = new URL("../src/cli.js", import.meta.url).pathname;
  for (const args of [
    ["diff", "--fial-on", "fatal", "a.jsonl", "b.jsonl"],
    ["diff", "a.jsonl", "b.jsonl", "--fail-on", "foo"],
    ["diff", "a.jsonl", "b.jsonl", "--html"],
    ["matrix", "a.jsonl", "x=b.jsonl", "--fail-on", "foo"],
    ["inspect", "a.jsonl", "--bogus"],
  ]) {
    assert.throws(
      () => execFileSync(process.execPath, [cli, ...args], { stdio: "pipe" }),
      (err: unknown) => (err as { status?: number }).status === 2,
      args.join(" "),
    );
  }
});

// --- Performance gate (roadmap: 10k-event diff < 1s) ---

test("perf: 10k-event identical diff under 1s; 20k rewrite does not OOM", () => {
  const mk = (n: number, toolPrefix = "tool"): Trace => trace(
    Array.from({ length: n }, (_, i) => ev({
      seq: i, tool: `${toolPrefix}${i % 20}`, matchKey: `k${i}`,
      request: { i, args: { path: `/tmp/${i}`, q: "x".repeat(50) } },
      response: { ok: true, data: "y".repeat(50) },
    })));
  const a = mk(10_000), b = mk(10_000);
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const t = performance.now();
    assert.equal(diffTraces(a, b).verdict, "identical");
    best = Math.min(best, performance.now() - t);
  }
  assert.ok(best < 1000, `10k diff took ${Math.round(best)}ms`);
  const rewritten = diffTraces(mk(20_000), mk(20_000, "other"));
  assert.equal(rewritten.summary.added, 20_000);
  assert.equal(rewritten.summary.removed, 20_000);
});

test("diff: candidate swapping in a write tool is fatal (gate bypass)", () => {
  const a = trace([ev({ tool: "read_file", callId: "c1", request: { path: "/x" } })]);
  const b = trace([ev({ tool: "delete_file", callId: "c1", request: { path: "/x" } })]);
  const d = diffTraces(a, b);
  assert.equal(d.verdict, "fatal-drift");
});

test("parseTrace: poisoned usage rejected", () => {
  const header = JSON.stringify(trace([]).header);
  for (const usage of [{ inputTokens: -5 }, { inputTokens: "lots" }, { outputTokens: 1.5 }]) {
    const text = header + "\n" + JSON.stringify({ ...ev(), usage });
    assert.throws(() => parseTrace(text), Error);
  }
});
