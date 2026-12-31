# API stability — agent-forkpoint

Status as of **0.4.0**: the surface below is **frozen for the 1.0 line**.
Breaking changes to anything marked *stable* require a major version bump;
additive changes (new optional fields/options) are minor. Anything not
listed here is internal and may change in any release.

## Stable: recording & replay

- `new FlightRecorder(options: RecorderOptions)`
- `FlightRecorder#llm(...)`, `#tool(...)`, `#scope(parentId, fn, opts?)`,
  `#trace()`, `#flush(...)`
- `wrapFetch(recorder, fetchFn)`, `wrapMcpClient(recorder, client)`
- `ReplayMissError` (with `.candidates`)
- Modes: `"record" | "strict-replay" | "frozen-tools" | "mock-llm"`.
  Semantics are frozen: strict-replay never touches the network;
  frozen-tools calls the live LLM but never a live tool; a replay miss
  on a write tool always fails closed.
- `RecorderOptions` / `CallOptions` fields: existing names and defaults
  frozen; new fields only as optional additions.

## Stable: cassette format

- JSONL, header line + one event per line. Schema **v1 and v2** are read
  forever; writers emit v2. `seq` semantics are versioned, never
  redefined in place (see `TraceHeader`).
- `parseTrace(text, opts?)`, `serializeTrace`, `readTrace`, `writeTrace`,
  `migrateTrace`, `TraceWriter`.
- `ParseTraceOptions` ceilings (`maxEvents`, `maxLineBytes`,
  `maxTotalBytes`) may be *raised* in minor releases, never lowered
  below the 0.4.0 defaults (1M events / 16 MiB line / 256 MiB total)
  without a major bump.
- Unknown extra fields in header/events are preserved on round-trip and
  ignored by readers (forward compatibility).

## Stable: diff & matrix

- `diffTraces(a, b, opts?)` → `TraceDiff` (`entries`, `firstFork`,
  `verdict`, `summary`, `tokenDeltaPct`). `DiffStatus` / `Severity`
  string unions may gain members in minor releases; existing members
  never change meaning. `verdict` values are frozen.
- `diffMarkdown`, `diffHtml` — output *content* may improve in minor
  releases; both always escape cassette-controlled text.
- `matrixReport`, `matrixMarkdown` — warn-only by default is a frozen
  product decision, not an implementation detail.

## Stable: CLI & Action

- Commands `diff / inspect / verify / accept / migrate / matrix`.
- Exit codes: `0` ok/identical, `1` drift at/above `--fail-on` (or
  secrets found for `verify`), `2` usage/IO error. Unknown flags and
  bad enum values are usage errors (exit 2) — a typo must never
  silently weaken a CI gate.
- GitHub Action inputs `baseline / candidate / fail-on / comment /
  token` and the `verdict` output. Plain `pull_request` only, never
  `pull_request_target`.

## Stable: helpers

- `canonical`, `fingerprint`, `redactValue`, `stripNoise`, `prepare`,
  `aggregateSSE`, `scanSecrets`, `captureGitFingerprint`.
- Redaction placeholder format `[REDACTED:<8 hex>]` is frozen (it is
  baked into recorded cassettes' match keys). New secret *patterns*
  may be added in minor releases; removing one is a major bump.
- `canonical`/`redactValue`/`stripNoise` reject circular structures
  and nesting deeper than 256 levels with a thrown `Error`.

## Deprecation policy

1. Announce in CHANGELOG + README, keep working for at least one minor
   release with a runtime warning where feasible.
2. Remove only in a major release.
3. Cassette readers never drop a schema version in a minor release.

## Not yet stable

- Plugin/interceptor SPI (roadmap Phase 5, evidence-gated) — does not
  exist yet; when it lands it starts as experimental.
- Snapshot providers (Phase 3, evidence-gated).
