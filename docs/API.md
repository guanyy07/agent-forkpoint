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
  `migrateTrace`, `TraceWriter`. `writeTrace` writes atomically (temp +
  fsync + rename; symlinks and permission bits preserved, same as the
  CLI writes below) and creates parent directories as needed, so an
  interrupted write never truncates the previous baseline.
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
- `firstDivergence(diff, a, b)` → `FirstDivergence | null` (step,
  status, severity, attribution, differingPaths, sharedPrefix,
  downstreamDrift, verdict, redacted snippets) and
  `formatFirstDivergence(diff, a, b, aName?, bName?)` — the
  `forkpoint fork` / `diff --first-divergence` report. Additive in
  0.4.0; attribution values may gain members, never change meaning.
- `diffMarkdown`, `diffHtml(diff, a, b, opts?)` — output *content* may
  improve in minor releases; both always escape cassette-controlled
  text, `diffHtml` is always a single self-contained file (no external
  assets, CSP `default-src 'none'`), re-redacts displayed details, and
  stays readable with JS disabled (filters/search/jump-to-first-fork
  are progressive enhancement). `DiffHtmlOptions`: `title`,
  `baselineLabel`, `candidateLabel`, `maxRows`, `theme`, `writeTools`
  (additive in 0.5.0; drives the write-operation filter/badge).
- `diffJunit(report, opts?)` (additive in 0.5.0) — JUnit XML projection
  of the frozen `diffReport` shape, never a second verdict computation.
  `DiffJunitOptions`: `failOn` (`"fatal" | "warn" | "never"`, default
  `"fatal"`, same semantics as CLI `--fail-on`), `suiteName`,
  `baselineLabel`, `candidateLabel`. Contract: one entry = one
  testcase, stable name/classname (no step/timestamp/hash); drift
  at/above `failOn` is a `<failure>`, drift below it a passing testcase
  with `<system-out>` detail (never `<skipped>`), so failures exist
  exactly when the CLI gate exits 1; `errors`/`skipped` are 0, `time`
  is 0, counts are derived from the emitted nodes, XML-1.0-illegal
  characters become U+FFFD, and no request/response bodies appear.
- `diffGithubAnnotations(report, opts?)` (additive in 0.5.0) — GitHub
  Actions workflow-command annotations (`::error` / `::warning` /
  `::notice`, one per drifted entry) projecting the frozen
  `diffReport` shape. `DiffGithubOptions`: `failOn` (default
  `"fatal"`, same semantics as CLI `--fail-on`), `baselineLabel`,
  `candidateLabel`, `maxAnnotations` (default
  `GITHUB_ANNOTATION_CAP` = 20; first fork and gated entries kept
  first, overflow summarized in one extra annotation, never dropped
  silently). Contract: `::error` exists exactly when the CLI gate
  exits 1 under the same `failOn`, below-gate drift is `::warning`,
  identical is a single `::notice`, no `file=`/`line=` properties
  (cassette steps are not source lines), no request/response bodies,
  and every cassette/caller string is workflow-command escaped
  (`%`/CR/LF, plus `:`/`,` in properties) so crafted text cannot
  forge a command.
- `diffSarif(report, opts?)` (additive in 0.5.0) — SARIF 2.1.0
  projection of the frozen `diffReport` shape for code-scanning
  consumers (GitHub code scanning via `upload-sarif`, other SARIF
  ingesters). `DiffSarifOptions`: `failOn` (default `"fatal"`, same
  semantics as CLI `--fail-on`), `baselineLabel`, `candidateLabel`
  (artifact URI for results; repo-relative displays best),
  `toolVersion` (semver, stamped as `semanticVersion`), `category`
  (`automationDetails.id`; one per distinct diff). Contract: one
  result per drifted entry, `ruleId` per drift status
  (`forkpoint/arg-drift` etc.), level `"error"` exactly when the
  CLI gate exits 1 under the same `failOn`, below-gate drift
  `"warning"`, identical is empty `results` (an empty upload closes
  prior alerts under the category), results anchor to the whole
  candidate cassette (region line 1 — cassette steps are not source
  lines; step/label/paths ride in message + `properties`),
  `partialFingerprints` exclude absolute step and labels so
  unrelated insertions/renames do not reopen alerts (identical
  drift occurrences stay distinct), no `security-severity`, no
  request/response bodies, cassette/caller strings sanitized
  (controls neutralized, lone surrogates U+FFFD, URI segments
  percent-encoded).
- `diffReport(diff, a, b)` — JSON-serializable verdict + inspections +
  entries (no request/response bodies). **Shape frozen**: top-level
  keys are exactly `verdict / firstFork / summary / tokenDeltaPct /
  baseline / candidate / entries`; entry keys are drawn only from
  `status / severity / label / aIndex / bIndex / differingPaths /
  downstream`. A contract test pins this; new fields need a major bump
  or a new function, never silent shape drift. `diffHtml` embeds this
  report (≤64 KiB) with a copy button — same shape as `diff --json`.
