# Changelog

## 0.5.0 — unreleased (npm publish pending Trusted Publishing setup; npm latest is 0.4.0)

Post-0.4.0 work (Roadmap Phase 6 hardening and the inspect/verify/report
APIs below) ships in 0.5.0; the published 0.4.0 predates it.

- `wrapFetch` now honors a pre-aborted `AbortSignal`: it never
  forwarded the caller's signal to the recorder (and the streaming
  path never checked it), so an already-cancelled LLM fetch replayed
  successfully in strict-replay — consuming the baseline event and
  returning a response the caller had cancelled — instead of
  rejecting with `AbortError` like `fetch` and `recorder.llm()`/
  `tool()` do. Pre-aborted calls now reject before anything executes,
  is consumed, or is recorded, streaming and non-streaming alike.
  189 tests.

- Interceptor guards (Roadmap Phase 5, first slice): experimental
  `onRequest` hooks are veto-only — awaited in registration order
  before a call executes live or consumes a baseline event, and
  `{ deny: reason }`, a guard crash, an `interceptorTimeoutMs`
  timeout (default 5000ms), or an invalid verdict (there is no
  `allow` verdict) all deny the call with `InterceptorDeniedError`.
  A denial records as a first-class `status: "denied"` event (guard
  name, redacted reason, explicit-vs-crash distinguished) so the
  cassette explains the agent's branch; recorded denials replay as
  denials, and diff/first-divergence attribute a one-sided denial as
  `policy-fork` instead of model drift. `onEvent` observers keep
  their swallowed/unawaited contract unchanged. Older readers reject
  cassettes containing `denied` events at parse time. 188 tests.

- Gemini thinking tokens are no longer dropped from token accounting:
  `usageMetadata.candidatesTokenCount` excludes thinking tokens
  (Google defines `totalTokenCount` = prompt + candidates +
  toolUsePrompt + thoughts), but both the streaming aggregate and the
  non-streaming mapping recorded output as candidates alone — for a
  thinking model the dominant output cost silently vanished from
  inspect/matrix/`tokenDeltaPct`, and a thoughts-only change showed
  no token delta at all. Output is now candidates + thoughts (as
  OpenAI/Anthropic `output_tokens` already include reasoning) and
  input is prompt + `toolUsePromptTokenCount` (tool results fed back
  to the model); `cachedContentTokenCount` is a subset of
  `promptTokenCount` and is not added again. A later stream chunk
  omitting a cumulative field no longer resets it, and malformed
  components drop out instead of poisoning the sum. Cassettes
  recorded before this fix under-report Gemini token usage in their
  event `usage` — re-record baselines if token accounting matters;
  trajectory diff is unaffected (usage was already excluded from
  compare). 177 tests.

- Non-streaming Gemini (`generateContent`) token usage is no longer
  dropped or misread as drift: it reports `usageMetadata`
  (`promptTokenCount`/`candidatesTokenCount`), not `usage`, and only
  the streaming aggregate mapped it — a plain `generateContent`
  recording carried no event `usage` at all (inspect/matrix/
  `tokenDeltaPct` silently showed no token cost), while diff's
  semantic compare stripped `usage` but not `usageMetadata`, so a
  token-count-only change read as **output-drift** where every other
  provider's identical change stayed identical. Both paths now treat
  `usageMetadata` like `usage` (recorded as
  `inputTokens`/`outputTokens`; excluded from trajectory compare,
  reported via token delta), for `wrapFetch` payloads and direct
  `recorder.llm()` responses alike. Malformed usage counts (strings,
  floats, negatives) are now dropped at record time instead of
  landing in the cassette, where `parseTrace` would reject the whole
  file on read-back. Compatibility: cassettes recorded before this
  fix diff clean against fresh ones (the strip applies to both
  sides), but their Gemini events still carry no token usage —
  re-record baselines if token accounting matters. 176 tests.

