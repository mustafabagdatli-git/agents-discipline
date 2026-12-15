#!/usr/bin/env python3
"""Merge rules as code (his card, 14 Dec 2026: "Rules, merge at once").

A pull request merges itself, with no word from him, only when every rule passes:
  1. Ready (not a draft) and targets the default branch. It holds all of main (so the CI that
     ran on it is the CI of what lands), or, when main moved on, main changed none of the files
     the PR changes and main's own CI is green (behind-main stalled most clean PRs, 14 Dec).
  2. CI finished green on the head commit.
  3. Codex (GPT, another lab) reviewed the head commit: its GitHub review, or its "Reviewed
     commit" receipt when it found nothing. A new push makes it stale. Only Codex counts (his
     "yes to all", 14 Dec, reviewer test): it posts as its own GitHub app, so no comment from
     his account can stand in for it. A fresh Claude review (claude_review.py) runs beside
     it; where a repo turns on rule 8 it counts too, but never in place of Codex.
  4. Every Codex finding is closed: its threads resolved, and no "changes requested".
  5. The body has a "Risk:" line and an "Undo:" line, and the undo works: the merged
     change reverts cleanly (tried in a scratch copy).
  6. It touches nothing on the his-word list: workflow files, the merge rules, keys
     and secrets, money; and it has no "hold" or "needs-his-word" label.
  7. Where a repo's config sets "review_rounds" (N): once Codex has found problems on N
     commits, a further fix commit needs his word (no endless review and fix loop).
  8. Where a repo's config sets "claude_review" (Stage Spaces, his words 14 Dec: "PRs merge once
     Codex and a fresh Claude review both pass"): the repo's claude-review workflow reviewed the
     head commit, and found nothing serious or had each finding answered by the writer.
     Where it sets "needs_check", the named CI check ran and passed on the head commit
     (a run the machine did, in place of a "pass" line pasted into the body).
Stall alert (his ask, 14 Dec, after two clean PRs sat 11 hours): a PR that is ready by signals
read apart from the rules above (not a draft, no hold, CI green, Codex clean on the head commit) and
still waits after "stall_hours" (default 2) for a reason no person owns gets the label
merge-stalled and one comment that names him, per head commit.
Pilot: merges are labelled auto-merged and he taps fine/bad on each (20 in the test repos,
about 60 in Stage Spaces, his "ye sall 9", 14 Dec). One revert or two "bad" and this goes
back to his word (remove the workflow). The tap: a thumbs up or down on the PR itself or on
the gate's "Merged by the merge rules" comment (a pilot-fine or pilot-bad label still counts).

    python3 merge_gate.py                 # in GitHub Actions: check every open PR, merge the ready ones
    DRY=1 python3 merge_gate.py           # say what it would do
    python3 merge_gate.py --pr 12         # one PR

This file is copied into each test repo as .github/merge_gate.py. The source is
claude-extras/system-watch/merge_gate.py; the daily watch flags a copy that differs.
"""
import json
import os
import re
import subprocess
import sys
import tempfile

REPO = os.environ.get("GITHUB_REPOSITORY", "")
OTHER_LAB = {"chatgpt-codex-connector[bot]", "chatgpt-codex-connector"}
HIS_WORD_PATHS = re.compile(
    r"^(\.github/|ci/|.*merge_gate\.py$|.*claude_review\.py$|.*\.workflow\.yml$|MERGING\.md$|(.*/)?decided\.md$)"
    r"|(^|/)(\.env[^/]*|.*secret[^/]*|.*credential[^/]*|.*\.pem|.*\.key)$"
    r"|(^|/)[^/]*(billing|payment|stripe|invoice|pricing|spend)[^/]*(/|$)", re.IGNORECASE)
HOLD_LABELS = {"hold", "needs-his-word"}
GREEN = {"success", "skipped", "neutral"}  # but at least one check must be a real success
SELF_CHECKS = {"merge-gate"}
STALL_LABEL = "merge-stalled"
STALL_HOURS = 2
# Reasons a person owns: a stall alert for these would be noise (his word, a label, a pasted line).
PERSON_OWNED = ("draft", "his word", "label ", "pilot stopped", "review cap", "no Risk", "no Undo",
                "touches ", "targets ", "Claude review found", "take main in")
