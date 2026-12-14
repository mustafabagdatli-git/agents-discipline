#!/usr/bin/env python3
"""Merge rules as code (his card, 14 Dec 2026: "Rules, merge at once").

A pull request merges itself, with no word from him, only when every rule passes:
  1. Ready (not a draft), targets the default branch, and holds all of main
     (so the CI that ran on it is the CI of what lands).
  2. CI finished green on the head commit.
  3. A review from another lab covers the head commit: Codex's GitHub review (or its
     "Reviewed commit" receipt when it found nothing), or a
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
    r"^(\.github/|ci/|.*merge_gate\.py$|MERGING\.md$|(.*/)?decided\.md$)"
    r"|(^|/)(\.env[^/]*|.*secret[^/]*|.*credential[^/]*|.*\.pem|.*\.key)$"
    r"|(^|/)[^/]*(billing|payment|stripe|invoice|pricing|spend)[^/]*(/|$)", re.IGNORECASE)
HOLD_LABELS = {"hold", "needs-his-word"}
GREEN = {"success", "skipped", "neutral"}  # but at least one check must be a real success
SELF_CHECKS = {"merge-gate"}
# A repo can add its own rules in .github/merge-gate.json on main (read from the checkout of main,
# never from the PR): "his_word" more path patterns that need his word; "needs_line" a body line a PR
# must carry when it touches some paths, e.g. a test run only a machine can do; "also_push" branches
# moved to the merge commit after a merge (fast-forward only).
CONFIG_FILE = os.path.join(".github", "merge-gate.json")


def load_config(path=CONFIG_FILE):
    if not os.path.exists(path):
        return {}
    with open(path, encoding="utf-8") as f:
        cfg = json.load(f)
    unknown = set(cfg) - {"his_word", "needs_line", "also_push", "why"}
    if unknown:
        raise RuntimeError(f"unknown keys in {path}: {sorted(unknown)}")
    return cfg


def gh(*args, raw=False):
    r = subprocess.run(["gh", "api", *args], capture_output=True, text=True, check=False)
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


def codex_receipt(comments, head):
    """True when Codex's own receipt comment names the head commit.

    A clean Codex run leaves no review, only an issue comment with a
    codex-review-receipt marker and "Reviewed commit: `<sha prefix>`".
    Findings still come as review threads, which block on their own.
    """
    for c in comments:
        if c["user"]["login"] not in OTHER_LAB or "codex-review-receipt" not in c["body"]:
            continue
        m = re.search(r"Reviewed commit:\**\s*`([0-9a-f]{7,40})`", c["body"])
        if m and head.startswith(m.group(1)):
            return True
    return False


def gemini_state(comments, head, owner):
    """(covered, open_findings) from the Gemini comments on the head commit.
    Only comments by the repo owner's account count (the review runner posts as him),
    so nobody else can fake a review or an answer. A review of a cut diff doesn't cover."""
    comments = [c for c in comments if c.get("user", {}).get("login") == owner]
    mine = [c for c in comments if c["body"].startswith(f"Gemini review of {head[:7]}")]
    if not mine:
        return False, None
    review = mine[-1]
    if "only the first part was reviewed" in review["body"]:
        return False, None
    if "No serious problems found." in review["body"]:
        return True, []
    numbers = {int(n) for n in re.findall(r"^(\d+)\. \*\*", review["body"], re.MULTILINE)}
    if not numbers:
        return True, ["unreadable review"]  # findings in a form we can't count stay open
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
    if facts["checks"] and not pending and not failed and "success" not in facts["checks"].values():
        no.append("no check actually passed (all skipped or neutral)")
    if pending:
        no.append(f"CI still running ({', '.join(pending)})")
    if failed:
        no.append(f"CI failed ({', '.join(failed)})")
    if not (facts["codex_on_head"] or facts["gemini_on_head"]):
        no.append("no other-lab review of the head commit")
    if facts["codex_open_threads"]:
        no.append(f"{facts['codex_open_threads']} Codex finding(s) not resolved (any commit)")
    if facts.get("codex_changes_requested"):
        no.append("Codex requested changes")
    if facts.get("pilot_stopped"):
        no.append(facts["pilot_stopped"])
    if facts["gemini_on_head"] and facts["gemini_open"]:
        no.append(f"Gemini finding(s) {facts['gemini_open']} not fixed or answered")
    body = pr.get("body") or ""
    if not re.search(r"^\s*Risk:", body, re.MULTILINE):
        no.append("no Risk: line")
    if not re.search(r"^\s*Undo:", body, re.MULTILINE):
        no.append("no Undo: line")
    cfg = facts.get("config") or {}
    extra = [re.compile(p) for p in cfg.get("his_word", [])]
    his = [f for f in facts["files"] if HIS_WORD_PATHS.search(f) or any(x.search(f) for x in extra)]
    if his:
        no.append(f"needs his word, touches {', '.join(his[:3])}")
    for rule in cfg.get("needs_line", []):
        touched = [f for f in facts["files"] if re.search(rule["paths"], f)]
        line = rule["line"].replace("{sha7}", re.escape(facts.get("head", "")[:7]))
        if touched and not re.search(line, body, re.MULTILINE):
            no.append(f"touches {touched[0]}: {rule['why']}")
    held = HOLD_LABELS & {l["name"] for l in pr.get("labels", [])}
    if held:
        no.append(f"label {', '.join(held)}")
    if facts.get("undo_ok") is False:
        no.append("the revert does not apply cleanly")
    return no


