# Bot 记忆系统 P1：后台自动纠错替换与 `MEMORY.md` 双向对账

> 状态：已实现并完成验证（Bot 服务端单测 + 多引擎回归 88/88、`typecheck` / `lint` / `build` 全绿）
> 基准：5d04905a / 2026-12-23

## 目标

在 P0（首轮热快照、留头保尾提炼、`bot_memory_invalidate` 工具）基础上，补齐记忆生命周期的两条核心闭环，不改动 `auth.db` 表结构与 `.bot/ledger.jsonl` 事件底层格式：

1. **后台整理器自动替换与淘汰冲突旧记忆**：改变 `BotAutoConsolidator` 过去“只追加不修改”的行为，使其在用户改口或推翻旧习惯时能单事件替换旧记忆（`supersedesRecordId`），或在旧规则单纯作废时直接标记失效（`invalidatedRecordIds`），并用白名单杜绝幻觉 ID 误删。
2. **手改 `MEMORY.md` 与账本双向自动对账**：让用户在编辑器或 Coding CLI 中直接向 `MEMORY.md` 手写新行、修改已有行正文、删除旧行时，自动反向同步至 `.bot/ledger.jsonl` 与 `.bot/index.db` 并原地回填 `<!-- mem:<recordId> -->` 锚点，使「直接编辑 Markdown 文件」与「右侧记忆面板 / 检索召回」保持双向一致。

## 范围

- **共享类型**：`server/shared/types.ts`（`BotConsolidationFact.supersedesRecordId`、`BotConsolidationPlan.invalidatedRecordIds`）
- **后端 Bot 模块**：
  - `server/modules/bots/bot-workspace.store.ts`
  - `server/modules/bots/markdown-hybrid-index.service.ts`
  - `server/modules/bots/bot-memory-manager.service.ts`
  - `server/modules/bots/bot-agent-extractor.service.ts`
  - `server/modules/bots/bot-auto-consolidator.service.ts`
  - `server/modules/bots/bots-runtime.service.ts`
- **核心架构文档**：`docs/core/{overview,providers}.md`
- **测试**：
  - `server/modules/bots/tests/{bot-auto-consolidator,bot-memory,bot-workspace-watcher}.test.ts`

## 方案

1. **后台整理自动纠错与白名单防幻觉（模块 A）**：
   - `bot-workspace.store.ts` 新增 `readMemoryEntriesWithIds(projectPath, maxChars)`，在提炼预算内将已有核心记忆格式化为 `- [id=<recordId>] <body>` 并返回本次可见的 `activeRecordIds` 白名单集合。
   - `BOT_CONSOLIDATION_OUTPUT_SCHEMA` 与 `parseAgentConsolidationOutput` 新增 `durableFacts[].supersedesRecordId`（可为 `null`）与顶层 `invalidatedRecordIds`；解析时严格按 `allowedRecordIds` 白名单过滤：不在白名单内的 `supersedesRecordId` 剥离（保留新事实正文按普通新增入账），不在白名单内或已被同批 `supersedesRecordId` 覆盖的 `invalidatedRecordIds` 丢弃。
   - `BotAutoConsolidator` 在调用提炼器前先执行一次 `reconcileWorkspaceMemoryFile`（确保手写行已获 `recordId` 可被引用替换）；`persistBatch` 透传 `supersedesRecordId` 并以确定性 `opId`（`${baseOpKey}:invalidate:${idx}`）执行 `invalidatedRecordIds`；`readCommittedBatch` 与 `parsePersistedPendingPlan` 同步支持 `invalidations` 检查点校验与无检查点账本前缀恢复。

2. **`MEMORY.md` 双向对账与防自写回声（模块 B）**：
   - `.bot/index.db` 的 `index_meta` 新增 `memory_md_reconciled_sha256`，在 `retain`、`invalidate`、`rebuildFromLedger` 及对账写盘完成后记录当前 `MEMORY.md` 的 SHA-256。
   - `bot-workspace.store.ts` 新增 `parseMemoryDocument`（跳过代码块围栏，按 `##` 标题识别 `preference` / `decision` 分类及行锚点）与 `rewriteMemoryDocumentAnchors`（校验原文件 SHA-256 未并发漂移后原地回填锚点，保留用户原有标题、空行、列表符号与缩进）。
   - `BotMemoryManager.reconcileWorkspaceMemoryFile(botId)` 在工作区串行队列中执行：
     - `MEMORY.md` 不存在或 SHA-256 与 `memory_md_reconciled_sha256` 一致时毫秒级短路返回 `{ fileChanged: false }`；
     - 无锚点新行（`recordId === null`）：若正文匹配未认领的活跃语义记录则原地绑定其 `recordId`，否则追加 `semantic` `upsert` 入账本并回填新锚点；
     - 已锚定活跃记录正文被手改：追加带 `supersedesRecordId` 的替换事件并原地更新为新 `recordId`（同 ID 被复制出的第二行若正文不同则按新条目入账）；
     - 已锚定当前账本内失效记录（如用户撤销/Git 恢复）：当已存在历史对账基线时重新作为新有效记录入账并换绑新锚点；不属于当前账本的外来孤儿锚点（如 `cleanWorkspaceMeta=true` 删旧 Bot 后遗留的旧锚点）不自动复活入新账本；
     - 活跃记录从文件中被删除：当 `memory_md_reconciled_sha256` 基线非空且某活跃语义记录的 `recordId` 与规范化正文均不再出现于 `MEMORY.md`（兼容同正文多记录去重行）时，追加 `invalidate` 事件入账本。
   - 触发入口：`bots-runtime.service.ts` 监听到 `MEMORY.md` 变更时先对账再按 `fileChanged` 广播 `bots_changed`（抑制回填自写回声）；`listRecords`、`recall` 与 `BotAutoConsolidator` 提炼前做轻量读前兜底对账；显式 `rebuildFromLedger` 保持以账本为权威源恢复被清空的 `MEMORY.md`。

## 验证

- 先写失败单测再实现：
  - `bot-auto-consolidator.test.ts`：后台整理自动替换冲突旧偏好、单独作废过期规则、幻觉越界 `recordId` 白名单拦截、中断后同 `baseOpKey` 幂等恢复。
  - `bot-memory.test.ts`：手写无锚点偏好/决策自动入账并回填锚点、手改锚点行正文自动生成 `supersedesRecordId` 替换、手删行自动作废、复制锚点行改字不误伤原行、`rebuildFromLedger` 仍能从账本恢复被清空的 `MEMORY.md`。
  - `bot-workspace-watcher.test.ts`：运行时监听手改 `MEMORY.md` 自动完成账本对账与锚点回填，且回填写盘不会引发无限循环或重复广播。
- 全套回归：`server/modules/bots/tests/*.test.ts`、`npm run typecheck`、`npm run lint`、`npm run build`。

## 风险

- **并发编辑冲突**：`rewriteMemoryDocumentAnchors` 在落盘前复核文件当前 SHA-256 与读取时一致；若用户在对账耗时的几毫秒内再次保存了文件，放弃本次锚点覆写并留待下一次 watcher/读取对账自然收敛，绝不吞用户新敲的字。
