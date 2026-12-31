# agent-forkpoint — Agent Flight Recorder

> Record every LLM + MCP call, replay with frozen tools, and gate CI on
> trajectory drift at the **first fork point**.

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
npm install agent-forkpoint   # not yet published — see Status
```

## Quickstart

```ts
import { FlightRecorder, wrapFetch, wrapMcpClient, writeTrace, readTrace } from "agent-forkpoint";

// 1. Record once, live.
const rec = new FlightRecorder({ mode: "record", writeTools: ["write_file"] });
const fetch = wrapFetch(rec, globalThis.fetch);          // OpenAI-compatible / Anthropic endpoints
const mcp = wrapMcpClient(rec, myMcpClient);             // callTool frozen, listTools schema-hashed
await runMyAgent({ fetch, mcp });
writeTrace("traces/baseline.jsonl", rec.trace());

// 2. In CI: frozen tools, live LLM. Drifted tool calls fail closed.
const ci = new FlightRecorder({ mode: "frozen-tools", baseline: readTrace("traces/baseline.jsonl") });
await runMyAgent({ fetch: wrapFetch(ci, globalThis.fetch), mcp: wrapMcpClient(ci, myMcpClient) });
writeTrace("traces/candidate.jsonl", ci.trace());
```

```bash
npx forkpoint diff traces/baseline.jsonl traces/candidate.jsonl --md --fail-on fatal
npx forkpoint diff traces/baseline.jsonl traces/candidate.jsonl --html report.html
npx forkpoint inspect traces/baseline.jsonl
npx forkpoint verify traces/baseline.jsonl     # pre-commit secret scan
npx forkpoint accept traces/candidate.jsonl traces/baseline.jsonl
```

Exit codes: `0` identical/ok · `1` drift at/above `--fail-on` · `2` usage/IO error.

## Modes

| Mode | LLM | MCP tools | Use for |
|------|-----|-----------|---------|
| `record` | live | live | capturing a baseline cassette |
| `frozen-tools` | **live** | frozen | prompt/model regression in CI |
| `strict-replay` | frozen | frozen | zero-cost glue-code tests |
| `mock-llm` | frozen | live | MCP server regression (use with care) |

Matching is by canonical request fingerprint (noise-stripped, redacted,
key-sorted) plus **exact occurrence**, so polling the same tool
(`pending → done`) replays correctly even when identical calls complete
out of order. Volatile fields can be excluded with
`ignorePaths: ["date"]` — system prompts containing "Today is …" are the
usual suspect.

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
- `wrapFetch` covers fetch-based SDKs (OpenAI-compatible, Anthropic);
  there is no MITM proxy and no per-vendor SDK patching.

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

`0.4.0` in development (Phase 6 hardening of
[docs/ROADMAP.md](docs/ROADMAP.md): security fuzz, API freeze in
[docs/API.md](docs/API.md), threat model in
[docs/SECURITY.md](docs/SECURITY.md), 10k-event diff well under 1s). Source is public at
[github.com/guanyy07/agent-forkpoint](https://github.com/guanyy07/agent-forkpoint);
npm publish pending owner account. Package name `agent-flight-recorder`
was already taken on npm, hence **agent-forkpoint** (the fork point is
the product).

## License

MIT
