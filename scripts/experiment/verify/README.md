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

### Native recheck of the initial baseline's 11 failures

Unchanged suites and exact same macOS Node 26.13.1 runtime, separate isolated HOME, `--test-concurrency=2`; run outside the parent tool's nested sandbox restriction (normal host capability to spawn an already-sandboxed worker). All 73 tests in the six suites passed, 0 skipped, 0 failed. The original log is still retained, not overwritten. Re-run `PATH=/path/to/node26/bin:$PATH sh scripts/experiment/verify/native-recheck.sh "$REPO" "$ARTIFACTS"` for both frozen and candidate in the same environment. No tests were filtered by name or loosened. This is specifically a comparative recheck, not a rewrite of the original full-suite count.

| Existing failing test (original run) | Observed symptom |
|---|---|
| BotWorkspaceWatcher emits debounced change notifications on AGENTS.md/MEMORY.md edits, ignores read-only .bot/STATE.md, and auto-attaches when .bot appears later | 3000ms condition timeout |
| BotWorkspaceWatcher closes its handles when watched directories are deleted and re-attaches once they return | 3000ms condition timeout |
| P2: createBotsRuntime immediately watches newly created Bots before their first chat turn | 3000ms condition timeout |
| P1 watcher integration: editing MEMORY.md on disk reconciles into ledger & backfills anchors without self-echo broadcast loops | 3000ms condition timeout |
| Review hardening (P1-3): read-path recall racing ahead of watcher debounce never swallows bots_changed broadcast | 3000ms condition timeout |
| recovery cancel kills surviving postCreate children before settling | postCreate grandchild not alive before recovery |
| watcher ignores only excluded paths below its root | EMFILE, FSWatcher |
| a detached Codex worker survives host exit and its result is recovered from disk | sandbox_apply: Operation not permitted, exit 71 |
| real Codex command/exec writes a bounded result and task output without host credentials | sandbox_apply: Operation not permitted, exit 71 |
| a stop request in the task directory terminates the command and records it as cancelled | sandbox_apply: Operation not permitted, exit 71 |
| stdio MCP registers a real sandbox worker and returns its output through task status | sandbox_apply: Operation not permitted, exit 71 |

Baseline artifact SHA256: full backend log `ae8cb5ab1483816d2da02b910610fd9acd93ebd08cf8a06f8681e8b4e6df4fca`; eleven exact failing test traces JSON `5257a1cf2e376bd1e26ace632d4c791b4d8792745ef402b1d22970a08c569dfd`; native recheck log `aba51f927bfe32fe8bc9085c958cd0956ffa67cb81abb7a231c70f292939bcb2`; full client log `08184de6799f92585810e4ccd692563b5330e3fd3315f086b9392038587e6f80`; public nonbrowser trace SHA256 (normalized JSON trace, not file digest) `85cdc4c5828918187a03fa8fded8cba4fcacf9aba75ca50a481dda7095cbbb96`; public real Chrome trace `cc22a72a72b810750f91201be64e546f750a0864bc4e9e147a1babeee2ac0f67`; mutation report file digest `2a98bbb673bb783062db96e6b0d340138370ee53e7f5ee3b0c147ab21c6a61e5`. Independent held-out inputs+outputs salted commitment `1fe12a17a7503a7741bbfda7b95542f5046f7bccbd52a6c7eb92c9a504733c2a` (revealed only after the final candidate is frozen).

## Generated mutation coverage: history pagination

StrykerJS core/vitest runner **10.3.0**, source `src/modules/chat/utils/sessionMessagePagination.ts`, Vitest **3.2.7**, Node 26.13.1. The harness stages only the independent tests in a disposable clone. Run the original 13 tests and augmented 18-test suite separately:

