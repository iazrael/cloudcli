# Bot 长期记忆收口与防重提炼
> 状态：已完成 · 基准：2fddc4f2 / 2026-12-25 · 移除中期记忆界面与账本双写，统一「工作台管事、长期记忆管知」边界与防重防矛盾提炼。

## 1. 背景与目标

线上实际运行暴露出 Bot 记忆系统的两类核心缺陷：

1. **概念重叠（「中期记忆」与「工作台」撞车）**：按时间跨度划分的“短期 / 中期 / 长期”导致未来待办（如下周采购、下月生日提醒）与会话流水在工作台和记忆面板之间职责不清；同时 `BotAutoConsolidator` 在写 `.bot/episodes/YYYY-MM-DD.md` 交接文件后，又向 `.bot/ledger.jsonl` 双写永不过期的 `episodic` 记录，持续污染记忆列表与检索排序。
2. **前后台准入失守与无工具整理盲区**：
   - 前台提示词宽泛催促模型“记录事实”，而 `bot_memory_retain` 缺少负面清单与重要度下限，并暴露了诱导编造窄场景的 `whenCondition`，导致 `2/5`、`3/5` 的一次性报错排障、CLI 版本探测、定时任务配置/UUID 副本乃至 `AGENTS.md` 人设副本全部直通 `MEMORY.md`；
   - 后台无工具整理器（`BotAutoConsolidator`）未注入 `AGENTS.md` 人设、已绑定的 `scheduled_jobs`、本轮前台已调用的 `bot_memory_retain` 以及超出 `MEMORY.md` 头部 1600 字（含 `.bot/knowledge/memory-archive.md` 冷归档）的相关旧记忆，存在重复提炼与前后矛盾风险。

**重构目标**：
- **职责二分**：面板明确收口为 **「工作台」**（管有始有终的待办、阻塞与约定时间跟进）与 **「长期记忆」**（管跨会话持续有效的事实、偏好与行为边界）；界面与新账本写入彻底移除 `episodic` 中期层级。
- **前后台统一「三记四不记」与硬门槛**：`bot_memory_retain` 移除 `tier` 与 `whenCondition`，强制 `importance >= 4`、去日记化叙事，并在服务端拦截未传 `supersedesRecordId` 的近似重复写入。
- **后台整理预装四类上下文**：在服务端调用无工具整理模型前预装人设摘要、活跃议程与定时任务清单、本轮前台已存记忆、以及混合检索召回的相关长期记忆（含冷归档 `recordId` 白名单），无需开放高危工具即可精准防重与覆盖更新。

## 2. 方案设计

### 2.1 面板收口与停止 `episodic` 账本双写

1. **前端面板与文案（`BotMemoryPanel.tsx` / `useBotMemory.ts` / `locales/*/bots.json`）**：
   - 页签更名为 **「工作台」**（`Workbench`）与 **「长期记忆」**（`Long-term Memory`）；
   - 「长期记忆」页签固定请求 `tier: 'semantic'`，移除 `全部层级 / 长期记忆 / 中期记录` 筛选胶囊、卡片层级灰标与 `适用条件` 展示，保留关键词搜索、分类筛选（偏好 / 决策 / 经验 / 观察）、显示已失效、重建索引、来源会话跳转与标失效。
2. **账本与状态读取收口**：
   - `BotAutoConsolidator` 仅在存在未完交接事项时写入 `.bot/episodes/YYYY-MM-DD.md`（供近 2～3 天热快照续接），**不再向 `.bot/ledger.jsonl` 追加 `episodic-ledger` 记录**（保留 `readCommittedBatch` 对历史存量检查点的只读兼容）；
   - `bot_state_get` 的 `recentMemories` 与 `GET /api/bots/:botId/memory` 默认仅返回 `semantic` 长期记忆。

### 2.2 前台 `bot_memory_retain` 准入红线与服务端查重

1. **MCP Schema 精简（`bots-mcp.routes.ts`）**：
   - `bot_memory_retain` 入参精简为 `{ opId?, category, content, importance? (4..5, 默认 4), tags?, evidenceNote?, supersedesRecordId? }`，移除 `tier` 与 `whenCondition`；`bot_memory_recall` 同步移除 `tiers` 参数并固定检索长期记忆与知识库。
