// Packaging + export smoke test: pack the tarball exactly as npm would
// publish it, install it into a clean directory (zero runtime deps, so
// no network needed), then verify from the consumer's side:
//   1. the export surface is complete and importable via the exports map
//   2. record -> strict-replay works through the installed package
//   3. exception blocking: a drifted write tool in replay throws and
//      the live function is never executed; invalid options throw
//   4. the `forkpoint` bin runs and gates (diff exit codes)
//   5. the tarball ships no tests, sources, or fixtures
// Run: npm run smoke:pack
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "forkpoint-pack-"));
const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });

// 1. Pack (prepare script builds dist first).
const packJson = JSON.parse(run("npm", ["pack", "--json", "--pack-destination", work], { cwd: root }));
const packed = packJson[0];
const tarball = join(work, packed.filename);
const shipped = packed.files.map((f) => f.path);
for (const required of ["dist/src/index.js", "dist/src/index.d.ts", "dist/src/cli.js", "package.json"]) {
  assert.ok(shipped.includes(required), `tarball must ship ${required}`);
}
for (const path of shipped) {
  assert.ok(!path.startsWith("test/") && !path.startsWith("examples/") && !path.endsWith(".ts") || path.endsWith(".d.ts"),
    `tarball must not ship ${path}`);
}
console.log(`tarball ${packed.filename}: ${shipped.length} files, ${(packed.size / 1024).toFixed(1)} KiB`);

// 2. Install into a clean consumer directory.
const consumer = join(work, "consumer");
run("mkdir", ["-p", consumer]);
writeFileSync(join(consumer, "package.json"),
  JSON.stringify({ name: "consumer", private: true, type: "module" }));
run("npm", ["install", tarball, "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"],
  { cwd: consumer });
const installedPkg = JSON.parse(
  readFileSync(join(consumer, "node_modules/agent-forkpoint/package.json"), "utf8"));
assert.equal(installedPkg.name, "agent-forkpoint");
assert.ok(!installedPkg.dependencies || Object.keys(installedPkg.dependencies).length === 0,
  "zero runtime dependencies is a feature; keep it");

// 3. Consumer-side behavior, including exception blocking.
const check = `
import assert from "node:assert/strict";
import * as fp from "agent-forkpoint";
const expected = ["FlightRecorder","ReplayMissError","wrapFetch","wrapMcpClient",
  "diffTraces","diffMarkdown","diffHtml","diffReport","diffJunit","inspectTrace","verifyTrace",
  "verifyTraceText","readTrace","writeTrace","parseTrace","serializeTrace",
  "migrateTrace","TraceWriter","matrixReport","matrixMarkdown","matrixHtml","matrixJunit",
  "diffGithubAnnotations","matrixGithubAnnotations","diffSarif","matrixSarif","traceToOtlp",
  "captureGitFingerprint","canonical","fingerprint","redactValue","stripNoise",
  "prepare","aggregateSSE","scanSecrets","scanSecretKeys"];
for (const name of expected) assert.equal(typeof fp[name], "function", "missing export " + name);

// Record, then strict-replay through the installed package.
const rec = new fp.FlightRecorder({ mode: "record", writeTools: ["write_file"] });
await rec.tool("write_file", { path: "a.txt", content: "hi" }, async () => ({ ok: true }));
const baseline = rec.trace();
fp.writeTrace("baseline.jsonl", baseline);
fp.writeTrace("candidate.jsonl", baseline);

let liveWrites = 0;
const replay = new fp.FlightRecorder({ mode: "strict-replay", baseline });
assert.deepEqual(
  await replay.tool("write_file", { path: "a.txt", content: "hi" },
    async () => { liveWrites++; return { ok: false }; }),
  { ok: true });
replay.assertExhausted();
// Exception blocking: drifted write args throw, live fn never runs.
await assert.rejects(
  () => replay.tool("write_file", { path: "a.txt", content: "DRIFT" },
    async () => { liveWrites++; return { ok: true }; }),
  fp.ReplayMissError);
assert.equal(liveWrites, 0, "drifted write must be blocked before execution");
// Invalid options are rejected loudly, not silently reinterpreted.
assert.throws(() => new fp.FlightRecorder({ mode: "yolo" }), /invalid mode/);
console.log("consumer checks ok:", expected.length, "exports, replay + exception blocking verified");
`;
writeFileSync(join(consumer, "check.mjs"), check);
console.log(run("node", ["check.mjs"], { cwd: consumer }).trim());

// 4. The installed bin gates on diff.
const bin = join(consumer, "node_modules/.bin/forkpoint");
assert.ok(existsSync(bin), "forkpoint bin must be installed");
const same = spawnSync(bin, ["diff", "baseline.jsonl", "candidate.jsonl"], { cwd: consumer, encoding: "utf8" });
assert.equal(same.status, 0, `identical diff must exit 0, got ${same.status}: ${same.stderr}`);
const help = spawnSync(bin, ["--help"], { cwd: consumer, encoding: "utf8" });
assert.equal(help.status, 0);
assert.match(help.stdout, /forkpoint diff/);
console.log("bin checks ok: forkpoint diff exit 0 on identical, --help works");
console.log("smoke:pack PASS");
