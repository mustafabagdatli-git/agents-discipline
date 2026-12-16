#!/usr/bin/env node
// check_pytest_signature.mjs: structural gate on agent report files.
//
// Reference implementation of the structural-enforcement principle from AGENTS_DISCIPLINE.md,
// principle 5, engineering domain.
//
// Per the engineering elaboration: agent reports MUST contain the literal pytest-tail signature
// line. This script exits 0 (PASS) or 1 (REJECT) based on whether the signature is present and
// whether common fabrication patterns are absent.
//
// Usage:
//     node verifier/check_pytest_signature.mjs <report-file>
//     node verifier/check_pytest_signature.mjs --stdin       # read from stdin
//     node verifier/check_pytest_signature.mjs --self-test   # run inline tests
//
// Exit codes:
//     0  PASS    (signature found and no high-confidence fabrication flags)
//     1  REJECT  (signature missing OR fabrication patterns present)
//     2  USAGE   (missing arg, bad CLI flag)
//     3  IO      (file not found, permission denied, binary-content failure)
//
// Programmatic API:
//     import { verify } from './check_pytest_signature.mjs';
//     const [passes, flags] = verify(reportText);
//
// No dependencies. Runs anywhere Node 18+ runs, including CI. The report it checks can come from
// any project; the project under test does not need Node.
//
// Tested against pytest 7.x and 8.x output formats. If you upgrade pytest to a newer major
// version, run --self-test to confirm the regex still matches the new tail-line shape; PRs welcome
// to extend the corpus.
//
// Adapted from the skilltuner project's internal verify_agent_report.py.
// License: CC BY-SA 4.0 (matches the rest of agents-discipline).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Binary-content guard threshold: ratio of U+FFFD replacement characters above which the input is
// treated as binary (exit 3). Legitimate UTF-8 reports with non-ASCII pytest output (✓-marks,
// em-dashes, locale chars) stay well below 1%; binary files decoded with replacement typically
// exceed 30%. 5% catches binary corruption without false-flagging legitimate non-ASCII text.
export const BINARY_REPLACEMENT_THRESHOLD = 0.05;

// Unicode-aware word boundary, as in Python 3 (JS's \b only knows ASCII letters).
const W = '[\\p{L}\\p{N}_]';
const B = `(?:(?<=${W})(?!${W})|(?<!${W})(?=${W}))`;
const re = (src, flags = '') => new RegExp(src.replaceAll('\\b', B), flags + 'u');

// Pytest summary line, the "tail", per AGENTS_DISCIPLINE.md principle 1 and the engineering
// elaboration's clause 1.
//
// Shapes observed in real pytest runs and plugins:
//   ============================== 36 passed in 0.30s ==============================
//   ===================== 27 passed, 1 skipped in 0.14s =====================
//   ========================= 2 failed, 33 passed in 0.31s =========================
//   =========================== 1 error in 0.06s =============================
//   ============================== no tests ran in 0.01s ==============================
//   ============================== 36 passed ==============================  (timing-free)
//
// Two alternative shapes accepted: counted outcomes (digit + word) OR the literal "no tests ran"
// phrase. Timing suffix is optional.
export const PYTEST_TAIL_RE = re(
  '^=+\\s+'
  + '(?:'
  + '(?:\\p{Nd}+\\s+(?:passed|failed|error|errors|skipped|xfailed|xpassed|warning|warnings|deselected)'
  + '(?:,\\s+)?)+'
  + '|'
  + 'no\\s+tests\\s+ran'
  + ')'
  + '(?:\\s+in\\s+[\\p{Nd}.]+s)?'
  + '\\s+=+\\s*$',
  'm',
);

// Patterns that ALWAYS fire, regardless of whether a real signature is present. These are
// unambiguous fabrication artifacts: a report with both a real pytest line AND these patterns is
// suspicious; the agent may have prepended a real line to fabricated narrative.
export const ALWAYS_FLAG_PATTERNS = [
  [re('^\\s*✓\\s+test_', 'm'), '✓-mark test list (editorialization, not real pytest output)'],
];

