# Changelog

## 0.3.0 — unreleased (Roadmap Phase 2.1: concurrency determinism)

- Cassette schema v2: `seq`/`startSeq` is start order, `endSeq` is
  completion order, header carries `seqSemantics`. v1 cassettes still
  read/replay; `forkpoint migrate` upgrades with semantics annotated
  (seq meaning is never redefined in place). Future schema versions fail
  with an upgrade hint instead of a cryptic crash.
- Replay matches exact occurrence, not completion queue order: identical
  parallel calls completing out of order no longer swap responses
  (including in legacy v1 cassettes).
- Explicit call identity: `recorder.tool/llm(..., { callId, parentId,
  attempt, parallelGroupId })`, uniqueness scope `(parentId, callId,
  attempt)`, retries auto-increment attempt. Identity hit with drifted
  arguments fails closed; unknown identity in an identity baseline fails
  closed; legacy no-identity baselines fall back to occurrence matching.
  `wrapMcpClient` accepts an `identity(name, args)` extractor.
- `recorder.scope(parentId, fn, { parallel })` via AsyncLocalStorage.
- Diff: identity alignment before label LCS; new `order-drift` status
  (warn) for reordered matched calls, exempt only inside explicitly
  marked parallel groups.
- Property test: 100 shuffled-completion parallel runs replay identically.
- Design review (Gemini) adopted: no silent seq redefinition, no
  auto-generated callIds, no blanket sibling-reorder exemption.

## 0.2.0 — unreleased (Roadmap Phase 1)

- Real-SDK smoke tests: `openai` 7.83.0, `@anthropic-ai/sdk` 1.25.0,
  `@modelcontextprotocol/sdk` 1.32.3 (devDependencies only) against local
  mocks / InMemoryTransport; record → replay, streaming, frozen write
  fail-closed, keys never in cassette.
- `wrapMcpClient` now uses a Proxy: prototype methods of class-instance
  MCP clients (ping, listResources, …) are preserved.
- GitHub Action (`action.yml`): composite, pre-bundled CLI, step summary,
  sticky PR comment (update-in-place, truncated safely), fork-PR
  read-only degradation, exit codes 0/1/2 propagated after commenting.
- CI workflow (Node 20/22) + Action self-test with fixture cassettes;
  bundle freshness check.
- `docs/ROADMAP.md`: phased plan to v1.0 with design-review amendments.

## 0.1.0 — unreleased MVP

- `FlightRecorder` with `record` / `strict-replay` / `frozen-tools` / `mock-llm` modes.
- `wrapFetch` interception for OpenAI-compatible / Anthropic endpoints (incl. SSE aggregation + synthesized replay); non-LLM requests pass through.
- `wrapMcpClient` freezing `callTool`, hashing `listTools` schemas into the cassette header.
- JSONL cassette format (schemaVersion 1), canonical fingerprints + occurrence queues, stable distinguishing redaction, fail-closed replay misses with candidate diffs.
- Trajectory diff: LCS alignment, first-fork localization, downstream cascade marking, write-drift FATAL, Markdown + single-file HTML reports.
- CLI: `diff` / `inspect` / `verify` / `accept` with exit codes 0/1/2.
- 15 tests, runnable demo (`npm run demo`).