- MCP tool arguments/results are no longer noise-stripped as if they
  were LLM envelopes: a top-level `id`/`timestamp`/`request_id`/… (or
  `__`-prefixed) key in tool args was dropped before fingerprinting
  and recording, so `get_user({id: 2})` fingerprinted as
  `get_user({})` — frozen replay silently served user 1's recorded
  result, and diff called an id change **identical**. Tool args,
  tool results and tool schemas now keep those keys (only explicit
  `ignorePaths` strip); LLM requests/responses keep envelope-noise
  stripping. Cassettes recorded with noise-named top-level tool args
  will replay-miss (fail-closed) against this version — re-record
  them; the old cassette had already lost the argument.

- Stream aggregation now covers every endpoint family `wrapFetch`
  records: `aggregateSSE` previously understood only OpenAI Chat
  Completions and Anthropic Messages, so Gemini
  `streamGenerateContent` and OpenAI Responses streams aggregated to
  empty content with no tool calls — diff compared two empty
  aggregates and reported a changed text or `write_file` path as
  **identical**, and token usage was dropped. Gemini
  `candidates[0].content.parts` (text, complete `functionCall` parts;
  `thought` parts excluded), `finishReason`, `usageMetadata`
  (mapped to `input_tokens`/`output_tokens`) and
  `promptFeedback.blockReason` (recorded as an error outcome, not an
  empty answer) are now captured; Responses `output_text`/`refusal`
  deltas, `function_call`/`custom_tool_call` items with
  argument/input fragments (grouped by `output_index`, provider ids
  dropped, `output_item.done` never doubles streamed arguments),
  terminal `completed`/`incomplete`/`failed` status + usage, and
  top-level error-event messages likewise. Chat Completions
  `delta.refusal` also counts as content now. Reasoning/thinking
  deltas stay excluded. Gemini/Responses cassettes recorded before
  this fix carry an empty aggregate: diffing one against a fresh
  recording flags output-drift (fail-closed) rather than proving
  identity — re-record those baselines. 172 tests.

- SARIF 2.1.0 reporters: `forkpoint diff <a> <b> --sarif <out.sarif>`
  (library: `diffSarif(diffReport(...), { failOn, baselineLabel,
  candidateLabel, toolVersion, category })`) and `forkpoint matrix
  <baseline> <label=candidate>... --sarif <out.sarif>` (library:
  `matrixSarif(matrixReport(...), { failOn, baselineLabel,
  candidateLabels, toolVersion, category })`) for code-scanning
  consumers (GitHub code scanning via `upload-sarif`, other SARIF
  ingesters) — persistent, deduplicated alerts where `--github`
  annotations are per-run log lines and `--junit` feeds test-report
  UIs. Same gate semantics: drift at/above `--fail-on` is level
  `error`, below the gate `warning`, so `error` results exist
  exactly when the CLI exits 1 (matrix warn-only default preserved
  — warnings only, exit 0); the file never changes the exit code.
  One result per drifted step (`ruleId` per drift status) or per
  drifted variant (`forkpoint/matrix-variant-drift`); identical /
  all-identical is empty `results`, so an upload under the same
  category closes previously reported alerts. Results anchor to
  the whole candidate cassette artifact (region line 1 — cassette
  steps are not source lines; step, label, differing paths and
  verdict ride in the message and `properties`), fingerprints
  exclude the absolute step and cassette labels (unrelated
  insertions/renames do not reopen alerts; identical drift
  occurrences stay distinct), no `security-severity` (drift is not
  a vulnerability), no request/response bodies, cassette/caller
  strings sanitized and URI segments percent-encoded. Atomic
  write; refuses to overwrite an input trace or share the
  `--html`/`--junit` path (all clobber checks before any write);
  alone it suppresses the Markdown stdout, `--json`/`--github`
  still print alongside. Follows GitHub's documented SARIF support
  subset; not yet uploaded to a real code-scanning instance.
  167 tests.
