#!/usr/bin/env bash
# Usage: run.sh REF NEW_OUTPUT_DIR ANALYSIS_TOOLS_DIR
set -euo pipefail
REF=${1:?ref}; OUT=${2:?output directory}; TOOLS=${3:?tool directory}
SELF="$(cd "$(dirname "$0")" && pwd)"
test "$(git rev-parse HEAD)" = "$(git rev-parse "$REF")" || { echo 'Use an isolated checkout at the measured revision'; exit 2; }
TOOLS="$(cd "$TOOLS" && pwd)"
mkdir "$OUT"; OUT="$(cd "$OUT" && pwd)"
SCC="$TOOLS/bin/scc"
JSCPD="$TOOLS/node_modules/.bin/jscpd"
KNIP="$TOOLS/node_modules/.bin/knip"
{
  "$SCC" --version; "$JSCPD" --version; "$KNIP" --version; codegraph --version
  node --version; npm --version; git rev-parse "$REF"
} > "$OUT/versions.txt"
node "$SELF/scope.mjs" "$REF" "$OUT/scope" > "$OUT/scope.log"
node "$SELF/ast.mjs" "$OUT/scope" > "$OUT/ast.json"
"$SCC" --by-file --format json "$OUT/scope/business" > "$OUT/scc.json"
(
 cd "$OUT/scope/business"
 for flavor in exact renamed; do
   args=()
   if [ "$flavor" = renamed ]; then args+=(--ignore-identifiers=consistent --ignore-literals); fi
   "$JSCPD" --min-lines 8 --min-tokens 50 --max-lines 100000 --max-size 100mb --mode weak ${args[@]+"${args[@]}"} --reporters json --output "$OUT/$flavor" .
 done
) >"$OUT/jscpd.log"
"$KNIP" --config "$SELF/knip.json" --production --reporter json --no-exit-code >"$OUT/knip.json" 2>"$OUT/knip-stderr.log"
# Only on the requested isolated checkout; graph records include tests, used for reachability.
if ! codegraph status --json >"$OUT/codegraph-initial.json" || ! node -e 'process.exit(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).initialized ? 0 : 1)' "$OUT/codegraph-initial.json"; then codegraph init -y; fi
codegraph sync
codegraph status --json > "$OUT/codegraph-status.json"
codegraph files --format flat --json > "$OUT/codegraph-files.json"
git log "$REF" --format='%h %as %s' -- src server shared electron > "$OUT/git-history.txt"
python3 "$SELF/summary.py" "$OUT" > "$OUT/summary.json"
