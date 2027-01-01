# Recipes

## Trajectory bisect over prompt/config history (Phase 4.1)

There is no `forkpoint bisect` subsystem — by design (see ROADMAP
design-review amendments). First-fork localization inside one trace is
O(N); finding *which commit* forked the trajectory is what `git bisect`
already does. Combine them:

1. Record a baseline cassette at a known-good commit and commit it.
2. Write a check script that records a candidate with **frozen tools**
   (near-zero cost, no side effects) and diffs it against the baseline:

```bash
#!/usr/bin/env bash
# check.sh — exit 0 = trajectory intact, 1 = forked, 125 = cannot test
set -u
node record-candidate.mjs traces/candidate.jsonl || exit 125
npx agent-forkpoint diff traces/baseline.jsonl traces/candidate.jsonl --fail-on fatal
```

`record-candidate.mjs` constructs a `FlightRecorder` in `frozen-tools`
mode with the baseline, runs your agent entrypoint, and writes the
candidate trace. Frozen tools mean each bisect step costs one live LLM
call sequence and zero tool side effects.

3. Bisect:

```bash
git bisect start HEAD HEAD~20        # bad .. good
git bisect run ./check.sh
git bisect reset
```

Caveats, plainly: frozen-tools is a *sampling* check — a live model can
fork on its own, so a single red step is evidence, not proof. Re-run the
culprit commit's check a few times before blaming it. If your agent is
deterministic enough for `strict-replay`, bisect over glue-code changes
with zero model cost instead.

## Multi-variant matrix (Phase 4.2)

Record one candidate per model/prompt variant (frozen tools), then:

```bash
forkpoint matrix traces/baseline.jsonl \
  gpt-x=traces/gpt-x.jsonl claude-y=traces/claude-y.jsonl ds-z=traces/ds-z.jsonl
```

Output is a Markdown verdict table (first fork, drift steps, tokens,
Δ tokens), `--json`, `--html out.html`, `--junit out.xml` (JUnit
XML for GitLab/Jenkins, one testcase per variant, failures matching
the `--fail-on` gate — so none by default), `--github` (GitHub
Actions annotations, one per drifted variant), or `--sarif
out.sarif` (SARIF 2.1.0 for code scanning, one result per drifted
variant, level `error` matching the gate — so none by default;
upload with `github/codeql-action/upload-sarif` under its own
`category`). **Warn-only by
default** — exit code stays 0 unless you pass
`--fail-on warn|fatal`. Matrix reds are sampling signals; the
deterministic gate remains strict-replay / `diff`.

## Workspace fingerprint in the header (Phase 3, lite)

```ts
import { FlightRecorder, captureGitFingerprint } from "agent-forkpoint";

const recorder = new FlightRecorder({
  mode: "frozen-tools",
  baseline,
  ...captureGitFingerprint(), // { gitSha, dirtyTreeHash } or undefined
});
```

Two traces with different `dirtyTreeHash` were recorded against
different workspace states — check that before blaming the model.
Full filesystem snapshot/restore is evidence-gated (ROADMAP Phase 3);
frozen tools never touch the real FS, so state leakage means fixing
the interception boundary first.