- Docs: `docs/index.html` (GitHub Pages) now documents the
  `--github` annotations (missing since they shipped) alongside
  the SARIF reporters — quickstart lines, a CI-gate subsection
  covering all three report dialects with gate semantics and the
  warn-only matrix default, matrix recipe and FAQ updated.

- GitHub Actions annotations: `forkpoint diff <a> <b> --github`
  (library: `diffGithubAnnotations(diffReport(...), { failOn,
  baselineLabel, candidateLabel, maxAnnotations })`) and
  `forkpoint matrix <baseline> <label=candidate>... --github`
  (library: `matrixGithubAnnotations(matrixReport(...), { failOn,
  baselineLabel, candidateLabels, maxAnnotations })`) print
  workflow-command annotations (`::error` / `::warning` /
  `::notice`) instead of the Markdown stdout. Same gate semantics
  as `--junit`: drift at/above `--fail-on` is `::error`, below the
  gate `::warning`, so `::error` exists exactly when the CLI exits
  1 (matrix keeps its warn-only default — warnings only, exit 0);
  annotations never change the exit code. Title carries fork
  status/severity (matrix: variant verdict), message carries step,
  tool/model label, differing paths, verdict (matrix: first fork,
  drift steps, tokens). Identical diff / all-identical matrix
  prints one `::notice` clean signal. Capped at 20 annotations by
  default (`GITHUB_ANNOTATION_CAP`; first fork and gated entries
  kept first), overflow summarized in one extra annotation by
  severity/verdict, never silently dropped. No `file=`/`line=`
  (cassette steps are not source lines). All cassette/caller
  strings are workflow-command escaped (`%`→`%25`, CR→`%0D`,
  LF→`%0A`; properties also `:`→`%3A`, `,`→`%2C`; other controls
  neutralized), with crafted newline-injection regression tests.
  `--github` conflicts with `--json`/`--md`/`--first-divergence`
  (diff) and `--json` (matrix) as a usage error; `--html`/`--junit`
  files still write alongside. Follows GitHub's documented
  workflow-command syntax; not yet rendered inside a real GitHub
  Actions run. 160 tests.
- JUnit XML reporter: `forkpoint diff <a> <b> --junit <out.xml>`
  (library: `diffJunit(diffReport(...), { failOn, suiteName,
  baselineLabel, candidateLabel })`) for GitLab/Jenkins test-report
  UIs. A projection of the frozen `diffReport`, not a second verdict:
  one entry = one testcase with stable name/classname (step number in
  the failure message only); drift at/above `--fail-on` is a
  `<failure>`, drift below the gate a passing testcase annotated in
  `<system-out>` (never `<skipped>` — the step was compared), so
  failures exist exactly when the CLI exits 1. XML-1.0-illegal
  characters (controls, lone surrogates, U+FFFE/U+FFFF) become U+FFFD
  instead of making parsers reject the file; no CDATA, attributes are
  single-line, over-long fields truncate by code points with a visible
  marker, counts derive from the emitted nodes, `time="0"`. Atomic
  write; refuses to overwrite an input trace or share the `--html`
  path.
- Matrix JUnit reporter: `forkpoint matrix <baseline>
  <label=candidate>... --junit <out.xml>` (library:
  `matrixJunit(matrixReport(...), { failOn, suiteName, baselineLabel,
  candidateLabels })`), same dialect as `diff --junit` — one
  testsuite, one testcase per variant (name = label), first fork /
  drift steps / tokens + Δ tokens in the per-variant detail. The
  warn-only default is preserved in the report itself: default
  `--fail-on never` means zero failures and exit 0 even when
  variants drifted (drift annotated in `<system-out>`, never
  `<skipped>`); `--fail-on warn|fatal` turns drifted variants into
  `<failure>`s exactly when the CLI exits 1. Same XML hardening,
  atomic write and clobber refusals as `diff --junit` (input traces
  and the `--html` path); `--junit` alone suppresses the Markdown
  stdout, `--json` still prints alongside. Validated against a
  strict XML parser; not yet run inside a real GitLab/Jenkins
  instance. 153 tests.
