import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, lstatSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, "../src/cli.js");
const FIXTURE = join(here, "../../examples/fixtures/baseline.jsonl");
const run = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });

test("cli: --version matches package.json; subcommand --help exits 0", () => {
  const pkg = JSON.parse(readFileSync(join(here, "../../package.json"), "utf8")) as { version: string };
  for (const flag of ["--version", "-v", "version"]) {
    const r = run([flag]);
    assert.equal(r.status, 0, flag);
    assert.equal(r.stdout.trim(), `agent-forkpoint ${pkg.version}`);
  }
  for (const args of [["diff", "--help"], ["fork", "-h"], ["help"]]) {
    const r = run(args);
    assert.equal(r.status, 0, args.join(" "));
    assert.match(r.stdout, /forkpoint fork/);
  }
});

test("cli: typo'd flag/command gets a did-you-mean, still exit 2", () => {
  const flag = run(["diff", "a.jsonl", "b.jsonl", "--fial-on", "fatal"]);
  assert.equal(flag.status, 2);
  assert.match(flag.stderr, /did you mean --fail-on/);
  const cmd = run(["dif", "a.jsonl", "b.jsonl"]);
  assert.equal(cmd.status, 2);
  assert.match(cmd.stderr, /did you mean "diff"/);
  // Single-dash flags are not silently treated as paths.
  const single = run(["diff", "-json", "a.jsonl", "b.jsonl"]);
  assert.equal(single.status, 2);
  assert.match(single.stderr, /unknown flag -json/);
});

test("cli: accept/migrate/--html write atomically (symlink + mode kept, no tmp left)", () => {
  const dir = mkdtempSync(join(tmpdir(), "forkpoint-cli-"));
  const candidate = join(dir, "candidate.jsonl");
  copyFileSync(FIXTURE, candidate);
  const realBaseline = join(dir, "real-baseline.jsonl");
  writeFileSync(realBaseline, "stale\n");
  chmodSync(realBaseline, 0o640);
  const baseline = join(dir, "baseline.jsonl");
  symlinkSync(realBaseline, baseline);

  const accept = run(["accept", candidate, baseline]);
  assert.equal(accept.status, 0, accept.stderr);
  assert.ok(lstatSync(baseline).isSymbolicLink(), "baseline symlink preserved");
  assert.equal(readFileSync(realBaseline, "utf8"), readFileSync(candidate, "utf8"));
  assert.equal(statSync(realBaseline).mode & 0o777, 0o640, "existing mode preserved");

  const migrate = run(["migrate", baseline]);
  assert.equal(migrate.status, 0, migrate.stderr);
  assert.ok(lstatSync(baseline).isSymbolicLink(), "migrate keeps symlink");
  assert.match(readFileSync(realBaseline, "utf8"), /"schemaVersion":2/);

  const realHtml = join(dir, "real.html");
  writeFileSync(realHtml, "stale");
  const html = join(dir, "report.html");
  symlinkSync(realHtml, html);
  const diff = run(["diff", candidate, candidate, "--html", html]);
  assert.equal(diff.status, 0, diff.stderr);
  assert.ok(lstatSync(html).isSymbolicLink(), "html symlink preserved");
  assert.match(readFileSync(realHtml, "utf8"), /<!doctype html>/i);

  assert.deepEqual(readdirSync(dir).filter((f) => f.includes("forkpoint-tmp")), []);
});
