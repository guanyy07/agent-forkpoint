#!/usr/bin/env node
/**
 * Post or update the single forkpoint PR comment (sticky comment).
 *
 * Env:
 *   FORKPOINT_MARKDOWN_FILE  file containing the diff Markdown
 *   FORKPOINT_TOKEN          token with pull-requests: write (may be empty)
 *   GITHUB_REPOSITORY        owner/repo
 *   GITHUB_EVENT_PATH        event payload JSON (pull_request)
 *   FORKPOINT_DRY_RUN=1      print what would happen, call nothing
 *
 * Fork PRs: the default token is read-only there, so we skip commenting
 * (the step summary already carries the diff) instead of failing the job.
 * Never use pull_request_target to work around this — that would run
 * untrusted code with a write token.
 */
import { readFileSync } from "node:fs";

const MARKER = "<!-- agent-forkpoint -->";
const MAX = 60_000; // GitHub comment limit is 65536 chars; stay well under.

export function buildComment(markdown) {
  let body = `${MARKER}\n${markdown.trim()}\n`;
  if (body.length > MAX) {
    body = body.slice(0, MAX) +
      "\n\n_…truncated. Full diff is in the workflow step summary / HTML artifact._\n";
  }
  return body;
}

export function isForkPr(event, repository) {
  const head = event?.pull_request?.head?.repo?.full_name;
  return Boolean(head && repository && head !== repository);
}

async function main() {
  const mdFile = process.env.FORKPOINT_MARKDOWN_FILE;
  const token = process.env.FORKPOINT_TOKEN ?? "";
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  const dryRun = process.env.FORKPOINT_DRY_RUN === "1";
  if (!mdFile) { console.error("FORKPOINT_MARKDOWN_FILE not set"); process.exit(2); }
  const body = buildComment(readFileSync(mdFile, "utf8"));

  let event = {};
  try { event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8")); } catch { /* not a PR */ }
  const pr = event?.pull_request?.number;
  if (!pr) { console.log("Not a pull_request event; skipping PR comment."); return; }
  if (isForkPr(event, repo)) {
    console.log("::warning::Fork PR: token is read-only, skipping comment. Diff is in the step summary.");
    return;
  }
  if (!token) {
    console.log("::warning::No token provided; skipping PR comment. Diff is in the step summary.");
    return;
  }
  if (dryRun) {
    console.log(`[dry-run] would upsert sticky comment on ${repo}#${pr} (${body.length} chars)`);
    return;
  }

  const api = process.env.GITHUB_API_URL ?? "https://api.github.com";
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "content-type": "application/json",
  };
  // Find our previous comment (marker) across pages, update in place.
  let existingId;
  for (let page = 1; page <= 10 && !existingId; page++) {
    const res = await fetch(`${api}/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`, { headers });
    if (!res.ok) throw new Error(`list comments failed: ${res.status} ${await res.text()}`);
    const comments = await res.json();
    // Author check matters: anyone can paste the marker into their own
    // comment; we must only ever edit our own bot comment.
    const author = process.env.FORKPOINT_COMMENT_AUTHOR ?? "github-actions[bot]";
    existingId = comments.find((c) => c.user?.login === author &&
      typeof c.body === "string" && c.body.includes(MARKER))?.id;
    if (comments.length < 100) break;
  }
  const url = existingId
    ? `${api}/repos/${repo}/issues/comments/${existingId}`
    : `${api}/repos/${repo}/issues/${pr}/comments`;
  const res = await fetch(url, {
    method: existingId ? "PATCH" : "POST", headers, body: JSON.stringify({ body }),
  });
  if (!res.ok) throw new Error(`upsert comment failed: ${res.status} ${await res.text()}`);
  console.log(existingId ? `Updated forkpoint comment ${existingId}` : "Posted forkpoint comment");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
