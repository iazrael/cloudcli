# Rejected installation-status retirement trial

**Final decision: preserve the legacy factory and every original test in active CI.** The unused helper reflects earlier private policy with no one-to-one correspondence to active auth semantics. Removing it would delete existing assertions, which this experiment prohibits. The proposed deletion is withdrawn; the independent current-probe tests are additive. The original transcript below records the failed hypothesis, not current production state.

# Removed installation-status dead implementation

At baseline 70b98159, `createCliInstallationProbe` and `TIMED_OUT_PROBE_TTL_MS` are not used by any production caller, dynamic import, top-level package entrypoint or current documentation API. 
`e144d0a1` moved provider authentication to `probeCliVersion` (status/version probe per request), leaving old factory declarations. The previous factory policy went live in older commits but does not govern the pinned baseline: the current active auth probes have no lifetime positive cache; a launched nonzero process is reachable (OpenCode still requires successful clean exit); engine path resolution separately caches a positive path for process lifetime and negatives for 120 s. The npm package lists internal dist files but does not advertise the removed factory as an API in README/docs; archive mentions the preexisting Codex removal historically. The shared TTL constant remains at its original source/import path.

No change to registered capabilities, API schema, CLI launch, cache TTL, or model eligibility. The original factory's unmodified 9-case suite was run before deletion: 9/9 passed (`/tmp/cloudcli-v3-retired-probe-baseline.log`, local evidence). The table distinguishes prior unused internal assertions from live-contract tests:

| Old internal factory assertion | Live contract retained and tested |
|---|---|
| Installed result cached forever | engine path positive lifetime, CLI version refreshed on subsequent status calls; `cli-engine-path.test.ts`, `cli-installation-probe.test.ts` |
| Missing CLI negative cached within TTL | `cli-engine-path.test.ts`: negative cache before expiry |
| Nonzero exit = uninstalled | baseline auth considers started nonzero reachable with unknown version; OpenCode requires success; `cli-installation-probe.test.ts` + provider CLI and OpenCode auth tests |
| Negative cache expires | `cli-engine-path.test.ts` clock-controlled expiry |
| Thrown probe error cached | Active status returns missing without throwing; `cli-installation-probe.test.ts`; only path lookup has negative TTL |
| Concurrent calls share child | `async-cli-version.test.ts`: actual child writes one marker across simultaneous calls |
| Hung child is installed | `provider-cli.service.test.ts`: real timeout retains installed true / version unknown; new direct bounded child test |
| Timeout trusted briefly then retried | Active status never used 10-second installation verdict; every settled call can re-probe; new direct child corrects without wait |
| Missing PATH executable not installed | direct missing absolute executable, provider missing CLI tests and native path lookup suite; old 1ms Windows shim policy only belonged to removed factory |

The new shared implementation's generation regression is covered by actual child version snapshots for same path before/after cache invalidation; old result must not be reused or write back. All tests are on synthetic fixture paths, no external model execution.

For audit, `legacy-fixtures/cli-installation-probe.original.ts.txt` is the exact unmodified 70b98159 test source (not compiled or counted as production); the original test remains runnable in its pinned baseline checkout. The old .test.ts and its factory are also retained byte-for-byte in the candidate and still run automatically; the four active-probe assertions run separately in active-cli-probe.test.ts.