# A repo can add its own rules in .github/merge-gate.json on main (read from the checkout of main,
# never from the PR): "his_word" more path patterns that need his word; "needs_line" a body line a PR
# must carry when it touches some paths, e.g. a test run only a machine can do; "also_push" branches
# moved to the merge commit after a merge (fast-forward only); "review_rounds" the cap on review
# rounds (rule 7); "stall_hours" how long a ready PR may wait before the stall alert; "needs_check" a CI
# check that must have run and passed on the head when a PR touches some paths (a test run by a machine,
# not a line pasted into the body); "claude_review" true when the fresh Claude review (claude_review.py)
# must pass too (rule 8); "strict_behind" true when a PR behind main always waits (rule 1's old form).
CONFIG_FILE = os.path.join(".github", "merge-gate.json")


def load_config(path=CONFIG_FILE):
    if not os.path.exists(path):
        return {}
    with open(path, encoding="utf-8") as f:
        cfg = json.load(f)
    unknown = set(cfg) - {"his_word", "needs_line", "needs_check", "also_push", "why", "review_rounds",
                          "stall_hours", "claude_review", "strict_behind"}
    if unknown:
        raise RuntimeError(f"unknown keys in {path}: {sorted(unknown)}")
    return cfg


def gh(*args, raw=False):
    r = subprocess.run(["gh", "api", *args], capture_output=True, text=True, encoding="utf-8", check=False)
    if r.returncode:
        raise RuntimeError(f"gh api {args[0]}: {r.stderr.strip()[:200]}")
    return r.stdout if raw else json.loads(r.stdout or "null")



def gh_all(path, key=None):
    """Every page of a list endpoint (a rule that only saw page one could miss a failing check)."""
    out, page = [], 1
    while True:
        sep = "&" if "?" in path else "?"
        got = gh(f"{path}{sep}per_page=100&page={page}")
        items = got[key] if key else got
        out += items
        if len(items) < 100:
            return out
        page += 1


def codex_clean_at(comments, head):
    """When Codex said the head commit is clean, from its own comments ("" if it hasn't).

    A clean Codex run leaves no review. It leaves one of two comments:
    - a receipt: codex-review-receipt marker and "Reviewed commit: `<sha prefix>`";
    - its review summary, one comment it edits in place: a codex-review-state:v1 JSON line whose
      code_review names the commit, "completed", and no unresolved findings. A review started by
      marking the draft ready leaves only this one (claude-skills#25 waited 11 hours on it).
    Findings still come as review threads, which block on their own.
    """
    for c in comments:
        if c["user"]["login"] not in OTHER_LAB:
            continue
        if "codex-review-receipt" in c["body"]:
            m = re.search(r"Reviewed commit:\**\s*`([0-9a-f]{7,40})`", c["body"])
            if m and head.startswith(m.group(1)):
                return c.get("created_at") or "?"
        m = re.search(r"<!-- codex-review-state:v1 (.*?) -->", c["body"])
        if m:
            try:
                st = json.loads(m.group(1))["code_review"]
            except (ValueError, KeyError, TypeError):
                continue
            if (st.get("commit_sha") == head and st.get("status") == "completed"
                    and st.get("has_unresolved_findings") is False):
                return c.get("updated_at") or c.get("created_at") or "?"
    return ""


def codex_receipt(comments, head):
    return bool(codex_clean_at(comments, head))


CLAUDE_POSTER = "github-actions[bot]"  # the repo's claude-review workflow; a person's account can't stand in


def claude_review(comments, head, writer=""):
    """Where the fresh Claude review of the head commit stands (rule 8):
    "" none yet; "clean" no serious problems; "answered" findings, each answered in a later comment
    that starts "Answered: Claude review of <sha7>" and has one numbered line per finding;
    "cut" when the diff was cut at the reviewer's limit (read only in part, so neither clean nor
    answerable); or "open N" when N findings are not answered. Only the workflow's bot counts as the reviewer;
    the answer must come from the PR's writer (`writer`, the PR author's login)."""
    sha7 = head[:7]
    reviews = [c for c in comments if c["user"]["login"] == CLAUDE_POSTER
               and c["body"].startswith(f"Claude review of {sha7}")]
    if not reviews:
        return ""
    last = reviews[-1]
    if "only the first part was reviewed" in last["body"]:
        # a diff cut at the reviewer's limit was read only in part: neither clean nor answerable
        return "cut"
    found = sorted({int(n) for n in re.findall(r"^(\d+)\. \*\*", last["body"], re.MULTILINE)})
    if not found:
        return "clean" if "No serious problems found" in last["body"] else ""
    for a in comments:
        if (a["user"]["login"] == writer and writer != CLAUDE_POSTER and a.get("created_at", "") >= last.get("created_at", "")
                and a["body"].lstrip().startswith(f"Answered: Claude review of {sha7}")):
            said = {int(n) for n in re.findall(r"^\s*(\d+)\.", a["body"], re.MULTILINE)}
            if set(found) <= said:
                return "answered"
    return f"open {len(found)}"


