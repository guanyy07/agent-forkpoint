# agent-forkpoint — Agent Flight Recorder

<p align="center"><img src="docs/assets/hero.png" alt="agent-forkpoint" width="100%"></p>

<p align="center"><a href="https://guanyy07.github.io/agent-forkpoint/"><b>Website / single-page docs</b></a> (<a href="https://guanyy07.github.io/agent-forkpoint/#quickstart">Quickstart</a> · <a href="https://guanyy07.github.io/agent-forkpoint/#ci">CI gate</a> · <a href="https://guanyy07.github.io/agent-forkpoint/#recipes">Recipes</a> · <a href="https://guanyy07.github.io/agent-forkpoint/#migration">Migration</a> · <a href="https://guanyy07.github.io/agent-forkpoint/#faq">FAQ</a> · <a href="https://guanyy07.github.io/agent-forkpoint/#comparison">Comparison</a>) · <a href="docs/assets/demo.gif">Demo GIF</a> · <a href="https://www.npmjs.com/package/agent-forkpoint">npm</a></p>

<p align="center"><img src="docs/assets/demo.gif" alt="agent-forkpoint demo" width="100%"></p>
> **Pin the tools. Catch the exact turn your agent changed its mind.**

Record every LLM + MCP call, replay with frozen tools, and gate CI on
trajectory drift at the **first fork point** — not a wall of downstream
cascade. One command answers the only question that matters after a
prompt or model change:

```console
$ forkpoint fork traces/baseline.jsonl traces/candidate.jsonl
🔀 First fork at step 2: mcp:write_file — arg-drift [FATAL]
   shared prefix: 2 identical step(s) before the fork
   attribution: tool-call-drift — same prefix, same tool returns — the agent changed its mind
   differs at: path
   baseline : {"path":"a.txt","content":"x"}
   candidate: {"path":"b.txt","content":"x"}
   downstream: 0 drifted step(s) after the fork (likely cascade)
   verdict: fatal-drift · same 2 · arg-drift 1 · output-drift 0 · added 0 · removed 0
[exit 1]
```

(That is the real output on the committed fixtures in
[`examples/fixtures/`](./examples/fixtures) — no API keys, no network.
`forkpoint diff … --first-divergence` is the same thing;
`fork --json` is the machine-readable form.)

A lightweight record/replay and regression-diff tool for LLM / MCP calls:
`wrapFetch` and `wrapMcpClient` freeze external interactions into a
Git-reviewable JSONL cassette; offline replay locates the first divergence
and blocks write-tool drift. Parallel tool-call fan-out is handled deterministically (see
Concurrency); streaming pull-through preserves TTFT and replay
keeps the recorded chunk boundaries (see Streaming). It does **not** claim absolute determinism — side effects behind
tools are frozen at the I/O boundary, not snapshotted.

## Why

Multi-step agents fail silently: change one prompt line or upgrade a model
and the tool-call path quietly forks. Observability platforms show you the
trace; cassette libraries replay it. Forkpoint answers the CI question:
**where did the trajectory first fork, and was it a write?**

- **Frozen-tools mode** (the core): LLM stays live, MCP tools replay from
  the cassette — validate prompt/model changes against the same historical
  tool returns, at near-zero cost and with zero side effects.
- **Strict replay**: everything mocked, zero API cost, for glue-code tests.
- **Fail-closed**: a replay miss never falls through to a live call — least
  of all a write tool. Misses report the closest recorded candidates and
  the fields that differ.
- **First-fork diff**: identity + LCS alignment, `arg-drift` /
  `output-drift` / `added` / `removed` / `order-drift`, downstream
  cascade folding, write drift = `FATAL`.
  Markdown for PR comments, single-file HTML for humans.
- **Secrets never land on disk**: redaction happens before storage, with
  stable distinguishing placeholders (`[REDACTED:<hash8>]`) so diffs can
  still tell two different tokens apart. `forkpoint verify` scans cassettes
  before you commit them.

## Install

```bash
npm install agent-forkpoint
```

## Quickstart

