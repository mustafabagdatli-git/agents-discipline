#!/usr/bin/env bash
# Planted cases for ci/check.mjs: Windows line endings and a test killed by a signal.
set -u
CI="$(cd "$(dirname "$0")" && pwd)"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/repo/ci" "$T/repo/skills/x"
cp "$CI/check.mjs" "$CI/needs-name.txt" "$T/repo/ci/" 2>/dev/null || cp "$CI/check.mjs" "$T/repo/ci/"
ln -s "$CI/node_modules" "$T/repo/ci/node_modules"
cd "$T/repo" && git init -q
fails=0
expect() { # expect <label> <text wanted in the output, or !text for text that must not be there>
  local label=$1 want=$2 out; out=$(node ci/check.mjs 2>&1)
  case "$want" in
    !*) [[ "$out" != *"${want#!}"* ]] && echo "ok   $label" || { echo "FAIL $label: $out"; fails=$((fails+1)); } ;;
    *)  [[ "$out" == *"$want"* ]] && echo "ok   $label" || { echo "FAIL $label: $out"; fails=$((fails+1)); } ;;
  esac
}
printf -- '---\r\nname: x\r\ndescription: a skill\r\n---\r\nbody\r\n' > skills/x/SKILL.md
expect "a CRLF SKILL.md with front matter passes" '!needs front matter'
printf -- '---\r\nname: [bad\r\n---\r\n' > note.md
expect "bad YAML in a CRLF note is still read" 'note.md: front matter does not parse'
rm note.md
printf 'kill -TERM $$\n' > a.test.sh
expect "a test stopped by a signal fails" 'a.test.sh: test failed (stopped by SIGTERM)'
echo "$fails failed"
[ "$fails" -eq 0 ]
