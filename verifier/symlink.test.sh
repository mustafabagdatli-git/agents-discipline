#!/usr/bin/env bash
# Run through a symlink, the verifier still checks the report. CI runs every *.test.sh.
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
ln -s "$here/check_pytest_signature.mjs" "$tmp/gate.mjs"
echo "tests pass" > "$tmp/report.md"
node "$tmp/gate.mjs" "$tmp/report.md" 2>/dev/null; rc=$?
if [ $rc -eq 1 ]; then echo "ok   a symlinked verifier rejects a report with no pytest line"; else echo "FAIL symlinked verifier exited $rc"; exit 1; fi
