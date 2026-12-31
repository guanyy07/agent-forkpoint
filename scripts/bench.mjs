// Performance bench: roadmap gate is 10k-event diff < 1s.
// Run: npm run bench
import { diffHtml, diffTraces, inspectTrace, parseTrace, serializeTrace } from "../dist/src/index.js";

const ev = (i, tool = `tool${i % 20}`) => ({
  type: "event", seq: i, kind: "mcp", tool, matchKey: `k${i}`, occurrence: 0,
  request: { i, args: { path: `/tmp/${i}`, q: "x".repeat(50) } },
  response: { ok: true, data: "y".repeat(50) }, status: "ok", durationMs: 1,
});
const trace = (n, prefix) => ({
  header: { type: "header", schemaVersion: 2, traceId: "bench", createdAt: "2026-12-31" },
  events: Array.from({ length: n }, (_, i) => ev(i, prefix ? `${prefix}${i % 17}` : undefined)),
});

function bench(name, fn) {
  fn(); // warmup
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const t = performance.now();
    fn();
    best = Math.min(best, performance.now() - t);
  }
  console.log(`${name}: ${Math.round(best)}ms`);
  return best;
}

const a10 = trace(10_000), b10 = trace(10_000);
const drift = trace(10_000);
drift.events[9999] = { ...drift.events[9999], request: { i: 9999, args: { path: "/other" } } };
const a20 = trace(20_000), rewritten = trace(20_000, "other");
const text10 = serializeTrace(a10);

bench("diff identical 10k", () => diffTraces(a10, b10));
bench("diff last-step drift 10k", () => diffTraces(a10, drift));
bench("diff rewritten 20k (greedy fallback)", () => diffTraces(a20, rewritten));
bench("parseTrace 10k events", () => parseTrace(text10));
bench("serializeTrace 10k events", () => serializeTrace(a10));
bench("inspectTrace 10k", () => inspectTrace(a10));
bench("diffHtml 1k rows", () => diffHtml(diffTraces(trace(1000), trace(1000)), trace(1000), trace(1000)));
console.log(`env: node ${process.version} ${process.platform}/${process.arch}`);
console.log(`cassette size 10k events: ${(text10.length / 1024).toFixed(0)} KiB`);