def claude_problem_rounds(comments):
    """The commits on which the repo's Claude review (its bot) found problems: rule 7 counts them
    with Codex's, so a third fix commit after two rounds of either needs his word."""
    shas = set()
    for c in comments:
        m = re.match(r"Claude review of ([0-9a-f]{7})", c["body"]) if c["user"]["login"] == CLAUDE_POSTER else None
        if m and re.search(r"^\d+\. \*\*", c["body"], re.MULTILINE):
            shas.add(m.group(1))
    return shas


def problem_rounds(codex_reviews):
    """The commits on which Codex found problems (it leaves a review only when it has some;
    a clean run leaves a receipt comment). Each is one round of review and fix."""
    shas = {r["commit_id"][:7] for r in codex_reviews if r.get("commit_id") and r["state"] in ("COMMENTED", "CHANGES_REQUESTED")}
    return sorted(shas)


def over_round_cap(rounds, head, cap):
    """True when the head would start a review round past the cap: N rounds already found problems
    and the head is a new commit after them (answering the last round's findings stays allowed)."""
    return bool(cap) and (len(rounds) > cap or (len(rounds) == cap and head[:7] not in rounds))


def decide(pr, facts):
    """Pure rule check. facts: dict gathered from GitHub. Returns list of reasons it can't merge."""
    no = []
    if pr["draft"]:
        no.append("draft")
    if pr["base"]["ref"] != facts["default_branch"]:
        no.append(f"targets {pr['base']['ref']}, not {facts['default_branch']}")
    cfg = facts.get("config") or {}
    if facts["behind_by"] > 0 and cfg.get("strict_behind"):
        no.append(f"behind main by {facts['behind_by']} commit(s): take main in and run the checks again")
    elif facts["behind_by"] > 0:
        main_files = facts.get("main_files")
        both = sorted(set(facts["files"]) & set(main_files or []))
        if main_files is None:
            no.append(f"behind main by {facts['behind_by']} commit(s), and main's changes can't be read")
        elif both:
            no.append(f"behind main by {facts['behind_by']} commit(s) that also change {', '.join(both[:3])}")
        elif not facts.get("main_green"):
            no.append(f"behind main by {facts['behind_by']} commit(s), and main's CI is not green")
    if not facts["checks"]:
        no.append("no CI ran on the head commit")
    pending = [n for n, c in facts["checks"].items() if c is None]
    failed = [n for n, c in facts["checks"].items() if c is not None and c not in GREEN]
    if facts["checks"] and not pending and not failed and "success" not in facts["checks"].values():
        no.append("no check actually passed (all skipped or neutral)")
    if pending:
        no.append(f"CI still running ({', '.join(pending)})")
    if failed:
        no.append(f"CI failed ({', '.join(failed)})")
    if not facts["codex_on_head"]:
        no.append("no Codex review of the head commit")
    if facts["codex_open_threads"]:
        no.append(f"{facts['codex_open_threads']} Codex finding(s) not resolved (any commit)")
    if facts.get("codex_changes_requested"):
        no.append("Codex requested changes")
    if facts.get("pilot_stopped"):
        no.append(facts["pilot_stopped"])
    body = pr.get("body") or ""
    if not re.search(r"^\s*Risk:", body, re.MULTILINE):
        no.append("no Risk: line")
    if not re.search(r"^\s*Undo:", body, re.MULTILINE):
        no.append("no Undo: line")
    cfg = facts.get("config") or {}
    if over_round_cap(facts.get("problem_rounds", []), facts.get("head", ""), cfg.get("review_rounds")):
        no.append(f"review cap: the reviews found problems on {len(facts['problem_rounds'])} commits, "
                  f"the most is {cfg['review_rounds']}; a further round needs his word")
    extra = [re.compile(p) for p in cfg.get("his_word", [])]
    his = [f for f in facts["files"] if HIS_WORD_PATHS.search(f) or any(x.search(f) for x in extra)]
    if his:
        no.append(f"needs his word, touches {', '.join(his[:3])}")
    for rule in cfg.get("needs_line", []):
        touched = [f for f in facts["files"] if re.search(rule["paths"], f)]
        line = rule["line"].replace("{sha7}", re.escape(facts.get("head", "")[:7]))
        if touched and not re.search(line, body, re.MULTILINE):
            no.append(f"touches {touched[0]}: {rule['why']}")
    for rule in cfg.get("needs_check", []):
        touched = [f for f in facts["files"] if re.search(rule["paths"], f)]
        if touched and facts["checks"].get(rule["check"]) != "success":
            no.append(f"no passing {rule['check']} run on the head commit ({touched[0]}: {rule['why']})")
    if cfg.get("claude_review"):
        state = facts.get("claude_review", "")
        if not state:
            no.append("no Claude review of the head commit yet")
        elif state == "cut":
            no.append("the Claude review read only part of the diff (it was cut at its limit): split the PR, or it needs his word")
        elif state.startswith("open"):
            no.append(f"Claude review found {state.split()[1]} problem(s): fix them, or answer each in a comment "
                      f"that starts \"Answered: Claude review of {facts.get('head', '')[:7]}\"")
    held = HOLD_LABELS & {l["name"] for l in pr.get("labels", [])}
    if held:
        no.append(f"label {', '.join(held)}")
    if facts.get("undo_ok") is False:
        no.append("the revert does not apply cleanly")
    return no


