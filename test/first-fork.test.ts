import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  diffTraces, firstDivergence, formatFirstDivergence,
} from "../src/index.js";
import type { Trace, TraceEvent } from "../src/index.js";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.js");
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "../../examples/fixtures");

function ev(partial: Partial<TraceEvent> = {}): TraceEvent {
  const base: TraceEvent = {
    type: "event", seq: 0, kind: "mcp", tool: "search", matchKey: "k0",
    occurrence: 0, request: {}, response: {}, status: "ok", durationMs: 1,
  };
  const merged = { ...base, ...partial };
  if (merged.kind === "llm") delete merged.tool;
  return merged;
}
function trace(events: TraceEvent[]): Trace {
  return {
    header: { type: "header", schemaVersion: 2, traceId: "t", createdAt: "2026-12-31" },
    events,
  };
}
const runCli = (args: string[]) =>
  spawnSync("node", [CLI, ...args], { encoding: "utf8" });

test("firstDivergence: tool-call drift attribution, shared prefix, cascade count", () => {
  const a = trace([
    ev({ seq: 0, kind: "llm", model: "m1", request: { messages: ["hi"] }, response: { text: "plan" } }),
    ev({ seq: 1, matchKey: "k1", request: { q: "tokyo" }, response: { hits: [1] } }),
    ev({ seq: 2, tool: "write_file", matchKey: "k2", request: { path: "a.txt" }, response: { ok: true } }),
    ev({ seq: 3, tool: "write_file", matchKey: "k3", request: { path: "c.txt" }, response: { ok: true } }),
  ]);
  const b = trace([
    a.events[0]!, a.events[1]!,
    ev({ seq: 2, tool: "write_file", matchKey: "k2", request: { path: "b.txt" }, response: { ok: true } }),
    ev({ seq: 3, tool: "write_file", matchKey: "k3", request: { path: "d.txt" }, response: { ok: true } }),
  ]);
  const fork = firstDivergence(diffTraces(a, b), a, b)!;
  assert.equal(fork.step, 2);
  assert.equal(fork.attribution, "tool-call-drift");
  assert.equal(fork.severity, "fatal");
  assert.equal(fork.sharedPrefix, 2);
  assert.equal(fork.downstreamDrift, 1);
  assert.deepEqual(fork.differingPaths, ["path"]);
  assert.match(fork.baseline!, /a\.txt/);
  assert.match(fork.candidate!, /b\.txt/);
  const text = formatFirstDivergence(diffTraces(a, b), a, b);
  assert.match(text, /First fork at step 2/);
  assert.match(text, /changed its mind/);
});

test("firstDivergence: request drift vs output drift vs identical", () => {
  const base = trace([ev({
    seq: 0, kind: "llm", model: "m1",
    request: { messages: ["hi"] }, response: { text: "hello" },
  })]);
  const reqDrift = trace([ev({
    seq: 0, kind: "llm", model: "m1",
    request: { messages: ["bye"] }, response: { text: "hello" },
  })]);
  assert.equal(firstDivergence(diffTraces(base, reqDrift), base, reqDrift)!.attribution,
    "request-drift");
  const outDrift = trace([ev({
    seq: 0, kind: "llm", model: "m1",
    request: { messages: ["hi"] }, response: { text: "goodbye" },
  })]);
  const fork = firstDivergence(diffTraces(base, outDrift), base, outDrift)!;
  assert.equal(fork.attribution, "output-drift");
  assert.match(fork.candidate!, /goodbye/);
  assert.equal(firstDivergence(diffTraces(base, base), base, base), null);
  assert.match(formatFirstDivergence(diffTraces(base, base), base, base), /No fork/);
});

test("firstDivergence: secrets in snippets are redacted, escapes neutralised", () => {
  const a = trace([ev({ seq: 0, tool: "write_file", request: { path: "a", apiKey: "sk-live-1234567890" } })]);
  const b = trace([ev({ seq: 0, tool: "write_file", request: { path: "b\u001b[31m", apiKey: "sk-live-0987654321" } })]);
  const fork = firstDivergence(diffTraces(a, b), a, b)!;
  assert.doesNotMatch(fork.baseline!, /sk-live/);
  assert.doesNotMatch(fork.candidate!, /sk-live|\u001b/);
});

test("CLI fork / diff --first-divergence: exit codes and JSON shape", () => {
  const fatal = runCli(["fork", join(FIXTURES, "baseline.jsonl"), join(FIXTURES, "fatal-drift.jsonl")]);
  assert.equal(fatal.status, 1);
  assert.match(fatal.stdout, /First fork at step 2: mcp:write_file/);
  const same = runCli(["diff", join(FIXTURES, "baseline.jsonl"), join(FIXTURES, "identical.jsonl"),
    "--first-divergence"]);
  assert.equal(same.status, 0);
  assert.match(same.stdout, /No fork/);
  const json = runCli(["fork", join(FIXTURES, "baseline.jsonl"), join(FIXTURES, "fatal-drift.jsonl"),
    "--json", "--fail-on", "never"]);
  assert.equal(json.status, 0);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.firstDivergence.attribution, "tool-call-drift");
  assert.equal(parsed.firstDivergence.step, 2);
  // --md with first-only is a usage error, not a silent downgrade.
  assert.equal(runCli(["diff", join(FIXTURES, "baseline.jsonl"),
    join(FIXTURES, "fatal-drift.jsonl"), "--first-fork", "--md"]).status, 2);
});
