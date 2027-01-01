import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  diffHtml, diffJunit, diffReport, diffTraces, serializeTrace,
} from "../src/index.js";
import type { DiffReport, Trace, TraceEvent } from "../src/index.js";

function ev(partial: Partial<TraceEvent> = {}): TraceEvent {
  return {
    type: "event", seq: 0, kind: "mcp", tool: "read_file", matchKey: "k0",
    occurrence: 0, request: {}, response: {}, status: "ok", durationMs: 1,
    ...partial,
  };
}
function trace(events: TraceEvent[], traceId = "t"): Trace {
  return {
    header: { type: "header", schemaVersion: 2, traceId, createdAt: "2026-12-31" },
    events,
  };
}
function report(a: Trace, b: Trace): DiffReport {
  return diffReport(diffTraces(a, b), a, b);
}

/** Hand-rolled strictness check (zero deps): XML 1.0 legal chars only,
 * balanced tags, no raw & / ]]>, suite counts match emitted nodes. */
function assertWellFormedXml(xml: string): void {
  for (const ch of xml) {
    const cp = ch.codePointAt(0)!;
    assert.ok(
      cp === 0x9 || cp === 0xa || cp === 0xd ||
      (cp >= 0x20 && cp <= 0xd7ff) || (cp >= 0xe000 && cp <= 0xfffd) || cp >= 0x10000,
      `illegal XML char U+${cp.toString(16)}`);
  }
  assert.ok(!xml.includes("]]>"), "raw ]]> must never appear");
  assert.ok(!/&(?!(amp|lt|gt|quot|apos|#\d+);)/.test(xml), "raw & must be escaped");
  const stack: string[] = [];
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) break;
    const gt = xml.indexOf(">", lt);
    assert.ok(gt > lt, "unterminated tag");
    const tag = xml.slice(lt + 1, gt);
    if (tag.startsWith("?")) assert.ok(tag.endsWith("?"), "xml declaration");
    else if (tag.startsWith("/")) assert.equal(stack.pop(), tag.slice(1), "balanced tags");
    else if (!tag.endsWith("/")) stack.push(tag.split(/\s/)[0]!);
    i = gt + 1;
  }
  assert.deepEqual(stack, [], "all tags closed");
  const attr = (name: string) => Number(xml.match(new RegExp(`${name}="(\\d+)"`))![1]);
  assert.equal(attr("tests"), xml.match(/<testcase /g)?.length ?? 0, "tests count = testcase nodes");
  assert.equal(attr("failures"), xml.match(/<failure /g)?.length ?? 0, "failures count = failure nodes");
  assert.equal(attr("errors"), 0);
  assert.equal(attr("skipped"), 0);
  for (const m of xml.matchAll(/time="([^"]*)"/g)) {
    assert.ok(Number(m[1]) >= 0, "time is a legal non-negative number");
  }
}
const failuresOf = (xml: string) => Number(xml.match(/failures="(\d+)"/)![1]);

const searchDrift = () => {
  const a = trace([ev({ tool: "search", request: { q: "tokyo" } })]);
  const b = trace([ev({ tool: "search", request: { q: "osaka" } })]);
  return report(a, b);
};
const writeDrift = () => {
  const a = trace([ev({ tool: "write_file", request: { path: "a.md" } })]);
  const b = trace([ev({ tool: "write_file", request: { path: "b.md" } })]);
  return report(a, b);
};

test("diffJunit: golden output, stable testcase identity, step in message only", () => {
  const xml = diffJunit(writeDrift(), { baselineLabel: "base.jsonl", candidateLabel: "cand.jsonl" });
  assertWellFormedXml(xml);
  assert.equal(xml, `<?xml version="1.0" encoding="UTF-8"?>
<testsuites tests="1" failures="1" errors="0" skipped="0" time="0">
  <testsuite name="agent-forkpoint trajectory diff" tests="1" failures="1" errors="0" skipped="0" time="0">
    <properties>
      <property name="verdict" value="fatal-drift"/>
      <property name="fail-on" value="fatal"/>
      <property name="first-fork" value="0"/>
      <property name="baseline" value="base.jsonl"/>
      <property name="candidate" value="cand.jsonl"/>
    </properties>
    <testcase name="mcp:write_file" classname="agent-forkpoint.mcp" time="0">
      <failure message="step 0: mcp:write_file arg-drift [fatal] (first fork) differs at path" type="arg-drift">step 0: mcp:write_file — arg-drift [fatal] (first fork)
baseline step: 0 · candidate step: 0
differs at: path
verdict: fatal-drift · fail-on: fatal
Fix the first fork first; downstream drift is likely cascade.</failure>
    </testcase>
  </testsuite>
</testsuites>
`);
});