def ci_results(sha):
    """Every check run and classic commit status on one commit: {name: conclusion, or None while
    running}, and when the check runs finished. The gate's own run doesn't count."""
    runs = gh_all(f"repos/{REPO}/commits/{sha}/check-runs", "check_runs")
    checks, done_at = {}, []
    # Same name twice (two workflows, or a re-run): keep the newest run of each name.
    for r in sorted(runs, key=lambda r: r["id"]):
        if r["name"] in SELF_CHECKS:
            continue
        checks[r["name"]] = r["conclusion"] if r["status"] == "completed" else None
        if r.get("completed_at"):
            done_at.append(r["completed_at"])
    # Classic commit statuses too, not only check runs.
    for st in gh(f"repos/{REPO}/commits/{sha}/status")["statuses"]:
        checks[f"status:{st['context']}"] = {"success": "success", "pending": None}.get(st["state"], st["state"])
        if st["state"] != "pending" and st.get("updated_at"):
            done_at.append(st["updated_at"])  # the stall clock starts when the last result came in
    return checks, done_at


def ci_green(checks):
    """Finished, nothing failed, and at least one real success (the same test decide() makes)."""
    return (bool(checks) and all(c is not None and c in GREEN for c in checks.values())
            and "success" in checks.values())


def main_ci_green(default_branch, look_back=300):
    """Main's CI. The gate merges with the workflow's own token, and a push made with it starts no
    workflow, so a commit the gate merged carries no CI of its own (Codex, handoff#9); its PR's CI
    was green on the PR head before it landed. So walk back from main's tip, past gate merges only,
    to the newest commit with CI. Any other commit without CI yet (a hand merge whose run hasn't
    registered) means not green: wait for it (Codex, claude-extras#48)."""
    page = 1
    while page * 100 <= look_back:
        commits = gh(f"repos/{REPO}/commits?sha={default_branch}&per_page=100&page={page}")
        for c in commits:
            checks = ci_results(c["sha"])[0]
            if checks:
                return ci_green(checks)
            if not is_gate_merge(c["sha"]):
                return False
        if len(commits) < 100:
            return False
        page += 1
    return False


def is_gate_merge(sha):
    """True when this main commit is the squash the gate made: an auto-merged PR's merge commit."""
    return any(p.get("merge_commit_sha") == sha
               and "auto-merged" in {lb["name"] for lb in p.get("labels", [])}
               for p in gh(f"repos/{REPO}/commits/{sha}/pulls"))


