#!/bin/sh
# Runs every check there is: the code map, the tests, and the click-through of the page.
#
#   scripts/check.sh          in a container (Node.js need not be on this computer; Docker has to be)
#   scripts/check.sh --here   with the Node.js that is here (what `npm run check` and the CI do)
#
# It fails if a check fails, and also if tests were skipped: the tests of harness.py need python3 and git, and a
# run without them would say "pass" about code it never ran.
set -eu
cd "$(dirname "$0")/.."

if [ "${1:-}" != "--here" ]; then
  exec docker run --rm -v "$PWD":/work -w /work node:26.13.1 sh scripts/check.sh --here
fi

# The dependencies, if they are not all there yet (jsdom is only needed for the click-through).
if [ ! -d node_modules/express ] || [ ! -d node_modules/jsdom ]; then
  npm ci --no-audit --no-fund
fi

node scripts/codemap.js --check

log=$(mktemp)
if ! node --test "test/*.test.js" >"$log" 2>&1; then
  cat "$log"
  exit 1
fi
grep -E "^ℹ (tests|pass|fail|skipped)" "$log"
if ! grep -q "^ℹ skipped 0$" "$log"; then
  echo "Tests were skipped. The tests of harness.py need python3 and git: run the checks where both are."
  exit 1
fi

# The click-through prints a line per check: only what failed is worth showing, and the count.
smoke=$(mktemp)
if node scripts/ui-smoke.mjs >"$smoke" 2>&1; then
  tail -n 1 "$smoke"
else
  grep -v "^ok " "$smoke"
  exit 1
fi

# What python leaves behind when the tests run harness.py.
find . -name __pycache__ -not -path "./node_modules/*" -prune -exec rm -rf {} +
echo "All checks passed."
