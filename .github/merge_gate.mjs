#!/usr/bin/env node
// Merge rules as code (his card, 14 Dec 2026: "Rules, merge at once").
//
// A pull request merges itself, with no word from him, only when every rule passes:
//   1. Ready (not a draft) and targets the default branch. It holds all of main (so the CI that
//      ran on it is the CI of what lands), or, when main moved on, main changed none of the files
//      the PR changes and main's own CI is green (behind-main stalled most clean PRs, 14 Dec).
//   2. CI finished green on the head commit.
//   3. Codex (GPT, another lab) reviewed the head commit: its GitHub review, or its "Reviewed
//      commit" receipt when it found nothing. A new push makes it stale. Only Codex counts (his
//      "yes to all", 14 Dec, reviewer test): it posts as its own GitHub app, so no comment from
//      his account can stand in for it. A fresh Claude review (claude_review.mjs) runs beside
//      it; where a repo turns on rule 8 it counts too, but never in place of Codex.
//   4. Every Codex finding is closed: its threads resolved, and no "changes requested".
//   5. The body has a "Risk:" line and an "Undo:" line, and the undo works: the merged
//      change reverts cleanly (tried in a scratch copy).
//   6. It touches nothing on the his-word list: workflow files, the merge rules, keys
//      and secrets, money; and it has no "hold" or "needs-his-word" label.
//   7. Where a repo's config sets "review_rounds" (N): once Codex has found problems on N
//      commits, a further fix commit needs his word (no endless review and fix loop).
//   8. Where a repo's config sets "claude_review" (Stage Spaces, his words 14 Dec: "PRs merge once
//      Codex and a fresh Claude review both pass"): the repo's claude-review workflow reviewed the
//      head commit, and found nothing serious or had each finding answered by the writer.
//      Where it sets "needs_check", the named CI check ran and passed on the head commit
//      (a run the machine did, in place of a "pass" line pasted into the body).
//   9. Where a repo's config sets "main_red_holds" (Stage Spaces; his "ok", 16 Dec, to the fix "When a merge
//      breaks a spec on main, stop merging other PRs until it's fixed"): while the newest finished run of a named
//      check on main failed, no PR merges, except one whose body has a "Fixes main:" line; while it is
//      still running on main, or main can't be read, nothing merges at all. After each merge the gate
//      starts the named workflows on main, from main's last green commit for that check, so its own
//      merges get checked too (a push made with the workflow's token starts no workflow), and it
//      merges one PR per run.
// Stall alert (his ask, 14 Dec, after two clean PRs sat 11 hours): a PR that is ready by signals
// read apart from the rules above (not a draft, no hold, CI green, Codex clean on the head commit) and
// still waits after "stall_hours" (default 2) for a reason no person owns gets the label
// merge-stalled and one comment that names him, per head commit.
// Pilot: merges are labelled auto-merged and he taps fine/bad on each (20 in the test repos,
// about 60 in Stage Spaces, his "ye sall 9", 14 Dec). One revert or two "bad" and this goes
// back to his word (remove the workflow). The tap: a thumbs up or down on the PR itself or on
// the gate's "Merged by the merge rules" comment (a pilot-fine or pilot-bad label still counts).
//
//     node merge_gate.mjs                 # in GitHub Actions: check every open PR, merge the ready ones
//     DRY=1 node merge_gate.mjs           # say what it would do
//     node merge_gate.mjs --pr 12         # one PR
//
// This file is copied into each repo as .github/merge_gate.mjs, with py-regex.mjs beside it (the
// repo's config patterns are Python regexes). The source is claude-extras/system-watch/; the daily
// watch flags a copy that differs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pyRe } from './py-regex.mjs';

// Everything a test may swap out lives on `api`; the gate calls through it.
export const api = { REPO: process.env.GITHUB_REPOSITORY || '' };

export const OTHER_LAB = new Set(['chatgpt-codex-connector[bot]', 'chatgpt-codex-connector']);
export const HIS_WORD_PATHS = pyRe(
  String.raw`^(\.github/|ci/|.*merge_gate\.(py|mjs)$|.*claude_review\.(py|mjs)$|.*\.workflow\.yml$|MERGING\.md$|(.*/)?decided\.md$)` +
  String.raw`|(^|/)(\.env[^/]*|.*secret[^/]*|.*credential[^/]*|.*\.pem|.*\.key)$` +
  String.raw`|(^|/)[^/]*(billing|payment|stripe|invoice|pricing|spend)[^/]*(/|$)`, 'i');
export const HOLD_LABELS = new Set(['hold', 'needs-his-word']);
const GREEN = new Set(['success', 'skipped', 'neutral']); // but at least one check must be a real success
const SELF_CHECKS = new Set(['merge-gate']);
const STALL_LABEL = 'merge-stalled';
const STALL_HOURS = 2;
// Reasons a person owns: a stall alert for these would be noise (his word, a label, a pasted line).
const PERSON_OWNED = ['draft', 'his word', 'label ', 'pilot stopped', 'review cap', 'no Risk', 'no Undo',
  'touches ', 'targets ', 'Claude review found', 'take main in'];
// A repo can add its own rules in .github/merge-gate.json on main (read from the checkout of main,
// never from the PR): "his_word" more path patterns that need his word; "needs_line" a body line a PR
// must carry when it touches some paths, e.g. a test run only a machine can do; "also_push" branches
// moved to the merge commit after a merge (fast-forward only); "review_rounds" the cap on review
// rounds (rule 7); "stall_hours" how long a ready PR may wait before the stall alert; "needs_check" a CI
// check that must have run and passed on the head when a PR touches some paths (a test run by a machine,
// not a line pasted into the body); "claude_review" true when the fresh Claude review (claude_review.mjs)
// must pass too (rule 8); "strict_behind" true when a PR behind main always waits (rule 1's old form);
// "main_red_holds" {"checks": [names], "dispatch": {workflow file: the check it produces},
// "base_input": [workflow files that take a "base" input], "look_back": N, "alert_minutes": N (default 20),
// "paths": {check name: pattern a hand merge must touch for that check to run on its push}}
// for rule 9. Patterns are Python regexes, read with py-regex.mjs.
const CONFIG_FILE = path.join('.github', 'merge-gate.json');
const FOOTER = '\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_';