def gather(pr, default_branch):
    n, head = pr["number"], pr["head"]["sha"]
    cmp = gh(f"repos/{REPO}/compare/{default_branch}...{head}")
    main_files, main_green = [], True
    if cmp["behind_by"] > 0:
        # What main changed since this PR branched off, and whether main's own CI passes.
        moved = gh(f"repos/{REPO}/compare/{cmp['merge_base_commit']['sha']}...{default_branch}")
        main_files = None if len(moved.get("files", [])) >= 300 else [  # GitHub lists 300 at most
            x for f in moved["files"] for x in (f["filename"], f.get("previous_filename")) if x]
        main_green = main_ci_green(default_branch)
    checks, done_at = ci_results(head)
    reviews = gh_all(f"repos/{REPO}/pulls/{n}/reviews")
    comments = gh_all(f"repos/{REPO}/issues/{n}/comments")
    codex_reviews = [r for r in reviews if r["user"]["login"] in OTHER_LAB]
    on_head = [r for r in codex_reviews if r.get("commit_id") == head and r["state"] in ("COMMENTED", "APPROVED")]
    clean_at = on_head[-1].get("submitted_at", "?") if on_head else codex_clean_at(comments, head)
    codex = bool(clean_at)
    latest = codex_reviews[-1]["state"] if codex_reviews else ""
    # Open Codex threads block whatever commit they were on, and whoever reviewed the head.
    owner, name = REPO.split("/")
    q = ("query($o:String!,$r:String!,$n:Int!,$c:String){repository(owner:$o,name:$r){pullRequest(number:$n)"
         "{reviewThreads(first:100,after:$c){pageInfo{hasNextPage endCursor}"
         "nodes{isResolved comments(first:1){nodes{author{login}}}}}}}}")
    open_threads, cursor = 0, None
    while True:
        args = ["gh", "api", "graphql", "-f", f"query={q}", "-f", f"o={owner}", "-f", f"r={name}", "-F", f"n={n}"]
        if cursor:
            args += ["-f", f"c={cursor}"]
        d = json.loads(subprocess.run(args, capture_output=True, text=True, encoding="utf-8", check=False).stdout or "{}")
        if "data" not in d:  # fail closed: unreadable threads mean the PR waits
            raise RuntimeError(f"can't read review threads: {str(d.get('errors', d))[:150]}")
        threads = d["data"]["repository"]["pullRequest"]["reviewThreads"]
        for t in threads["nodes"]:
            who = (t["comments"]["nodes"] or [{}])[0].get("author", {}).get("login", "")
            if not t["isResolved"] and who.startswith("chatgpt-codex-connector"):
                open_threads += 1
        if not threads["pageInfo"]["hasNextPage"]:
            break
        cursor = threads["pageInfo"]["endCursor"]
    files = []
    for f in gh_all(f"repos/{REPO}/pulls/{n}/files"):
        files.append(f["filename"])
        if f.get("previous_filename"):  # a rename away from a protected path counts too
            files.append(f["previous_filename"])
    return {"default_branch": default_branch, "head": head, "behind_by": cmp["behind_by"], "checks": checks,
            "main_files": main_files, "main_green": main_green,
            "codex_on_head": codex, "codex_open_threads": open_threads,
            "codex_clean_at": clean_at,
            "ci_done_at": max(done_at) if done_at else "", "comments": comments,
            "claude_review": claude_review(comments, head, pr["user"]["login"]),
            "codex_changes_requested": latest == "CHANGES_REQUESTED",
            "files": files, "problem_rounds": sorted(set(problem_rounds(codex_reviews)) | claude_problem_rounds(comments))}


def undo_works(pr, default_branch):
    """Squash the PR onto main in a scratch clone, commit it, then revert it; every step must succeed.
    A single squash commit at the top of main always reverts, so what this really proves is that
    the squash applies, is not empty, and the revert leaves main exactly as it was."""
    with tempfile.TemporaryDirectory() as d:
        token = os.environ.get("GH_TOKEN") or subprocess.run(
            ["gh", "auth", "token"], capture_output=True, text=True, encoding="utf-8", check=False).stdout.strip()
        url = f"https://x-access-token:{token}@github.com/{REPO}.git"
        run = lambda *a: subprocess.run(["git", "-C", d, *a], capture_output=True, text=True, encoding="utf-8", check=False)
        subprocess.run(["git", "clone", "-q", "--no-tags", url, d], capture_output=True, check=False)
        run("fetch", "-q", "origin", f"pull/{pr['number']}/head:pr")
        run("checkout", "-q", default_branch)
        before = run("rev-parse", "HEAD^{tree}").stdout.strip()
        if run("merge", "--squash", "pr").returncode:
            return False
        env = ["-c", "user.name=merge-gate", "-c", "user.email=merge-gate@localhost"]
        if run(*env, "commit", "-q", "-m", "squash").returncode:
            return False  # nothing to commit: an empty PR
        if run(*env, "revert", "--no-edit", "HEAD").returncode:
            return False
        return run("rev-parse", "HEAD^{tree}").stdout.strip() == before