def gather(pr, default_branch):
    n, head = pr["number"], pr["head"]["sha"]
    cmp = gh(f"repos/{REPO}/compare/{default_branch}...{head}")
    runs = gh_all(f"repos/{REPO}/commits/{head}/check-runs", "check_runs")
    checks = {}
    # Same name twice (two workflows, or a re-run): keep the newest run of each name.
    for r in sorted(runs, key=lambda r: r["id"]):
        if r["name"] in SELF_CHECKS:
            continue
        checks[r["name"]] = r["conclusion"] if r["status"] == "completed" else None
    # Classic commit statuses too, not only check runs.
    for st in gh(f"repos/{REPO}/commits/{head}/status")["statuses"]:
        checks[f"status:{st['context']}"] = {"success": "success", "pending": None}.get(st["state"], st["state"])
    reviews = gh_all(f"repos/{REPO}/pulls/{n}/reviews")
    comments = gh_all(f"repos/{REPO}/issues/{n}/comments")
    codex_reviews = [r for r in reviews if r["user"]["login"] in OTHER_LAB]
    codex = any(r.get("commit_id") == head and r["state"] in ("COMMENTED", "APPROVED") for r in codex_reviews)
    codex = codex or codex_receipt(comments, head)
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
        d = json.loads(subprocess.run(args, capture_output=True, text=True, check=False).stdout or "{}")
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
    gem_on, gem_open = gemini_state(comments, head, REPO.split("/")[0])
    files = []
    for f in gh_all(f"repos/{REPO}/pulls/{n}/files"):
        files.append(f["filename"])
        if f.get("previous_filename"):  # a rename away from a protected path counts too
            files.append(f["previous_filename"])
    return {"default_branch": default_branch, "head": head, "behind_by": cmp["behind_by"], "checks": checks,
            "codex_on_head": codex, "codex_open_threads": open_threads,
            "codex_changes_requested": latest == "CHANGES_REQUESTED",
            "gemini_on_head": gem_on, "gemini_open": gem_open or [], "files": files}


def undo_works(pr, default_branch):
    """Squash the PR onto main in a scratch clone, commit it, then revert it; every step must succeed.
    A single squash commit at the top of main always reverts, so what this really proves is that
    the squash applies, is not empty, and the revert leaves main exactly as it was."""
    with tempfile.TemporaryDirectory() as d:
        token = os.environ.get("GH_TOKEN") or subprocess.run(
            ["gh", "auth", "token"], capture_output=True, text=True, check=False).stdout.strip()
        url = f"https://x-access-token:{token}@github.com/{REPO}.git"
        run = lambda *a: subprocess.run(["git", "-C", d, *a], capture_output=True, text=True, check=False)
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
    bad = sum(1 for i in merged if any(lb["name"] == "pilot-bad" for lb in i["labels"]))
    reverted = sum(1 for i in merged if any(lb["name"] == "reverted" for lb in i["labels"]))
    if merged and not reverted:
        prs = [gh(f"repos/{REPO}/pulls/{i['number']}") for i in merged]
        since = min(p["merged_at"] for p in prs if p.get("merged_at"))
        commits = gh_all(f"repos/{REPO}/commits?sha={default_branch}&since={since}")
        reverted = count_reverts(prs, [c["commit"]["message"] for c in commits])
    if reverted >= 1 or bad >= 2:
        return f"pilot stopped: {reverted} reverted, {bad} marked bad; merges need his word again"
    return ""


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
    lab = "Codex" if facts["codex_on_head"] else "Gemini"
    gh(f"repos/{REPO}/issues/{pr['number']}/comments", "-f", "body=" +
       f"Merged by the merge rules (his pick, 14 Dec): CI green on {pr['head']['sha'][:7]}, {lab} review "
       "of that commit with every finding closed, Risk and Undo lines present, revert tried and clean, "
       "nothing on the his-word list.\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_")
    print(f"{tag}: merged")


if __name__ == "__main__":
    main()
