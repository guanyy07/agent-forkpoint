# Roadmap — agent-forkpoint

> Positioning (unchanged): **frozen-tools live-LLM replay + first-fork PR
> diff**. Not an observability platform, not an eval framework, not a MITM
> proxy. Every milestone must strengthen the CI question: *where did the
> trajectory first fork, and was it a write?*
>
> Status legend: ✅ done · 🚧 in progress · ⬜ planned · 🧊 deferred (needs
> evidence from real users before building)
>
> Working rule: no milestone is "done" on unit tests alone — each ships
> with a real-world check (real SDK, real repo, real PR) and honest
> limitations in the README. We push continuously; the owner confirms
> before anything is published to GitHub/npm.

## Where we are

MVP `0.1.0` ✅ — `wrapFetch` / `wrapMcpClient` record & replay, four modes
(`record` / `frozen-tools` / `strict-replay` / `mock-llm`), canonical
fingerprint + occurrence queues, stable distinguishing redaction,
fail-closed replay miss with closest candidates, first-fork LCS diff
(Markdown + single-file HTML), CLI `diff / inspect / verify / accept`,
zero runtime dependencies, 15 unit tests.

Known honest gaps (from README): concurrent identical calls can misalign,
SSE is aggregated not byte-replayed, side effects frozen only at I/O
boundary, never tested against real SDKs, no GitHub Action, not published.

---

## Phase 1 — Prove it against reality (v0.2) ✅

Goal: the MVP survives contact with real SDKs and real CI. This phase is
the difference between a demo and a tool someone can adopt.

### 1.1 Real-SDK smoke tests 🚧
- [x] OpenAI SDK (`openai`): custom `fetch` injection, record against a
      local mock endpoint → strict-replay with the endpoint down;
      non-streaming + streaming (`stream: true`) round-trip.
- [x] Anthropic SDK (`@anthropic-ai/sdk`): custom `fetch`, `messages.create`
      record → replay; `anthropic-version` header in fingerprint, API key
      never in cassette.
- [x] Official MCP SDK (`@modelcontextprotocol/sdk`): `InMemoryTransport`
      linked pair, real `Client.callTool` / `listTools` through
      `wrapMcpClient`; frozen-tools replay with the server closed;
      drifted write-tool args fail closed.
- [x] SDKs are **devDependencies only** — zero runtime deps stays a feature.
- [x] Fix whatever the smoke tests catch (e.g. class-instance clients).
- Acceptance: `npm test` green with SDK smoke suite; README "tested with"
  section lists exact SDK versions; limitations updated with findings.

### 1.2 GitHub Action — PR comment gate 🚧
- [x] Composite `action.yml` at repo root: inputs `baseline`, `candidate`,
      `fail-on` (fatal|warn|never), `comment` (bool), `token`
      (defaults to `github.token`; no `html-artifact` input shipped —
      the HTML report is a CLI `--html` output, not an Action input).
- [x] Writes diff Markdown to `GITHUB_STEP_SUMMARY` always; posts/updates
      **one** PR comment (hidden marker, update-in-place, no comment spam).
- [x] Fork-safe: plain `pull_request`, never `pull_request_target`;
      minimal permissions (`pull-requests: write` only when commenting);
      read-only degradation on fork PRs (summary only, no failure).
- [x] Exit-code contract: drift ≥ fail-on ⇒ job fails *after* summary and
      comment are written; usage/IO errors ⇒ distinct failure message.
- [x] Self-test workflow in this repo using fixture cassettes
      (identical / warn-drift / fatal-drift cases).
- Acceptance: action runs in a real test repo PR; comment updates in place
      on re-push; fork PR does not error.

### 1.3 npm publish preparation ✅
- [x] Name `agent-forkpoint` claimed on npm; `0.4.0` is the published
      `latest` (2026-12-31). `0.5.0` is prepared in-repo and waits on
      npm Trusted Publishing binding (owner 2FA) before release.
- [x] `files` whitelist, `exports` map, types, `bin` shebang,
      pack audit via
      `npm run smoke:pack` (see docs/API.md).
