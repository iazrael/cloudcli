# Runtime domain facts / falsifiable experiment (70b98159)

This directory contains only synthetic loopback experiments. Never run against the personal server. The harness reads the current working tree, creates an isolated auth.db and fresh temporary home, opens an ephemeral loopback port, authenticates through the real WS gateway with a fixture identity, and injects a deterministic engine boundary (not a live engine or actual IM transport). Existing provider/native fixture and IM tests are required independently.

## Authority and transformation chain

| Fact | Producer / authority | Consumer projection, not substitute authority |
|---|---|---|
| Application session and native history identity | `sessionsDb` stable app ID, mapped by `chatRunRegistry.recordProviderSessionId` from native announcement. Runtime writer also exposes its native ID. | Live WS frames use app session ID; native transcript read for persisted rows. Preserve replacement/fork behavior and retired Cursor history. |
| Client command | Web JSON/voice options, or internal detached caller. Actual cwd/project/provider derived from session record. | Runtime options, never authority for session identity or managed capabilities. |
| Admission / foreground | `chatRunRegistry.startRun` and run-scoped completion, no duplicate active run. | Busy flag / UI / status / agent API response. |
| Resource activity | Engine process, task and pending-approval state, not the foreground busy flag. | Background strip, retention guard, scheduler readiness. Worker completion requires evidence of drain/stop, not merely a foreground complete. |
| Acceptance | Accepted engine input callback (Claude) versus gateway acceptance for other engines. IM and queue claim just before launch; durable voice receipt stores attempt identity. | Queued draft consumption, timed message receipt, IM inbox, voice UI. Accepted/persisted/completed are distinct facts. |
| Persisted user prompt | Native input echo/receipt proof, plus durable native ID. | Bot release consolidation/IM coalescence/recovery; may be false after a gateway accepted a turn. |
| Protocol stream | `chatRunRegistry` stamps session epoch and seq; bounded ring replay always a projection, authoritative persisted history when gaps/stale. | WS, HTTP Agent SSE/JSON event feed, notification/IM observer. |

## Proposed steps & counterexamples

1. Gateway ingress: `submitInteractiveChatTurn`, `submitInteractiveVoiceTurn`, `runDetachedChatTurn` resolve the same session and reconstruct the same command and options in differently shaped records. `dispatchRun` spreads untyped client and trusted options, then deletes server-only lifecycle fields. Replace with an explicit command envelope, trusted policy and lifecycle observers passed directly. Keep client option compatibility at the transport boundary; keep source-specific permissions, cancellation and timing. No redundant envelope conversion into an artificial Web JSON frame. Expected deletion 30–120 business SLOC, likely no significant interaction latency improvement until downstream duplication is eliminated. Reject if extra copies/normalization remain.
2. Agent routes (HTTP) currently have five same-shaped calls differing by provider/Claude unattended; remove repeated stable options and call the existing registry runner. The API's 202 background response, abort/status/events, SSE/response collector, model and effort precedence, clone cleanup/Git workflow remain separately tested. Estimate ~40 SLOC. Do not replace HTTP error/JSON with WS frames.
3. Execution module registers its own run, captures a native ID, wraps writer, mirrors prompt/status, and implements terminal/drain confirmation; migrate just shared admission and result derivation, with explicit native ID binding and foreground-vs-resources-drained policy. Manual Worker chat must settle its lease once. Independent stop deadline and resource cleanup are NOT removable. Further shared receipt extraction potentially 150–400 SLOC only after test evidence. No broad generic state machine until concrete deletion proven.
4. Stream: decorated event is currently serialized twice (byte-budget and live fanout) and then once per reconnect replay. Keep exact encoded bytes for budget/fanout of same event, not an additional long-lived JSON copy; keep event object projection for HTTP API and observers. Must retain replay gap, bounds, epoch, late background audience and single terminal semantics. Actual measured counts in baseline: 20 events→40 serializations; 1000→2000; 80 large→160. If wall-clock/RSS/CPU gains fail no-regression policy, drop this micro-optimization rather than claim 2×.

Relevant history: f5eac2ec unified stable session gateway; 99ea0525 unified provider workflows; 6766f813 stabilized row IDs; 2ef5fd1b bounded image/output/replay; e20a6698/8e50decd fixed late held-run background reports; 31681de7 fixed voice receipt/prompt ordering; 7cb20bb3 fixed IM unpersisted superseded turns; 9235d759 fixed Bot read-only agenda enforcement; 24efa2b3 mirrored Worker prompt/activity; 18511eec fixed execution stop; 988cf3b5 and 0b3269ff introduced HTTP detached API and event cursor compatibility. Do not remove these obligations.

## Commands, both baseline and candidate

```sh
HOME="$(mktemp -d)" ./node_modules/.bin/tsx --tsconfig server/tsconfig.json scripts/experiment/facts/runtime/turn-trace.mts
HOME="$(mktemp -d)" BENCH_RUNS=100 ./node_modules/.bin/tsx --tsconfig server/tsconfig.json scripts/experiment/facts/runtime/ws-perf.mts
```

The turn trace is an invariant comparison through actual `chat.send`/approval/abort/reconnect and server-side detached and voice entry points. It uses synthetic runtime outcomes, captures actual runtime option shapes, gateway ordering, held run cancellation refusal/acceptance, terminal/persistence and post-settlement database fields. Digest removes only explicitly transient UUIDs, timestamps and isolated fixture paths. The benchmark is the lower-level WS producer/replay sub-attribution, not a model latency or standalone whole-product speed claim. Run comparisons in alternating independent processes, preserving all samples and cold/steady distinction. Full independent package/browser acceptance is separate.