```ts
import { FlightRecorder, wrapFetch, wrapMcpClient, writeTrace, readTrace } from "agent-forkpoint";

// 1. Record once, live.
const rec = new FlightRecorder({ mode: "record", writeTools: ["write_file"] });
const fetch = wrapFetch(rec, globalThis.fetch);          // OpenAI-compatible / Anthropic endpoints
const mcp = wrapMcpClient(rec, myMcpClient);             // callTool frozen, listTools recorded + schema-hashed
await runMyAgent({ fetch, mcp });
writeTrace("traces/baseline.jsonl", rec.trace());

// 2. In CI: frozen tools, live LLM. Drifted tool calls fail closed.
const ci = new FlightRecorder({ mode: "frozen-tools", baseline: readTrace("traces/baseline.jsonl") });
await runMyAgent({ fetch: wrapFetch(ci, globalThis.fetch), mcp: wrapMcpClient(ci, myMcpClient) });
writeTrace("traces/candidate.jsonl", ci.trace());
```

```bash
npx forkpoint fork traces/baseline.jsonl traces/candidate.jsonl   # first divergence, one screen
npx forkpoint diff traces/baseline.jsonl traces/candidate.jsonl --md --fail-on fatal
npx forkpoint diff traces/baseline.jsonl traces/candidate.jsonl --html report.html
npx forkpoint diff traces/baseline.jsonl traces/candidate.jsonl --junit junit.xml   # GitLab/Jenkins test report
npx forkpoint diff traces/baseline.jsonl traces/candidate.jsonl --github   # GitHub Actions ::error/::warning annotations
npx forkpoint diff traces/baseline.jsonl traces/candidate.jsonl --sarif results.sarif   # SARIF 2.1.0 for code scanning
npx forkpoint inspect traces/baseline.jsonl
npx forkpoint verify traces/baseline.jsonl     # pre-commit secret scan
npx forkpoint accept traces/candidate.jsonl traces/baseline.jsonl
```

Exit codes: `0` identical/ok · `1` drift at/above `--fail-on` (or secrets
found by `verify`/`accept`) · `2` usage/IO error. `accept` refuses to
promote a cassette with un-redacted secrets (`--allow-secrets` waives it
for private baselines).
`diff`/`inspect` also take `--json`; `diff --write-tools tool1,tool2`
declares write tools whose names match no built-in write hint;
`matrix --html out.html` renders the variant table as a report,
`matrix --junit out.xml` emits it as JUnit XML,
`diff`/`matrix --github` print GitHub Actions annotations, and
`diff`/`matrix --sarif out.sarif` write SARIF 2.1.0 for code
scanning (see below).

## Real demo output

No network, no API keys — `npm run demo` records a fake agent, replays
it strict, drifts the prompt (fail-closed), then shows the first fork
when the same agent writes to a different file (actual output, abridged
only by the build banner and the verdict lines):

```text
recorded 3 events, toolSchemasHash=6156eb209be3…
## Trajectory diff: baseline → candidate

✅ **Identical trajectory** (3 steps). No fork point.

drift caught, fail-closed:
  replay miss: no recorded mcp tool "search" call matches this request. Fail-closed: the live call was NOT executed. Closest recorded candidates: #1 differs at [q]

first fork (candidate recorded with the same fake tools):
🔀 First fork at step 2: mcp:write_file — arg-drift [FATAL]
   shared prefix: 2 identical step(s) before the fork
   attribution: tool-call-drift — same prefix, same tool returns — the agent changed its mind
   differs at: path
   baseline : {"path":"notes/tokyo.md","content":"sunny"}
   candidate: {"path":"notes/osaka.md","content":"sunny"}
```

`npm run demo:report` diffs the committed fixtures
(`examples/fixtures/baseline.jsonl` vs `fatal-drift.jsonl`, where a
`write_file` path changed) and writes a self-contained HTML report,
asserting the report contract as it goes:

