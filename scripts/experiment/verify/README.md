# 独立行为与变异门禁

Frozen reference: `70b98159a0229a98d4c33e957ee0831ded67051f`. The harness uses the app's genuine CLI process, HTTP/API, authenticated WebSocket and SQLite in disposable local directories. It has an optional real Chromium journey. It never targets port 3030, real providers, paid services, live Slack/WeChat, or the operator's actual HOME/DB. It reads the full wire response and relevant DB rows; it is **not** proof of complete external-system equivalence.

## Usage

Use Node 26.13.1 on this machine (native sqlite ABI must match), clean builds for both revisions and an external fixed `fast-check@4.3.0` installation. Do not add the tool to the production lock. Run the harness from the same frozen checkout for both revisions; the target `--repo` must already have a production build whose `dist/build-info.json` matches its HEAD. The caller is responsible for clean checkout/build provenance. The scratch parent must be a dedicated allowed user workspace, not the real app data or a system temporary workspace. `--out` must be an artifact path, not an existing committed file.

```sh
node scripts/experiment/verify/behavior.mjs --repo "$BASE" --scratch "$ARTIFACTS" --out "$ARTIFACTS/base.json" --fast-check "$TOOLS/node_modules/fast-check" --seed 271828
node scripts/experiment/verify/behavior.mjs --repo "$CANDIDATE" --scratch "$ARTIFACTS" --out "$ARTIFACTS/candidate.json" --fast-check "$TOOLS/node_modules/fast-check" --seed 271828 --compare "$ARTIFACTS/base.json"
```

With actual UI, append `--playwright /path/to/playwright-core --chrome /path/to/chrome` to both commands. Browser requests are limited to the temporary app origin/data resources. Browser artifact screenshots and logs are retained. Use a shell environment allowed to spawn Chromium; if not available, report UI gate blocked rather than skip silently.

Trace includes anonymous access and registration, five capabilities, retired engine status, **five** parallel duplicate first allocations (one row each), deterministic fast-check 30-step sequences of rename/pin/error actions, persisted DB model/flags/title ownership, known text+emoji transcript pagination and exact chronological content, malformed cursor/protocol-error kinds, batch subscription order, real disconnect/reconnect watermark equality, archive/restore, restart/login/history and DB final rows. The native transcript must remain byte-identical. UI adds actual Source Control stage/unstage verified by Git index, Codex/ZCode permission descriptions and technical detail, latest history row on desktop and 393x852 after a real WS reconnect, no duplicate/overflow/page error. Numeric values, array order, business strings, and null/absent distinctions are retained. Normalization is limited to known allocation-generated IDs, stream epochs (preserving equality), JWT values, isolated path prefix, and validated current-time fields; fixed transcript times remain exact. The relative order of independent duplicate HTTP completions is undefined, so their identical replies are captured in request order, not receive time. The capture deliberately excludes unrelated unsolicited WS broadcast timing; real streaming engine frames are covered separately by runtime-gateway fixtures, not this idle-session test.

Any assertion, unknown mutant outcome, or unequal snapshot exits nonzero. The held-out independent fixtures and outputs are sealed separately before implementation; their salted digest is disclosed, while seeds/content remain with the reviewer until acceptance.

## Mutation

```sh
node scripts/experiment/verify/mutation.mjs --repo "$BASE" --scratch "$ARTIFACTS" --out "$ARTIFACTS/mutation.json" --fast-check "$TOOLS/node_modules/fast-check"
```

The script clones the target into disposable scratch, copies its actual compiled production JS and front-end assets, then tests a non-mutated control and five one-at-a-time changed business logic operations. Every change must match precisely once; SHA256 before/after, assert-origin error, actual process exit code and status are recorded. An invalid/timeout/setup failure is never a kill. Baseline: 5 valid, 5 killed, 0 survived, 0 invalid. Targeted mutations are complementary to Stryker, not a repo-wide mutation percentage. Do not run this exact textual mutant catalogue against arbitrary rewritten code and claim that a failure to apply is a killed mutant; re-map to equivalent candidate semantic points and document the change if needed.

## Baseline limitations

Baseline source-suite client 355 files / 2729 tests passed. Local backend 3637 tests: 3621 passed, 11 failed, 5 skipped; failures concern native nested sandbox (`sandbox-exec: sandbox_apply: Operation not permitted`) and watcher/environment limitations. No test was removed or an assertion changed. Use clean same-platform CI evidence and report local environment restrictions. Real vendor ASR/TTS model operation, live IM provider authorization/delivery, Windows binaries, and physical iPhone are **not** verified here. UI headless Chrome is desktop/mobile viewport, not physical iOS.
