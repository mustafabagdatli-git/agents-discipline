#!/usr/bin/env bash
# Runs the verifier's own regression tests. CI runs every *.test.sh (ci/check.mjs).
exec node "$(dirname "$0")/check_pytest_signature.mjs" --self-test