```text
🔀 **First fork at step 2**: `mcp:write_file` — arg-drift (differs at `path`) [FATAL]
Verdict: **fatal-drift** · same 2 · arg-drift 1 · output-drift 0 · added 0 · removed 0
HTML report: demo-report.html (16.2 KiB, self-contained)
```

## HTML report

`forkpoint diff a.jsonl b.jsonl --html report.html` (or `diffHtml()` /
`matrixHtml()` programmatically) emits **one self-contained file** —
no CDN, no external assets, works from `file://` and as a CI artifact:
verdict banner with first-fork callout, stat cards (drift counts,
token Δ, candidate errors), text search over tool names and differing
paths, status / severity / write-operation / fork-state filters
(first fork only, downstream cascade, all drift, same), a
jump-to-first-fork control, hide-same, collapse-downstream-cascade,
expandable redacted request/response per drifted step, write-step
badges, light/dark (system preference + toggle), keyboard navigation
(`/` search, `j`/`k` rows, `Enter` expand, `f` jump to first fork),
mobile-readable, print-friendly, and fully readable with JavaScript
disabled (filters are progressive enhancement). Cassette-controlled
text is HTML-escaped, details are re-redacted before display, and a
CSP meta (`default-src 'none'`) forbids loading anything external.

## GitHub Actions annotations

`forkpoint diff a.jsonl b.jsonl --github` (library:
`diffGithubAnnotations(diffReport(diff, a, b), { failOn })`) prints
[workflow-command annotations](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands)
instead of the Markdown diff: one annotation per drifted step, title
carrying the fork status and severity (`forkpoint first fork:
arg-drift [fatal]`), message carrying the step number, tool/model
label, differing paths and verdict. Gate semantics mirror the exit
code exactly, as with `--junit`: drift at/above `--fail-on` is
`::error`, drift below the gate is `::warning`, so `::error` lines
exist exactly when the command exits 1 — the annotations never
change the exit code themselves. An identical trajectory prints a
single `::notice` clean signal. Annotations are capped (20 by
default; the first fork and gated entries are kept first) and any
overflow is summarized in one extra annotation by severity, never
silently dropped. No `file=`/`line=` is emitted — cassette steps are
not source lines, and an invented location would mislead.
Cassette-controlled strings are workflow-command escaped (`%`,
CR/LF, and `:`/`,` in properties), so a crafted tool name cannot
forge a second command in the log. `--github` is a stdout format:
combining it with `--json`, `--md` or `--first-divergence` is a
usage error (exit 2), while `--html`/`--junit` files can be written
alongside it.

`forkpoint matrix baseline.jsonl label=candidate.jsonl... --github`
(library: `matrixGithubAnnotations(matrixReport(...), { failOn })`)
annotates one line per drifted variant (first fork, drift steps,
tokens/Δ tokens), with the same gate semantics and the warn-only
default intact: a plain `matrix --github` prints `::warning`s and
exits 0 even when variants drifted; `--fail-on warn|fatal` turns
gated variants into `::error`s exactly when the command exits 1.
All-identical (or empty) matrices print a single `::notice`.

```yaml
- run: npx forkpoint diff traces/baseline.jsonl traces/candidate.jsonl --github --fail-on fatal
```

Honest boundary: the annotation syntax follows GitHub's documented
workflow-command format and is covered by unit/CLI tests (including
crafted newline-injection inputs), but `--github` output has not
yet been rendered inside a real GitHub Actions run — if the checks
UI shows something different, that is a bug report we want.

## SARIF for code scanning

