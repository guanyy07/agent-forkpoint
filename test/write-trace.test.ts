import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, statSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTrace, readTrace, writeTrace } from "../src/index.js";
import type { Trace, TraceEvent } from "../src/index.js";

function trace(traceId = "t", request: unknown = {}): Trace {
  const event: TraceEvent = {
    type: "event", seq: 0, kind: "mcp", tool: "read_file", matchKey: "k0",
    occurrence: 0, request, response: {}, status: "ok", durationMs: 1,
  };
  return {
    header: { type: "header", schemaVersion: 2, traceId, createdAt: "2026-12-31" },
    events: [event],
  };
}

test("writeTrace: creates parent directories (README quickstart path works fresh)", () => {
  const dir = mkdtempSync(join(tmpdir(), "forkpoint-write-"));
  const path = join(dir, "traces", "nested", "baseline.jsonl");
  writeTrace(path, trace());
  assert.equal(readTrace(path).header.traceId, "t");
  assert.deepEqual(readdirSync(join(dir, "traces", "nested")), ["baseline.jsonl"],
    "no temp file left behind");
});

test("writeTrace: atomic overwrite preserves symlink and permission bits", () => {
  const dir = mkdtempSync(join(tmpdir(), "forkpoint-write-"));
  const real = join(dir, "real-baseline.jsonl");
  writeFileSync(real, "stale\n");
  chmodSync(real, 0o640);
  const link = join(dir, "baseline.jsonl");
  symlinkSync(real, link);

  writeTrace(link, trace("fresh"));
  assert.ok(lstatSync(link).isSymbolicLink(), "symlink preserved");
  assert.equal(parseTrace(readFileSync(real, "utf8")).header.traceId, "fresh");
  assert.equal(statSync(real).mode & 0o777, 0o640, "existing mode preserved");
  assert.deepEqual(readdirSync(dir).sort(), ["baseline.jsonl", "real-baseline.jsonl"],
    "no temp file left behind");
});

test("writeTrace: a serialization failure leaves the previous baseline intact", () => {
  const dir = mkdtempSync(join(tmpdir(), "forkpoint-write-"));
  const path = join(dir, "baseline.jsonl");
  writeTrace(path, trace("good"));
  const before = readFileSync(path, "utf8");

  const circular: Record<string, unknown> = {};
  circular["self"] = circular;
  assert.throws(() => writeTrace(path, trace("bad", circular)));
  assert.equal(readFileSync(path, "utf8"), before, "baseline untouched");
  assert.deepEqual(readdirSync(dir), ["baseline.jsonl"], "no temp file left behind");
});