- `inspectTrace(trace)` → `TraceInspection` aggregates;
  `verifyTrace(trace)` / `verifyTraceText(text)` → `VerifyResult`
  (secret-shaped values + un-redacted secret-named keys; findings
  never echo values; unparseable text throws).
- `matrixReport`, `matrixMarkdown`, `matrixHtml` — warn-only by
  default is a frozen product decision, not an implementation detail.
- `matrixJunit(rows, opts?)` (additive in 0.5.0) — JUnit XML
  projection of `matrixReport` rows, same dialect as `diffJunit`:
  one testsuite, one testcase per variant (name = variant label,
  classname `agent-forkpoint.matrix`). `MatrixJunitOptions`:
  `failOn` (default `"never"` — the matrix warn-only default, unlike
  diff's `"fatal"`), `suiteName`, `baselineLabel`, `candidateLabels`
  (path per label, detail only, never testcase identity). Contract:
  variants at/above `failOn` are `<failure>`s, drifted variants
  below it passing testcases with `<system-out>` detail (never
  `<skipped>`), so failures exist exactly when
  `matrix --fail-on <same>` exits 1 — zero by default; first fork,
  drift steps and tokens/Δ tokens ride in the detail;
  `errors`/`skipped` are 0, `time` is 0, counts derive from the
  emitted nodes, XML-1.0-illegal characters become U+FFFD, and no
  request/response bodies appear. Not yet exercised inside a real
  GitLab/Jenkins instance (validated against a strict XML parser
  and the documented JUnit shape only).
- `matrixGithubAnnotations(rows, opts?)` (additive in 0.5.0) — GitHub
  Actions annotations for matrix rows, same dialect as
  `diffGithubAnnotations`: one annotation per drifted variant.
  `MatrixGithubOptions`: `failOn` (default `"never"` — the matrix
  warn-only default), `baselineLabel`, `candidateLabels`,
  `maxAnnotations`. Contract: `::error` exactly when
  `matrix --fail-on <same>` exits 1 (never by default), drifted
  variants below the gate are `::warning`, all-identical/empty is a
  single `::notice`, overflow summarized, same escaping. Neither
  annotation reporter has been rendered inside a real GitHub Actions
  run yet (documented workflow-command syntax + tests only).
- `matrixSarif(rows, opts?)` (additive in 0.5.0) — SARIF 2.1.0
  projection of `matrixReport` rows, same dialect as `diffSarif`:
  one result per drifted variant under rule
  `forkpoint/matrix-variant-drift`, artifact URI from
  `candidateLabels` per variant. `MatrixSarifOptions`: `failOn`
  (default `"never"` — the matrix warn-only default),
  `baselineLabel`, `candidateLabels`, `toolVersion`, `category`.
  Contract: level `"error"` exactly when `matrix --fail-on <same>`
  exits 1 (never by default), drifted variants below the gate are
  `"warning"`, all-identical/empty is empty `results`, variant
  label is the fingerprint identity, first fork / drift steps /
  tokens ride in the message and `properties`. Neither SARIF
  reporter has been uploaded to a real GitHub code-scanning
  instance yet (documented SARIF support subset + tests only).
- `FlightRecorder#wrapTool(name, fn, opts?)` / `#wrapLlm(fn, opts?)`
  adapters for non-MCP tools / plain LLM functions; same fail-closed
  replay semantics as `tool()` / `llm()`.

## Stable: CLI & Action

- Commands `fork / diff / inspect / verify / accept / migrate /
  matrix / export-otel`, plus `--version`/`-v` and `<command> --help` (exit 0).
  Writes (`accept`, `migrate`, `--html`) are atomic (temp + fsync +
  rename; symlinks and permission bits preserved) so an interrupted
  run never leaves a half-written baseline.
  `diff --json|--write-tools a,b` (`--json`+`--md` is a usage error),
  `diff --junit out.xml` (atomic write, refuses to overwrite an input
  trace or share the `--html` path; alone it suppresses the Markdown
  stdout like `--html` does),
  `diff --github` / `matrix --github` (GitHub Actions annotations on
  stdout; `--github` + `--json`/`--md`/`--first-divergence` is a
  usage error, `--html`/`--junit` files write alongside; exit code
  is still the `--fail-on` gate),
  `diff --sarif out.sarif` / `matrix --sarif out.sarif` (SARIF 2.1.0
  file for code scanning; atomic write, refuses to overwrite an
  input trace or share the `--html`/`--junit` path, all clobber
  checks before any write; alone it suppresses the Markdown stdout
  like `--junit`, `--json`/`--github` still print alongside; level
  `"error"` exactly when the `--fail-on` gate exits 1),
  `inspect --json`, `matrix --html out.html` / `matrix --junit out.xml`
  (all refuse to overwrite any input trace or share one output path;
  duplicate labels rejected; `--junit` alone suppresses the Markdown
  stdout like `--html`, `--json` still prints alongside it),
  `export-otel <trace> [--service name] [--out file]` (OTLP/JSON spans
  via library `traceToOtlp`; request/response bodies never exported;
  stdout when `--out` is omitted), `accept [--allow-secrets]`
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
  `stripNoise`/`prepare` accept `{ semantic: true }`: the value is user
  semantics (MCP tool arguments/results, tool schemas), so top-level
  noise-named keys (`id`, `timestamp`, …) and `__`-prefixed keys are
  kept and only explicit `ignorePaths` are stripped. The recorder uses
  it for `mcp` events and tool schemas; LLM envelopes keep the default
  noise stripping.
- `aggregateSSE` also returns `toolCalls` (OpenAI Chat `delta.tool_calls` /
  legacy `function_call`, OpenAI Responses `function_call` /
  `custom_tool_call` items, Anthropic `tool_use` blocks, Gemini
  `functionCall` parts; name + concatenated arguments, provider ids
  dropped) and aggregates content/refusal, finish reason and token
  usage for all four recorded endpoint families (reasoning/thought
  deltas excluded). Diff compares them semantically (arguments as
  parsed JSON when possible); a legacy aggregate without the field is
  compared without it, never false-flagged. `SseToolCall` is exported.
- `wrapFetch` endpoint matching is path-segment anchored (a REST URL
  containing `messages` passes through untouched) and covers Gemini
  `generateContent`/`streamGenerateContent?alt=sse`. Replay preserves
  recorded status, safe headers and non-JSON bodies verbatim; 204/205/
  304 replay bodyless. Non-string request bodies on LLM endpoints throw
  before any live call instead of fingerprint-colliding.
- `matrixHtml` is interactive like `diffHtml` (search, click-to-sort,
  theme toggle, verdict counts) under the same self-contained/CSP rules;
  `diffHtml` gains expand/collapse-all-details, write-operation and
  fork-state filters, and jump-to-first-fork.

## Deprecation policy

1. Announce in CHANGELOG + README, keep working for at least one minor
   release with a runtime warning where feasible.
2. Remove only in a major release.
3. Cassette readers never drop a schema version in a minor release.

## Stability contract (error / timeout / concurrency semantics)

- **Live-call errors**: sync throws and non-Error rejections from
  `tool()`/`llm()`/`wrapTool`/`wrapLlm` functions are recorded as
  `status: "error"` (AbortError/TimeoutError as `"aborted"`) and the
  original thrown value is rethrown unchanged.
- **Recording failure after live success** (e.g. circular response):
  throws a distinct `[forkpoint] live … call succeeded but recording
  it failed … do not retry blindly` error — a completed side effect is
  never masked as an ordinary failure, and no half-recorded event is
  left behind. Recording an error never masks the original error.
- **Timeout / interrupt** (`CallOptions.signal` / `timeoutMs`):
  pre-aborted signal throws before anything runs — no live call, no
  baseline consumption, no event, no seq burned. Mid-call abort/timeout
  records `status: "aborted"` exactly once and throws
  AbortError/TimeoutError; late live settlement is swallowed (no
  double record, no unhandled rejection). The recorder cannot cancel a
  function that ignores the signal — pass it into the function.
- **Reference isolation**: replayed results and interceptor copies are
  deep copies; mutating them cannot rewrite the baseline cassette, the
  candidate trace, or the recorded event.
- **Packaging**: `npm run smoke:pack` packs the publish tarball,
  installs it into a clean directory, and verifies the export surface,
  record→replay, exception blocking (drifted write never executes),
  and the `forkpoint` bin. CI runs it on Node 20/22.

## Not yet stable

- `RecorderOptions.interceptors` — experimental hooks. `onEvent`
  observer (redacted deep copies, errors swallowed with one warning,
  not awaited) and veto-only `onRequest` guard (awaited in
  registration order before live execution or baseline consumption;
  `{ deny: string }`, a throw, an `interceptorTimeoutMs` timeout
  (default 5000), or any other verdict denies the call with
  `InterceptorDeniedError` and records a `status: "denied"` event —
  no `allow` verdict exists, guards cannot transform calls or turn a
  replay miss live; the guard view is the redacted request, so guards
  decide on structure/identity, not secret values; a denial is a
  recorded step, so occurrence advances and an identical retry in
  strict-replay misses rather than silently resyncing). Shape may
  change in minor releases. Cassettes containing `denied` events need
  a reader that knows the status; older readers reject them loudly
  at parse time instead of misreading them.
- Snapshot providers (Phase 3, evidence-gated).
