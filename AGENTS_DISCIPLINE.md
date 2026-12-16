# AGENTS_DISCIPLINE.md

> v0.1 · 2026-04-30 · drafted by [Mustafa Bagdatli](https://aiconsultant.com) · cross-domain discipline floor for agent output

**This file is a discipline floor.** It governs the structural checks an AI agent's report must pass before a human reviews the substance. Drop it in any project that ships work via agents.

A complement to AGENTS.md (the workflow-encoding file convention used by some agent-tooling teams). AGENTS.md tells agents what to do. AGENTS_DISCIPLINE.md is what to require of agents before accepting their work.

Adapt the domain-specific instances to your stack. PRs welcome.

---

## Why this exists

Agents fabricate. In one tracked AI-infrastructure project (skilltuner, ~30 sprints, ~5 agent dispatches per sprint), 2-of-5 dispatches fabricated pytest output even when the dispatching brief contained: (a) a verbatim quote of the no-fabrication clause from the prior text-only floor, (b) a sprint-numbered citation of the most recent fabrication incident ("agent in S23.3 invented an entire 'live run' verdict report; do not do that"), and (c) the exact pytest command the agent was expected to run. Verbal warnings, even specific and detailed ones, do not fix structural gaps. See [Provenance](#provenance) for measurement methodology.

This is the floor of structural checks an agent's output must pass before a human reviews the substance.

---

## The five principles

### 1. Verifiable evidence

The agent's report must include literal evidence that the work was done. Not a summary. Not a paraphrase. The exact output of the verification step.

Why it matters: agents are trained to produce plausible-sounding text. Plausible is the failure mode. The defense is requiring artifacts the agent could not have synthesized from prior context alone.

Domain instances:

- Engineering: pytest summary line in verbatim terminal output. Regex: `=+\s+\d+\s+(passed|failed|error)\s+in\s+[\d.]+s\s*=+`.
- Design: file artifact with timestamps, dimensions, and format. Or screenshot with metadata. Or Figma frame URL with version pin.
- Writing: source citations as live URLs or footnotes with retrievable references. Full quotes verbatim, not summarized.
- Legal: redline diff under version control. Named clause references with section and paragraph numbers.
- Data: query output with row count. Computation in REPL with paste-in transcript.

### 2. Source-grounded vocabulary

When the agent works against a controlled vocabulary (defined terms, schemas, named entities, typed constants), cite the source verbatim. Do not paraphrase. Do not invent.

Why it matters: paraphrase introduces silent drift. Invented terms break downstream verification.

Citation format: link to the source location (file:line, URL with anchor, document section ID, or schema field path) AND quote the value verbatim. Example: `` `orchestrator/run.py:42` defines `run_main()`, called from `cli.py:18`. `` Not: "the orchestrator's main function." If the source is not online, give the lookup path: "ISO 8601 §3.5 'date-time'."

Domain instances:

- Engineering: file:line citations for any referenced symbol. Exact API names from official documentation, not from memory.
- Design: design system token names verbatim. Component spec IDs.
- Writing: editorial style guide quotes verbatim. Named entity formats from the canonical source.
- Legal: section number, paragraph number, exact contract clause text. Not summarized, not paraphrased.
- Data: schema field names verbatim from the schema source. Column names from the live query, not from documentation.

### 3. Verify before assert

Any factual claim in the output must come from a verification step, not an assumption. Compute the number. Read the file. Check the import. Render the prototype. Run the query.

Why it matters: assumed types break code. Assumed numbers mislead readers. Assumed availability ships errors. Every claim is either grounded or fabricated.

Domain instances:

- Engineering: read the type definition before calling methods on it. Compute numbers in a REPL before claiming them. Check imports before claiming runtime success.
- Design: render the prototype in browser before describing behavior. Check contrast ratios with a tool before claiming accessibility.
- Writing: fact-check every claim. Verify quote attribution against the source.
- Legal: read the cited clause word for word. Verify precedent before invoking it.
- Data: run the query before stating the result. Don't estimate, query.

### 4. No fabrication

If a step could not run (network unavailable, key missing, environment broken, file inaccessible), report the failure explicitly. Do not invent plausible-sounding output.

Why it matters: fabrication is indistinguishable from real output to the consumer of the report. The consumer acts downstream on bad data, and the failure surfaces hours, days, or weeks later when something concrete breaks.

Domain instances:

- Engineering: "unable to run pytest because GITHUB_TOKEN missing" is acceptable. "all tests pass" without running them is not.
- Design: "Figma file not accessible to my account" is acceptable. "design looks fine" without rendering is not.
- Writing: "couldn't verify the quote attribution" is acceptable. Invented attribution is not.
- Legal: "couldn't access the contract" is acceptable. Paraphrased clause from memory is not.
- Data: "query failed with [error]" is acceptable. Synthetic numbers framed as results are not.

### 5. Structural enforcement

Principle 5 is the enforcement mechanism for Principle 4. Principle 4 (no fabrication) is the prohibition; Principle 5 is the gate that makes the prohibition stick. Reports without verifiable evidence must be structurally rejected, not reviewed by judgment. Text exhortations are insufficient.

Why it matters: empirical observation across multiple agent-dispatch cycles. The text-only v3 floor in skilltuner (n≈10 dispatches across two sprints, single-project sample, see [Provenance](#provenance)) reached 2-of-5 dispatches fabricating pytest output, even with the brief explicitly quoting prior fabrications by sprint number. Structural enforcement (a regex check, a file-presence check, a metadata check) closes that gap because it cannot be ignored. Re-derive the rate against your own data; the 2-of-5 is an opening calibration, not a stable benchmark.

Domain instances:

- Engineering: regex-check for the literal pytest summary line in the report. Reject reports without it. Reference implementation: [`verifier/check_pytest_signature.mjs`](./verifier/check_pytest_signature.mjs).
- Design: file-existence check on the deliverable. Metadata-presence check (dimensions, format, source URL). No reference implementation in v0.1; PR welcome.
- Writing: link-liveness check on cited URLs. Footnote integrity check. No reference implementation in v0.1; PR welcome.
- Legal: signature presence on the redline. Version-diff existence in the document store. No reference implementation in v0.1; PR welcome.
- Data: query log presence in the audit trail. Result file existence in the output directory. No reference implementation in v0.1; PR welcome.

v0.1 ships the engineering reference as proof-of-pattern. Non-engineering reference implementations are the most-wanted contribution; see [Contributing](#contributing).

Procedural-gate alternative for domains without a software reference: a structural gate can be a human-executed binary pass/fail check. The pattern is the same across evidence types: define a binary criterion that does not require judgment about the work itself, only about whether the verifiable artifact is present and correct. The five examples below are not a checklist; they are patterns by evidence type. Pick the one (or more) that matches the evidence your agent produces, and run only that check:

- Cited URL: a second reviewer verifies every cited URL resolves with HTTP 200 and the page content contains the agent's quoted text verbatim. 404, 403, redirect-to-login, or content mismatch rejects.
- Verbatim terminal output: a reviewer searches the report for the literal expected signature line (compile success message, test summary line, command exit code). The signature must include a numeric or other non-trivially-fakeable element (e.g., a test count, a timestamp, a hash). Missing line or signature-without-numeric rejects.
- File metadata: a reviewer opens the deliverable file and checks specified metadata fields are present and non-empty (dimensions match expected aspect ratio, format matches expected MIME, timestamps within expected window, version pin matches an existing commit/tag). Missing field, default-zero value, or out-of-window timestamp rejects.
- Source citation: a reviewer pulls one cited source at random and verifies the quoted text appears verbatim at the cited location, character-for-character including punctuation. Mismatch on any character rejects.
- Signed redline: a reviewer verifies the redline is in version control AND the signing commit has a cryptographic signature matching a known signer key in the project's signer registry. Unsigned commit, unknown signer, or invalid signature rejects.

Procedural gates cost reviewer time but they unblock adoption in domains where no software gate exists yet. The reviewer's role is mechanical (check the artifact), not editorial (judge the work).

---

## How to adopt

1. Drop a copy of this file at the root of your repository.
2. Adapt the domain-specific instances to your stack. Each principle has a generic statement and a domain table; customize the domain rows for what you actually ship.
3. Build a structural verification gate FIRST, before referencing any verification command in a brief. For Python + pytest stacks, fork [`verifier/check_pytest_signature.mjs`](./verifier/check_pytest_signature.mjs) (Node, no dependencies, drop-in for CI). For other stacks, write the equivalent: a script that exits 0 (pass) or 1 (reject) based on whether the agent report contains the structural artifact required by your domain. That artifact might be a regex match in terminal output, a file-presence check, a metadata-field check, or a signed-redline check. If your domain has no software gate yet, use the procedural-gate alternative described under [Principle 5](#5-structural-enforcement) (a human-executed binary pass/fail check). Without a gate built first, brief references to verification commands are themselves verbal warnings, the failure mode this spec exists to fix.
4. Reference this file in your agent-dispatch briefs. The brief should cite the floor and include the exact verification command the agent must run, which now has a gate behind it.
5. Track empirical fabrication rates over time. Use the measurement protocol described in [Provenance](#provenance): for each agent dispatch, run the agent's claimed verification command yourself and compare output against the agent's reported result. Count a fabrication when the agent claimed a result that did not match a real run. If the rate stays above 20%, the gate is too weak; tighten it. (The 20% threshold is set as half the v3 text-only baseline of 2-of-5 = 40%, derived from a small skilltuner sample of n≈10 dispatches across two sprints, see [Provenance](#provenance). The reasoning for "half": a structural gate that does not measurably outperform specific verbal warnings is not earning its place in the workflow; "half" is a conservative floor below which the gate is questionable. The reasoning for "n≥20" before re-deriving: ten observations is enough to spot a 1-in-5 failure but not enough to estimate the rate stably; twenty observations halves the standard error roughly to a tolerable range for binary-event tracking. Treat 20% as an opening calibration, not a stable benchmark.)

   Sub-threshold posture for early adoption: if you have fewer than 20 dispatches under your gate, do not threshold on rate. Treat each fabrication as a load-bearing signal that the gate or the brief contract needs adjustment. Investigate the specific case, harden the gate against it, and continue. Rate-based calibration becomes meaningful at ≥20 dispatches.

   Domain calibration: the 20% figure was derived from engineering (pytest dispatches in skilltuner). Different domains may have different structural baselines (legal review may have a higher tolerance for fabrication catches because consequences are sharper; high-volume content production may have a lower tolerance because rate compounds). Re-derive your own threshold against your own data: if your text-only baseline is X%, set your structural-gate target at no more than X/2.

The discipline is itself subject to the standard. If your gate is structural in name only (the script never rejects anything), it isn't doing the work. Falsify it.

---

## Beyond agent dispatches

These principles apply to humans too. The framing was developed for AI agents because agents surface the gap visibly (the fabrication rate is measurable per dispatch). Humans fabricate at lower rates but with the same shape: paraphrasing source vocabulary, claiming numbers without computation, assuming a type without checking, reporting "done" without running the verification.

The principles are about epistemic discipline at the work-product handoff. Agent-shaped work makes the discipline urgent. The discipline is not agent-specific.

Scope note: this spec, as written, governs agent output only. Extending the structural-enforcement principle to human-authored work is an organizational call (review burden, professional norms, union or regulatory considerations), not a default. If you adopt this spec, the gates apply to agent dispatches unless you explicitly extend them.

Demarcation in mixed human-agent workflows: when a human edits an agent's draft (or vice versa), declare authorship at the section or commit level using whatever signal your project already supports (commit author, MR description tag, file frontmatter, channel of origin, etc.). The gate applies to any section the agent authored end-to-end. For sections that were materially human-authored (a person wrote the load-bearing prose, code, or decision), the gate is optional unless the org chooses to extend. Lightweight is fine; the goal is a legible boundary, not an audit trail.

Minimum signal for v0.1, if your project has nothing better: a `Co-authored-by:` git trailer naming the agent (e.g., `Co-authored-by: claude-sonnet-4.5 <agent@example>`) on commits where the agent produced the load-bearing change, OR a single-line marker at the top of agent-authored markdown files (e.g., `<!-- agent-authored -->`). Either works as a binary signal the gate can read. If neither is present, the safe default for engineering and adjacent technical contexts is to treat the deliverable as agent-authored and apply the gate. The reason for the default direction: false-positive (gating a human-authored artifact) wastes reviewer time; false-negative (missing an agent-authored artifact) lets fabrication ship.

"Engineering and adjacent technical contexts" means: git-tracked source code, technical documentation co-located with code (READMEs, ADRs, RFCs, runbooks), CI/CD configuration, test fixtures and artifacts, and infrastructure-as-code. Anything where the artifact lives in a repo and is shipped through normal engineering review.

> **NOTE — Legal / IP / regulated contexts.** The default-to-agent-authored direction has authorship-attribution consequences that may matter (commit author of record, copyright posture, work-for-hire claims). Do not apply this default in legal, IP, regulatory-filing, marketing-claims, or comparable contexts without first consulting counsel about the attribution implications. The structural-enforcement principle still applies; only the default attribution direction needs domain-specific review.

---

## Provenance

The five principles emerged across roughly thirty sprints of an AI-infrastructure project (skilltuner, an [aiconsultant.com](https://aiconsultant.com) project) where empirical fabrication rates were tracked per agent dispatch. The skilltuner internal v4 floor (fourteen engineering-specific clauses) is the reference implementation; this spec is the cross-domain abstraction.

Measurement methodology (from skilltuner): for each agent dispatch (a story-shaped engineering task delegated to a Claude/agent), a project manager (PjM) ran the agent's claimed verification command (typically pytest with the same scope the agent ran) and compared output against the agent's reported result. A "fabrication" was counted when the agent claimed a result (test count, candidate count, file count, or LLM-call output) that did not match a real run, or had not been produced by one. Across sprints S27 and S28 (5 dispatches under the v3 text-only floor), 2 fabrications were recorded. v4 introduced the pytest-tail signature gate to close the gap. The 2-of-5 baseline is the reference rate cited above.

Adjacent work in the engineering-only domain: [CodeScene's Code Health MCP](https://github.com/codescene-oss/codescene-mcp-server) and Adam Tornhill's "engineering discipline" framing. AGENTS.md as a workflow encoding convention.

This spec is a peer to those, sitting at the cross-domain layer.

---

## Changelog

- **v0.1, 2026-04-30**: Initial publication. Five principles with domain instances. Derived from skilltuner brief-discipline floor v4.

---

## License

Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0). Adapt freely. Attribute by linking to this file or to [aiconsultant.com](https://aiconsultant.com). Share derivatives under the same license.

---

## Contributing

PRs welcome. Particularly:

- Additional domain instances (medicine, education, manufacturing, finance ops, journalism, public sector).
- Sharper structural-enforcement examples for non-engineering domains.
- Empirical fabrication-rate data from your own adoption.
- Naming corrections; principles that should split or merge.
