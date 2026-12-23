# Bot 记忆系统支持 `/compact` 触发自动整理

> 已存档：方案已落地。现行文档见 [系统全景](../core/overview.md)、[Provider 架构](../core/providers.md) 与 [聊天链路](../core/chat.md)
> 状态：已落地 · 基准：91a67e22 / 2026-12-23

## 目标

在现有 `BotAutoConsolidator` 的 3 处生命周期触发点（交互回合 5 分钟空闲防抖 `idle`、`/clear` 清空上下文 `clear`、定时任务会话轮转 `rotation`）之外，补齐第 4 处触发点——**上下文压缩完成（`compact`）**：

1. 当 Bot 交互会话发生**成功的上下文压缩**（包括用户手动输入 `/compact` 与引擎自动触发的上下文压缩）后，立即按 `.bot/consolidation-cursors.json` 持久化游标触发一次增量记忆整理，将尚未等到 5 分钟空闲窗口的对话事实沉淀到 `.bot/episodes/YYYY-MM-DD.md`、`.bot/STATE.md` 与 `MEMORY.md` / `.bot/ledger.jsonl`。
2. 压缩成功后同步清空该会话内存态的 `sessionInjectedMemoryKeys`（保留 `sessions.bot_l0_snapshot` 不变），使压缩后遗失细节的旧记忆可在后续话题切换时通过 P2 静默联想（`mode=recall`）按需重新召回。

**非目标**：

- 不在 `/compact` 执行前抢跑整理（避免拉长用户等待或压缩失败污染游标）；
- 不清空或重建 `sessions.bot_l0_snapshot`（`/compact` 仍复用当前引擎线程，与 `/clear` 语义不同）；
- 绝不修改工作区 `AGENTS.md`，也不改动既有首轮 `/compact` 零包裹直通与热快照顺延契约。

## 范围

- **共享类型**：
  - `server/shared/types.ts`：`BotConsolidationTrigger` 增加 `'compact'`。
- **WebSocket 回合观测与释放顺序**：
  - `server/modules/websocket/services/chat-session-writer.service.ts`：新增可选 `onCompactionLifecycle` 回调，在 `send()` 转发含 `outbound.compact` 的规范消息时上报压缩阶段。
  - `server/modules/websocket/services/chat-run-registry.service.ts`：`startRun()` 透传 `onCompactionLifecycle` 至 `ChatSessionWriter`。
  - `server/modules/websocket/services/chat-websocket.service.ts`：单轮跟踪压缩成功状态，调整 `finally` 中 `completeRunIfCurrent` 与 `releaseBotTurn` 的顺序，并通过 `release({ compacted })` 传给 Bot 运行时。
- **Bot 运行时与自动整理管线**：
  - `server/modules/bots/bots-runtime.service.ts`：在 `release(outcome)` 收到 `outcome?.compacted === true` 时重置 `sessionInjectedMemoryKeys` 并触发 `triggerImmediate(botId, sessionId, 'compact')`。
  - `server/modules/bots/bot-auto-consolidator.service.ts`：`triggerImmediate` 接受 `'compact'`，`defaultExtractConsolidationPlan` 过滤压缩通知行、压缩摘要行与纯 `/compact` 指令。
  - `server/modules/bots/bot-agent-extractor.service.ts`：`formatTranscriptForConsolidation` 同步过滤压缩通知行、压缩摘要行与纯 `/compact` 指令。
- **活文档与测试（实施落地时同步更新）**：
  - `docs/core/overview.md`、`docs/core/chat.md`
  - `server/modules/bots/tests/bots-runtime.test.ts`、`server/modules/bots/tests/bot-auto-consolidator.test.ts`

## 方案

### 1. 统一观测压缩成功事件（零引擎分支）

各引擎（Claude、Codex、ZCode、Antigravity、OpenCode）的手动 `/compact` 与自动压缩，均由各自适配器经 `createCompactionMessage`（`server/shared/utils.ts`）归一化为携带 `compact: { phase: 'running' | 'done' | 'failed', trigger?: 'manual' | 'auto', ... }` 的 `NormalizedMessage`，且全部流经 `ChatSessionWriter.send()`。

