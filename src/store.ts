import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import type { Trace, TraceEvent, TraceHeader } from "./types.js";

export function serializeTrace(trace: Trace): string {
  return [JSON.stringify(trace.header), ...trace.events.map((e) => JSON.stringify(e))].join("\n") + "\n";
}

export function parseTrace(text: string): Trace {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) throw new Error("empty trace");
  const header = JSON.parse(lines[0]!) as TraceHeader;
  if (header.type !== "header") throw new Error("invalid trace header (expected type \"header\")");
  if (header.schemaVersion !== 1 && header.schemaVersion !== 2) {
    throw new Error(
      `unsupported trace schemaVersion ${String(header.schemaVersion)} ` +
      `(this forkpoint reads 1-2; upgrade agent-forkpoint to read this cassette)`);
  }
  const events = lines.slice(1).map((l, i) => {
    const e = JSON.parse(l) as TraceEvent;
    if (e.type !== "event" || typeof e.matchKey !== "string" ||
        typeof e.seq !== "number" || typeof e.kind !== "string" ||
        (e.status !== "ok" && e.status !== "error" && e.status !== "aborted")) {
      throw new Error(`invalid event at line ${i + 2}`);
    }
    return e;
  });
  return { header, events };
}

/**
 * v1 → v2 migration. v1 recorded completion order only, so start order is
 * unknowable after the fact: events keep seq as-is, gain endSeq=seq, and
 * the header is annotated seqSemantics:"completion" rather than pretending
 * the order was start order. Occurrence-exact replay works either way.
 */
export function migrateTrace(trace: Trace): Trace {
  if (trace.header.schemaVersion === 2) return trace;
  return {
    header: { ...trace.header, schemaVersion: 2, seqSemantics: "completion" },
    events: trace.events.map((e) => ({ ...e, endSeq: e.endSeq ?? e.seq })),
  };
}

export function writeTrace(path: string, trace: Trace): void {
  writeFileSync(path, serializeTrace(trace));
}

export function readTrace(path: string): Trace {
  return parseTrace(readFileSync(path, "utf8"));
}

/** Append-only JSONL writer: a crash mid-run still leaves a usable trace. */
export class TraceWriter {
  constructor(private path: string, header: TraceHeader) {
    writeFileSync(path, JSON.stringify(header) + "\n");
  }
  append(event: TraceEvent): void {
    appendFileSync(this.path, JSON.stringify(event) + "\n");
  }
}