- [x] Publish workflow pushed for Trusted Publishing (provenance via
      GitHub Actions once bound) + CHANGELOG discipline.
- [x] `npx agent-forkpoint diff …` from the published package.

**Phase 1 exit criteria:** a stranger can `npm i -D agent-forkpoint`, record
with a real SDK, and gate a PR — without reading our source.

---

## Phase 2 — Determinism under real agent shapes (v0.3) 🚧

Goal: remove the "serial, mostly non-streaming" caveat.

### 2.1 Concurrency determinism ✅ (2026-12-31)
- [x] Parent-turn / tool-call-id bucketing: explicit `callId` identity,
      uniqueness scope `(parentId, callId, attempt)`, retries auto-increment
      attempt; identity hit + arg drift fails closed. No auto-generated
      callIds (they shift under retries/branches — design review).
- [x] Record interleavings explicitly (`startSeq`/`endSeq`, `parentId`,
      `parallelGroupId`) in cassette schema v2 with v1 read-compat;
      `seq` semantics versioned, never redefined in place.
- [x] Exact-occurrence replay (not completion queue order), incl. v1.
- [x] Diff identity alignment + `order-drift`; reorder exempt only inside
      explicitly marked parallel groups.
- [x] Property tests: shuffled completion order ⇒ identical replay verdict.
- Acceptance: parallel-tool-call agent records and replays deterministically
      across 100 shuffled runs. ✅ (test/concurrency.test.ts)

### 2.2 Streaming fidelity ✅ (2026-12-31)
- [x] SSE pull-through recording (tee rejected in design review:
      eager branch keeps billing after caller cancel): preserve TTFT
      and abort semantics; record chunk
      boundaries + timing deltas (optional, off by default).
- [x] Replay synthesized chunks that real SDK stream parsers accept
      (OpenAI + Anthropic event shapes, not just OpenAI delta).
- [x] Abort mid-stream recorded as `status: "aborted"` and replayed as abort.
- Acceptance: streaming smoke tests assert first-chunk latency is not
  blocked on full-body read. ✅ (test/streaming.test.ts: TTFT gate,
  chunk-boundary replay, abort partial + replay error, Anthropic SDK
  streaming record→replay, HTTP-error/HTML non-SSE replay, diff ignores
  chunk boundaries but not ok-vs-aborted)

### 2.3 Cassette schema v2 + migration ✅ (2026-12-31, with 2.1)
- [x] Versioned header, `forkpoint migrate` v1→v2, forward-compat errors
      that say what to upgrade instead of crashing cryptically.
- Acceptance: v1 cassettes from Phase 1 still diff/replay in v0.3. ✅

---

## Phase 3 — Stateful tools: snapshot hooks (v0.4) 🧊 evidence-gated; lite fingerprint ✅

Goal: frozen I/O is not enough when the tool mutates a workspace; make the
*state* part of the trajectory.

- [ ] Filesystem snapshot hook: content-addressed tree hash before/after
      write tools (ignore rules à la `.gitignore` + size caps), diff shows
      *which files* forked, not just which args.
- [x] Git fingerprint (lite, per amendment 3): `captureGitFingerprint()`
      puts `HEAD` + dirty-tree hash in the header. Worktree checkpoint
      restore stays evidence-gated with the rest of Phase 3.
- [ ] Snapshot providers are plugins (Phase 5 interface, dogfooded early);
      core ships `fs` and `git` providers, both opt-in.
- [ ] Redaction applies to snapshot manifests (paths can leak secrets too).
- Acceptance: coding-agent fixture where the model writes a different file
  ⇒ FATAL fork with file-level diff, even if tool args look plausible.

---

## Phase 4 — Trajectory bisect & regression matrix (v0.5) 🚧

Goal: from "it forked" to "this change forked it, on these models".

### 4.1 Trajectory bisect ✅ as recipe (amendment 4)
- [x] No subsystem: `git bisect run` + `forkpoint diff --fail-on fatal`
      with a frozen-tools candidate recorder. Recipe + caveats in
      docs/RECIPES.md.