`forkpoint diff a.jsonl b.jsonl --sarif results.sarif` (library:
`diffSarif(diffReport(diff, a, b), { failOn })`) projects the same
frozen diff report into [SARIF 2.1.0](https://json.schemastore.org/sarif-2.1.0.json)
for code-scanning consumers — GitHub code scanning via
`github/codeql-action/upload-sarif`, or any other SARIF ingester.
Where `--github` annotations live for one run's log and `--junit`
feeds test-report UIs, SARIF results become persistent alerts:
they dedupe across runs via `partialFingerprints`, can be triaged
or dismissed, and close when a later upload under the same
category no longer reports them. One result per drifted step
(`ruleId` per drift status: `forkpoint/arg-drift`,
`forkpoint/output-drift`, `forkpoint/added`, `forkpoint/removed`,
`forkpoint/order-drift`), gate semantics mirroring the exit code
exactly as with `--junit`/`--github`: drift at/above `--fail-on`
is level `error`, drift below the gate `warning`, so `error`
results exist exactly when the command exits 1. An identical
trajectory is an empty `results` array — deliberately, because an
empty upload under the same category is how code scanning closes
previously reported alerts. Fingerprints exclude the absolute step
number and the cassette labels, so an unrelated step inserted
earlier (or a renamed file) does not reopen every alert; identical
drift occurring twice stays two alerts via an occurrence ordinal.
No `security-severity` is emitted — trajectory drift is a
correctness signal, not a vulnerability — and no
request/response bodies are included.

Location, honestly: SARIF consumers require a physical location to
display a result, but a cassette step is not a source line (the
same reason `--github` emits no `file=`/`line=`). Every result
therefore anchors to the whole candidate cassette artifact
(`artifactLocation.uri` = the candidate path, region line 1) and
carries the step number, tool/model label, differing paths and
verdict in the message and `properties` instead of pretending
step N is line N of anything. Pass a repo-relative candidate path
for the alert to land on a file GitHub can show.

`forkpoint matrix baseline.jsonl label=candidate.jsonl... --sarif
matrix.sarif` (library: `matrixSarif(matrixReport(...), { failOn })`)
emits one result per drifted variant under rule
`forkpoint/matrix-variant-drift`, with the same gate semantics and
the warn-only default intact: a plain `matrix --sarif` has only
`warning` results and exits 0 even when variants drifted;
`--fail-on warn|fatal` turns gated variants into `error`s exactly
when the command exits 1. All-identical (or empty) matrices are
empty `results`. `--sarif` is a file reporter like `--junit`:
atomic write, refuses to overwrite an input trace or share the
`--html`/`--junit` path, alone it suppresses the Markdown stdout,
and `--json`/`--github`/`--md` still print alongside it.

```yaml
permissions:
  contents: read
  security-events: write   # required to upload SARIF to code scanning
steps:
  - uses: actions/checkout@v4
  - run: npx forkpoint diff traces/baseline.jsonl traces/candidate.jsonl --sarif results.sarif --fail-on fatal
  - uses: github/codeql-action/upload-sarif@v3
    if: always()   # upload even when the gate above exits 1
    with:
      sarif_file: results.sarif
      category: agent-forkpoint   # one category per distinct diff/matrix
```

Honest boundary: the output follows GitHub's documented SARIF
support subset (required `$schema`/`version`/rules/results/
locations/`partialFingerprints` properties) and is covered by
unit/CLI tests, but it has not yet been uploaded to a real GitHub
code-scanning instance — if the Security tab shows something
different, that is a bug report we want.

## JUnit XML for GitLab / Jenkins

`forkpoint diff a.jsonl b.jsonl --junit junit.xml` (library:
`diffJunit(diffReport(diff, a, b), { failOn })`) projects the same
frozen diff report into JUnit XML for CI test-report UIs: one diff
entry = one testcase with a stable name/classname (tool/model label,
no step numbers or timestamps, so history and flaky detection keep
working — the step number is in the failure message). Gate semantics
mirror the exit code exactly: drift at/above `--fail-on` is a
`<failure>`, drift below the gate is a *passing* testcase annotated
in `<system-out>` (not `<skipped>` — the step was compared), so
`failures > 0` exactly when the command exits 1. No request/response
bodies are included.

`forkpoint matrix baseline.jsonl label=candidate.jsonl... --junit
matrix.xml` (library: `matrixJunit(matrixReport(...), { failOn })`)
emits the same dialect for a variant matrix: one testsuite, one
testcase per variant (name = variant label, so CI history keys on the
label), with first fork, drift steps and tokens/Δ tokens in the
per-variant detail. Matrix stays warn-only: the default gate is
`--fail-on never`, so a plain `matrix --junit` report has zero
failures and exits 0 even when variants drifted (drifted variants are
passing testcases annotated in `<system-out>`, never `<skipped>`);
pass `--fail-on warn|fatal` to make drifted variants `<failure>`s,
again exactly when the command exits 1. The deterministic gate
remains `diff`; matrix reds are sampling signals. Honest boundary:
the XML is validated against a strict parser and the JUnit shape
GitLab/Jenkins document, but neither `diff --junit` nor
`matrix --junit` has been run inside a real GitLab/Jenkins instance
yet — if your CI's reporter disagrees, that is a bug report we want.

GitLab CI:

```yaml
test:
  script:
    - npx forkpoint diff traces/baseline.jsonl traces/candidate.jsonl --junit junit.xml --fail-on fatal
  artifacts:
    when: always        # upload even when the gate exits 1
    reports:
      junit: junit.xml
```

Jenkins (declarative pipeline):

```groovy
post {
  always { junit 'junit.xml' }   // after: sh 'npx forkpoint diff ... --junit junit.xml'
}
```

## Programmatic API beyond record/replay

Everything the CLI does is importable (see [docs/API.md](docs/API.md)
for stability): `diffTraces` / `diffMarkdown` / `diffHtml` /
`diffReport` (JSON report) / `diffJunit` (JUnit XML projection of the
report) / `diffGithubAnnotations` (GitHub Actions workflow-command
annotations) / `diffSarif` (SARIF 2.1.0 for code scanning),
`inspectTrace` (aggregate stats),
`verifyTrace` / `verifyTraceText` (secret-shape + secret-key scan),
`matrixReport` / `matrixMarkdown` / `matrixHtml` / `matrixJunit` /
`matrixGithubAnnotations` / `matrixSarif`,
plus adapters
`recorder.wrapTool(name, fn)` / `recorder.wrapLlm(fn)` for non-MCP
tools and experimental interceptors: `onEvent` observers (redacted
copies; cannot break the agent) and veto-only `onRequest` guards
(awaited in order before live execution or replay; `{ deny: reason }`,
a crash, a timeout, or an invalid verdict all deny the call and record
a `status: "denied"` event — there is no `allow` verdict, so a guard
can only tighten fail-closed semantics, never loosen them; diff
attributes a one-sided denial as a `policy-fork`).

## How it compares (honest version)

Verified against each project's README on 2026-12-31. Several projects
share these names; the links pin down exactly which ones are compared.
No star counts, no benchmark claims — check their docs for current
capabilities, and note where they are simply stronger.

| | **agent-forkpoint** (this) | [AgentReplay](https://github.com/ritankarsaha/AgentReplay) | [llm-cassette](https://github.com/rawqubit/llm-cassette) | [evalvcr](https://github.com/evalvcr/evalvcr) |
|---|---|---|---|---|
| Shape | TypeScript library + CLI, zero runtime deps, local JSONL cassettes | Python SDK + CLI + hosted dashboard (API key); ingest/web source-available | One-file Python stdlib **proxy**; point `OPENAI_BASE_URL` at it | TypeScript **and** Python suite; npm/PyPI/Docker/Action |
| Integration | Wrap: `wrapFetch` / `wrapMcpClient` (instrumentation required) | `agentreplay.init()` patches Anthropic/OpenAI clients; LangGraph adapter | **No SDK wrapping** — works with any client that honours a base URL | SDK wrappers (OpenAI/Anthropic/Vercel AI/Claude Agent) + MCP stdio/HTTP |
| Replay | Frozen-tools (live LLM, frozen MCP) + strict-replay, fail-closed on miss | Deterministic replay of recorded runs; gate = live LLM, mocked tools, N trials | Byte-identical HTTP replay; miss = 501 + first differing message | Deterministic replay + **chaos fault injection** (429/503, truncated streams, MCP errors) |
| First divergence | **First-class**: `forkpoint fork` — step, attribution (request / tool-call / output drift), shared prefix, cascade count | Diff when replay diverges; MAST failure classification + culprit span in dashboard | Names the first message that diverged on a cassette miss | Field-level drift diffs, `firstDiffPath` in JUnit properties |
| Write safety | Write-tool drift/miss = FATAL, never falls through to a live write | Mocked tools in the gate | Miss never falls back to the real API | Scrub-before-disk secrets/PII; SARIF security guards |
| Extras | Self-contained HTML report, SARIF/JUnit/GitHub-annotation reporters, parallel fan-out identity, streaming chunk fidelity | **Dashboard, diagnosis, one-click pytest generation** | SSE frame-faithful replay; smallest possible footprint | **24 scorers incl. LLM judge, SARIF, playground, evalite migration** |
| Gaps (ours) | Node/TS only, no dashboard, no scorers/judge, no fault injection, no proxy mode | Early alpha; streaming recorded as placeholder; Python only | LLM HTTP only (no MCP semantics); cannot intercept hardcoded URLs | Broader surface = more to adopt; eval-suite framing, not a single-question gate |

**Choose AgentReplay instead if** you want production-failure capture
with a dashboard, failure classification and generated regression tests,
and you are on Python. **Choose llm-cassette instead if** you want the
smallest possible thing: a proxy, byte-identical LLM replay, zero
instrumentation. **Choose evalvcr instead if** you want an evaluation
suite — scorers, fault injection, TS+Python parity, SARIF — around the
cassettes. **Choose forkpoint if** your question is the narrow one:
*with the tools pinned to history, at which exact turn did the agent's
trajectory fork, and was it a write?* — as a CI gate with exit codes,
in a TypeScript codebase. (Eval frameworks like promptfoo and
observability platforms like Langfuse answer different questions again;
forkpoint deliberately does neither job and composes with both.)

## Performance

`npm run bench` (best of 3, this repo's dev VM, Node v24.22.1
linux/x64 — reproduce locally, absolute numbers vary):

```text
diff identical 10k: 74ms
diff last-step drift 10k: 78ms
diff rewritten 20k (greedy fallback): 19ms
parseTrace 10k events: 25ms
serializeTrace 10k events: 12ms
inspectTrace 10k: 1ms
diffHtml 1k rows: 14ms
```

## Modes

| Mode | LLM | MCP tools | Use for |
|------|-----|-----------|---------|
| `record` | live | live | capturing a baseline cassette |
| `frozen-tools` | **live** | frozen | prompt/model regression in CI |
| `strict-replay` | frozen | frozen | zero-cost glue-code tests |
| `mock-llm` | frozen | live | MCP server regression (use with care) |

In `strict-replay`, `listTools` is served from the recorded schema set in
the cassette header — the live MCP server is never touched (legacy
cassettes that carry only the schema hash fail closed with a re-record
hint), and unrecorded MCP reads (`listResources`, `readResource`, …)
refuse rather than going live. After a replay run, call
`recorder.assertExhausted()` to fail the gate if the agent stopped early
and never consumed part of the baseline.

Per-call `signal`/`timeoutMs` options bound live calls: a pre-aborted
signal never executes the tool (and consumes no baseline), a mid-call
abort/timeout records `aborted` exactly once and throws, and a late
completion is swallowed rather than double-recorded.

Matching is by canonical request fingerprint (noise-stripped, redacted,
key-sorted) plus **exact occurrence**, so polling the same tool
(`pending → done`) replays correctly even when identical calls complete
out of order. Noise stripping (top-level `id`/`request_id`/`timestamp`/…
and `__`-prefixed keys) applies to LLM envelopes only — MCP tool
arguments and results are recorded verbatim, so `get_user({id: 2})`
never replays user 1's frozen result. Volatile fields can be excluded
with `ignorePaths: ["date"]` — system prompts containing "Today is …"
are the usual suspect.

## Concurrency

Parallel fan-out (one LLM turn, many tool calls) is where cassette replay
usually breaks: completion order shuffles, identical calls swap responses,
diffs cry wolf. Forkpoint's rules:

- Events carry **start order** (`seq`/`startSeq`, assigned synchronously
  at dispatch) and **completion order** (`endSeq`) separately. Traces are
  stored in start order; shuffling completion changes nothing.
- Replay matches **exact occurrence**, never queue order — occurrence *N*
  gets the recorded occurrence *N* response.
- For initiation jitter (parallel branches starting in different order
  across runs), pin identity with the model's own tool-call id:

```ts
await recorder.scope(turnId, async () => {
  await Promise.all(toolCalls.map((tc) =>
    recorder.tool(tc.name, tc.args, () => runTool(tc), { callId: tc.id })));
}, { parallel: true });
```

  Identity is `(parentId, callId, attempt)`; sequential retries of the
  same callId auto-increment `attempt` (parallel/hedged retries must pass
  explicit `attempt` — implicit allocation under overlap is rejected,
  since who gets which attempt would depend on initiation jitter).
  Identity matched but arguments drifted ⇒
  fail-closed miss, never a silent fallback. `callId` is explicit-only by
  design: auto-generated ids shift under retries/conditional branches.
- Reordering is **not** blanket-exempt in diffs: only siblings inside an
  explicitly marked parallel group (`scope(..., { parallel: true })` or
  `parallelGroupId`) may reorder freely. Any other flip is `order-drift`
  (warn), because completion order can carry write-then-read semantics.
- Property-tested: 100 shuffled-completion runs of a parallel fan-out
  replay to the identical verdict, each caller receiving its own response.

## Cassette format

JSONL, append-friendly, diffable in PRs. First line is a header
(`schemaVersion`, `traceId`, `toolSchemasHash`, …); each following line is
one event (`kind`, `tool`/`model`, `matchKey`, `occurrence`, redacted
`request`/`response`, `status`, `durationMs`, `usage`).

Schema **v2** (current): `seq`/`startSeq` = start order, `endSeq` =
completion order, optional `callId`/`parentId`/`attempt`/`parallelGroupId`.
Schema **v1** cassettes (completion-order `seq`, no identity) still read
and replay; `forkpoint migrate <trace.jsonl>` upgrades them with the seq
semantics annotated, never silently redefined.

## Export to OpenTelemetry

Already running Jaeger/Tempo/Honeycomb? Send a cassette there instead of
keeping it in forkpoint-only reports:

```sh
npx agent-forkpoint export-otel traces/baseline.jsonl --service my-agent --out trace.otlp.json
curl -X POST -H 'Content-Type: application/json' --data @trace.otlp.json http://localhost:4318/v1/traces
```

You get a root `agent.run` span, a scope span per `parentId`, and one
CLIENT span per event carrying the stable GenAI core attributes
(`gen_ai.operation.name`, `gen_ai.request.model`, token usage,
`gen_ai.tool.name`) plus `forkpoint.*` facts (seq, match key, replayed,
attempt). Bodies are never exported — the match key joins a span back to
the cassette. Cassettes store durations, not wall-clock starts, so spans
are laid out sequentially from `createdAt` and the root span is labelled
`forkpoint.timing="synthetic-sequential"`: durations are real, the
waterfall shape is not measured concurrency. Ids are deterministic, so
re-exporting the same cassette is idempotent. Library: `traceToOtlp`.

## Limitations (honest list)

- Concurrent identical calls **without** `callId` match by start
  occurrence: completion shuffling is safe, but initiation jitter (two
  branches starting in swapped order) can still swap them. The recorder
  warns once; pass `callId` to pin identity.
- `recorder.scope()` uses AsyncLocalStorage, which some libraries lose
  across worker/subprocess/EventEmitter boundaries — pass `parentId`
  explicitly there. A nested non-parallel scope clears the inherited
  parallel group (branch isolation); reuse of one `parentId` for two
  separate parallel groups makes them one group for reorder purposes, so
  keep turn ids unique.
- Streaming: pull-through recording — the caller gets chunks as they
  arrive (TTFT preserved), recording happens on consumption, and a
  caller that breaks/cancels stops the upstream generation instead of
  letting it bill to completion. The cassette holds what the agent
  consumed. The event lands when the stream ends/errors/aborts/cancels:
  `await recorder.flush()` (optionally with a timeout that cancels
  discarded streams) and check `recorder.pendingCount === 0` before
  gating on `trace()`. Replay emits the recorded chunk boundaries;
  chunk timing deltas are opt-in (`streamTiming` /
  `replayStreamTiming`). Secrets split across chunk boundaries are
  redacted on the joined text (boundaries sacrificed when that fires).
  Legacy cassettes without recorded chunks get provider-shaped
  synthesis (Anthropic event sequence vs OpenAI deltas), and fail
  closed if they recorded tool-call input that synthesis would drop.
- Tool side effects are frozen at the I/O boundary only — a frozen
  `search` does not freeze the database behind it.
- `wrapFetch` covers fetch-based SDKs (OpenAI-compatible, Anthropic,
  Gemini `generateContent`/`streamGenerateContent`); there is no MITM
  proxy and no per-vendor SDK patching. Non-string request bodies
  (FormData/Blob/ArrayBuffer) on LLM endpoints fail loud instead of
  fingerprint-colliding — record those via `recorder.llm()`/`tool()`.
- Streamed tool calls are aggregated per call (`aggregateSSE().toolCalls`:
  name + concatenated arguments, provider ids dropped) and diffed
  semantically; cassettes recorded before that aggregation lack the
  field and are compared without it rather than false-flagged.
  Aggregation covers the four recorded endpoint families — OpenAI Chat
  Completions, OpenAI Responses, Anthropic Messages and Gemini
  `streamGenerateContent` (text, refusal, tool calls, finish reason,
  token usage; reasoning/thought deltas excluded from content, but
  Gemini `thoughtsTokenCount` still counts toward output tokens, as
  `candidatesTokenCount` excludes thinking tokens). Gemini/Responses
  cassettes recorded before that coverage landed carry an empty stream
  aggregate, so diffing one against a fresh recording flags
  output-drift instead of proving identity — re-record those baselines.

## GitHub Action

```yaml
permissions:
  contents: read
  pull-requests: write   # only needed for the sticky comment
steps:
  - uses: actions/checkout@v4
  - uses: guanyy07/agent-forkpoint@v1   # pending first release
    with:
      baseline: traces/baseline.jsonl
      candidate: traces/candidate.jsonl
      fail-on: fatal        # fatal | warn | never
```

The diff always lands in the step summary; on PRs one sticky comment is
posted/updated in place. Fork PRs (read-only token) skip commenting with a
warning instead of failing — we never use `pull_request_target`.

Gate semantics, plainly: **strict-replay is the deterministic PR gate**
(zero network, zero model nondeterminism). **frozen-tools is a sampling
check** for prompt/model changes — a live model can fork on its own, so
treat its reds as "look here", not proof of regression.

## Tested with

Real published SDKs (devDependencies only; zero runtime deps), against
local mock endpoints / in-memory transport, no real keys:

- `openai` 7.83.0 — chat completions + streaming, record → replay
- `@anthropic-ai/sdk` 1.25.0 — messages + streaming, record → replay
- `@modelcontextprotocol/sdk` 1.32.3 — real Client/Server over
  InMemoryTransport, frozen-tools replay, drifted write fails closed

## Status

`0.5.0` prepared on `main`, npm publish pending Trusted Publishing
setup; npm latest is `0.4.0` (Phase 6 hardening of
[docs/ROADMAP.md](docs/ROADMAP.md): security fuzz, API freeze in
[docs/API.md](docs/API.md), threat model in
[docs/SECURITY.md](docs/SECURITY.md), 10k-event diff well under 1s). Source is public at
[github.com/guanyy07/agent-forkpoint](https://github.com/guanyy07/agent-forkpoint);
install with `npx agent-forkpoint` (bin name `forkpoint`). Package name `agent-flight-recorder`
was already taken on npm, hence **agent-forkpoint** (the fork point is
the product).

## License

MIT
