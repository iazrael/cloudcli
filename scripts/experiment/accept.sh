#!/usr/bin/env bash
# Independent full re-run. All checkouts, homes, DBs and reports must be new.
# Usage: accept.sh REPO FREEZE_COMMIT CANDIDATE_COMMIT NEW_OUTPUT_DIR TOOLS_DIR
# Requires VERIFY_NODE_BIN (Node 26.13.1), PERF_NODE_BIN (Node 24.22.1),
# PLAYWRIGHT_MODULE, CHROME_PATH, CodeGraph 1.6.0, separately installed locked analysis tools, python3.
# Exit 0 only if all executable gates pass; no-go still produces every available report.
set -eu
REPO="$(cd "${1:?isolated repo}" && pwd)"
FREEZE="${2:?immutable experiment freeze sha}"
CANDIDATE="${3:?candidate sha}"
OUT="${4:?new report dir}"
TOOLS="$(cd "${5:?tool directory}" && pwd)"
: "${VERIFY_NODE_BIN:?Node26 bin directory}" "${PERF_NODE_BIN:?Node24 bin directory}" "${PLAYWRIGHT_MODULE:?Playwright module path}" "${CHROME_PATH:?Chrome executable path}"
BASE=70b98159a0229a98d4c33e957ee0831ded67051f
mkdir "$OUT"; OUT="$(cd "$OUT" && pwd)"; mkdir "$OUT/trusted" "$OUT/differential"
git -C "$REPO" merge-base --is-ancestor "$BASE" "$FREEZE"
git -C "$REPO" merge-base --is-ancestor "$FREEZE" "$CANDIDATE"
git -C "$REPO" archive "$FREEZE" scripts/experiment scripts/perf | tar -xf - -C "$OUT/trusted"
T="$OUT/trusted/scripts"
BASEPATH="$PATH"
GATES="$OUT/results.tsv"; : > "$GATES"
# Keep running independent gates even when one rejects the 50%/2x target.
run_gate() {
 name="$1"; shift
 if "$@" >"$OUT/$name.log" 2>&1; then code=0; else code=$?; fi
 printf '%s\t%s\n' "$name" "$code" >>"$GATES"
}
export PATH="$VERIFY_NODE_BIN:$BASEPATH"
test "$(node -v)" = 'v26.13.1'
prepare() {
 local sha="$1" label="$2"
 local src="$OUT/checkouts/$label"
 git clone --quiet --local --no-hardlinks --no-checkout "$REPO" "$src" || return
 git -C "$src" checkout --quiet --detach "$sha" || return
 mkdir "$OUT/home-$label" || return
 export HOME="$OUT/home-$label" USERPROFILE="$OUT/home-$label" CODEX_HOME="$OUT/home-$label/codex"
 export CI=1 HUSKY=0 ELECTRON_SKIP_BINARY_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
 export npm_config_userconfig=/dev/null
 cd "$src" || return
 npm ci --no-audit --no-fund || return
 npm run build || return
 test -z "$(git status --porcelain)" || return
 node -e 'const f=require("./dist/build-info.json");if(f.commit!==process.argv[1]||f.dirty!==false)process.exit(1)' "$(git rev-parse HEAD)"
}
mkdir "$OUT/checkouts"
(
 run_gate base-build prepare "$BASE" A
)
(
 run_gate candidate-build prepare "$CANDIDATE" B
)
# Proof cannot proceed if a checkout/build failed.
if grep -Ev $'^(base-build|candidate-build)\t0$' "$GATES" | grep -q .; then
 echo 'Unable to establish clean builds; no-go.'
 exit 2
