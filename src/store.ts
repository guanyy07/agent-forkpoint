import {
  appendFileSync, chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync,
  writeFileSync, writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import type { Trace, TraceEvent, TraceHeader } from "./types.js";

export function serializeTrace(trace: Trace): string {
  // Seq order on disk, always: consumers (diff above all) read file
  // order as trajectory order, and a completion-ordered in-memory list
  // must not leak that ambiguity into the cassette.
  const events = [...trace.events].sort((x, y) => x.seq - y.seq);
  return [JSON.stringify(trace.header), ...events.map((e) => JSON.stringify(e))].join("\n") + "\n";
}

/** Resource ceilings for untrusted cassettes (cassette-as-attack-surface). */
export interface ParseTraceOptions {
  /** Max events accepted. Default 1_000_000. */
  maxEvents?: number;
  /** Max bytes per JSONL line. Default 16 MiB. */
  maxLineBytes?: number;
  /** Max total input bytes. Default 256 MiB. */
  maxTotalBytes?: number;
}

const KINDS = new Set(["llm", "mcp", "http"]);
const STATUSES = new Set(["ok", "error", "aborted", "denied"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
function nonNegInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}
function optString(v: unknown): boolean {
  return v === undefined || (typeof v === "string" && v.length <= 4096);
}

export function parseTrace(text: string, opts: ParseTraceOptions = {}): Trace {
  const maxEvents = opts.maxEvents ?? 1_000_000;
  const maxLineBytes = opts.maxLineBytes ?? 16 * 1024 * 1024;
  const maxTotalBytes = opts.maxTotalBytes ?? 256 * 1024 * 1024;
  if (Buffer.byteLength(text, "utf8") > maxTotalBytes) {
    throw new Error(`trace exceeds ${maxTotalBytes} bytes (refusing to parse; raise maxTotalBytes if this is a legit long run)`);
  }
  const rawLines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const lines: Array<{ text: string; lineNo: number }> = [];
  rawLines.forEach((l, i) => { if (l.trim().length > 0) lines.push({ text: l, lineNo: i + 1 }); });
  if (lines.length === 0) throw new Error("empty trace");
  if (lines.length - 1 > maxEvents) {
    throw new Error(`trace has ${lines.length - 1} events, over the ${maxEvents} ceiling (raise maxEvents if legit)`);
  }
  const parseLine = (l: { text: string; lineNo: number }): unknown => {
    if (Buffer.byteLength(l.text, "utf8") > maxLineBytes) {
      throw new Error(`line ${l.lineNo} exceeds ${maxLineBytes} bytes (refusing to parse)`);
    }
    try { return JSON.parse(l.text); }
    catch { throw new Error(`invalid JSON at line ${l.lineNo}`); }
  };

  const headerRaw = parseLine(lines[0]!);
  if (!isPlainObject(headerRaw) || headerRaw["type"] !== "header") {
    throw new Error("invalid trace header (expected type \"header\")");
  }
  const header = headerRaw as unknown as TraceHeader;
  if (header.schemaVersion !== 1 && header.schemaVersion !== 2) {
    throw new Error(
      `unsupported trace schemaVersion ${String(header.schemaVersion)} ` +
      `(this forkpoint reads 1-2; upgrade agent-forkpoint to read this cassette)`);
  }
  if (typeof header.traceId !== "string" || header.traceId.length === 0 || header.traceId.length > 4096 ||
      typeof header.createdAt !== "string" || header.createdAt.length > 4096 ||
      !optString(header.toolSchemasHash) || !optString(header.systemPromptHash) ||
      !optString(header.gitSha) || !optString(header.dirtyTreeHash) ||
      (header.seqSemantics !== undefined && header.seqSemantics !== "start" && header.seqSemantics !== "completion")) {
    throw new Error("invalid trace header fields (traceId/createdAt must be strings)");
  }

  const events = lines.slice(1).map((l) => {
    const raw = parseLine(l);
    const bad = (): never => { throw new Error(`invalid event at line ${l.lineNo}`); };
    if (!isPlainObject(raw)) bad();
    const e = raw as unknown as TraceEvent;
    if (e.type !== "event" || typeof e.matchKey !== "string" || e.matchKey.length === 0 || e.matchKey.length > 4096 ||
        !nonNegInt(e.seq) ||
        (e.startSeq !== undefined && !nonNegInt(e.startSeq)) ||
        (e.endSeq !== undefined && !nonNegInt(e.endSeq)) ||
        typeof e.kind !== "string" || !KINDS.has(e.kind) ||
        !STATUSES.has(e.status) ||
        !nonNegInt(e.occurrence) ||
        typeof e.durationMs !== "number" || !Number.isFinite(e.durationMs) || e.durationMs < 0 ||
        !optString(e.tool) || !optString(e.model) || !optString(e.callId) ||
        !optString(e.parentId) || !optString(e.parallelGroupId) ||
        (e.attempt !== undefined && !nonNegInt(e.attempt)) ||
        (e.usage !== undefined && (!isPlainObject(e.usage) ||
          (e.usage.inputTokens !== undefined && !nonNegInt(e.usage.inputTokens)) ||
          (e.usage.outputTokens !== undefined && !nonNegInt(e.usage.outputTokens)))) ||
        !("request" in e) || !("response" in e)) {
      bad();
    }
    return e;
  });
  // Uniqueness invariants the recorder guarantees and replay relies on.
  // A hand-edited or corrupted cassette violating them would otherwise
  // replay ambiguously (two events claiming one seq / one occurrence /
  // one identity — whichever the index kept last wins, silently).
  const seenSeq = new Set<number>();
  const seenStart = new Set<number>();
  const seenEnd = new Set<number>();
  const seenOccurrence = new Set<string>();
  const seenIdentity = new Set<string>();
  for (const e of events) {
    if (seenSeq.has(e.seq)) throw new Error(`duplicate seq ${e.seq} in trace (corrupt cassette)`);
    seenSeq.add(e.seq);
    if (e.startSeq !== undefined) {
      if (seenStart.has(e.startSeq)) throw new Error(`duplicate startSeq ${e.startSeq} in trace (corrupt cassette)`);
      seenStart.add(e.startSeq);
    }
    if (e.endSeq !== undefined) {
      if (seenEnd.has(e.endSeq)) throw new Error(`duplicate endSeq ${e.endSeq} in trace (corrupt cassette)`);
      seenEnd.add(e.endSeq);
    }
    if (e.callId !== undefined) {
      const k = `${e.parentId ?? ""}\0${e.callId}\0${e.attempt ?? 0}`;
      if (seenIdentity.has(k)) {
        throw new Error(`duplicate call identity (parentId=${e.parentId ?? "-"}, callId=${e.callId}, attempt=${e.attempt ?? 0}) in trace (corrupt cassette)`);
      }
      seenIdentity.add(k);
    } else {
      const k = `${e.matchKey}\0${e.occurrence}`;
      if (seenOccurrence.has(k)) {
        throw new Error(`duplicate matchKey+occurrence (${e.matchKey.slice(0, 8)}… #${e.occurrence}) in trace (corrupt cassette)`);
      }
      seenOccurrence.add(k);
    }
  }
  // Normalize to seq order: TraceWriter appends in completion order,
  // so a concurrent run's file is legitimately not seq-sorted. Seq is
  // the trajectory order (start order in v2, completion in v1);
  // file order is not. Sorting restores semantics without dropping data.
  events.sort((x, y) => x.seq - y.seq);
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

/**
 * Crash-safe write: temp file in the destination directory + fsync +
 * atomic rename, so an interrupted write can never leave a half-written
 * baseline or report behind. A symlinked destination stays a symlink
 * (we write through to its target) and existing permission bits are
 * preserved. Internal: shared by writeTrace and the CLI's
 * accept/migrate/--html writes; not part of the public API surface.
 */
export function atomicWriteFile(
  path: string,
  data: string | Buffer,
  opts: { createParents?: boolean } = {},
): void {
  let target = path;
  try {
    if (lstatSync(path).isSymbolicLink()) target = realpathSync(path);
  } catch { /* destination does not exist yet */ }
  const dir = dirname(resolve(target));
  if (opts.createParents) mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(target)}.forkpoint-tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "wx", 0o666);
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    for (let off = 0; off < buf.length;) off += writeSync(fd, buf, off, buf.length - off);
    fsyncSync(fd);
    closeSync(fd); fd = undefined;
    try { chmodSync(tmp, statSync(target).mode & 0o777); } catch { /* new file: keep default mode */ }
    renameSync(tmp, target);
  } catch (err) {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } }
    try { unlinkSync(tmp); } catch { /* tmp never created */ }
    throw err;
  }
}

/**
 * Write a cassette atomically (temp + fsync + rename; symlinks and
 * permission bits preserved), creating parent directories as needed —
 * the README quickstart's `writeTrace("traces/baseline.jsonl", ...)`
 * works in a fresh checkout, and an interrupted write leaves the
 * previous baseline intact instead of a truncated one.
 */
export function writeTrace(path: string, trace: Trace): void {
  atomicWriteFile(path, serializeTrace(trace), { createParents: true });
}

export function readTrace(path: string, opts: ParseTraceOptions = {}): Trace {
  const maxTotalBytes = opts.maxTotalBytes ?? 256 * 1024 * 1024;
  const size = statSync(path).size;
  if (size > maxTotalBytes) {
    throw new Error(`${path} is ${size} bytes, over the ${maxTotalBytes} ceiling (refusing to read)`);
  }
  return parseTrace(readFileSync(path, "utf8"), opts);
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
