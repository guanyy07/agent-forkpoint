// Reproducible demo: real fixtures -> self-contained HTML report.
// Run: npm run demo:report [-- out.html]   (default: demo-report.html)
// No network, no API keys. Asserts the report contract so README
// claims cannot silently drift from the code.
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { diffHtml, diffMarkdown, diffTraces, inspectTrace, parseTrace, verifyTrace } from "../dist/src/index.js";

const out = process.argv[2] ?? "demo-report.html";
const base = parseTrace(readFileSync("examples/fixtures/baseline.jsonl", "utf8"));
const cand = parseTrace(readFileSync("examples/fixtures/fatal-drift.jsonl", "utf8"));
const diff = diffTraces(base, cand);
const html = diffHtml(diff, base, cand, {
  baselineLabel: "examples/fixtures/baseline.jsonl",
  candidateLabel: "examples/fixtures/fatal-drift.jsonl",
});
for (const marker of ["FIRST FORK", "Content-Security-Policy", 'id="q"', 'id="hide-same"', 'id="f-write"', 'id="f-fork"', 'id="jump-fork"', "prefers-color-scheme"]) {
  assert.ok(html.includes(marker), `report missing ${marker}`);
}
assert.ok(!/src="http|href="http/.test(html), "report must not load external assets");
assert.equal(verifyTrace(base).ok, true);
writeFileSync(out, html);
console.log(diffMarkdown(diff, "baseline.jsonl", "fatal-drift.jsonl"));
console.log(`inspect baseline: ${JSON.stringify(inspectTrace(base).byKind)} events=${inspectTrace(base).events}`);
console.log(`HTML report: ${out} (${(html.length / 1024).toFixed(1)} KiB, self-contained)`);
console.log(`verdict=${diff.verdict} firstFork=${diff.firstFork} (expected fatal-drift at the write_file step)`);