- 在 `ChatSessionWriterOptions` 新增可选回调（与现有 `onPermissionLifecycle` 同构）：
  `onCompactionLifecycle?: (event: { phase: 'running' | 'done' | 'failed'; trigger?: 'manual' | 'auto' }) => void`。
- `ChatSessionWriter.send()` 在 `outbound` 存在且 `outbound.compact` 非空时调用该回调。
- `chatRunRegistry.startRun()` 接收并透传 `onCompactionLifecycle`。
- `chat-websocket.service.ts` 为当前回合维护 `let compactedInTurn = false`：
  - 收到 `phase === 'done'` 置 `compactedInTurn = true`；
  - 收到 `phase === 'failed'` 置 `compactedInTurn = false`（天然覆盖 OpenCode 请求返回 200 但后续事件流报 `session.compaction.failed` 的假成功场景）。
- 仅在 `compactedInTurn === true && !failure && !deferred && !launchRevoked` 时向 `releaseBotTurn` 传递 `{ compacted: true }`。

### 2. 修复 `finally` 中回合结算与 Bot 释放的先后顺序

现网 `chat-websocket.service.ts` 在 `finally` 中先执行 `releaseBotTurn?.()`，再执行 `chatRunRegistry.completeRunIfCurrent(run, ...)`；而 `BotAutoConsolidator.runConsolidation()` 入口会校验 `isSessionBusy(sessionId)`（依赖 `chatRunRegistry` 状态）。若保持原顺序并在 `releaseBotTurn` 内同步触发 `triggerImmediate`，会因 run 仍处于 `running` 而被误判 `bot_or_session_busy` 跳过。

- 调整 `finally` 结算顺序：先执行 `chatRunRegistry.completeRunIfCurrent(run, ...)` 使会话进入非忙状态，再调用 `releaseBotTurn?.({ compacted })` 释放 Bot 单飞锁并调度整理。
- 该调整同时避免释放 Bot 锁与结束 session run 之间出现短暂错位窗口。

### 3. `BotsRuntime.release(outcome)` 分流与去重集重置

- 扩展 `BotSessionTurnPreparation['release']` 为 `release(outcome?: { compacted?: boolean }): void`。
- 在 `bots-runtime.service.ts` 的 `release(outcome)` 内：
  1. 先执行 `ownedLease?.release()` 释放 Bot 单飞锁；
  2. 当 `input.source === 'interactive'` 且 `outcome?.compacted === true` 时：
     - 删除 `sessionInjectedMemoryKeys.delete(input.sessionId)`（不动 `sessions.bot_l0_snapshot` 与 `deferredWarmSnapshotSessions`），让压缩后的后续轮次在话题再次触及时允许 `mode=recall` 重新注入；
     - 异步调用 `void autoConsolidator.triggerImmediate(bot.botId, input.sessionId, 'compact')`（不再重复挂接 5 分钟空闲定时器；`runConsolidation` 内部会先清理该会话的既有空闲定时器）；
  3. 其余交互回合维持原行为：`autoConsolidator.scheduleIdleConsolidation(bot.botId, input.sessionId)`。
- `BotAutoConsolidator.triggerImmediate` 参数类型扩展为 `'clear' | 'rotation' | 'compact'`；整理产生实际写入时广播 `broadcastBotsChanged(botId, 'consolidated:compact')`，`episodic` 写入沿用非 `idle` 的重要度（`importance: 4`）与 `['episode', 'compact', dateKey]` 标签。

### 4. 提取器过滤压缩噪声与全量摘要行

现网 `formatTranscriptForConsolidation`（`bot-agent-extractor.service.ts`）与 `defaultExtractConsolidationPlan`（`bot-auto-consolidator.service.ts`）未跳过压缩相关行：

