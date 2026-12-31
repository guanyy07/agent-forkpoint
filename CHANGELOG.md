# Changelog

## 0.1.0 — unreleased MVP

- `FlightRecorder` with `record` / `strict-replay` / `frozen-tools` / `mock-llm` modes.
- `wrapFetch` interception for OpenAI-compatible / Anthropic endpoints (incl. SSE aggregation + synthesized replay); non-LLM requests pass through.
- `wrapMcpClient` freezing `callTool`, hashing `listTools` schemas into the cassette header.
- JSONL cassette format (schemaVersion 1), canonical fingerprints + occurrence queues, stable distinguishing redaction, fail-closed replay misses with candidate diffs.
- Trajectory diff: LCS alignment, first-fork localization, downstream cascade marking, write-drift FATAL, Markdown + single-file HTML reports.
- CLI: `diff` / `inspect` / `verify` / `accept` with exit codes 0/1/2.
- 15 tests, runnable demo (`npm run demo`).
