# Architecture & research notes

## Competitive landscape (checked 2026-12-31, GitHub API + npm)

| Project | Stars | What it is | Gap we exploit |
|---------|-------|-----------|----------------|
| promptfoo/promptfoo | ~29k | prompt/agent eval + red-teaming | assertion/eval-centric, no frozen-tool trajectory gate |
| langfuse/langfuse | ~39k | observability platform (OTel) | heavy platform; observation, not CI replay |
| TaewoooPark/Agent-Blackbox | 86 | local flight recorder for coding agents | session replay/visualization, not PR drift gating |
| melgoldstein/agent-blackbox | 38 | inspect tool calls, replay evidence, fork checkpoints | closest concept; Python, checkpoint-oriented |
| aakash1552005/rerunner | 11 | deterministic recorder, $0 CI replay | strict-replay only; no frozen-tools live-LLM mode |
| Jarvis2021/agent-vcr | 7 | MCP traffic cassettes for tests/CI | MCP-only, no LLM layer, no first-fork diff |
| gangjig/llm-cassette | 1 | VCR for LLM calls | LLM-only |

Name check: npm `agent-flight-recorder` is **taken** (0.2.0, "Open telemetry
for coding-agent runs"). Available alternatives checked: `agent-cassette`,
`trace-cassette`, `agent-forkpoint`, `blackbox-ci`. Chosen:
**agent-forkpoint** — binds the name to the differentiator (first-fork
localization) instead of the crowded VCR/blackbox metaphor. GitHub repo
`guanyy07/agent-flight-recorder` does not exist yet (404 at check time).

## Positioning (multi-AI design review)

Pure cassette replay is a fragile pitch: mock everything and a prompt change
misses every fingerprint. The defensible cut is **frozen-tools live-LLM
replay + first-fork PR diff**:

1. `strict-replay` — zero cost, tests glue code / loops / parsing.
2. `frozen-tools` — MCP frozen, LLM live: "did the decision path fork when
   the prompt/model changed, given identical tool returns?"
3. Diff experience — first fork point, root-cause class, downstream cascade
   folding, write-tool changes as FATAL, PR Markdown + static HTML.

Explicitly not building: MITM TLS proxy, web dashboard/server, DB,
LLM-as-judge, fuzzy-match fallback, silent live fallthrough, multi-language
SDKs, time-travel debugger UI (yet).

## Modules

```
capture (wrapFetch / wrapMcpClient)
  → normalize (canonical JSON, noise strip, stable redaction, SSE aggregate)
    → store (JSONL cassette, header + events, append writer)
      → replay (fingerprint + occurrence queues, fail-closed miss w/ candidates)
        → diff (LCS align, first fork, severity, Markdown/HTML)
          → cli (diff / inspect / verify / accept, exit 0/1/2)
```

Zero runtime dependencies. TypeScript, Node ≥ 20, ESM.

## Key design decisions

- **Match key** = `sha256(canonical({kind, tool, preparedRequest}))`;
  prepared = redacted → noise-stripped (`request_id`, timestamps, `__*`)
  → `ignorePaths`. Version/feature headers and non-secret query params are
  part of the fingerprint; credentials never are.
- **Redaction placeholders are distinguishing** (`[REDACTED:<hash8>]`):
  collapsing every secret to `***` would make different write arguments
  collide into one match key and hide drift.
- **Occurrence queues** handle polling (`pending → done`); concurrent
  identical calls are a known misalignment risk and trigger a warning.
- **Fail-closed everywhere**: replay miss throws with closest candidates
  and differing field paths; the live call — especially a write — never runs.
- **Tool schema hash** in the cassette header (via wrapped `listTools`)
  makes silent MCP schema drift visible.
- **Downstream folding**: drift after the first fork is marked cascade,
  so one root cause doesn't explode into twenty findings.

## Roadmap

1. Real-SDK smoke tests (OpenAI/Anthropic SDK + official MCP SDK transport).
2. SSE tee-based recording (preserve TTFT/abort), chunk-boundary replay.
3. Concurrency buckets (parent turn / tool-call id) for parallel calls.
4. GitHub Action wrapper posting the Markdown diff as a PR comment.
5. Trajectory bisect; multi-model regression matrix; plugin interceptors.
6. Filesystem/Git snapshot hooks for stateful tools.
