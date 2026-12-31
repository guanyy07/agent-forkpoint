# Security model — agent-forkpoint

## Threat model

1. **Secrets leaking into committed cassettes.** The primary risk.
   Mitigations: redaction before storage (secret-named keys redact
   their whole subtree; value patterns cover Bearer/Basic, `sk-`,
   GitHub classic + fine-grained PATs, GitLab, AWS, Google, Slack,
   npm, PyPI, Stripe `sk_live_`/`rk_*`, webhook `whsec_`, Google `ya29.`,
   JWTs, PEM private keys, URL userinfo passwords; vendor-prefixed
   key names like `x-goog-api-key` count as secret-named;
   header `{name, value}` structures are recognized), plus
   `forkpoint verify` as a pre-commit scan that also decodes JSON
   `\uXXXX` escapes so encoded secrets cannot hide, and `forkpoint
   accept` refuses to promote a cassette with un-redacted secrets
   into the baseline (`--allow-secrets` is the explicit waiver).
   *Limit:* pattern-based redaction cannot catch a bare high-entropy
   string under an innocent key name. Treat cassettes as code: review
   before committing, run `verify` in CI.
2. **Malicious cassette as attack surface** (a PR ships a crafted
   `.jsonl`, CI diffs it). Mitigations: `parseTrace` ceilings
   (events/line/total bytes), strict field validation (finite
   non-negative integer seqs, kind/status enums, required fields),
   circular/depth guards in canonicalization, `__proto__` treated as
   data (no prototype pollution), LCS alignment capped with a greedy
   fallback so a rewritten 20k-event trace cannot OOM the runner,
   Markdown/HTML reports escape all cassette-controlled text, and
   `inspect` neutralizes control characters so a crafted tool name
   cannot inject terminal escapes into CI logs.
3. **Replay causing real side effects.** Replay miss fails closed;
   write-tool drift/miss is FATAL; frozen-tools never calls a live
   tool. Strict-replay makes zero network calls — MCP `listTools` is
   served from the recorded header schemas and unrecorded MCP reads
   fail closed rather than going live.
4. **CI gate weakening by typo.** Unknown CLI flags / bad `--fail-on`
   values exit 2 instead of being ignored. The Action uses plain
   `pull_request` (never `pull_request_target`), minimal permissions,
   fork PRs degrade to summary-only, and the sticky comment step only
   edits its own bot comment (marker + author check).
5. **Output clobbering inputs.** `--html` (diff and matrix) refuses
   to overwrite any input trace; `accept` refuses same-file promotion; `migrate`
   writes via temp file + atomic rename.

## Out of scope

- The CLI operator deliberately pointing `--html` at a sensitive path
  they own. (CI should still treat cassette paths as untrusted input.)
- Secrets split across fields, zero-width/Unicode-homoglyph obfuscation,
  or base64-encoded secrets under innocent keys — `verify` is a safety
  net, not a proof of absence.
- Sandboxing the agent itself. This tool records and gates; it does
  not isolate tool execution (see mcp-gatepost for that layer).

## Reporting

Open a GitHub issue on guanyy07/agent-forkpoint. For a redaction
bypass, include the (fake) secret shape that survives, not a real key.