2. **「三记四不记」契约与提示词降噪（`bots-mcp.routes.ts` / `bot-context.service.ts`）**：
   - **三记**：① 用户跨会话稳定事实（家庭/个人背景、固定资产/环境归属）；② 明确偏好与沟通/协作习惯；③ 用户纠偏与长期架构/操作禁令。
   - **四不记**：① 已在 `AGENTS.md`（人设守则）、`bot_agenda`（待办跟进）、`scheduled_jobs`（排程时间、Cron、权限、任务 ID）或仓库文档中的内容严禁复述；② 一次性报错、临时故障与排障经过不记；③ 单次工具试探与版本号流水账不记；④ 禁止 `YYYY-MM-DD 用户定了…` 日记体前缀，必须写成现行有效陈述，旧事实变化时传 `supersedesRecordId` 原地替换。
   - `bot-context.service.ts` 行为守则明确：日常问答、调研与排障默认不写长期记忆。
3. **服务端近似重复拦截**：
   - 当 `bot_memory_retain` 未传 `supersedesRecordId`（且非同 `opId` 幂等重放）时，服务端归一化比对当前未失效的 `semantic` 记忆（剥离首尾标点与前导日期前缀后检查包含/高二元组重合度）：若命中高度重复条目，拒绝盲目新增并在错误详情中返回已有 `recordId` 与正文，引导模型跳过或使用 `supersedesRecordId` 替换。

### 2.3 无工具后台整理器四路上下文预装（`bot-auto-consolidator.service.ts` / `bot-agent-extractor.service.ts`）

在 `BotAutoConsolidator` 调用 `extractor` 前，由服务端只读预装并注入 `BotConsolidationContext`：

1. **人设与守则摘要（`AGENTS.md` / `bot.soulPrompt`）**：截断注入前 1,200 字，规则明确禁止重复提取人设身份与既有工作规范，且不得提取与现行人设冲突的旧规则。
2. **活跃议程与已绑定定时任务（`scheduledJobsDb.listByBotId`）**：注入当前活跃议程与定时任务摘要（任务名、Cron/执行时间、启用状态），明确具体待办归工作台、排程归定时任务表，严禁将排程时间或任务 ID 写入 `durableFacts`。
3. **混合检索预召回冷归档记忆（`recalledMemories`）**：从增量对话提取查询文本，调用一次 `memoryManager.recall({ botId, query, tiers: ['semantic'], limit: 6 })`，筛出不在 `MEMORY.md` 头部快照中的账本长期记忆（如 `.bot/knowledge/memory-archive.md` 冷归档条目），连同 `[id=<recordId>]` 注入 Prompt 并加入 `allowedRecordIds` 白名单，使整理器可直接替换或作废冷归档旧记忆。
4. **本轮前台已执行记忆操作（`retainedMemoriesInDelta`）**：解析增量消息中的 `bot_memory_retain` / `bot_memory_invalidate` 工具调用并注入提示词，避免前后台重复提炼同一事实；同时在解析器侧自动剥离模型偶发生成的 `2026-12-24 决定：` 等日记日期前缀。

## 3. 验证与风险

- **验证**：新增与更新 `bots-mcp.test.ts`（`tier`/`whenCondition` 移除、低重要度拦截、近似重复拦截与 `supersedesRecordId` 放行、人设重复拦截指引）、`bot-auto-consolidator.test.ts`（停止写 `episodic` 账本、预装人设/定时任务/本轮已写记忆/冷归档 `recordId` 替换闭环、剥离日记日期前缀）、`bots.routes.test.ts` 与 `botsFrontend.test.tsx`（「工作台 / 长期记忆」双页签、无层级胶囊与分类筛选回归），并通过 `typecheck`、`lint`、`build`。
- **兼容性与风险**：底层 `.bot/ledger.jsonl` 与 `.bot/index.db` 保留历史 `episodic` 字段读取兼容，无需破坏性迁移存量账本文件；预召回失败或超时按空列表降级，不影响整理主流程。
