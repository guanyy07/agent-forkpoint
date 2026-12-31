#!/usr/bin/env node
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { diffHtml, diffMarkdown, diffTraces } from "./diff.js";
import { scanSecrets } from "./normalize.js";
import { migrateTrace, readTrace, serializeTrace } from "./store.js";
import { matrixMarkdown, matrixReport } from "./matrix.js";

const HELP = `forkpoint — Agent Flight Recorder

Usage:
  forkpoint diff <baseline.jsonl> <candidate.jsonl> [--md] [--html <out.html>] [--fail-on fatal|warn|never]
  forkpoint inspect <trace.jsonl>
  forkpoint verify <trace.jsonl>          Scan for un-redacted secrets (pre-commit)
  forkpoint accept <candidate.jsonl> <baseline.jsonl>   Promote candidate to baseline
  forkpoint migrate <trace.jsonl> [out.jsonl]   Upgrade a v1 cassette to schema v2 (default: in place)
  forkpoint matrix <baseline.jsonl> <label=candidate.jsonl>... [--json] [--fail-on never|warn|fatal]
                                                Multi-variant verdict table (warn-only unless --fail-on)

Exit codes: 0 = identical / ok, 1 = drift at/above --fail-on (default: fatal), 2 = usage or IO error.
`;

function fail(msg: string): never {
  console.error(msg);
  process.exit(2);
}

function main(argv: string[]): void {
  const [cmd, ...rest] = argv;
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--html" || a === "--fail-on") { i++; continue; }
    if (!a.startsWith("--")) positional.push(a);
  }
  const flag = (name: string) => {
    const i = rest.indexOf(name);
    return i === -1 ? undefined : rest[i + 1];
  };

  if (!cmd || cmd === "--help" || cmd === "-h") { console.log(HELP); return; }

  try {
    if (cmd === "diff") {
      const [aPath, bPath] = positional;
      if (!aPath || !bPath) fail("usage: forkpoint diff <baseline.jsonl> <candidate.jsonl>");
      const a = readTrace(aPath), b = readTrace(bPath);
      const diff = diffTraces(a, b);
      const htmlOut = flag("--html");
      if (htmlOut) writeFileSync(htmlOut, diffHtml(diff, a, b));
      if (rest.includes("--md") || !htmlOut) process.stdout.write(diffMarkdown(diff, aPath, bPath));
      if (htmlOut) console.error(`HTML report written to ${htmlOut}`);
      const failOn = flag("--fail-on") ?? "fatal";
      const bad = failOn === "never" ? false
        : failOn === "warn" ? diff.verdict !== "identical"
        : diff.verdict === "fatal-drift";
      process.exit(bad ? 1 : 0);
    } else if (cmd === "inspect") {
      const [path] = positional;
      if (!path) fail("usage: forkpoint inspect <trace.jsonl>");
      const trace = readTrace(path);
      console.log(`trace ${trace.header.traceId} · schema v${trace.header.schemaVersion} · ${trace.events.length} events · created ${trace.header.createdAt}`);
      if (trace.header.toolSchemasHash) console.log(`toolSchemasHash ${trace.header.toolSchemasHash.slice(0, 12)}…`);
      for (const e of trace.events) {
        console.log(`#${e.seq} ${e.kind}${e.tool ? `:${e.tool}` : e.model ? `:${e.model}` : ""} ` +
          `${e.status}${e.replayed ? " (replayed)" : ""} ${e.durationMs}ms key=${e.matchKey.slice(0, 8)} occ=${e.occurrence}` +
          `${e.callId ? ` call=${e.parentId ? `${e.parentId}/` : ""}${e.callId}#${e.attempt ?? 0}` : ""}` +
          `${e.parallelGroupId ? ` ∥${e.parallelGroupId}` : ""}`);
      }
    } else if (cmd === "verify") {
      const [path] = positional;
      if (!path) fail("usage: forkpoint verify <trace.jsonl>");
      const found = scanSecrets(readFileSync(path, "utf8"));
      if (found.length) {
        console.error(`✗ ${found.length} possible un-redacted secret(s) in ${path}: ${found.join(", ")}`);
        process.exit(1);
      }
      console.log(`✓ no un-redacted secrets found in ${path}`);
    } else if (cmd === "accept") {
      const [candidate, baseline] = positional;
      if (!candidate || !baseline) fail("usage: forkpoint accept <candidate.jsonl> <baseline.jsonl>");
      readTrace(candidate); // validate before promoting
      copyFileSync(candidate, baseline);
      console.log(`baseline updated: ${baseline} ← ${candidate} (review the diff before committing)`);
    } else if (cmd === "migrate") {
      const [path, out] = positional;
      if (!path) fail("usage: forkpoint migrate <trace.jsonl> [out.jsonl]");
      const trace = readTrace(path);
      if (trace.header.schemaVersion === 2) { console.log(`${path} is already schema v2`); return; }
      writeFileSync(out ?? path, serializeTrace(migrateTrace(trace)));
      console.log(`migrated ${path} schema v1 -> v2${out ? ` (${out})` : ""}; seq semantics annotated as completion order`);
    } else if (cmd === "matrix") {
      const [basePath, ...specs] = positional;
      if (!basePath || specs.length === 0) {
        fail("usage: forkpoint matrix <baseline.jsonl> <label=candidate.jsonl>...");
      }
      const baseline = readTrace(basePath);
      const candidates = specs.map((spec) => {
        const eq = spec.indexOf("=");
        if (eq <= 0) fail(`matrix candidate must be label=path, got "${spec}"`);
        return { label: spec.slice(0, eq), trace: readTrace(spec.slice(eq + 1)) };
      });
      const rows = matrixReport(baseline, candidates);
      if (rest.includes("--json")) console.log(JSON.stringify(rows, null, 2));
      else process.stdout.write(matrixMarkdown(rows, basePath));
      const failOn = flag("--fail-on") ?? "never";
      const bad = failOn === "warn" ? rows.some((r) => r.verdict !== "identical")
        : failOn === "fatal" ? rows.some((r) => r.verdict === "fatal-drift")
        : false;
      process.exit(bad ? 1 : 0);
    } else {
      fail(`unknown command "${cmd}"\n\n${HELP}`);
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

main(process.argv.slice(2));
