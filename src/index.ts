export { FlightRecorder, ReplayMissError, wrapFetch, wrapMcpClient } from "./recorder.js";
export type { McpClientLike } from "./recorder.js";
export { diffTraces, diffMarkdown, diffHtml } from "./diff.js";
export type { TraceDiff, DiffEntry, DiffStatus, Severity } from "./diff.js";
export { readTrace, writeTrace, parseTrace, serializeTrace, TraceWriter } from "./store.js";
export { canonical, fingerprint, redactValue, stripNoise, prepare, aggregateSSE, scanSecrets } from "./normalize.js";
export type { Trace, TraceEvent, TraceHeader, RecorderOptions, Mode, EventKind, EventStatus } from "./types.js";