test("diffJunit: fail-on fatal/warn/never mirrors the CLI gate exactly", () => {
  // Warn-level drift: failure only under --fail-on warn.
  assert.equal(failuresOf(diffJunit(searchDrift())), 0, "default fatal gate: warn drift passes");
  assert.equal(failuresOf(diffJunit(searchDrift(), { failOn: "warn" })), 1);
  assert.equal(failuresOf(diffJunit(searchDrift(), { failOn: "never" })), 0);
  // Below-gate drift is annotated, not skipped and not silent.
  const below = diffJunit(searchDrift());
  assertWellFormedXml(below);
  assert.match(below, /<system-out>Drift below the fail-on gate \(fail-on=fatal\)/);
  assert.ok(!below.includes("<skipped"), "compared steps are never skipped");
  // Fatal drift: failure under fatal and warn, passing under never.
  assert.equal(failuresOf(diffJunit(writeDrift(), { failOn: "fatal" })), 1);
  assert.equal(failuresOf(diffJunit(writeDrift(), { failOn: "warn" })), 1);
  const never = diffJunit(writeDrift(), { failOn: "never" });
  assert.equal(failuresOf(never), 0);
  assert.match(never, /<system-out>Drift below the fail-on gate \(fail-on=never\)/);
  assert.throws(() => diffJunit(writeDrift(), { failOn: "bogus" as never }), /failOn must be/);
});

test("diffJunit: identical and empty trajectories pass (never a zero-test suite)", () => {
  const a = trace([ev({ tool: "search", request: { q: 1 } }), ev({ seq: 1, matchKey: "k1" })]);
  const same = diffJunit(report(a, a));
  assertWellFormedXml(same);
  assert.equal(failuresOf(same), 0);
  assert.match(same, /tests="2"/);
  assert.ok(!same.includes("<failure") && !same.includes("<system-out>"));
  const empty = diffJunit(report(trace([]), trace([])));
  assertWellFormedXml(empty);
  assert.match(empty, /tests="1" failures="0"/);
  assert.match(empty, /trajectory \(no steps\)/);
});

test("diffJunit: control chars, lone surrogates, ]]> and quotes cannot break the XML", () => {
  const evilTool = "write\u0000\u0008\u000b\u000c\u001f\uFFFE\uFFFF\uD800]]>\"'\n<file>";
  const a = trace([ev({ tool: evilTool, request: { "x]]>\u0001": 1 } })]);
  const b = trace([ev({ tool: evilTool, request: { "x]]>\u0001": 2 } })]);
  const xml = diffJunit(report(a, b), { baselineLabel: "a\nb\u0002.xml" });
  assertWellFormedXml(xml);
  assert.ok(xml.includes("�"), "illegal chars become visible U+FFFD");
  assert.ok(xml.includes("]]&gt;"), "]]> is escaped, not CDATA");
  const nameAttr = xml.match(/<testcase name="([^"]*)"/)![1]!;
  assert.ok(!/[\r\n\t]/.test(nameAttr), "attributes are single-line");
  assert.ok(nameAttr.includes("&quot;") && nameAttr.includes("&apos;"));
});

test("diffJunit: over-long labels/paths truncate by code points, visibly", () => {
  const base = writeDrift();
  const long: DiffReport = {
    ...base,
    entries: [{
      status: "arg-drift", severity: "fatal", downstream: false, aIndex: 0, bIndex: 0,
      label: `mcp:write_${"😀".repeat(3000)}`,
      differingPaths: [`args.${"x".repeat(300)}`],
    }, {
      status: "arg-drift", severity: "warn", downstream: true, aIndex: 1, bIndex: 1,
      label: "mcp:search",
      differingPaths: Array.from({ length: 80 }, (_, i) => `args.p${i}`),
    }],
  };
  const xml = diffJunit(long);
  assertWellFormedXml(xml); // also proves no surrogate pair was split
  assert.match(xml, /\[truncated \d+ chars\]/);
  assert.match(xml, /… and 30 more/);
  assert.ok(xml.length < 20000, `bounded output, got ${xml.length}`);
});