### 4.2 Multi-model regression matrix ✅ (2026-12-31, recorded-trace form)
- [x] `forkpoint matrix <baseline> <label=candidate>...`: verdicts +
      first-fork step per variant, Markdown for PRs, `--json` for
      dashboards. Warn-only by default (amendment 5); `--fail-on` opt-in.
- [x] Cost accounting per variant from cassette usage (tokens + Δ%).
      Budget caps belong to the harness that *runs* variants; matrix
      compares recorded traces and never calls a model.
- [x] Deterministic report ordering = input order.
- Acceptance: matrix unit tests (verdict/first-fork/token-delta/order). ✅

---

## Phase 5 — Plugin interceptors & ecosystem (v0.6) ⬜

Goal: let others extend capture without forking core.

- [x] Interceptor guard: veto-only `onRequest` hook, awaited in
      registration order before live execution or baseline
      consumption, fail-closed on deny/throw/timeout/invalid verdict
      (a throwing plugin must never silently allow a live write; no
      `allow` verdict exists). Denials record as `status: "denied"`
      events and diff attributes them as `policy-fork`.
      `onResponse`/`onMiss` deliberately not built: a post-hoc veto
      cannot roll back a landed write, and a veto on an already
      fail-closed miss has no decision to make (multi-AI review
      2027-01-02).
- [ ] Built-ins extracted as plugins: redaction rules, noise stripping,
      snapshot providers (Phase 3), custom matchers (e.g. semantic
      embedding match — **opt-in only**, never default fuzzy fallback).
- [ ] Adapters: LangChain / Vercel AI SDK middleware examples in
      `examples/` (not core deps); MCP stdio transport example.
- [ ] Plugin authoring docs + conformance test kit.
- Acceptance: a third-party-style plugin in `examples/` passes conformance
  tests using only public API.

---

## Phase 6 — v1.0 hardening 🚧

- [x] API freeze: docs/API.md (stable surface, semver commitment,
      deprecation policy, cassette schema stability guarantee).
- [x] Security review pass: redaction fuzz corpus + seeded round-trip
      fuzz, malicious-JSONL ceilings/validation, Markdown/HTML
      injection, CLI flag strictness, Action permission audit
      (docs/SECURITY.md, test/hardening.test.ts).
- [x] Performance: 10k-event diff ~80ms locally (gate <1s, perf test +
      `npm run bench`); parse ceilings document the memory bound;
      TraceWriter is append-only streaming.
- [x] Gate-trustworthiness pass (multi-AI review): streamed tool-call
      aggregation + diff, strict-replay zero-network MCP reads
      (`listTools` from recorded header schemas), `assertExhausted`,
      wrapFetch fidelity (Request method, anchored URL matching, Gemini
      streaming, non-JSON/204 replay, non-string body fail-loud),
      `accept` secret gate, CLI clobber/escape fixes.
- [x] Stability contract + packaging smoke + diffReport freeze:
      signal/timeout semantics, async-interceptor safety, reference
      isolation, recording-failure distinction; `smoke:pack` clean-
      consumer tarball verification in CI; diffReport shape pinned,
      embedded copyable in diffHtml. 127 tests.
- [x] Docs site or single-page docs: quickstart, CI recipes, migration,
      FAQ ("why not promptfoo/langfuse"), honest comparison table.
      ✅ (2027-01-01: docs/index.html expanded from landing page to
      single-page docs with anchored sections; static, no external
      assets, served by GitHub Pages from docs/)
- [x] JUnit XML reporter (`diff --junit`, `diffJunit` over the frozen
      diffReport; fail-on gate == exit code, below-gate drift in
      system-out, never skipped) for GitLab/Jenkins, and HTML report
      write-operation/fork-state filters + jump-to-first-fork.
      `matrix --junit` (`matrixJunit`, one testcase per variant) done
      2027-01-01 with the same gate semantics and the warn-only
      default intact (zero failures unless `--fail-on` opts in);
      validated against a strict XML parser, not yet inside a real
      GitLab/Jenkins instance.