- HTML report filters deepened: write-operation filter + write badges
  (built-in name hints plus declared `--write-tools`, either side of a
  fork counts), fork-state filter (first fork / downstream cascade /
  all drift / same), jump-to-first-fork control (anchor + `f` key,
  clears filters so the fork row is reachable), empty-filter state,
  and a `<noscript>` note — the report stays fully readable without
  JS. Search index now also covers write/fork-state tokens.
  `DiffHtmlOptions.writeTools` added; CLI passes `--write-tools`
  through. 149 tests.

- Docs: `docs/index.html` (GitHub Pages) expanded from a landing page
  into single-page documentation — anchored Quickstart (record →
  frozen-tools → fork/diff, with strict-replay vs frozen-tools gate
  semantics stated plainly), CI gate (Action inputs and `fail-on`
  meaning), Recipes (bisect/matrix summaries), cassette v1→v2
  migration, FAQ (including "why not promptfoo/langfuse"), an honest
  positioning comparison table, and expanded honest limits. Pure
  static HTML, no external assets; README links to the new sections.

- OpenTelemetry bridge: `forkpoint export-otel <trace.jsonl>
  [--service <name>] [--out <file>]` (library: `traceToOtlp`) converts
  a cassette to OTLP/JSON spans for an OTel Collector — root
  `agent.run` span, one scope span per `parentId`, one CLIENT span per
  event with the stable GenAI core attributes
  (`gen_ai.operation.name`, `gen_ai.request.model`,
  `gen_ai.usage.input_tokens`/`output_tokens`, `gen_ai.tool.name`) plus
  `forkpoint.*` facts (seq, match key, replayed, attempt, parallel
  group). Request/response bodies are never exported; the match key
  joins a span back to the cassette. Cassettes store durations, not
  wall-clock starts, so spans are laid out sequentially from
  `createdAt` and the root span says so
  (`forkpoint.timing="synthetic-sequential"`) instead of faking a
  measured waterfall. Span/trace ids are deterministic hashes, so
  re-exporting the same cassette is idempotent.

- Library `writeTrace` now writes atomically (temp + fsync + rename;
  symlinks and permission bits preserved), sharing the CLI's
  accept/migrate/--html implementation instead of truncating the
  destination in place, and creates parent directories as needed —
  the README quickstart's `writeTrace("traces/baseline.jsonl", ...)`
  works in a fresh checkout and an interrupted write leaves the
  previous baseline intact.
- CLI interface/stability pass: `forkpoint --version`/`-v` and
  `<command> --help` exit 0; typo'd flags/commands get a
  "did you mean …?" suggestion (still exit 2 — a typo never weakens
  the gate) and single-dash flags are rejected instead of being read
  as paths. `accept`, `migrate` and `--html` outputs now write
  atomically (temp file + fsync + rename in the destination
  directory): an interrupted run cannot leave a half-written
  baseline, symlinked destinations stay symlinks, and existing
  permission bits are preserved.

- First-fork as a first-class citizen: `forkpoint fork <a> <b>` (alias
  `diff --first-divergence` / `--first-fork`) prints one screen — fork
  step, attribution (request-drift / tool-call-drift / output-drift /
  added / removed / order), shared prefix, differing paths, redacted
  baseline-vs-candidate snippets, downstream cascade count, verdict —
  with `--json` for CI and the usual `--fail-on` exit codes.
  Programmatic `firstDivergence()` / `formatFirstDivergence()` exported.
  Demo now ends with a same-tools first-fork scene; README slogan and an
  honest comparison table vs AgentReplay / llm-cassette / evalvcr
  (verified 2026-12-31, including where they are stronger).