test("cli: --junit file, exit code and failures agree at every fail-on; clobber refused", () => {
  const cli = new URL("../src/cli.js", import.meta.url).pathname;
  const dir = mkdtempSync(join(tmpdir(), "forkpoint-junit-"));
  const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  const write = (name: string, t: Trace) => {
    const p = join(dir, name);
    writeFileSync(p, serializeTrace(t));
    return p;
  };
  // Warn-only drift.
  const base = write("base.jsonl", trace([ev({ tool: "search", request: { q: 1 } })]));
  const cand = write("cand.jsonl", trace([ev({ tool: "search", request: { q: 2 } })]));
  for (const [failOn, exit, failures] of [["fatal", 0, 0], ["warn", 1, 1], ["never", 0, 0]] as const) {
    const out = join(dir, `junit-${failOn}.xml`);
    const r = run(["diff", base, cand, "--junit", out, "--fail-on", failOn]);
    assert.equal(r.status, exit, `fail-on ${failOn} exit`);
    assert.equal(r.stdout, "", "--junit alone suppresses the Markdown stdout, like --html");
    const xml = readFileSync(out, "utf8");
    assertWellFormedXml(xml);
    assert.equal(failuresOf(xml), failures, `fail-on ${failOn}: failures iff exit 1`);
    assert.match(r.stderr, /JUnit report written to/);
  }
  // Fatal drift under the default gate; --md still prints alongside.
  const wBase = write("wbase.jsonl", trace([ev({ tool: "write_file", request: { path: "a" } })]));
  const wCand = write("wcand.jsonl", trace([ev({ tool: "write_file", request: { path: "b" } })]));
  const wOut = join(dir, "junit-fatal.xml");
  const wr = run(["diff", wBase, wCand, "--junit", wOut, "--md"]);
  assert.equal(wr.status, 1);
  assert.match(wr.stdout, /Trajectory diff/);
  assert.equal(failuresOf(readFileSync(wOut, "utf8")), 1);
  // Identical: green with passing testcases.
  const iOut = join(dir, "junit-same.xml");
  assert.equal(run(["diff", base, base, "--junit", iOut]).status, 0);
  assert.equal(failuresOf(readFileSync(iOut, "utf8")), 0);
  // Refusals: overwrite an input, or share the --html path.
  assert.equal(run(["diff", base, cand, "--junit", base]).status, 2);
  const shared = join(dir, "shared.out");
  assert.equal(run(["diff", base, cand, "--html", shared, "--junit", shared]).status, 2);
  assert.equal(run(["diff", base, cand, "--junit", join(dir, "x.xml"), "--junit", join(dir, "y.xml")]).status, 2,
    "duplicate --junit is a usage error");
});

// --- HTML report upgrade: write/fork-state filters, jump, injection ---

test("diffHtml: write + fork-state filters, jump-to-first-fork, no-JS readable", () => {
  const a = trace([
    ev({ seq: 0, tool: "search", request: { q: "tokyo" } }),
    ev({ seq: 1, tool: "frobnicate", matchKey: "k1", request: { x: 1 } }),
    ev({ seq: 2, tool: "write_file", matchKey: "k2", request: { path: "a.md" } }),
  ], "base");
  const b = trace([
    ev({ seq: 0, tool: "search", request: { q: "tokyo" } }),
    ev({ seq: 1, tool: "frobnicate", matchKey: "k1", request: { x: 2 } }),
    ev({ seq: 2, tool: "write_file", matchKey: "k2", request: { path: "b.md" } }),
  ], "cand");
  const html = diffHtml(diffTraces(a, b, { writeTools: ["frobnicate"] }), a, b,
    { writeTools: ["frobnicate"] });
  for (const marker of ['id="f-write"', 'id="f-fork"', 'id="jump-fork"', 'href="#row-1"',
    'data-fork-state="first-fork"', 'data-fork-state="downstream"', 'data-fork-state="same"',
    'data-write="true"', 'data-write="false"', "write-badge", "<noscript>", 'id="no-rows"',
    "dataset.forkState", "dataset.write", "goFork"]) {
    assert.ok(html.includes(marker), `missing ${marker}`);
  }
  // Declared write tool is badged/filterable even without a name hint.
  assert.match(html, /frobnicate<\/code> <span class="badge fork-badge">⬅ FIRST FORK<\/span> <span class="badge write-badge">write<\/span>/);
  // Search index covers tool names and differing paths.
  assert.match(html, /data-search="[^"]*write_file[^"]*path[^"]*"/);
  assert.ok(!/src="http|href="http|@import|url\(http/.test(html), "no external assets");
  // Identical: no jump control, rows still render statically.
  const same = diffHtml(diffTraces(a, a), a, a);
  assert.ok(!same.includes('id="jump-fork"'));
  assert.ok(same.includes('data-fork-state="same"'));
});

test("diffHtml: </script>, <!--, U+2028/U+2029 in cassette text stay escaped", () => {
  const evil = "</script><!--\u2028\u2029<img src=x onerror=alert(1)>";
  const a = trace([ev({ tool: evil, request: { x: 1 } })]);
  const b = trace([ev({ tool: evil, request: { x: 2 } })]);
  const html = diffHtml(diffTraces(a, b), a, b);
  assert.equal(html.match(/<script>/g)?.length, 1, "exactly one script block");
  assert.equal(html.match(/<\/script>/g)?.length, 1, "payload cannot close the script");
  assert.ok(!html.includes("<!--"), "payload cannot open an HTML comment");
  assert.ok(html.includes("&lt;/script&gt;"), "escaped form present");
  const script = html.slice(html.indexOf("<script>"));
  assert.ok(!script.includes("onerror") && !script.includes("\u2028") && !script.includes("\u2029"),
    "no cassette data inside the script block");
  assert.ok(!/src="http|href="http/.test(html), "no external assets");
});
