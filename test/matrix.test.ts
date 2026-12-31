import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FlightRecorder, matrixReport, matrixMarkdown, captureGitFingerprint,
} from "../src/index.js";
import type { Trace } from "../src/index.js";

async function recordTrace(writePath: string, tokens: number): Promise<Trace> {
  const rec = new FlightRecorder({ mode: "record" });
  await rec.llm({ model: "m1", messages: [] }, async () => ({
    choices: [{ message: { content: "go" } }],
    usage: { prompt_tokens: tokens, completion_tokens: 0 },
  }));
  await rec.tool("write_file", { path: writePath }, async () => ({ ok: true }));
  return rec.trace();
}

test("matrix: verdicts, first fork, token delta, input order preserved", async () => {
  const baseline = await recordTrace("a.txt", 100);
  const same = await recordTrace("a.txt", 110);
  const drifted = await recordTrace("b.txt", 100);
  const rows = matrixReport(baseline, [
    { label: "model-b", trace: drifted },
    { label: "model-a", trace: same },
  ]);
  assert.equal(rows[0]!.label, "model-b");
  assert.equal(rows[0]!.verdict, "fatal-drift"); // write tool arg drift
  assert.equal(rows[0]!.firstFork, 1);
  assert.match(rows[0]!.firstForkLabel ?? "", /write_file/);
  assert.equal(rows[1]!.verdict, "identical");
  assert.ok(Math.abs((rows[1]!.tokenDeltaPct ?? 0) - 10) < 0.01);
  const md = matrixMarkdown(rows, "base.jsonl");
  assert.match(md, /model-b/);
  assert.match(md, /Warn-only/);
});

test("captureGitFingerprint: sha + dirty hash changes with tree, undefined outside repo", () => {
  const dir = mkdtempSync(join(tmpdir(), "forkpoint-git-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  git(["init", "-q"]);
  git(["config", "user.email", "t@example.com"]);
  git(["config", "user.name", "t"]);
  writeFileSync(join(dir, "a.txt"), "one\n");
  git(["add", "."]);
  git(["commit", "-qm", "init"]);
  const clean = captureGitFingerprint(dir);
  assert.ok(clean);
  assert.match(clean!.gitSha, /^[0-9a-f]{40}$/);
  writeFileSync(join(dir, "a.txt"), "two\n");
  const dirty = captureGitFingerprint(dir);
  assert.equal(dirty!.gitSha, clean!.gitSha);
  assert.notEqual(dirty!.dirtyTreeHash, clean!.dirtyTreeHash);
  const rec = new FlightRecorder({ mode: "record", ...dirty });
  assert.equal(rec.trace().header.gitSha, clean!.gitSha);
  assert.equal(rec.trace().header.dirtyTreeHash, dirty!.dirtyTreeHash);
  assert.equal(captureGitFingerprint(tmpdir()), undefined);
});

test("diff perf: 10k-event identical traces diff fast (prefix/suffix trim)", async () => {
  const { diffTraces } = await import("../src/index.js");
  const mk = (): Trace => ({
    header: { type: "header", schemaVersion: 2, traceId: "t", createdAt: "2026-01-01T00:00:00Z" },
    events: Array.from({ length: 10000 }, (_, i) => ({
      type: "event" as const, seq: i, startSeq: i, endSeq: i,
      kind: "mcp" as const, tool: `tool_${i % 7}`,
      matchKey: `k${i}`, occurrence: 0,
      request: { i }, response: { ok: true }, status: "ok" as const, durationMs: 1,
    })),
  });
  const t0 = Date.now();
  const d = diffTraces(mk(), mk());
  assert.equal(d.verdict, "identical");
  assert.ok(Date.now() - t0 < 1000, `diff took ${Date.now() - t0}ms`);
});