fi
for side in A B; do
 (
  cd "$OUT/checkouts/$side"
  export HOME="$OUT/home-$side" CODEX_HOME="$OUT/home-$side/codex" USERPROFILE="$OUT/home-$side"
  export CI=1 HUSKY=0
  run_gate "$side-census" bash "$T/experiment/analysis/run.sh" "$(git rev-parse HEAD)" "$OUT/$side-census" "$TOOLS"
  run_gate "$side-code-quality" npm run typecheck
  run_gate "$side-lint" npm run lint
  run_gate "$side-test-server" npm test
  run_gate "$side-test-client" npm run test:client
  run_gate "$side-test-desktop" npm run test:desktop
  run_gate "$side-native-recheck" bash "$T/experiment/verify/native-recheck.sh" "$PWD" "$OUT"
  compare=(); [ "$side" != B ] || compare=(--compare "$OUT/differential/A.json")
  run_gate "$side-behavior" node "$T/experiment/verify/behavior.mjs" --repo "$PWD" --scratch "$OUT/differential" --out "$OUT/differential/$side.json" --fast-check "$TOOLS/node_modules/fast-check" --seed 271828 --playwright "$PLAYWRIGHT_MODULE" --chrome "$CHROME_PATH" ${compare[@]+"${compare[@]}"}
  run_gate "$side-mutations" node "$T/experiment/verify/mutation.mjs" --repo "$PWD" --scratch "$OUT/differential" --out "$OUT/differential/$side-mutations.json" --fast-check "$TOOLS/node_modules/fast-check"
  run_gate "$side-pagination-mutations" node "$T/experiment/verify/pagination-check.mjs" --repo "$PWD" --scratch "$OUT/differential" --out "$OUT/differential/$side-pagination" --stryker-tools "$TOOLS"
  run_gate "$side-pagination-identity" node "$T/experiment/verify/pagination-check.mjs" --repo "$PWD" --scratch "$OUT/differential" --out "$OUT/differential/$side-history-identity" --identity-edge
 )
done
run_gate mutation-score python3 "$T/experiment/verify/mutation-score.py" "$OUT/differential/A-pagination.stryker.json" "$OUT/differential/B-pagination.stryker.json"
run_gate code-size python3 "$T/experiment/analysis/compare.py" "$OUT/A-census" "$OUT/B-census"
export PATH="$PERF_NODE_BIN:$BASEPATH"
test "$(node -v)" = 'v24.22.1'
mkdir "$OUT/perf-home"
export HOME="$OUT/perf-home" CODEX_HOME="$OUT/perf-home/codex" USERPROFILE="$OUT/perf-home"
export V3_RUNTIME_HARNESS="$T/experiment/facts/runtime/turn-trace.mts"
run_gate performance python3 "$T/perf/radical-v3-run.py" "$REPO" "$BASE" "$CANDIDATE" "$OUT/perf"
# Independent holdout is deliberately not available to the optimization agents.
# It must be opened and run by the referee at final acceptance. Without it this
# wrapper can establish failure/partial reproducibility but cannot certify success.
if [ -z "${INDEPENDENT_HOLDOUT_REPORT:-}" ]; then
 printf 'independent-holdout\t2\n' >>"$GATES"
else
 run_gate independent-holdout python3 -c 'import json,sys; a=json.load(open(sys.argv[1])); assert a["baseline_sha"]==sys.argv[2] and a["candidate_sha"]==sys.argv[3] and a["holdout_commitment"]=="1fe12a17a7503a7741bbfda7b95542f5046f7bccbd52a6c7eb92c9a504733c2a" and all(a[k]["pass"] is True for k in ["held_api_ws_db","held_im"]) and a["native_6_suites"]["failed"]==0 and a["identity_edges"]["baseline_pass"] is True and a["identity_edges"]["candidate_pass"] is True' "$INDEPENDENT_HOLDOUT_REPORT" "$BASE" "$(git -C "$REPO" rev-parse "$CANDIDATE")"
fi
cat "$GATES"
if awk -F '\t' '$2!=0 { bad=1 } END { exit bad?0:1 }' "$GATES"; then echo 'NO-GO: at least one frozen gate rejects or lacks evidence'; exit 2; fi
echo 'Public executable gates pass including supplied independent holdout attestation; independent review of source scope, mutations, and evidence remains required before release.'