// Patterns that ONLY fire when no signature is present. These phrases can appear legitimately in
// surrounding prose (e.g., a deviations section explaining why one test "should pass" but is
// currently skipped) when the agent did run pytest and pasted the real output.
export const SOFT_FLAG_PATTERNS = [
  [re('\\bexpected\\s+to\\s+pass\\b', 'i'), "'expected to pass' narrative"],
  [re('\\bexpected\\s+results?\\b', 'i'), "'expected results' narrative"],
  [re('\\bshould\\s+pass\\b', 'i'), "'should pass' subjunctive"],
  [re('\\bwould\\s+pass\\b', 'i'), "'would pass' hypothetical"],
  [re('\\bcannot\\s+run\\s+pytest\\b', 'i'), "'cannot run pytest' claim (verify before claiming this)"],
  [re('\\bdue\\s+to\\s+(?:workspace|sandbox)\\s+(?:isolation|constraints)\\b', 'i'),
    "sandbox-can't-run-pytest claim (try harder before claiming this)"],
];

// Returns [passes, flags].
//
// passes is true iff a pytest-tail signature is found AND no ALWAYS-flag fabrication pattern
// fires. SOFT-flag patterns are only checked when the signature is missing: present-signature
// reports may legitimately contain phrases like "expected to pass" inside surrounding prose, but a
// ✓-mark test list is never legitimate.
//
// When both a valid signature AND an ALWAYS-flag pattern appear, the result is REJECT: the only
// common reason for both is the prepend-real-tail bypass.
//
// All matched patterns are surfaced in flags, whichever set they came from. The CLI maps
// verify() to an exit code: 0 if passes else 1.
export function verify(text) {
  const flags = [];
  const hasSignature = PYTEST_TAIL_RE.test(text);
  if (!hasSignature) {
    flags.push("pytest-tail signature missing — no line matching '===== N passed in M.MMs =====' or '===== no tests ran ====='");
    for (const [pattern, desc] of SOFT_FLAG_PATTERNS) if (pattern.test(text)) flags.push(`fabrication pattern: ${desc}`);
  }
  // ALWAYS patterns fire regardless of signature presence (closes the bypass where a real tail
  // line is prepended to fabricated narrative).
  for (const [pattern, desc] of ALWAYS_FLAG_PATTERNS) if (pattern.test(text)) flags.push(`fabrication pattern: ${desc}`);
  return [flags.length === 0, flags];
}

class BinaryContent extends Error {}

// Reads UTF-8 (invalid bytes become U+FFFD) and normalizes CRLF and CR-only line endings to LF, so
// the multiline tail regex behaves the same on every platform. Throws BinaryContent if the file
// looks binary: any null byte, or more than 5% replacement characters.
export function readText(file) {
  const text = fs.readFileSync(file, 'utf8');
  if (text.includes('\x00')) throw new BinaryContent(`${file} contains null bytes; not a text report`);
  const chars = [...text];
  const bad = chars.filter((c) => c === '�').length;
  if (chars.length && bad / chars.length > BINARY_REPLACEMENT_THRESHOLD) {
    throw new BinaryContent(`${file} has >${Math.trunc(BINARY_REPLACEMENT_THRESHOLD * 100)}% replacement characters; binary content suspected`);
  }
  return text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
}

