#!/bin/sh
# Same six untouched suites that encountered native sandbox/FS limits in the initial baseline.
set -eu
[ "$#" -eq 2 ] || { echo 'usage: native-recheck.sh REPO SCRATCH_PARENT' >&2; exit 2; }
repo=$(cd "$1" && pwd); scratch=$(cd "$2" && pwd); home=$(mktemp -d "$scratch/native-test-home.XXXXXX")
# Deliberately do not inherit real HOME or user provider settings. Run with host support for
# native child sandbox and watch; if the execution mechanism cannot support those, report blocked.
export HOME="$home" USERPROFILE="$home" CLOUDCLI_SYNC_MANAGED_MCP=false CI=true GIT_CONFIG_NOSYSTEM=1
cd "$repo"
exec node_modules/.bin/tsx --tsconfig server/tsconfig.json --import ./scripts/dev/test-env-setup.mjs --test --test-concurrency=2 \
  server/modules/bots/tests/bot-workspace-watcher.test.ts \
  server/modules/execution/tests/execution-kernel.test.ts \
  server/modules/providers/tests/sessions-watcher.test.ts \
  server/modules/task-continuations/tests/task-continuation-worker-crash.test.ts \
  server/modules/task-continuations/tests/task-continuation-worker.test.ts \
  server/modules/task-continuations/tests/task-routes-http.test.ts
