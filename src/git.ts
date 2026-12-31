import { execFileSync } from "node:child_process";
import { sha256 } from "./normalize.js";

export interface GitFingerprint {
  gitSha: string;
  /** Hash of `git status --porcelain` + `git diff HEAD`; changes when the tree does. */
  dirtyTreeHash: string;
}

/**
 * Capture HEAD + dirty-tree fingerprint for the trace header (Roadmap
 * Phase 3, evidence-gated lite version): enough to tell whether two
 * traces were recorded against the same workspace state, without
 * building snapshot/restore machinery. Returns undefined outside a
 * git work tree or when git is unavailable — never throws.
 *
 * Usage: `new FlightRecorder({ mode, ...captureGitFingerprint() })`
 */
export function captureGitFingerprint(cwd: string = process.cwd()): GitFingerprint | undefined {
  const git = (args: string[]) => execFileSync("git", args, {
    cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
  try {
    const gitSha = git(["rev-parse", "HEAD"]).trim();
    if (!/^[0-9a-f]{7,64}$/i.test(gitSha)) return undefined;
    const status = git(["status", "--porcelain=v1"]);
    let diff = "";
    try { diff = git(["diff", "HEAD"]); } catch { /* unborn HEAD etc. */ }
    return { gitSha, dirtyTreeHash: sha256(status + "\0" + diff) };
  } catch {
    return undefined;
  }
}
