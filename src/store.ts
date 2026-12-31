import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import type { Trace, TraceEvent, TraceHeader } from "./types.js";

export function serializeTrace(trace: Trace): string {
  return [JSON.stringify(trace.header), ...trace.events.map((e) => JSON.stringify(e))].join("\n") + "\n";
}

export function parseTrace(text: string): Trace {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) throw new Error("empty trace");
  const header = JSON.parse(lines[0]!) as TraceHeader;
  if (header.type !== "header" || header.schemaVersion !== 1) {
    throw new Error("invalid trace header (expected schemaVersion 1)");
  }
  const events = lines.slice(1).map((l, i) => {
    const e = JSON.parse(l) as TraceEvent;
    if (e.type !== "event" || typeof e.matchKey !== "string") throw new Error(`invalid event at line ${i + 2}`);
    return e;
  });
  return { header, events };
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