def pilot_stop(default_branch="main"):
    """The pilot's fail line (his pick, 14 Dec): one revert or two "bad" taps among the
    auto-merged PRs stops all merging by rule until the workflow is changed.
    A revert counts whether or not anyone labels it: a commit on main that says
    "This reverts commit <sha>" for an auto-merged PR's merge commit, or is titled
    Revert "<that PR's title>", counts as well as a `reverted` label."""
    merged = gh_all(f"repos/{REPO}/issues?state=closed&labels=auto-merged")
    bad = sum(1 for i in merged if pilot_mark(i, read_taps(i["number"])) == "bad")
    reverted = sum(1 for i in merged if any(lb["name"] == "reverted" for lb in i["labels"]))
    if merged and not reverted:
        prs = [gh(f"repos/{REPO}/pulls/{i['number']}") for i in merged]
        since = min(p["merged_at"] for p in prs if p.get("merged_at"))
        commits = gh_all(f"repos/{REPO}/commits?sha={default_branch}&since={since}")
        reverted = count_reverts(prs, [c["commit"]["message"] for c in commits])
    if reverted >= 1 or bad >= 2:
        return f"pilot stopped: {reverted} reverted, {bad} marked bad; merges need his word again"
    return ""


def read_taps(n):
    """Reactions on the PR and on the gate's merge comment: where his fine/bad tap lands."""
    taps = gh_all(f"repos/{REPO}/issues/{n}/reactions")
    for c in gh_all(f"repos/{REPO}/issues/{n}/comments"):
        if c["user"]["login"] == "github-actions[bot]" and c["body"].startswith("Merged by the merge rules"):
            taps += gh_all(f"repos/{REPO}/issues/comments/{c['id']}/reactions")
    return taps


def pilot_mark(issue, taps, owner=None):
    """'bad', 'fine' or '' for one auto-merged PR. A label counts, and so does a thumbs down or up
    from the repo owner on the PR or on the gate's merge comment (one tap on his phone). Bad wins."""
    owner = owner or REPO.split("/")[0]
    labels = {lb["name"] for lb in issue.get("labels", [])}
    mine = {t["content"] for t in taps if t["user"]["login"] == owner}
    if "pilot-bad" in labels or "-1" in mine:
        return "bad"
    if "pilot-fine" in labels or "+1" in mine:
        return "fine"
    return ""


def stalled(pr, facts, reasons, now, hours=STALL_HOURS):
    """The stall alert's test, read apart from decide(): the PR looks ready (not a draft, no hold
    label, every check finished green, Codex clean on the head commit by name), has looked ready for `hours`, and every reason it still waits is one no person
    owns. Returns how long it has looked ready, in hours, or 0."""
    if pr["draft"] or HOLD_LABELS & {l["name"] for l in pr.get("labels", [])}:
        return 0
    checks = facts["checks"]
    if not ci_green(checks):  # the merge rule's test: finished, nothing failed, one real success
        return 0
    codex_at = facts.get("codex_clean_at") or ""
    if not codex_at or facts.get("codex_open_threads"):
        return 0
    if not reasons or any(any(w in r for w in PERSON_OWNED) for r in reasons):
        return 0
    since = max([codex_at] + [t for t in [facts.get("ci_done_at")] if t])
    if since == "?":
        return 0
    age = (now - _ts(since)).total_seconds() / 3600
    return round(age, 1) if age >= hours else 0


def _ts(s):
    import datetime as dt
    return dt.datetime.fromisoformat(s)  # Python 3.11+ reads the trailing Z


def count_reverts(prs, messages):
    """How many auto-merged PRs a commit on main reverts (by merge sha or by GitHub's revert title)."""
    hit = 0
    for p in prs:
        sha, title = p.get("merge_commit_sha") or "", p.get("title") or ""
        if any((sha and f"This reverts commit {sha}" in m) or m.startswith(f'Revert "{title}"') for m in messages):
            hit += 1
    return hit