- Stability contract (multi-AI discussion order ①②④): `CallOptions`
  gains `signal`/`timeoutMs` — pre-aborted calls never execute or
  consume baseline, mid-call abort/timeout records `aborted` exactly
  once, late settlement swallowed. Async interceptor rejections are
  swallowed (warned once) instead of crashing via unhandled rejection;
  interceptor copies and replayed results are deep copies that cannot
  rewrite cassettes; recording failure after a live success throws a
  distinct do-not-retry-blindly error instead of masking a completed
  write. `npm run smoke:pack` verifies the publish tarball from a
  clean consumer (exports, record→replay, drifted-write exception
  blocking, bin) and runs in CI. `diffReport` shape is frozen and
  pinned by a contract test; `diffHtml` embeds it (≤64 KiB) with a
  copy button. 127 tests.

- Gate-trustworthiness pass (multi-AI review: Gemini prioritized,
  DeepSeek generated boundary cases, curated): streamed tool calls are
  now semantics — `aggregateSSE` aggregates OpenAI `delta.tool_calls`
  and Anthropic `tool_use` blocks into `toolCalls` (name + arguments,
  provider ids dropped), and diff flags name/argument drift even when
  text content is identical (legacy aggregates without the field are
  compared without it, never false-flagged). `strict-replay` is truly
  zero-network for MCP: `listTools` is served from the recorded
  `toolSchemas` header field, legacy hash-only cassettes and
  unrecorded MCP reads fail closed instead of going live.
  `recorder.assertExhausted()` / `remainingBaseline` catch agents that
  stop early and never consume part of the baseline.
- `wrapFetch` fidelity: `Request` method preserved (was defaulting to
  POST), endpoint matching path-segment anchored (`/api/messages-archive`
  passes through), Gemini `streamGenerateContent?alt=sse` recognized as
  streaming, non-JSON responses replay verbatim with recorded
  content-type/safe headers, 204/205/304 replay bodyless, and
  non-string bodies (FormData/Blob/ArrayBuffer) fail loud before any
  live call instead of fingerprint-colliding.
- CLI deterministic fixes: `accept` refuses un-redacted secrets
  (`--allow-secrets` waives), `matrix --html` refuses to overwrite
  candidate traces and duplicate labels are rejected, `migrate` with an
  explicit out path always writes it, `inspect` neutralizes terminal
  escapes in cassette-controlled names, `diff --json --md` is a usage
  error. Redaction/scan add Stripe `sk_live_`/`rk_*`, `whsec_`, Google
  `ya29.` shapes and vendor-prefixed key names (`x-goog-api-key`,
  `openai-api-key`, Azure subscription key). Recorder input validation
  (mode/identity/attempt) prevents emitting unreadable cassettes;
  `header()` identity is stable; `parseTrace` rejects duplicate
  `endSeq` and normalizes events to seq order; `ReplayMissError`
  candidates are closest-first. `matrixHtml` gains search/sort/theme;
  `diffHtml` gains expand/collapse-all. 116 tests.

- Programmatic completeness: `inspectTrace`, `verifyTrace` /
  `verifyTraceText`, `diffReport`, `matrixHtml`, `scanSecretKeys`
  exported; CLI gains `diff --json|--write-tools`, `inspect --json`,
  `matrix --html`. Adapters `recorder.wrapTool` / `wrapLlm` for
  non-MCP tools; experimental `interceptors` observers (redacted
  copies, cannot veto/transform/break the agent).
- HTML report rebuilt: self-contained interactive report (search,
  status/severity filters, hide-same, collapse downstream cascade,
  expandable re-redacted details, light/dark + toggle, keyboard
  navigation, mobile/print styles, CSP `default-src 'none'`, no
  external assets). `scripts/demo-report.mjs` regenerates it from the
  committed fixtures and asserts the contract.
