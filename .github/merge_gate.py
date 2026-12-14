#!/usr/bin/env python3
"""Merge rules as code (his card, 14 Dec 2026: "Rules, merge at once").

A pull request merges itself, with no word from him, only when every rule passes:
  1. Ready (not a draft), targets the default branch, and holds all of main
     (so the CI that ran on it is the CI of what lands).
  2. CI finished green on the head commit.
  3. A review from another lab covers the head commit: Codex's GitHub review, or a
     "Gemini review of <sha7>" comment. A new push makes it stale.
  4. Every finding is closed: Codex threads resolved; for Gemini, either "No serious
     problems found." or a later comment starting "Answered:" that names each number.
  5. The body has a "Risk:" line and an "Undo:" line, and the undo works: the merged
     change reverts cleanly (tried in a scratch copy).
  6. It touches nothing on the his-word list: workflow files, the merge rules, keys
     and secrets, money; and it has no "hold" or "needs-his-word" label.
Pilot: the first 20 merges are labelled auto-merged and he taps fine/bad on each.
One revert or two "bad" in 20 and this goes back to his word (remove the workflow).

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
    r"^(\.github/|.*merge_gate\.py$|MERGING\.md$)|(^|/)(\.env[^/]*|.*secret[^/]*|.*credential[^/]*|.*\.pem|.*\.key)$", re.IGNORECASE)
HOLD_LABELS = {"hold", "needs-his-word"}
GREEN = {"success", "skipped", "neutral"}
SELF_CHECKS = {"merge-gate"}


def gh(*args, raw=False):
    r = subprocess.run(["gh", "api", *args], capture_output=True, text=True, check=False)
    if r.returncode:
        raise RuntimeError(f"gh api {args[0]}: {r.stderr.strip()[:200]}")
    return r.stdout if raw else json.loads(r.stdout or "null")


def gemini_state(comments, head):
    """(covered, open_findings) from the Gemini comments on the head commit."""
    mine = [c for c in comments if c["body"].startswith(f"Gemini review of {head[:7]}")]
    if not mine:
        return False, None
    review = mine[-1]
    if "No serious problems found." in review["body"]:
        return True, []
    numbers = {int(n) for n in re.findall(r"^(\d+)\. \*\*", review["body"], re.MULTILINE)}
    later = [c for c in comments if c["created_at"] > review["created_at"] and c["body"].startswith("Answered:")]
    answered = set()
    for c in later:
        answered |= {int(n) for n in re.findall(r"\b(\d+)\b", c["body"].split("\n", 1)[0])}  # first line only
    return True, sorted(numbers - answered)


def decide(pr, facts):
    """Pure rule check. facts: dict gathered from GitHub. Returns list of reasons it can't merge."""
    no = []
    if pr["draft"]:
        no.append("draft")
    if pr["base"]["ref"] != facts["default_branch"]:
        no.append(f"targets {pr['base']['ref']}, not {facts['default_branch']}")
    if facts["behind_by"] > 0:
        no.append(f"behind main by {facts['behind_by']} commit(s)")
    if not facts["checks"]:
        no.append("no CI ran on the head commit")
    pending = [n for n, c in facts["checks"].items() if c is None]
    failed = [n for n, c in facts["checks"].items() if c is not None and c not in GREEN]
    if pending:
        no.append(f"CI still running ({', '.join(pending)})")
    if failed:
        no.append(f"CI failed ({', '.join(failed)})")
    if not (facts["codex_on_head"] or facts["gemini_on_head"]):
        no.append("no other-lab review of the head commit")
    if facts["codex_on_head"] and facts["codex_open_threads"]:
        no.append(f"{facts['codex_open_threads']} Codex finding(s) not resolved")
    if facts["gemini_on_head"] and facts["gemini_open"]:
        no.append(f"Gemini finding(s) {facts['gemini_open']} not fixed or answered")
    body = pr.get("body") or ""
    if not re.search(r"^\s*Risk:", body, re.MULTILINE):
        no.append("no Risk: line")
    if not re.search(r"^\s*Undo:", body, re.MULTILINE):
        no.append("no Undo: line")
    his = [f for f in facts["files"] if HIS_WORD_PATHS.search(f)]
    if his:
        no.append(f"needs his word, touches {', '.join(his[:3])}")
    held = HOLD_LABELS & {l["name"] for l in pr.get("labels", [])}
    if held:
        no.append(f"label {', '.join(held)}")
    if facts.get("undo_ok") is False:
        no.append("the revert does not apply cleanly")
    return no


