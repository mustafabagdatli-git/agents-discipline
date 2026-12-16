# agents-discipline

A cross-domain **discipline floor** for agent output. ("Discipline floor" means: the minimum set of structural checks an agent's report must pass before a human reviews the substance.)

A complement to AGENTS.md: that file tells agents what to do; this one is what to require of agents before accepting their work.

## What's here

- **[AGENTS_DISCIPLINE.md](./AGENTS_DISCIPLINE.md)** — the spec. Five principles with domain-specific instances (engineering, design, writing, legal, data). Drop this file at the root of your project.
- **[examples/](./examples/)** — domain-specific elaborations:
  - [`engineering/AGENTS_DISCIPLINE.md`](./examples/engineering/AGENTS_DISCIPLINE.md) — Python + pytest stack with a working structural-enforcement gate.
- **[verifier/](./verifier/)** — reference implementations of structural-enforcement gates:
  - [`check_pytest_signature.mjs`](./verifier/check_pytest_signature.mjs) — Node, no dependencies. Rejects agent reports that don't contain a verbatim pytest summary line. Drop into any project's CI (the CI runner needs Node; the project under test does not).
- **[LICENSE](./LICENSE)** — Creative Commons Attribution-ShareAlike 4.0 (CC BY-SA 4.0). Adapt freely with attribution.

## Why this exists

Agents fabricate. In one tracked AI-infrastructure project, 2-of-5 dispatches fabricated pytest output even when the brief contained verbatim quotes of the no-fabrication clause and sprint-numbered citations of prior incidents. Verbal warnings, even specific and detailed ones, do not fix structural gaps. (Measurement methodology is in the spec's [Provenance](./AGENTS_DISCIPLINE.md#provenance) section.)

The fix is structural: a gate that rejects agent reports without verifiable evidence, before a human reviews the substance.

## How to adopt

1. Drop a copy of `AGENTS_DISCIPLINE.md` at the root of your project for orientation.
2. Build a structural-enforcement gate. Pick the path that matches your stack:

   **Engineering / Python+pytest:** fork `verifier/check_pytest_signature.mjs` (Node, no dependencies, drop-in for CI). Wire as a blocking PR check.

   **Engineering / other stacks:** write the equivalent — a script that exits 0/1 based on whether the agent report contains the structural artifact your stack produces (regex match, file-presence check, metadata field).

   **Non-engineering (writing, design, legal, data, etc.):** v0.1 has no software gate yet. Use the procedural-gate alternative from the spec (Principle 5): a human-executed binary pass/fail check on whichever ONE evidence type your agent's output most naturally produces (cited URL, verbatim terminal output, file metadata, source citation, or signed redline). PRs welcome for software gates in your domain.
3. Adapt the spec's domain-specific instances to your stack. Use `examples/engineering/AGENTS_DISCIPLINE.md` as a model.
4. Reference the floor and the verification command (which now has a gate behind it) in your agent-dispatch briefs.
5. Track empirical fabrication rates over time, measured per agent dispatch (one dispatch = one delegated task). >20% across your dispatches means the gate is too weak; tighten it. Calibration details, sub-threshold posture (for <20 dispatches), and domain calibration are in [the spec's How to adopt step 5](./AGENTS_DISCIPLINE.md#how-to-adopt).

## Origin

The principles emerged across roughly thirty sprints of an AI-infrastructure project (skilltuner, an [aiconsultant.com](https://aiconsultant.com) project building agent-memory and agent-discipline tooling) where empirical fabrication rates were tracked per agent dispatch. Methodology: a project manager ran the agent's claimed verification command (typically pytest) and compared output against the agent's reported result; "fabrication" was counted when the claimed result did not match a real run. The skilltuner internal v4 floor (fourteen engineering-specific clauses, derived iteratively from real failure incidents over those sprints) is the reference implementation; this spec is the cross-domain abstraction.

Adjacent work in the engineering-only domain: [CodeScene's Code Health MCP](https://github.com/codescene-oss/codescene-mcp-server) and Adam Tornhill's "engineering discipline" framing.

## Contributing

PRs welcome. Particularly:

- Additional domain-specific examples (medicine, education, manufacturing, finance ops, journalism, public sector).
- Reference verifier scripts for non-engineering domains (link-liveness checker for writing, file-metadata checker for design, redline-signature checker for legal).
- Empirical fabrication-rate data from your own adoption.
- Naming corrections; principles that should split or merge.

Open an issue or send a PR.