const labelsOf = (x) => new Set((x.labels || []).map((l) => l.name));
const isDry = () => Boolean(process.env.DRY);
// Python's "{:.0f}": half to even at an exact half.
const f0 = (x) => { let r = Math.round(x); if (Math.abs(x - Math.trunc(x)) === 0.5) r = 2 * Math.round(x / 2); return String(r === 0 ? 0 : r); };
const ts = (s) => Date.parse(s);

export function loadConfig(file = CONFIG_FILE) {
  if (!fs.existsSync(file)) return {};
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  const known = new Set(['his_word', 'needs_line', 'needs_check', 'also_push', 'why', 'review_rounds',
    'stall_hours', 'claude_review', 'strict_behind', 'main_red_holds']);
  const unknown = Object.keys(cfg).filter((k) => !known.has(k)).sort();
  if (unknown.length) throw new Error(`unknown keys in ${file}: [${unknown.map((k) => `'${k}'`).join(', ')}]`);
  return cfg;
}

api.gh = function gh(...args) {
  let raw = false;
  if (args.length && typeof args.at(-1) === 'object' && args.at(-1) !== null && 'raw' in args.at(-1)) raw = args.pop().raw;
  const r = spawnSync('gh', ['api', ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status) throw new Error(`gh api ${args[0]}: ${(r.stderr || r.error?.message || '').trim().slice(0, 200)}`);
  return raw ? r.stdout : JSON.parse(r.stdout || 'null');
};

// Every page of a list endpoint (a rule that only saw page one could miss a failing check).
api.ghAll = function ghAll(p, key = null) {
  const out = [];
  for (let page = 1; ; page++) {
    const sep = p.includes('?') ? '&' : '?';
    const got = api.gh(`${p}${sep}per_page=100&page=${page}`);
    const items = key ? got[key] : got;
    out.push(...items);
    if (items.length < 100) return out;
  }
};

// When Codex said the head commit is clean, from its own comments ("" if it hasn't).
// A clean Codex run leaves no review. It leaves one of two comments:
// - a receipt: codex-review-receipt marker and "Reviewed commit: `<sha prefix>`";
// - its review summary, one comment it edits in place: a codex-review-state:v1 JSON line whose
//   code_review names the commit, "completed", and no unresolved findings. A review started by
//   marking the draft ready leaves only this one (claude-skills#25 waited 11 hours on it).
// Findings still come as review threads, which block on their own.
export function codexCleanAt(comments, head) {
  for (const c of comments) {
    if (!OTHER_LAB.has(c.user.login)) continue;
    if (c.body.includes('codex-review-receipt')) {
      const m = /Reviewed commit:\**\s*`([0-9a-f]{7,40})`/.exec(c.body);
      if (m && head.startsWith(m[1])) return c.created_at || '?';
    }
    const m = /<!-- codex-review-state:v1 ([^]*?) -->/.exec(c.body);
    if (m) {
      let st;
      try { st = JSON.parse(m[1]).code_review; } catch { continue; }
      if (!st || typeof st !== 'object') continue;
      if (st.commit_sha === head && st.status === 'completed' && st.has_unresolved_findings === false) {
        return c.updated_at || c.created_at || '?';
      }
    }
  }
  return '';
}

export const codexReceipt = (comments, head) => Boolean(codexCleanAt(comments, head));

export const CLAUDE_POSTER = 'github-actions[bot]'; // the repo's claude-review workflow; a person's account can't stand in

// Where the fresh Claude review of the head commit stands (rule 8):
// "" none yet; "clean" no serious problems; "answered" findings, each answered in a later comment
// that starts "Answered: Claude review of <sha7>" and has one numbered line per finding;
// "cut" when the diff was cut at the reviewer's limit (read only in part, so neither clean nor
// answerable); or "open N" when N findings are not answered. Only the workflow's bot counts as the reviewer;
// the answer must come from the PR's writer (`writer`, the PR author's login).
export function claudeReview(comments, head, writer = '') {
  const sha7 = head.slice(0, 7);
  const reviews = comments.filter((c) => c.user.login === CLAUDE_POSTER && c.body.startsWith(`Claude review of ${sha7}`));
  if (!reviews.length) return '';
  const last = reviews.at(-1);
  if (last.body.includes('only the first part was reviewed')) return 'cut';
  const found = [...new Set([...last.body.matchAll(/^(\d+)\. \*\*/gm)].map((m) => Number(m[1])))].sort((a, b) => a - b);
  if (!found.length) return last.body.includes('No serious problems found') ? 'clean' : '';
  for (const a of comments) {
    if (a.user.login === writer && writer !== CLAUDE_POSTER && (a.created_at || '') >= (last.created_at || '')
        && a.body.trimStart().startsWith(`Answered: Claude review of ${sha7}`)) {
      const said = new Set([...a.body.matchAll(/^\s*(\d+)\./gm)].map((m) => Number(m[1])));
      if (found.every((n) => said.has(n))) return 'answered';
    }
  }
  return `open ${found.length}`;
}

// The commits on which the repo's Claude review (its bot) found problems: rule 7 counts them
// with Codex's, so a third fix commit after two rounds of either needs his word.
export function claudeProblemRounds(comments) {
  const shas = new Set();
  for (const c of comments) {
    const m = c.user.login === CLAUDE_POSTER ? /^Claude review of ([0-9a-f]{7})/.exec(c.body) : null;
    if (m && /^\d+\. \*\*/m.test(c.body)) shas.add(m[1]);
  }
  return shas;
}

const RED = new Set(['failure', 'timed_out', 'action_required', 'startup_failure', 'error']); // error: a classic status
const SAYS_NOTHING = new Set(['cancelled', 'skipped', 'neutral', 'stale']);
export const state = { MERGED: false, STARTED: new Map() }; // MERGED: this run merged a PR (rule 9 stops the run there)
const FIXES_MAIN = /^\s*Fixes main:/m;

// Rule 9's test. history: [[sha, {check name: conclusion or null}]], main's commits newest first.
// For each named check, walk back to the newest run on main: a failed one holds ("red"), and so does
// one still going ("running"), since that merge isn't checked yet. A cancelled or skipped run says
// nothing, so the walk goes on. A commit with no run of the check is passed over only if it didn't
// need one (expects(sha) says which checks a commit needs: all after a gate merge, and after a hand
// merge those whose paths it touched). If it did, the check holds as "missing" there, so a later
// docs-only merge can't release an unchecked one (Codex, stage-spaces#173).
// Returns [[name, sha7, "red", "running" or "missing"]].
export function mainHolds(history, names, expects = () => []) {
  const holds = [];
  for (const name of names) {
    for (const [sha, checks] of history) {
      if (!(name in checks)) {
        if (expects(sha).includes(name)) { holds.push([name, sha.slice(0, 7), 'missing']); break; }
        continue;
      }
      if (SAYS_NOTHING.has(checks[name])) continue;
      if (checks[name] === null) holds.push([name, sha.slice(0, 7), 'running']);
      else if (RED.has(checks[name])) holds.push([name, sha.slice(0, 7), 'red']);
      break;
    }
  }
  return holds;
}

// The newest main commit on which `name` passed ("" if none in the history). A run on main
// checks everything since then, so a narrow green run can't hide an older red one.
export function lastGreen(history, name) {
  const hit = history.find(([, checks]) => checks[name] === 'success');
  return hit ? hit[0] : '';
}

// Like ciResults, but for each check name the newest run that says something: a re-run that
// was cancelled can't hide the failure it re-ran (Codex, claude-extras#66). Classic statuses come
// newest first per context, and the first one is kept.
api.rule9Results = function rule9Results(sha) {
  const out = {};
  // filter=all: every attempt, not only the latest, so a cancelled re-run can't hide a failure (Codex)
  const runs = api.ghAll(`repos/${api.REPO}/commits/${sha}/check-runs?filter=all`, 'check_runs').sort((a, b) => b.id - a.id);
  for (const r of runs) {
    if (SELF_CHECKS.has(r.name) || r.name in out) continue;
    const got = r.status === 'completed' ? r.conclusion : null;
    if (!SAYS_NOTHING.has(got)) {
      out[r.name] = got;
      if (got === null) state.STARTED.set(`${sha}\u0000${r.name}`, r.started_at || r.created_at || '');
    }
  }
  for (const st of api.gh(`repos/${api.REPO}/commits/${sha}/status`).statuses) {
    const key = `status:${st.context}`;
    const map = { success: 'success', pending: null };
    if (!(key in out)) out[key] = st.state in map ? map[st.state] : st.state;
  }
  return out;
};

// Rule 9 on main now: [holds, {check name: its last green sha}, [checks main's tip still needs
// and has no run of], [tip sha, {sha7: minutes since that main commit was made}]]. Empty when the
// rule is off. Each hold is timed from its own commit, so later merges don't restart the clock for an
// older commit that is still missing a run (Claude review of 5e4c29c).
export function mainState(defaultBranch, cfg) {
  const rule = cfg.main_red_holds || {};
  if (!(rule.checks || []).length) return [[], {}, [], ['', 0]];
  const commits = firstParent(api.gh(`repos/${api.REPO}/commits?sha=${defaultBranch}&per_page=100`), Number(rule.look_back ?? 30),
    (sha) => api.gh(`repos/${api.REPO}/commits/${sha}`));
  // read newest first, and stop once every check has a green run: nothing older changes the
  // answer, and this keeps a busy hour's gate runs inside the API quota (Claude review of 15454ab)
  const history = [];
  for (const c of commits) {
    history.push([c.sha, api.rule9Results(c.sha)]);
    if (rule.checks.every((n) => history.some(([, r]) => r[n] === 'success'))) break;
  }
  const memo = new Map();
  const expects = (sha) => { if (!memo.has(sha)) memo.set(sha, api.expectedOn(sha, rule)); return memo.get(sha); };
  // no green run in the look-back: check from the oldest commit read, not only the last merge
  const oldest = commits.length && (commits.at(-1).parents || []).length ? commits.at(-1).parents[0].sha : '';
  const holds = mainHolds(history, rule.checks, expects);
  // a check with no run that says anything in the whole look-back is unchecked, not green: an old
  // failure may sit just past it. Start it on the tip and hold till it comes (Codex, stage-spaces#173)
  const held = new Set(holds.map(([n]) => n));
  for (const n of rule.checks) {
    if (history.length && !held.has(n) && !history.some(([, r]) => n in r && r[n] !== null && !SAYS_NOTHING.has(r[n]))) {
      holds.push([n, history[0][0].slice(0, 7), 'missing']);
    }
  }
  const greenAt = {};
  for (const n of rule.checks) greenAt[n] = lastGreen(history, n) || oldest;
  return [holds, greenAt,
    holds.filter(([, , kind]) => kind === 'missing').map(([n]) => n), // started on the tip, from the last green commit
    commits.length ? [commits[0].sha, ages(commits, holds)] : ['', {}]];
}

// {sha7: minutes since that main commit was made}, plus {"sha7:check": minutes since its run
// started} for a run still going, so a run started late on an old commit isn't called late at once
// (Claude review of 15454ab).
function ages(commits, holds) {
  const out = {};
  const full = {};
  for (const c of commits) { out[c.sha.slice(0, 7)] = ageMinutes(c); full[c.sha.slice(0, 7)] = c.sha; }
  for (const [name, sha7, kind] of holds) {
    const started = state.STARTED.get(`${full[sha7] ?? ''}\u0000${name}`);
    if (kind === 'running' && started) out[`${sha7}:${name}`] = (Date.now() - ts(started)) / 60000;
  }
  return out;
}

const ageMinutes = (commit) => (Date.now() - ts(commit.commit.committer.date)) / 60000;

// Main's own history: from the tip, follow each commit's first parent. The commits API also
// lists the branch commits a merge commit brought in, whose PR runs say nothing about main.
// A big hand merge can push its first parent off the fetched page: then fetch that commit by
// itself, so the look-back is always read in full (Codex, claude-extras#66).
export function firstParent(commits, limit, fetch = null) {
  const bySha = new Map(commits.map((c) => [c.sha, c]));
  const out = [];
  let at = commits.length ? commits[0].sha : '';
  while (at && out.length < limit) {
    if (!bySha.has(at)) {
      if (!fetch) break;
      bySha.set(at, fetch(at));
    }
    const c = bySha.get(at);
    out.push(c);
    const parents = c.parents || [];
    at = parents.length ? parents[0].sha : '';
  }
  return out;
}

// The named checks a main commit needs a run of. A gate merge starts every workflow in
// "dispatch". A hand merge's push starts each check unless "paths" names a pattern for it that none
// of the commit's files match (pc-check runs on a push only when v2/ changed).
api.expectedOn = function expectedOn(sha, rule) {
  if (api.isGateMerge(sha)) return [...rule.checks];
  const commit = api.gh(`repos/${api.REPO}/commits/${sha}`);
  // both ends of a rename: moving a file out of v2/ still touches v2/ (Codex, stage-spaces#173)
  const pathsOf = (fs_) => fs_.flatMap((f) => [f.filename, f.previous_filename]).filter(Boolean);
  let files = pathsOf(commit.files || []);
  const parents = commit.parents || [];
  if (parents.length > 1) { // a merge.sh merge commit: what it changed on main is the diff from its first parent
    files = pathsOf(api.gh(`repos/${api.REPO}/compare/${parents[0].sha}...${sha}`).files || []);
  }
  if (!files.length || files.length >= 300) {
    // an empty file list, or one cut off at 300: we can't tell what it touched, so expect
    // every check (fail closed; Claude review of 5436081)
    return [...rule.checks];
  }
  const paths = rule.paths || {};
  return rule.checks.filter((n) => !(n in paths) || files.some((f) => pyRe(paths[n]).test(f)));
};

// The commits on which Codex found problems (it leaves a review only when it has some;
// a clean run leaves a receipt comment). Each is one round of review and fix.
export function problemRounds(codexReviews) {
  return [...new Set(codexReviews.filter((r) => r.commit_id && ['COMMENTED', 'CHANGES_REQUESTED'].includes(r.state))
    .map((r) => r.commit_id.slice(0, 7)))].sort();
}

// True when the head would start a review round past the cap: N rounds already found problems
// and the head is a new commit after them (answering the last round's findings stays allowed).
export function overRoundCap(rounds, head, cap) {
  return Boolean(cap) && (rounds.length > cap || (rounds.length === cap && !rounds.includes(head.slice(0, 7))));
}

// Pure rule check. facts: what was gathered from GitHub. Returns the reasons it can't merge.
export function decide(pr, facts) {
  const no = [];
  if (pr.draft) no.push('draft');
  if (pr.base.ref !== facts.default_branch) no.push(`targets ${pr.base.ref}, not ${facts.default_branch}`);
  const cfg = facts.config || {};
  if (facts.behind_by > 0 && cfg.strict_behind) {
    no.push(`behind main by ${facts.behind_by} commit(s): take main in and run the checks again`);
  } else if (facts.behind_by > 0) {
    const mainFiles = facts.main_files;
    const mf = new Set(mainFiles || []);
    const both = [...new Set(facts.files.filter((f) => mf.has(f)))].sort();
    if (mainFiles === null || mainFiles === undefined) no.push(`behind main by ${facts.behind_by} commit(s), and main's changes can't be read`);
    else if (both.length) no.push(`behind main by ${facts.behind_by} commit(s) that also change ${both.slice(0, 3).join(', ')}`);
    else if (!facts.main_green) no.push(`behind main by ${facts.behind_by} commit(s), and main's CI is not green`);
  }
  const checks = facts.checks || {};
  const entries = Object.entries(checks);
  if (!entries.length) no.push('no CI ran on the head commit');
  const pending = entries.filter(([, c]) => c === null).map(([n]) => n);
  const failed = entries.filter(([, c]) => c !== null && !GREEN.has(c)).map(([n]) => n);
  if (entries.length && !pending.length && !failed.length && !Object.values(checks).includes('success')) {
    no.push('no check actually passed (all skipped or neutral)');
  }
  if (pending.length) no.push(`CI still running (${pending.join(', ')})`);
  if (failed.length) no.push(`CI failed (${failed.join(', ')})`);
  if (!facts.codex_on_head) no.push('no Codex review of the head commit');
  if (facts.codex_open_threads) no.push(`${facts.codex_open_threads} Codex finding(s) not resolved (any commit)`);
  if (facts.codex_changes_requested) no.push('Codex requested changes');
  if (facts.pilot_stopped) no.push(facts.pilot_stopped);
  const body = pr.body || '';
  if (!/^\s*Risk:/m.test(body)) no.push('no Risk: line');
  if (!/^\s*Undo:/m.test(body)) no.push('no Undo: line');
  const rounds = facts.problem_rounds || [];
  if (overRoundCap(rounds, facts.head || '', cfg.review_rounds)) {
    no.push(`review cap: the reviews found problems on ${rounds.length} commits, `
      + `the most is ${cfg.review_rounds}; a further round needs his word`);
  }
  const extra = (cfg.his_word || []).map((p) => pyRe(p));
  const his = facts.files.filter((f) => HIS_WORD_PATHS.test(f) || extra.some((x) => x.test(f)));
  if (his.length) no.push(`needs his word, touches ${his.slice(0, 3).join(', ')}`);
  for (const rule of cfg.needs_line || []) {
    const touched = facts.files.filter((f) => pyRe(rule.paths).test(f));
    const line = rule.line.replaceAll('{sha7}', pyEscape((facts.head || '').slice(0, 7)));
    if (touched.length && !pyRe(line, 'm').test(body)) no.push(`touches ${touched[0]}: ${rule.why}`);
  }
  for (const rule of cfg.needs_check || []) {
    const touched = facts.files.filter((f) => pyRe(rule.paths).test(f));
    if (touched.length && checks[rule.check] !== 'success') {
      no.push(`no passing ${rule.check} run on the head commit (${touched[0]}: ${rule.why})`);
    }
  }
  if (cfg.claude_review) {
    const st = facts.claude_review || '';
    if (!st) no.push('no Claude review of the head commit yet');
    else if (st === 'cut') no.push('the Claude review read only part of the diff (it was cut at its limit): split the PR, or it needs his word');
    else if (st.startsWith('open')) {
      no.push(`Claude review found ${st.split(' ')[1]} problem(s): fix them, or answer each in a comment `
        + `that starts "Answered: Claude review of ${(facts.head || '').slice(0, 7)}"`);
    }
  }
  const holds = facts.main_red || [];
  const onlyRed = holds.every(([, , kind]) => kind === 'red');
  if (holds.length && !(onlyRed && FIXES_MAIN.test(body))) { // a fix may land on red, never on unknown
    const [name, sha7, kind] = holds[0];
    if (kind === 'red') {
      no.push(`main is red: ${name} failed on ${sha7}; nothing else merges until main is fixed `
        + '(the PR that fixes it says "Fixes main:" in its body)');
    } else {
      no.push(`main is not checked yet: ${name} is ${kind} on ${sha7}; the next merge waits for it`);
    }
  }
  const held = [...HOLD_LABELS].filter((l) => labelsOf(pr).has(l));
  if (held.length) no.push(`label ${held.join(', ')}`);
  if (facts.undo_ok === false) no.push('the revert does not apply cleanly');
  return no;
}

// re.escape: every character but letters, digits and _ gets a backslash.
const pyEscape = (s) => s.replace(/[^A-Za-z0-9_]/g, (c) => '\\' + c);

// Every check run and classic commit status on one commit: {name: conclusion, or null while
// running}, and when the check runs finished. The gate's own run doesn't count.
api.ciResults = function ciResults(sha) {
  const runs = api.ghAll(`repos/${api.REPO}/commits/${sha}/check-runs`, 'check_runs');
  const checks = {}, doneAt = [];
  // Same name twice (two workflows, or a re-run): keep the newest run of each name.
  for (const r of [...runs].sort((a, b) => a.id - b.id)) {
    if (SELF_CHECKS.has(r.name)) continue;
    checks[r.name] = r.status === 'completed' ? r.conclusion : null;
    if (r.completed_at) doneAt.push(r.completed_at);
  }
  // Classic commit statuses too, not only check runs.
  for (const st of api.gh(`repos/${api.REPO}/commits/${sha}/status`).statuses) {
    const map = { success: 'success', pending: null };
    checks[`status:${st.context}`] = st.state in map ? map[st.state] : st.state;
    if (st.state !== 'pending' && st.updated_at) doneAt.push(st.updated_at); // the stall clock starts when the last result came in
  }
  return [checks, doneAt];
};

// Finished, nothing failed, and at least one real success (the same test decide() makes).
export function ciGreen(checks) {
  const v = Object.values(checks);
  return v.length > 0 && v.every((c) => c !== null && GREEN.has(c)) && v.includes('success');
}

// Main's CI. The gate merges with the workflow's own token, and a push made with it starts no
// workflow, so a commit the gate merged carries no CI of its own (Codex, handoff#9); its PR's CI
// was green on the PR head before it landed. So walk back from main's tip, past gate merges only,
// to the newest commit with CI. Any other commit without CI yet (a hand merge whose run hasn't
// registered) means not green: wait for it (Codex, claude-extras#48).
export function mainCiGreen(defaultBranch, lookBack = 300) {
  for (let page = 1; page * 100 <= lookBack; page++) {
    const commits = api.gh(`repos/${api.REPO}/commits?sha=${defaultBranch}&per_page=100&page=${page}`);
    for (const c of commits) {
      const [checks] = api.ciResults(c.sha);
      if (Object.keys(checks).length) return ciGreen(checks);
      if (!api.isGateMerge(c.sha)) return false;
    }
    if (commits.length < 100) return false;
  }
  return false;
}

// True when this main commit is the squash the gate made: an auto-merged PR's merge commit.
api.isGateMerge = function isGateMerge(sha) {
  return api.gh(`repos/${api.REPO}/commits/${sha}/pulls`).some((p) => p.merge_commit_sha === sha && labelsOf(p).has('auto-merged'));
};

api.gather = function gather(pr, defaultBranch) {
  const n = pr.number, head = pr.head.sha;
  const cmp = api.gh(`repos/${api.REPO}/compare/${defaultBranch}...${head}`);
  let mainFiles = [], mainGreen = true;
  if (cmp.behind_by > 0) {
    // What main changed since this PR branched off, and whether main's own CI passes.
    const moved = api.gh(`repos/${api.REPO}/compare/${cmp.merge_base_commit.sha}...${defaultBranch}`);
    mainFiles = (moved.files || []).length >= 300 ? null // GitHub lists 300 at most
      : (moved.files || []).flatMap((f) => [f.filename, f.previous_filename]).filter(Boolean);
    mainGreen = mainCiGreen(defaultBranch);
  }
  const [checks, doneAt] = api.ciResults(head);
  const reviews = api.ghAll(`repos/${api.REPO}/pulls/${n}/reviews`);
  const comments = api.ghAll(`repos/${api.REPO}/issues/${n}/comments`);
  const codexReviews = reviews.filter((r) => OTHER_LAB.has(r.user.login));
  const onHead = codexReviews.filter((r) => r.commit_id === head && ['COMMENTED', 'APPROVED'].includes(r.state));
  const cleanAt = onHead.length ? (onHead.at(-1).submitted_at || '?') : codexCleanAt(comments, head);
  const latest = codexReviews.length ? codexReviews.at(-1).state : '';
  // Open Codex threads block whatever commit they were on, and whoever reviewed the head.
  const [owner, name] = api.REPO.split('/');
  const q = 'query($o:String!,$r:String!,$n:Int!,$c:String){repository(owner:$o,name:$r){pullRequest(number:$n)'
    + '{reviewThreads(first:100,after:$c){pageInfo{hasNextPage endCursor}'
    + 'nodes{isResolved comments(first:1){nodes{author{login}}}}}}}}';
  let openThreads = 0, cursor = null;
  for (;;) {
    const args = ['api', 'graphql', '-f', `query=${q}`, '-f', `o=${owner}`, '-f', `r=${name}`, '-F', `n=${n}`];
    if (cursor) args.push('-f', `c=${cursor}`);
    const r = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    let d;
    try { d = JSON.parse(r.stdout || '{}'); } catch { d = {}; }
    if (!d || !('data' in d)) { // fail closed: unreadable threads mean the PR waits
      throw new Error(`can't read review threads: ${JSON.stringify(d?.errors ?? d).slice(0, 150)}`);
    }
    const threads = d.data.repository.pullRequest.reviewThreads;
    for (const t of threads.nodes) {
      const who = ((t.comments.nodes || [])[0] || {}).author?.login || '';
      if (!t.isResolved && who.startsWith('chatgpt-codex-connector')) openThreads++;
    }
    if (!threads.pageInfo.hasNextPage) break;
    cursor = threads.pageInfo.endCursor;
  }
  const files = [];
  for (const f of api.ghAll(`repos/${api.REPO}/pulls/${n}/files`)) {
    files.push(f.filename);
    if (f.previous_filename) files.push(f.previous_filename); // a rename away from a protected path counts too
  }
  return {
    default_branch: defaultBranch, head, behind_by: cmp.behind_by, checks,
    main_files: mainFiles, main_green: mainGreen,
    codex_on_head: Boolean(cleanAt), codex_open_threads: openThreads,
    codex_clean_at: cleanAt,
    ci_done_at: doneAt.length ? [...doneAt].sort().at(-1) : '', comments,
    claude_review: claudeReview(comments, head, pr.user.login),
    codex_changes_requested: latest === 'CHANGES_REQUESTED',
    files, problem_rounds: [...new Set([...problemRounds(codexReviews), ...claudeProblemRounds(comments)])].sort(),
  };
};

// Squash the PR onto main in a scratch clone, commit it, then revert it; every step must succeed.
// A single squash commit at the top of main always reverts, so what this really proves is that
// the squash applies, is not empty, and the revert leaves main exactly as it was.
api.undoWorks = function undoWorks(pr, defaultBranch) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-gate-'));
  try {
    const token = process.env.GH_TOKEN || (spawnSync('gh', ['auth', 'token'], { encoding: 'utf8' }).stdout || '').trim();
    const url = `https://x-access-token:${token}@github.com/${api.REPO}.git`;
    const run = (...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    spawnSync('git', ['clone', '-q', '--no-tags', url, d], { encoding: 'utf8' });
    run('fetch', '-q', 'origin', `pull/${pr.number}/head:pr`);
    run('checkout', '-q', defaultBranch);
    const before = run('rev-parse', 'HEAD^{tree}').stdout.trim();
    if (run('merge', '--squash', 'pr').status) return false;
    const env = ['-c', 'user.name=merge-gate', '-c', 'user.email=merge-gate@localhost'];
    if (run(...env, 'commit', '-q', '-m', 'squash').status) return false; // nothing to commit: an empty PR
    if (run(...env, 'revert', '--no-edit', 'HEAD').status) return false;
    return run('rev-parse', 'HEAD^{tree}').stdout.trim() === before;
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
};

// The pilot's fail line (his pick, 14 Dec): one revert or two "bad" taps among the
// auto-merged PRs stops all merging by rule until the workflow is changed.
// A revert counts whether or not anyone labels it: a commit on main that says
// "This reverts commit <sha>" for an auto-merged PR's merge commit, or is titled
// Revert "<that PR's title>", counts as well as a `reverted` label.
export function pilotStop(defaultBranch = 'main') {
  const merged = api.ghAll(`repos/${api.REPO}/issues?state=closed&labels=auto-merged`);
  const bad = merged.filter((i) => pilotMark(i, readTaps(i.number)) === 'bad').length;
  let reverted = merged.filter((i) => (i.labels || []).some((lb) => lb.name === 'reverted')).length;
  if (merged.length && !reverted) {
    const prs = merged.map((i) => api.gh(`repos/${api.REPO}/pulls/${i.number}`));
    const since = prs.map((p) => p.merged_at).filter(Boolean).sort()[0];
    const commits = api.ghAll(`repos/${api.REPO}/commits?sha=${defaultBranch}&since=${since}`);
    reverted = countReverts(prs, commits.map((c) => c.commit.message));
  }
  if (reverted >= 1 || bad >= 2) return `pilot stopped: ${reverted} reverted, ${bad} marked bad; merges need his word again`;
  return '';
}

// Reactions on the PR and on the gate's merge comment: where his fine/bad tap lands.
function readTaps(n) {
  const taps = api.ghAll(`repos/${api.REPO}/issues/${n}/reactions`);
  for (const c of api.ghAll(`repos/${api.REPO}/issues/${n}/comments`)) {
    if (c.user.login === 'github-actions[bot]' && c.body.startsWith('Merged by the merge rules')) {
      taps.push(...api.ghAll(`repos/${api.REPO}/issues/comments/${c.id}/reactions`));
    }
  }
  return taps;
}

// 'bad', 'fine' or '' for one auto-merged PR. A label counts, and so does a thumbs down or up
// from the repo owner on the PR or on the gate's merge comment (one tap on his phone). Bad wins.
export function pilotMark(issue, taps, owner = null) {
  owner = owner || api.REPO.split('/')[0];
  const labels = labelsOf(issue);
  const mine = new Set(taps.filter((t) => t.user.login === owner).map((t) => t.content));
  if (labels.has('pilot-bad') || mine.has('-1')) return 'bad';
  if (labels.has('pilot-fine') || mine.has('+1')) return 'fine';
  return '';
}

// The stall alert's test, read apart from decide(): the PR looks ready (not a draft, no hold
// label, every check finished green, Codex clean on the head commit by name), has looked ready for `hours`,
// and every reason it still waits is one no person owns. Returns how long it has looked ready, in hours, or 0.
// `now` is a time in milliseconds.
export function stalled(pr, facts, reasons, now, hours = STALL_HOURS) {
  if (pr.draft || [...HOLD_LABELS].some((l) => labelsOf(pr).has(l))) return 0;
  if (!ciGreen(facts.checks)) return 0; // the merge rule's test: finished, nothing failed, one real success
  const codexAt = facts.codex_clean_at || '';
  if (!codexAt || facts.codex_open_threads) return 0;
  if (!reasons.length || reasons.some((r) => PERSON_OWNED.some((w) => r.includes(w)))) return 0;
  const since = [codexAt, ...(facts.ci_done_at ? [facts.ci_done_at] : [])].sort().at(-1);
  if (since === '?') return 0;
  const age = (now - ts(since)) / 3600000;
  return age >= hours ? Math.round(age * 10) / 10 : 0;
}

// How many auto-merged PRs a commit on main reverts (by merge sha or by GitHub's revert title).
export function countReverts(prs, messages) {
  let hit = 0;
  for (const p of prs) {
    const sha = p.merge_commit_sha || '', title = p.title || '';
    if (messages.some((m) => (sha && m.includes(`This reverts commit ${sha}`)) || m.startsWith(`Revert "${title}"`))) hit++;
  }
  return hit;
}

function main() {
  const at = process.argv.indexOf('--pr');
  const only = at >= 0 ? Number(process.argv[at + 1]) : null;
  const defaultBranch = api.gh(`repos/${api.REPO}`).default_branch;
  const stop = pilotStop(defaultBranch);
  let cfg = loadConfig();
  let red, greenAt, missing, tip, age;
  try {
    [red, greenAt, missing, [tip, age]] = mainState(defaultBranch, cfg);
  } catch (e) { // fail closed: if main's checks can't be read, rule 9 holds every PR
    [red, greenAt, missing, tip, age] = [[["main's checks", '?', `unreadable (${String(e.message).slice(0, 60)})`]], {}, [], '', {}];
  }
  if (red.length) console.log(`::warning::rule 9 holds: ${red.map(([n, s, k]) => `${n} ${k} on ${s}`).join(', ')}`);
  cfg = { ...cfg, _green_at: greenAt };
  // a hand merge's tip, or a dispatch that failed: start what it still needs (it holds till then)
  const failed = missing.length ? dispatchMainChecks(defaultBranch, cfg, missing, tip) : [];
  // his words 16 Dec, as he wrote them: "it hsould always arrive. i should be nottified if there is a problem n arrival"
  const late = arrivalProblem(red, age, (cfg.main_red_holds || {}).alert_minutes ?? 20);
  if (failed.length || late.length) {
    const held = typeof age === 'object' ? red.filter(([, , k]) => k !== 'red').map(([, s]) => age[s] ?? 0) : [age];
    alertMainChecks(tip, late.length ? late : missing, failed, held.length ? Math.max(...held) : 0); // the oldest commit still waiting
  } else if (cfg.main_red_holds && !red.some(([, , kind]) => kind !== 'red')) {
    try {
      closeMainAlert(tip); // every check main needs has arrived
    } catch (e) { // closing the alert must never stop the merges
      console.log(`::warning::could not close the main-checks-missing issue: ${e.message}`);
    }
  }
  for (const pr of api.ghAll(`repos/${api.REPO}/pulls?state=open`)) {
    if (only && pr.number !== only) continue;
    try {
      one(pr, defaultBranch, stop, cfg, red);
    } catch (e) { // one PR's error must not stop the others
      console.log(`#${pr.number}: error, left alone: ${e.message}`);
    }
    if (state.MERGED && cfg.main_red_holds) { // even when a step after the merge failed
      console.log("rule 9: one merge per run; the rest wait for main's checks on it");
      break;
    }
  }
}

// Start main's workflows on its tip (rule 9): after a merge the gate made (its own push starts
// none, but a workflow_dispatch made with the same token does), and for any check the tip still
// needs and has no run of (a hand merge, or a dispatch that failed; retried each gate run).
// "dispatch" maps a workflow file to the check it produces; files in "base_input" get that check's
// last green commit on main as their "base" input, so the run covers every change since then.
// With `tip`, a workflow that already has a run on that commit (one just dispatched whose check
// hasn't shown yet) isn't started again, so one merge never takes two PC slots (Claude review of 7df09f5).
export function dispatchMainChecks(defaultBranch, cfg, only = null, tip = null) {
  const rule = cfg.main_red_holds || {};
  const failed = [];
  for (const [wf, check] of Object.entries(rule.dispatch || {})) {
    if (only !== null && !only.includes(check)) continue;
    const base = (rule.base_input || []).includes(wf) ? ((cfg._green_at || {})[check] ?? '') : null;
    const args = base !== null ? ['-f', `inputs[base]=${base}`] : [];
    if (isDry()) { console.log(`would start ${wf} on ${defaultBranch}`); continue; }
    try {
      const runs = tip ? ((api.gh(`repos/${api.REPO}/actions/workflows/${wf}/runs?head_sha=${tip}&per_page=20`) || {}).workflow_runs || []) : [];
      if (runs.some((r) => r.status !== 'completed')) {
        // one is queued or running: wait for it. A finished run (cancelled or skipped, so no
        // check) doesn't count: start it again (Claude review of 280708e)
        console.log(`${wf} already has a run waiting or going on ${tip.slice(0, 7)}; not starting another`);
        continue;
      }
      api.gh(`repos/${api.REPO}/actions/workflows/${wf}/dispatches`, '-X', 'POST', '-f', `ref=${defaultBranch}`, ...args, { raw: true });
      console.log(`started ${wf} on ${defaultBranch}` + (base !== null ? ` from ${base.slice(0, 7) || 'its parent'}` : ''));
    } catch (e) { // never let a dispatch stop the steps after a merge
      console.log(`::warning::could not start ${wf} on ${defaultBranch}: ${e.message}`);
      failed.push(`${wf}: ${String(e.message).slice(0, 120)}`);
    }
  }
  return failed;
}

const MAIN_ALERT_LABEL = 'main-checks-missing';

// The checks whose run on main is late: missing for `minutes` after the commit that lacks it
// was made, or still queued or running for three times that (the PC browser specs take up to about
// 18 min). `ages` maps a sha7 to its age in minutes (a plain number applies to every hold).
export function arrivalProblem(holds, ages_, minutes) {
  const isMap = typeof ages_ === 'object' && ages_ !== null;
  const age = (key) => (isMap ? (ages_[key] ?? 0) : ages_);
  const runAge = (n, sha7) => (isMap && `${sha7}:${n}` in ages_ ? age(`${sha7}:${n}`) : age(sha7));
  return holds.filter(([n, sha7, kind]) => (kind === 'missing' && age(sha7) >= minutes)
    || (kind === 'running' && runAge(n, sha7) >= 3 * minutes) || kind.startsWith('unreadable'))
    .map(([n, sha7, kind]) => `${n} ${kind} on ${sha7}`);
}

// Close the main-checks-missing issue once main's checks have all arrived, saying so.
export function closeMainAlert(tip) {
  if (isDry()) return;
  for (const issue of api.gh(`repos/${api.REPO}/issues?state=open&labels=${MAIN_ALERT_LABEL}`)) {
    api.gh(`repos/${api.REPO}/issues/${issue.number}/comments`, '-f', `body=Main's checks have arrived (main at ${tip.slice(0, 7)}). Closing.${FOOTER}`);
    api.gh(`repos/${api.REPO}/issues/${issue.number}`, '-X', 'PATCH', '-f', 'state=closed');
  }
}

// Tell him, once per main commit, that a check main needs hasn't arrived: one open issue labelled
// main-checks-missing, naming him, with one comment per commit. The gate keeps retrying meanwhile.
export function alertMainChecks(tip, missing, failed, age) {
  console.log(`::warning::main ${tip.slice(0, 7)}: ${missing.join(', ')} not there after ${f0(age)} min`);
  if (isDry()) return;
  const owner = api.REPO.split('/')[0];
  // main's checks couldn't be read at all: still tell him, once per UTC day (Claude review of 5436081)
  const where = tip ? tip.slice(0, 7) : 'main (its checks could not be read)';
  const mark = `<!-- main-checks-missing:${tip || 'unreadable-' + new Date().toISOString().slice(0, 10)} -->`;
  const text = `${mark}\n@${owner} Main's checks have not arrived on ${where} after ${f0(age)} min: ${missing.join(', ')}. `
    + 'Every merge by the gate waits until they do, and the gate starts them again each time it runs.'
    + (failed.length ? ` Starting them failed: ${failed.join('; ')}.` : ' Starting them worked, so the run is queued or '
      + 'lost (is the PC runner online?).')
    + FOOTER;
  const issues = api.gh(`repos/${api.REPO}/issues?state=open&labels=${MAIN_ALERT_LABEL}`);
  if (!issues.length) {
    api.gh(`repos/${api.REPO}/issues`, '-f', "title=Main's checks have not arrived", '-f', `body=${text}`, '-f', `labels[]=${MAIN_ALERT_LABEL}`);
    return;
  }
  const n = issues[0].number;
  if ([issues[0], ...api.ghAll(`repos/${api.REPO}/issues/${n}/comments`)].some((c) => (c.body || '').includes(mark))) return;
  api.gh(`repos/${api.REPO}/issues/${n}/comments`, '-f', `body=${text}`);
}

// Label it merge-stalled and say so once per head commit, naming the owner so his phone hears.
function alertStall(pr, reasons, hours, comments) {
  const n = pr.number, sha = pr.head.sha;
  console.log(`::warning::#${n} looks ready for ${hours.toFixed(1)}h but the gate holds it: ${reasons.join('; ')}`);
  if (isDry()) return;
  api.gh(`repos/${api.REPO}/issues/${n}/labels`, '-f', `labels[]=${STALL_LABEL}`);
  const mark = `<!-- merge-gate-stall:${sha} -->`;
  if (comments.some((c) => c.body.includes(mark))) return;
  const owner = api.REPO.split('/')[0];
  api.gh(`repos/${api.REPO}/issues/${n}/comments`, '-f', `body=${mark}\n@${owner} Merge gate stall: CI is green and `
    + `Codex is clean on ${sha.slice(0, 7)}, and this PR has looked ready for ${hours.toFixed(1)} hours, but the gate still holds it: `
    + `${reasons.join('; ')}. Nobody owns that reason, so the gate or the PR needs a fix.${FOOTER}`);
}

// Take merge-stalled off a PR that no longer qualifies (new head, CI failing, a hold), so the
// label never stands for a state that has passed. The per-head comment stays, for dedup.
function clearStall(pr) {
  if (labelsOf(pr).has(STALL_LABEL) && !isDry()) api.gh(`repos/${api.REPO}/issues/${pr.number}/labels/${STALL_LABEL}`, '-X', 'DELETE');
}

// Check one PR and merge it if every rule passes. True when it merged.
function one(pr, defaultBranch, stop, cfg = null, red = []) {
  const facts = api.gather(pr, defaultBranch);
  facts.pilot_stopped = stop;
  facts.config = cfg || {};
  facts.main_red = [...red];
  let reasons = decide(pr, facts);
  if (!reasons.length) {
    facts.undo_ok = api.undoWorks(pr, defaultBranch);
    reasons = decide(pr, facts);
  }
  const tag = `#${pr.number}`;
  if (reasons.length) {
    console.log(`${tag}: waits: ${reasons.join('; ')}`);
    const hours = stalled(pr, facts, reasons, Date.now(), facts.config.stall_hours ?? STALL_HOURS);
    if (hours) alertStall(pr, reasons, hours, facts.comments);
    else clearStall(pr);
    return false;
  }
  if (isDry()) { console.log(`${tag}: would merge`); return false; }
  const merged = api.gh(`repos/${api.REPO}/pulls/${pr.number}/merge`, '-X', 'PUT', '-f', 'merge_method=squash', '-f', `sha=${pr.head.sha}`);
  state.MERGED = true;
  if (facts.config.main_red_holds) { // first, so a later step that fails can't skip it
    const failed = dispatchMainChecks(defaultBranch, facts.config);
    if (failed.length) { // tell him now, against the merge commit, not on the next gate run (Codex, stage-spaces#173)
      try {
        const rule = facts.config.main_red_holds;
        alertMainChecks(merged.sha || '', Object.values(rule.dispatch || {}), failed, 0);
      } catch (e) { // the merge is done; the next gate run alerts again
        console.log(`${tag}: could not alert about the failed dispatch: ${e.message}`);
      }
    }
  }
  for (const branch of facts.config.also_push || []) {
    try { // fast-forward only (force=false); a branch that moved on its own is left for the watch to flag
      api.gh(`repos/${api.REPO}/git/refs/heads/${branch}`, '-X', 'PATCH', '-f', `sha=${merged.sha}`, '-F', 'force=false');
    } catch (e) {
      console.log(`${tag}: merged, but ${branch} was not moved: ${e.message}`);
    }
  }
  api.gh(`repos/${api.REPO}/issues/${pr.number}/labels`, '-f', 'labels[]=auto-merged');
  api.gh(`repos/${api.REPO}/issues/${pr.number}/comments`, '-f', 'body='
    + `Merged by the merge rules (his pick, 14 Dec): CI green on ${pr.head.sha.slice(0, 7)}, Codex review `
    + 'of that commit with every finding closed, Risk and Undo lines present, revert tried and clean, '
    + 'nothing on the his-word list.\n\nPilot: tap 👍 on this comment if the merge was fine, 👎 if it was bad.'
    + FOOTER);
  console.log(`${tag}: merged`);
  return true;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