- Stability fixes: `canonical` no longer collides `NaN`/`±Infinity`/
  `-0`/`Date`/`BigInt` with `null`/`0`/`{}` and rejects Map/Set/class
  instances instead of fingerprinting them as `{}`; `parseTrace`
  rejects duplicate seq/startSeq/occurrence/call-identity as corrupt;
  `verify` now also catches secret-named keys with unrecognizable
  values (`{"apiKey":"hunter2…"}`); CLI positional arity is exact
  (extra paths exit 2 instead of being silently ignored).

- Security fuzz pass (multi-AI review: DeepSeek generated 64 attack
  cases, curated to the realistic ones): redaction now covers
  secret-named keys' whole subtrees (any type), header `{name,value}`
  structures, and value patterns for Bearer/Basic (case-insensitive),
  GitHub fine-grained PATs, GitLab, Google, Slack, npm, PyPI, JWTs,
  PEM private keys and URL userinfo passwords. `scanSecrets` decodes
  JSON `\uXXXX` escapes so encoded secrets cannot hide from `verify`.
- Cassette-as-attack-surface: `parseTrace` enforces resource ceilings
  (`ParseTraceOptions`: 1M events / 16 MiB line / 256 MiB total by
  default) and strict field validation; canonical/redact reject
  circular and >256-deep values; `__proto__` is data, not pollution;
  Markdown/HTML reports escape cassette-controlled text; LCS alignment
  caps out to a greedy fallback instead of OOMing on rewritten traces.
- CLI strictness: unknown flags and bad `--fail-on` values exit 2
  (a typo can no longer silently weaken a CI gate); `--html` refuses
  to overwrite inputs; `accept` refuses same-file; `migrate` is atomic.
- Performance: order-drift detection O(n^2) -> O(n), sort keys via
  binary search, canonical fast path. 10k-event identical diff
  ~580ms -> ~80ms locally (`npm run bench`); roadmap gate <1s enforced
  by a perf test.
- API freeze documented in docs/API.md (stable surface, semver and
  deprecation policy, cassette schema guarantee); threat model in
  docs/SECURITY.md. 85 tests.

## 0.3.0 — unreleased (Roadmap Phase 2: concurrency + streaming)

- Streaming fidelity (Phase 2.2): `wrapFetch` pull-through streaming —
  caller receives chunks as they arrive (TTFT preserved), recording on
  consumption, caller cancel stops upstream; `await recorder.flush()`
  (+ `pendingCount`) settles in-flight recordings. Chunk boundaries
  recorded and replayed exactly; timing deltas opt-in
  (`streamTiming` / `replayStreamTiming`). Cross-chunk-boundary secrets
  redacted on joined text; inline SSE error events record status error.
- Abort semantics: mid-stream abort records `status: "aborted"` with
  partial chunks and replays as partial chunks + stream error;
  pre-header abort likewise. Non-SSE responses to streaming requests
  (HTTP error JSON, 5xx HTML) replay with original status/content-type.
- Legacy cassettes without chunks synthesize provider-shaped streams
  (Anthropic event sequence vs OpenAI deltas) that real SDK parsers
  accept; Anthropic SDK streaming smoke test added.
- `aggregateSSE` keeps Anthropic `partial_json` out of `content`
  (`toolInputJson`), captures finish/stop reason and usage.
- Diff compares streamed responses semantically: chunk boundaries,
  timing and raw bytes are not drift; ok-vs-aborted is. Pure token-usage
  changes are cost drift (reported as Δ tokens), not trajectory drift.
- Phase 4.2 matrix: `forkpoint matrix <baseline> <label=candidate>...`
  verdict table (Markdown/JSON), warn-only by default.
- Phase 4.1 bisect ships as a `git bisect run` recipe (docs/RECIPES.md),
  not a subsystem.
- Phase 3 lite: `captureGitFingerprint()` records HEAD + dirty-tree hash
  in the trace header; snapshot/restore remains evidence-gated.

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
