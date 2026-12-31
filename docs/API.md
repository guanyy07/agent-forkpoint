# API stability — agent-forkpoint

Status as of **0.4.0**: the surface below is **frozen for the 1.0 line**.
Breaking changes to anything marked *stable* require a major version bump;
additive changes (new optional fields/options) are minor. Anything not
listed here is internal and may change in any release.

## Stable: recording & replay

- `new FlightRecorder(options: RecorderOptions)`
- `FlightRecorder#llm(...)`, `#tool(...)`, `#scope(parentId, fn, opts?)`,
  `#trace()`, `#flush(...)`, `#assertExhausted()`, `#remainingBaseline`
  (replay must consume the whole baseline; an early-stopping agent fails
  the gate instead of passing silently)
- `wrapFetch(recorder, fetchFn)`, `wrapMcpClient(recorder, client)`
- `ReplayMissError` (with `.candidates`)
- Modes: `"record" | "strict-replay" | "frozen-tools" | "mock-llm"`.
  Semantics are frozen: strict-replay never touches the network —
  including MCP `listTools`, served from the recorded `toolSchemas`
  header field (legacy hash-only cassettes fail closed with a re-record
  hint), and unrecorded MCP reads (`listResources`/`listPrompts`/
  `readResource`/`getPrompt`), which refuse instead of going live;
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
- `diffMarkdown`, `diffHtml(diff, a, b, opts?)` — output *content* may
  improve in minor releases; both always escape cassette-controlled
  text, `diffHtml` is always a single self-contained file (no external
  assets, CSP `default-src 'none'`) and re-redacts displayed details.
  `DiffHtmlOptions`: `title`, `baselineLabel`, `candidateLabel`,
  `maxRows`, `theme`.
- `diffReport(diff, a, b)` — JSON-serializable verdict + inspections +
  entries (no request/response bodies).
- `inspectTrace(trace)` → `TraceInspection` aggregates;
  `verifyTrace(trace)` / `verifyTraceText(text)` → `VerifyResult`
  (secret-shaped values + un-redacted secret-named keys; findings
  never echo values; unparseable text throws).
- `matrixReport`, `matrixMarkdown`, `matrixHtml` — warn-only by
  default is a frozen product decision, not an implementation detail.
- `FlightRecorder#wrapTool(name, fn, opts?)` / `#wrapLlm(fn, opts?)`
  adapters for non-MCP tools / plain LLM functions; same fail-closed
  replay semantics as `tool()` / `llm()`.

## Stable: CLI & Action

- Commands `diff / inspect / verify / accept / migrate / matrix`.
  `diff --json|--write-tools a,b` (`--json`+`--md` is a usage error),
  `inspect --json`, `matrix --html out.html` (refuses to overwrite any
  input trace; duplicate labels rejected), `accept [--allow-secrets]`
  (refuses un-redacted secrets, exit 1, baseline untouched),
  `migrate <in> [out]` (explicit `out` is always written, even when the
  input is already v2). Positional arity is exact — extra paths are
  usage errors, never silently ignored. `inspect` neutralizes control
  characters in cassette-controlled names (no terminal-escape injection
  into CI logs).
- Exit codes: `0` ok/identical, `1` drift at/above `--fail-on` (or
  secrets found for `verify`), `2` usage/IO error. Unknown flags and
  bad enum values are usage errors (exit 2) — a typo must never
  silently weaken a CI gate.
- GitHub Action inputs `baseline / candidate / fail-on / comment /
  token` and the `verdict` output. Plain `pull_request` only, never
  `pull_request_target`.

## Stable: helpers

- `canonical`, `fingerprint`, `redactValue`, `stripNoise`, `prepare`,
  `aggregateSSE`, `scanSecrets`, `scanSecretKeys`,
  `captureGitFingerprint`.
- `canonical` distinguishes non-JSON numbers (`NaN`, `±Infinity`, `-0`),
  `Date` and `BigInt` instead of colliding them with `null`/`0`/`{}`;
  non-plain objects (Map/Set/class instances) throw rather than
  canonicalizing to `{}`. Fingerprints of ordinary JSON are unchanged.
- `parseTrace` rejects duplicate `seq`/`startSeq`/`endSeq`, duplicate
  matchKey+occurrence and duplicate call identities as corrupt
  cassettes (the recorder never emits them; replay would be ambiguous).
  Events are normalized to `seq` order on read and on serialize
  (completion-ordered files from concurrent runs stay readable).
- Recorder inputs are validated eagerly: invalid mode, empty/over-long
  `callId`/`parentId`/`parallelGroupId`/`traceId`, and negative or
  fractional `attempt` throw before any counter moves, so the recorder
  never emits a cassette `parseTrace` would refuse. `header()` identity
  (`traceId`/`createdAt`) is stable across `trace()` calls.
- Redaction placeholder format `[REDACTED:<8 hex>]` is frozen (it is
  baked into recorded cassettes' match keys). New secret *patterns*
  may be added in minor releases; removing one is a major bump.
- `canonical`/`redactValue`/`stripNoise` reject circular structures
  and nesting deeper than 256 levels with a thrown `Error`.
- `aggregateSSE` also returns `toolCalls` (OpenAI `delta.tool_calls` /
  legacy `function_call`, Anthropic `tool_use` blocks; name +
  concatenated arguments, provider ids dropped). Diff compares them
  semantically (arguments as parsed JSON when possible); a legacy
  aggregate without the field is compared without it, never
  false-flagged. `SseToolCall` is exported.
- `wrapFetch` endpoint matching is path-segment anchored (a REST URL
  containing `messages` passes through untouched) and covers Gemini
  `generateContent`/`streamGenerateContent?alt=sse`. Replay preserves
  recorded status, safe headers and non-JSON bodies verbatim; 204/205/
  304 replay bodyless. Non-string request bodies on LLM endpoints throw
  before any live call instead of fingerprint-colliding.
- `matrixHtml` is interactive like `diffHtml` (search, click-to-sort,
  theme toggle, verdict counts) under the same self-contained/CSP rules;
  `diffHtml` gains expand/collapse-all-details.

## Deprecation policy

1. Announce in CHANGELOG + README, keep working for at least one minor
   release with a runtime warning where feasible.
2. Remove only in a major release.
3. Cassette readers never drop a schema version in a minor release.

## Not yet stable

- `RecorderOptions.interceptors` / `RecorderInterceptor.onEvent` —
  experimental observer hook (redacted copies, errors swallowed,
  no veto/transform). Shape may change in minor releases.
- Snapshot providers (Phase 3, evidence-gated).
