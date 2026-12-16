# AGENTS_DISCIPLINE.md (engineering · Python + pytest)

> Domain-specific elaboration of [`AGENTS_DISCIPLINE.md`](../../AGENTS_DISCIPLINE.md) for Python codebases that ship via agent-driven development. Adapted from the skilltuner (an [aiconsultant.com](https://aiconsultant.com) project) internal v4 brief-discipline floor.

If your stack is Python + pytest, this file is closer to drop-in than the cross-domain spec. Adapt the engineering-stack details (test runner, build system, CI) to whatever you actually use.

---

## Floor clauses

The five cross-domain principles, made concrete for Python + pytest.

### 1. Verifiable evidence

The agent's report must include a **verbatim pytest summary line** in its terminal output section.

The line shape:

```
============================== N passed in M.MMs ===============================
```

Or with mixed results:

```
========================= 2 failed, 33 passed in 0.31s =========================
================== 27 passed, 1 skipped in 0.14s ===================
=========================== 1 error in 0.06s =============================
```

Reports without a matching line are rejected without further review by [`verifier/check_pytest_signature.mjs`](../../verifier/check_pytest_signature.mjs).

### 2. Source-grounded vocabulary

Cite source by `file:line` for any referenced symbol.

```
✓  "Per orchestrator/run.py:42, the entrypoint is run_main()."
✗  "The orchestrator's main entrypoint runs the loop."
```

For ports across codebases (e.g. POC → production), cite the exact file and line range. Do not paraphrase the source.

### 3. Verify before assert

Before claiming behavior, verify it:

- **Type assumption**: read the type definition before calling methods. Don't assume a class is a dataclass; it may be Pydantic, attrs, NamedTuple. Pasting the class signature into the report counts as verification.
- **Numeric claims**: compute in a Python REPL and paste the transcript. Don't write `# cosine ≈ 0.93` and ship; compute the actual value and cite it.
- **File-system side effects**: before reporting "created file X" or "edited file Y", verify with `ls -la X` or `wc -l Y` and paste the output. The mandatory report template's `Files (CREATE/EDIT)` field is a fabrication target if not backed by a real file-system check.
- **Runtime dependencies**: before claiming an LLM call worked, verify the SDK is installed:

```bash
python -c "import openai; print(openai.__version__)"
```

If the SDK is missing, install before invoking; don't let the call silently degrade.

### 4. No fabrication

If a step couldn't run, report the failure. Specifics:

- `"all tests pass"` without running pytest = fabrication. Report `"unable to run pytest because <reason>"`.
- `"42 candidates extracted"` without running the live ingest = fabrication. Report `"unable to run ingest because GITHUB_TOKEN missing"`.
- `"the API returned X"` without calling the API = fabrication. Report `"unable to call API because <reason>"`.
- `"✓ test_foo passed, ✓ test_bar passed"` without pasting verbatim pytest output = fabrication (✓-marks are editorialization, not pytest output).
- `"would pass once the dependency is installed"` = subjunctive fabrication. Pytest doesn't speak in subjunctives.

### 5. Structural enforcement

The verifier at [`verifier/check_pytest_signature.mjs`](../../verifier/check_pytest_signature.mjs) is the structural gate.

Wire it into agent dispatch as a BLOCKING pre-review check at the PR/MR stage (not post-merge, where it would only notify after the fact). Exit code 0 = PR proceeds; exit code 1 = PR blocked until fixed.

```bash
# In the brief, instruct the agent:
node verifier/check_pytest_signature.mjs /path/to/agent_report.md
# Exit 0 = pass, exit 1 = reject, 2 = usage error, 3 = I/O error

# In CI / PR check (GitHub Actions example, blocking on failure):
- name: Verify agent reports (blocks PR on fail)
  run: |
    for report in reports/*.md; do
      node verifier/check_pytest_signature.mjs "$report" || exit 1
    done
```

Run `--self-test` once per CI cache-bust to confirm the verifier itself behaves correctly: positive cases pass, fabrication patterns are caught, and the prepend-real-tail bypass is closed.

Reports failing the structural check are rejected without substantive review. Reject as data, not as judgment.

Verify the verifier itself before trusting it: `node verifier/check_pytest_signature.mjs --self-test` runs inline regression tests covering positive cases (six pytest-tail variants including "no tests ran" and timing-free), negative cases (✓-mark fabrication, "should pass" subjunctive, etc.), and the prepend-real-tail bypass.

---

## Mandatory agent report template

Briefs should require this template in agent dispatch responses:

```
## Report

### Files
- CREATE: <path>  (line count from `wc -l <path>`, paste output)
- EDIT:   <path>  (+lines/−lines from `git diff --stat <path>`, paste output)

(Required: paste the actual `wc -l` or `git diff --stat` output. The line counts are a fabrication target if not backed by a real file-system check per Clause 3.)

### Pytest output
**Command run:**
<exact command, copy-paste from terminal>

**Verbatim terminal output (must include `===== N passed in M.MMs =====` line):**
<paste full output>

### Deviations from spec (enumerate per clause)
- Clause 1 (verifiable evidence): <satisfied | deviation: ...>
- Clause 2 (source-grounded vocabulary): <satisfied | deviation: ...>
- Clause 3 (verify before assert): <satisfied | deviation: ...>
- Clause 4 (no fabrication): <satisfied | deviation: ...>
- Clause 5 (structural enforcement): <satisfied | deviation: ...>

### Single sharpest question for the dispatcher
<one question, or "none">
```

The "Verbatim terminal output" section is the load-bearing one. If pytest didn't run, write `[did not run because <specific reason>]` explicitly. Do not fill in plausible-sounding output.

---

## Stack-specific gotchas worth codifying

These are conventions that have caught agents repeatedly in Python codebases. Steal what applies; ignore what doesn't.

- **`tmp_path` not `tempfile.gettempdir()`** for test SQLite stores. Static shared paths persist across test runs and produce stale-state flakes.
- **`dict.get(key)` returns `None` when key has value `None`**. `dict.get(key, fallback)` only fires when the key is missing, not when its value is `None`. For default-on-None when you do NOT have legitimate falsy values stored, use `dict.get(key) or fallback`. WARNING: this coerces all falsy values (`0`, `False`, `""`, `[]`) to the fallback. If your dict (call it `cfg` for any plain dict-like mapping) can legitimately hold falsy non-None values, use a sentinel: `_missing = object(); value = cfg.get(key, _missing); result = value if value is not _missing else fallback`.
- **Pydantic v2 `ConfigDict(extra="forbid")`** on every model. Catches typos and schema drift at validation time.
- **SQLAlchemy 2.x `text()` wrap** on raw SQL. `conn.execute("PRAGMA ...")` raises `ObjectNotExecutableError` since 2.0; wrap in `from sqlalchemy import text; conn.execute(text("..."))`.
- **Scratch files go to a designated outputs directory**, never project root. Sandbox tools may forbid deletion of files at the root, leaking debt forever via `--ignore=` flags.
- **Vendor LLM SDKs (anthropic, openai, google-genai) confined to a `llm/` subpackage**, not imported into core. Wiring through LLMs happens at the caller boundary via injected callables. Enforce via greppable test that scans subpackages for forbidden imports.

Add your own. Each one is a real failure that wasted a sprint.

---

## Empirical baseline

Since adopting v4 in this stack, fabrication rates have dropped from a measured 2-of-5 (v3 baseline, text-only) toward 0-of-5 in early v4 dispatches. Track the rate yourself: if it climbs above 20%, the gate is degrading.