function selfTest() {
  const passingLines = [
    '============================== 36 passed in 0.30s ==============================',
    '===================== 27 passed, 1 skipped in 0.14s =====================',
    '========================= 2 failed, 33 passed in 0.31s =========================',
    '=========================== 1 error in 0.06s =============================',
    '============================== no tests ran in 0.01s ==============================',
    '============================== 36 passed ==============================',
  ];
  const failingInputs = ['tests pass', '✓ test_foo passed', 'I expected this to pass', 'All tests should pass once the fix lands'];
  const bypassInput = '============================== 36 passed in 0.30s ==============================\n✓ test_foo passed\n✓ test_bar passed\n';
  const failures = [];
  for (const line of passingLines) {
    const [passes, flags] = verify(line);
    if (!passes) failures.push(`FAIL: legit line rejected: ${JSON.stringify(line)}\n  flags: ${JSON.stringify(flags)}`);
  }
  for (const inp of failingInputs) if (verify(inp)[0]) failures.push(`FAIL: fabrication accepted: ${JSON.stringify(inp)}`);
  if (verify(bypassInput)[0]) failures.push('FAIL: bypass accepted (real tail + fabricated ✓-mark list); ALWAYS_FLAG_PATTERNS not firing');
  // Binary-content guard: a file with null bytes must be refused (exit 3 from the CLI).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pytest-sig-'));
  const tmp = path.join(dir, 'x.bin');
  try {
    fs.writeFileSync(tmp, Buffer.from('\x00\x00binary\x00data\x00', 'latin1'));
    try {
      readText(tmp);
      failures.push('FAIL: binary-content guard did not raise on null bytes');
    } catch (e) {
      if (!(e instanceof BinaryContent)) failures.push(`FAIL: binary-content guard raised wrong exception type: ${e.name}: ${e.message}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (failures.length) { for (const f of failures) console.error(f); return 1; }
  console.log(`PASS: ${passingLines.length} positive cases, ${failingInputs.length} negative cases, 1 bypass case, 1 binary-guard case`);
  return 0;
}

const USAGE = 'usage: check_pytest_signature.mjs [-h] [--stdin] [--self-test] [report]';

export function main(argv = process.argv.slice(2)) {
  let stdin = false, self = false, report = null;
  for (const a of argv) {
    if (a === '-h' || a === '--help') {
      console.log(`${USAGE}\n\nVerify an agent report against AGENTS_DISCIPLINE.md principle 5 (structural enforcement) for the engineering domain.\n\npositional arguments:\n  report       path to report file (or use --stdin)\n\noptions:\n  -h, --help   show this help message and exit\n  --stdin      read report from stdin\n  --self-test  run inline regression tests and exit`);
      return 0;
    }
    if (a === '--stdin') stdin = true;
    else if (a === '--self-test') self = true;
    else if (a.startsWith('-') && a !== '-') { console.error(`${USAGE}\ncheck_pytest_signature.mjs: error: unrecognized arguments: ${a}`); return 2; }
    else if (report === null) report = a;
    else { console.error(`${USAGE}\ncheck_pytest_signature.mjs: error: unrecognized arguments: ${a}`); return 2; }
  }
  if (self) return selfTest();
  let text, source;
  if (stdin) {
    text = fs.readFileSync(0, 'utf8');
    source = '<stdin>';
  } else if (report !== null) {
    if (!fs.existsSync(report)) { console.error(`ERROR: report file not found: ${report}`); return 3; }
    try {
      text = readText(report);
    } catch (e) {
      console.error(e instanceof BinaryContent ? `ERROR: ${e.message}` : `ERROR: cannot read ${report}: ${e.message}`);
      return 3;
    }
    source = report;
  } else {
    console.error(USAGE);
    console.error('ERROR: need a report file path, --stdin, or --self-test');
    return 2;
  }
  const [passes, flags] = verify(text);
  if (passes) {
    const m = PYTEST_TAIL_RE.exec(text);
    console.log(`PASS: ${source}: pytest signature found`);
    console.log(`  ${m ? m[0].trim() : ''}`);
    return 0;
  }
  console.error(`REJECT: ${source}: structural enforcement failure`);
  for (const f of flags) console.error(`  - ${f}`);
  return 1;
}

// True when node was started with this file, also through a symlink (a symlinked gate must still gate).
function isEntry() {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (isEntry()) process.exitCode = main();