- [x] GitHub Actions annotations (`diff --github` /
      `matrix --github`, `diffGithubAnnotations` /
      `matrixGithubAnnotations` over the frozen diffReport / matrix
      rows; `::error` == exit-1 gate, below-gate `::warning`, clean
      run `::notice`, capped with overflow summary, workflow-command
      escaping against newline injection) done 2027-01-01, matrix
      warn-only default intact; documented workflow-command syntax,
      not yet rendered inside a real GitHub Actions run.
- [x] SARIF 2.1.0 reporters (`diff --sarif` / `matrix --sarif`,
      `diffSarif` / `matrixSarif` over the frozen diffReport / matrix
      rows; level `error` == exit-1 gate, below-gate `warning`,
      identical = empty results so an upload closes prior alerts,
      whole-cassette location anchor instead of a fabricated source
      line, step/label-free partialFingerprints for dedupe) done
      2027-01-01, matrix warn-only default intact; GitHub's
      documented SARIF support subset, not yet uploaded to a real
      code-scanning instance.
- [ ] Real-user evidence: ≥3 external repos using the Action, issues
      triaged, at least one roadmap item reprioritized by user feedback.
- Acceptance: v1.0 tag + GitHub Release + npm `latest`, owner-approved.

---

## Deferred / explicitly not building 🧊

- Web dashboard / hosted service / DB (langfuse's game; we are a CI gate).
- MITM TLS proxy (fragile, scary permissions, SDK fetch injection suffices).
- LLM-as-judge scoring (promptfoo's game; we diff trajectories, not quality).
- Fuzzy/semantic match as default (silent drift-hiding; plugin-only opt-in).
- Multi-language SDKs (Python) until TS adoption proves demand; cassette
  format is language-neutral so this stays possible.
- Time-travel debugger UI (HTML diff report covers the need for now).

## Design-review amendments (Gemini, 2026-12-31)

A multi-AI review challenged this roadmap; adopted changes:

1. **Replay semantics, stated plainly.** `strict-replay` (everything
   frozen, zero network) is the PR gate — deterministic, zero false
   positives from model nondeterminism. `frozen-tools` (live LLM) is a
   *sampling* check for prompt/model changes; it can fork because the
   model felt like it, so it must not be sold as a zero-noise gate.
   Docs and Action defaults must keep this distinction sharp.
2. **Concurrency determinism moves before "required check" promotion.**
   The Action may ship in Phase 1, but recommending it as a required
   status check waits for Phase 2.1 (parallel calls misaligning = false
   forks = teams disabling the gate within days).
3. **Snapshot hooks (Phase 3) and plugin SPI (Phase 5) are evidence-gated,**
   not scheduled: reopen snapshots only with ≥5 real issues asking for
   state diffing; reopen plugins only with ≥3 real third-party transport
   needs. Until then only `gitSha` / dirty-tree fingerprint metadata.
   Rationale: frozen tools never touch the real FS; a leak there means
   fixing the interception boundary, not building a mini-overlayfs.
4. **Bisect is documentation, not a feature.** Single-trace first-fork is
   O(N); commit-history bisect is free via
   `git bisect run npx agent-forkpoint diff …`. Ship the recipe, skip
   the subsystem.
5. **Matrix defaults to warn-only** if/when built, never blocking unless
   explicitly `--fail-on`; it must not blur the gate's red/green meaning
   or drift into promptfoo's eval battlefield before v1.0.
6. **v1.0 gate = the control experiment:** in a real SDK+MCP repo as a
   required check — one deliberately broken prompt goes red ≤30s with
   step + field diff + repro command; 20 harmless changes/jitter runs
   stay green with 0 false positives, 0 secrets, 0 external calls.
   If that fails, no feature list saves the positioning.

## Sequencing rationale

Reality before features (Phase 1), determinism before state (2→3),
diagnosis before ecosystem (4→5), evidence before 1.0 (6). Each phase is
independently shippable and leaves the tool more adoptable than before;
nothing later depends on vaporware earlier. If real users pull a later
phase forward, the roadmap bends — that's the point of writing it down.