def gather(pr, default_branch):
    n, head = pr["number"], pr["head"]["sha"]
    cmp = gh(f"repos/{REPO}/compare/{default_branch}...{head}")
    runs = gh(f"repos/{REPO}/commits/{head}/check-runs?per_page=100")["check_runs"]
    checks = {}
    for r in runs:
        if r["name"] in SELF_CHECKS:
            continue
        checks[r["name"]] = r["conclusion"] if r["status"] == "completed" else None
    reviews = gh(f"repos/{REPO}/pulls/{n}/reviews?per_page=100")
    comments = gh(f"repos/{REPO}/issues/{n}/comments?per_page=100")
    codex = any(r["user"]["login"] in OTHER_LAB and r.get("commit_id") == head for r in reviews)
    open_threads = 0
    if codex:
        owner, name = REPO.split("/")
        q = ("query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n)"
             "{reviewThreads(first:100){nodes{isResolved comments(first:1){nodes{author{login}}}}}}}}")
        d = json.loads(subprocess.run(["gh", "api", "graphql", "-f", f"query={q}", "-f", f"o={owner}",
                                       "-f", f"r={name}", "-F", f"n={n}"], capture_output=True, text=True, check=False).stdout)
        for t in d["data"]["repository"]["pullRequest"]["reviewThreads"]["nodes"]:
            who = (t["comments"]["nodes"] or [{}])[0].get("author", {}).get("login", "")
            if not t["isResolved"] and who.startswith("chatgpt-codex-connector"):
                open_threads += 1
    gem_on, gem_open = gemini_state(comments, head)
    files = [f["filename"] for f in gh(f"repos/{REPO}/pulls/{n}/files?per_page=100")]
    return {"default_branch": default_branch, "behind_by": cmp["behind_by"], "checks": checks,
            "codex_on_head": codex, "codex_open_threads": open_threads,
            "gemini_on_head": gem_on, "gemini_open": gem_open or [], "files": files}


def undo_works(pr, default_branch):
    """Squash the PR onto main in a scratch clone, then revert it. True if both apply cleanly."""
    with tempfile.TemporaryDirectory() as d:
        url = f"https://x-access-token:{os.environ['GH_TOKEN']}@github.com/{REPO}.git"
        run = lambda *a: subprocess.run(["git", "-C", d, *a], capture_output=True, text=True, check=False)
        subprocess.run(["git", "clone", "-q", "--no-tags", url, d], capture_output=True, check=False)
        run("fetch", "-q", "origin", f"pull/{pr['number']}/head:pr")
        run("checkout", "-q", default_branch)
        if run("merge", "--squash", "pr").returncode:
            return False
        env = ["-c", "user.name=merge-gate", "-c", "user.email=merge-gate@localhost"]
        run(*env, "commit", "-q", "-m", "squash")
        return run(*env, "revert", "--no-edit", "HEAD").returncode == 0


def main():
    only = int(sys.argv[sys.argv.index("--pr") + 1]) if "--pr" in sys.argv else None
    default_branch = gh(f"repos/{REPO}")["default_branch"]
    prs = gh(f"repos/{REPO}/pulls?state=open&per_page=100")
    for pr in prs:
        if only and pr["number"] != only:
            continue
        facts = gather(pr, default_branch)
        reasons = decide(pr, facts)
        if not reasons:
            facts["undo_ok"] = undo_works(pr, default_branch)
            reasons = decide(pr, facts)
        tag = f"#{pr['number']}"
        if reasons:
            print(f"{tag}: waits: {'; '.join(reasons)}")
            continue
        if os.environ.get("DRY"):
            print(f"{tag}: would merge"); continue
        gh(f"repos/{REPO}/pulls/{pr['number']}/merge", "-X", "PUT", "-f", "merge_method=squash",
           "-f", f"sha={pr['head']['sha']}")
        gh(f"repos/{REPO}/issues/{pr['number']}/labels", "-f", "labels[]=auto-merged")
        lab = "Codex" if facts["codex_on_head"] else "Gemini"
        gh(f"repos/{REPO}/issues/{pr['number']}/comments", "-f", "body=" +
           f"Merged by the merge rules (his pick, 14 Dec): CI green on {pr['head']['sha'][:7]}, {lab} review "
           "of that commit with every finding closed, Risk and Undo lines present, revert tried and clean, "
           "nothing on the his-word list.\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_")
        print(f"{tag}: merged")


if __name__ == "__main__":
    main()