def main():
    only = int(sys.argv[sys.argv.index("--pr") + 1]) if "--pr" in sys.argv else None
    default_branch = gh(f"repos/{REPO}")["default_branch"]
    stop = pilot_stop(default_branch)
    cfg = load_config()
    prs = gh_all(f"repos/{REPO}/pulls?state=open")
    for pr in prs:
        if only and pr["number"] != only:
            continue
        try:
            one(pr, default_branch, stop, cfg)
        except Exception as e:  # noqa: BLE001  one PR's error must not stop the others
            print(f"#{pr['number']}: error, left alone: {e}")


def alert_stall(pr, reasons, hours, comments):
    """Label it merge-stalled and say so once per head commit, naming the owner so his phone hears."""
    n, sha = pr["number"], pr["head"]["sha"]
    print(f"::warning::#{n} looks ready for {hours}h but the gate holds it: {'; '.join(reasons)}")
    if os.environ.get("DRY"):
        return
    gh(f"repos/{REPO}/issues/{n}/labels", "-f", f"labels[]={STALL_LABEL}")
    mark = f"<!-- merge-gate-stall:{sha} -->"
    if any(mark in c["body"] for c in comments):
        return
    owner = REPO.split("/")[0]
    gh(f"repos/{REPO}/issues/{n}/comments", "-f", "body=" + f"{mark}\n@{owner} Merge gate stall: CI is green and "
       f"Codex is clean on {sha[:7]}, and this PR has looked ready for {hours} hours, but the gate still holds it: "
       f"{'; '.join(reasons)}. Nobody owns that reason, so the gate or the PR needs a fix."
       "\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_")


def clear_stall(pr):
    """Take merge-stalled off a PR that no longer qualifies (new head, CI failing, a hold), so the
    label never stands for a state that has passed. The per-head comment stays, for dedup."""
    if STALL_LABEL in {l["name"] for l in pr.get("labels", [])} and not os.environ.get("DRY"):
        gh(f"repos/{REPO}/issues/{pr['number']}/labels/{STALL_LABEL}", "-X", "DELETE")


def one(pr, default_branch, stop, cfg=None):
    facts = gather(pr, default_branch)
    facts["pilot_stopped"] = stop
    facts["config"] = cfg or {}
    reasons = decide(pr, facts)
    if not reasons:
        facts["undo_ok"] = undo_works(pr, default_branch)
        reasons = decide(pr, facts)
    tag = f"#{pr['number']}"
    if reasons:
        print(f"{tag}: waits: {'; '.join(reasons)}")
        import datetime as dt
        hours = stalled(pr, facts, reasons, dt.datetime.now(dt.UTC),
                        facts["config"].get("stall_hours", STALL_HOURS))
        if hours:
            alert_stall(pr, reasons, hours, facts["comments"])
        else:
            clear_stall(pr)
        return
    if os.environ.get("DRY"):
        print(f"{tag}: would merge")
        return
    merged = gh(f"repos/{REPO}/pulls/{pr['number']}/merge", "-X", "PUT", "-f", "merge_method=squash",
                "-f", f"sha={pr['head']['sha']}")
    for branch in facts["config"].get("also_push", []):
        try:  # fast-forward only (force=false); a branch that moved on its own is left for the watch to flag
            gh(f"repos/{REPO}/git/refs/heads/{branch}", "-X", "PATCH", "-f", f"sha={merged['sha']}", "-F", "force=false")
        except RuntimeError as e:
            print(f"{tag}: merged, but {branch} was not moved: {e}")
    gh(f"repos/{REPO}/issues/{pr['number']}/labels", "-f", "labels[]=auto-merged")
    gh(f"repos/{REPO}/issues/{pr['number']}/comments", "-f", "body=" +
       f"Merged by the merge rules (his pick, 14 Dec): CI green on {pr['head']['sha'][:7]}, Codex review "
       "of that commit with every finding closed, Risk and Undo lines present, revert tried and clean, "
       "nothing on the his-word list.\n\nPilot: tap 👍 on this comment if the merge was fine, 👎 if it was bad."
       "\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_")
    print(f"{tag}: merged")


if __name__ == "__main__":
    main()