```sh
node scripts/experiment/verify/pagination-check.mjs --repo "$BASE" --scratch "$ARTIFACTS" --out "$ARTIFACTS/pagination-original" --stryker-tools "$TOOLS" --original
node scripts/experiment/verify/pagination-check.mjs --repo "$BASE" --scratch "$ARTIFACTS" --out "$ARTIFACTS/pagination-expanded" --stryker-tools "$TOOLS"
# Candidate: run the same frozen augmented tests, and Stryker if the same module remains.
node scripts/experiment/verify/pagination-check.mjs --repo "$CANDIDATE" --scratch "$ARTIFACTS" --out "$ARTIFACTS/pagination-candidate" --stryker-tools "$TOOLS"
```

| Valid generated mutants | Killed | Survived | No coverage | Timeout/error/invalid | Score |
|---:|---:|---:|---:|---:|---:|
| 235 (13 original tests) | 143 | 69 | 23 | 0 | 60.85% |
| 235 (13 original + 5 independent tests) | 214 | 18 | 3 | 0 | 91.06% |

The full mutant identity set (ID, mutator, location, replacement) matches exactly between runs. No original assertions changed. The extra tests cover distinct persisted identity fields, provider/role/timestamp separation, tool ID / zero-valued row and sequence, unequal-length overlapping windows (systematic geometry combinations), cache object identity/no-op refresh, empty/invalid/exact-boundary input, nonserializable-row defensive treatment. Extra 5/5 and original+extra 18/18 pass baseline. TypeScript check of temporary clone with added test also passes. The first two attempted Stryker configs ran no target tests or included unrelated files; their invalid runs are not counted. Both reported runs had valid dry runs. This is **one source module**, not a repository-wide score, and separate from the targeted 5/5 compiled business-mutant result.

Remaining mutant audit: exact IDs refer to the unchanged baseline source and JSON report.

- **9 user-visible identity edge mutations still unproven:** 79, 81 (missing `content` versus empty content normalization); 41, 47, 48, 50, 57, 58, 60 (one persisted identity field missing while all fallback fields equal). They may incorrectly stitch unrelated history rows. Existing added tests covered differing-content cases but not this exact equal-content distinction. Must retain explicit edge verification; do not claim they are harmless or killed.
- **2 defensive/non-JSON or performance-path mutants unproven:** 6 (unserializable `toolInput` fallback), 9 (same-object fast path). Valid wire JSON does not exercise cyclic/unsupported data. Skipping the same-object path can change the behavior for cyclic data or performance, even if its valid-JSON result remains equal.
- **10 likely semantic-equivalent mutants within valid inputs, still classified as survived:** 2, 4 (undefined serialization sentinel compares identically for admitted JSON values); 111, 203 (extra zero-length loop still returns overlap 0); 147 (bridge rows sign change affects only discarded `predictedMissingRows` on non-first request); 165, 166, 169 (either invalid Date.parse is NaN and comparison already false); 182, 184 (empty latest falls through to identical zero-overlap cached result). No score adjusted or denominator removed for these.

Report file hashes: original JSON `d120b2727cc010160fd01dd98a412021d8de09aa2589b76cbe104f5597861322`; expanded JSON `f58c87548bfd5916bccbd73a0c6a8c325a7ab77278c219c72d891887e801d172`; original log `9b55de362a66799c6d6b6a3a96a766e7cdedde4fea97053e440cd66b0730dc7f`; expanded log `c1742e6e33c9a0bc36c5dc5641eead08cd0f7a4b3e866275c388832608bee957`. All raw reports remain sealed in independent reviewer artifacts. A future candidate with a changed implementation may generate a different mutant set; report both denominators and preserve the frozen behavioral contracts, not just a percentage.

### Supplementary preregistered identity edge gate (not included in the 91.06% measurement)

The nine user-visible survivors motivated a separately specified set of absent-versus-empty content, and asymmetric tool/row/sequence identity with equal fallback payload tests. No old assertion or the 235-mutant result is replaced. Run baseline first and freeze its outcome before evaluating the candidate. Use `pagination-check.mjs --repo "$REPO" --scratch "$ARTIFACTS" --out "$ARTIFACTS/identity-edges" --identity-edge`; optionally add `--stryker-tools "$TOOLS"` in a separate no-benchmark window to measure this expanded set independently. Report it separately from the original and augmented results. Until baseline and candidate both pass this additional gate, these edges remain unproven.