- 引擎产出的 `msg.isCompactSummary === true` 摘要行会回顾整段历史（含此前已巩固的旧轮次），直接喂给提取器容易重复提炼旧决策或复活已解决的阻塞项；
- `msg.compact` 通知行（如 `"Compacted · manual · ..."`）与纯 `/compact` 用户指令不含新业务信息，会干扰 `not_substantive` 判断。

因此在上述两处提取入口统一过滤：

1. `Boolean(msg.compact)`；
2. `Boolean(msg.isCompactSummary)`；
3. `msg.role === 'user'` 且清洗信封后的文本匹配纯 `/compact` 指令（`/^\/compact(?:\s|$)/i`）。

游标本身仍按完整 `allMessages` 末尾推进（`saveSessionCursor`），保证下一次整理直接越过压缩边界，不重复扫描压缩通知与摘要行。

## 验证

1. **手动 `/compact` 成功后立即增量整理**（`bots-runtime.test.ts`）：完成若干实质交互轮次后发送 `/compact`（模拟 writer 发出 `compact: { phase: 'done', trigger: 'manual' }`），断言未等 5 分钟空闲即触发 `trigger: 'compact'`，写入 `.bot/episodes/` 与 `.bot/ledger.jsonl` 并推进 `.bot/consolidation-cursors.json`，且不会再额外挂起重复空闲整理。
2. **引擎自动压缩触发**（`bots-runtime.test.ts`）：普通交互回合途中 writer 发出 `compact: { phase: 'done', trigger: 'auto' }`，断言回合结束后同样触发 `trigger: 'compact'` 增量整理。
3. **压缩失败或仅 `running` 不触发**（`bots-runtime.test.ts`）：writer 发出 `phase: 'failed'`（或 `done` 后又 `failed` / 运行抛错中断）时，不触发 `triggerImmediate(..., 'compact')`，也不清空 `sessionInjectedMemoryKeys`。
4. **首轮 `/compact` 零包裹与热快照顺延回归**（`bots-runtime.test.ts`）：空会话首条发送 `/compact` 仍零包裹直通、热快照顺延至下一个真实提问；因无实质增量，`compact` 整理安全跳过。
5. **提取器过滤压缩边界与摘要行**（`bot-auto-consolidator.test.ts`）：消息增量仅含 `/compact`、`compact` 通知行与 `isCompactSummary` 行时，规则提取器与 Agent 格式化结果均为空（跳过整理）；混合真实新对话与摘要行时，仅提炼真实新对话。
6. **压缩后重置联想去重集**（`bots-runtime.test.ts`）：首轮热快照注入记忆 A → 续轮不再重复注入 → 执行成功压缩 → 压缩后再次询问相关话题，断言可通过 `mode=recall` 重新召回记忆 A。
7. **前台抢占安全**（`bot-auto-consolidator.test.ts` / `bots-runtime.test.ts`）：`compact` 整理运行中用户立刻发送新消息，断言 `preempt(botId)` 毫秒级中止整理、零脏写且不阻塞新回合。
8. **全量门禁**：`server/modules/bots/tests/*.test.ts`、`server/modules/websocket/tests/*.test.ts`、`npm run typecheck`、`npm run lint`、`npm run build`。

## 风险

- **无 `compact` 边界帧的压缩实现**：若未来某个引擎执行 `/compact` 但未通过 `createCompactionMessage` 发出 `phase: 'done'`，则不会即时触发 `compact` 整理，但仍会安全回退到既有的 5 分钟 `idle` 整理，不丢数据。
- **同步盘面与历史读取时序**：某些引擎在回合 `complete` 后异步落盘最终 transcript；若 `triggerImmediate` 读取历史瞬间尚未包含最后一两行，游标只会推进到当时已可读消息处，后续用户续聊后的 `idle` 整理会自动补扫剩余增量。
- **`finally` 顺序调整的影响面**：先 `completeRunIfCurrent` 再 `releaseBotTurn` 仅缩短了同一 session 标记完成与释放 Bot 单飞锁之间的极短间隔，且 `releaseBotTurn` 仍包裹在 `finally` 中，需配合既有 `chat-websocket` / `bots-runtime` 测试回归确认无锁泄露。
