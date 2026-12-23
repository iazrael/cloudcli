# Bot 记忆系统 P0 体验增强（首轮热快照、留头保尾提炼、记忆作废工具）

> 状态：已实现并完成评审加固（Bot 服务端单测 + 多引擎回归 90/90、前端受管 MCP 与 Bot 单测 42/42、`typecheck` / `lint` / `build` 全绿）
> 基准：b0e47930 / 2026-12-23

## 目标

在不改动数据库表结构与 `.bot/ledger.jsonl` / `.bot/index.db` 存储格式的前提下，打通 Bot 日常交互的三个核心体验缺口：

1. **新会话与 `/clear` 首轮记忆热快照**：解决交互对话新开窗口或 `/clear` 后首轮“失忆”（未注入 `MEMORY.md`、`.bot/STATE.md` 与近期 `episodes/`）的问题，同时保持 Claude / Codex 驻留进程的 `botSystemPrompt`（`sessions.bot_l0_snapshot`）纯静态不变。
2. **后台自动整理器「留头保尾」与工具结果摘要**：解决超过 12,000 字长对话从头截断丢弃末尾最终结论、且 `tool_use` 缺失执行状态与结果摘要的问题。
3. **补齐受管 MCP 工具 `bot_memory_invalidate`**：允许 Agent 在对话回合内按账本 `recordId` 直接作废过时或错误的记忆（同步移除 `MEMORY.md` 对应锚点行并刷新 `.bot/index.db`），补齐前端三语工具卡片展示。

## 范围

- **后端 Bot 模块**：
  - `server/modules/bots/bot-context.service.ts`
  - `server/modules/bots/bots-runtime.service.ts`
  - `server/modules/bots/bot-agent-extractor.service.ts`
  - `server/modules/bots/bot-auto-consolidator.service.ts`
  - `server/modules/bots/bots-mcp.routes.ts`
- **跨引擎标题防信封污染**：
  - `server/shared/bot-context-envelope.ts`
  - `server/modules/providers/list/claude/claude-runtime.provider.ts`
  - `server/modules/providers/list/claude/claude-session-synchronizer.provider.ts`
  - `server/modules/providers/list/codex/codex-session-synchronizer.provider.ts`
- **前端受管 MCP 卡片与国际化**：
  - `src/modules/chat/tools/configs/managedMcpTools.ts`
  - `src/modules/i18n/locales/{zh-CN,zh-TW,en}/chat.json`
- **架构文档同步与测试**：
  - `docs/core/{overview,providers,chat}.md`
  - `server/modules/bots/tests/{bots-runtime,bot-auto-consolidator,bots-mcp,bots.service}.test.ts`
  - `src/modules/chat/tests/managedMcpTools.test.tsx`

## 方案

1. **交互首轮热快照（`buildInteractiveFirstTurnCommand`）**：
   - `botSystemPrompt`（`sessions.bot_l0_snapshot`）继续严格只承载 L0 静态指引，不混入任何可变记忆，避免驻留进程失效与作废记忆残留。
   - 新会话首轮（`!providerSessionId`，Claude/Codex 同时要求 `shouldFreezeL0Snapshot` 以兼容 `/clear` 后首轮且避免干扰已有原生会话续跑）：
     - 若用户输入以 `/` 开头（原生斜杠命令），Claude/Codex 不包裹前置信封，避免阻断 CLI 斜杠命令解析。
     - 动态组装非空热快照：短期工作台（`workingState`）、`MEMORY.md` 核心摘要（600 字预算）、最近 2 天 `episodes` 的最新 3 条记录（600 字预算），以及基于首句 `recall` 的 Top 3 去重关联记忆，附带会话启动快照说明。
     - ZCode / Antigravity 首轮合并 L0 指引与热快照写入 `[CloudCLI Bot Context ... mode=interactive]`；Claude / Codex 首轮若热快照非空则仅将热快照包入该信封，若为空（全新空 Bot）则保持原始用户消息零包裹。
   - 异步组装完成后在 `bots-runtime.service.ts` 复核 `verifyBotActiveForRun`，防止异步召回期间 Bot 归档或项目删除后继续启动引擎。
   - Claude `sessionTitleSource` 及 Claude/Codex 会话同步器统一接入 `stripBotContextEnvelopeText` 与 `isBotContextPollutedTitle` 过滤，防止首轮信封污染会话标题。

2. **后台整理「留头保尾」与工具状态可见性（`formatTranscriptForConsolidation`）**：
   - `tool_use` 行携带状态标签（`[Tool:OK]` / `[Tool:ERROR]`）、首个关键入参提示（如 `path`/`command`/`query` 等 80 字内摘要）以及 `toolResult.content` 单行 140 字摘要。
   - 当格式化行总长超过 `12_000` 字时，改为双窗口保留：头部 `2_400` 字（初始任务背景）+ 中间省略计数提示 + 尾部 `9_400` 字（最新排查结论与最终决策）。
   - 规则降级提取器 `defaultExtractConsolidationPlan` 改为从末尾向前扫描用户偏好句，优先保留最新口风。

3. **`bot_memory_invalidate` 受管 MCP 工具**：
   - `/mcp/bots` 新增 `bot_memory_invalidate`（严格 Schema `{ targetRecordId, opId? }`），拒绝 `md:` 派生切片 ID，调用 `memoryManager.invalidate` 落账本、清理/重绑 `MEMORY.md` 并广播 `bots_changed('mcp_memory_invalidate')`。
   - `BOT_TOOL_GUIDANCE` 与 `POLLUTED_TITLE_DIRECT_PATTERN` 补齐 `bot_memory_invalidate`。
   - `managedMcpTools.ts` 与三语 `chat.json` 补齐可读标题、说明与 `targetRecordId` 参数摘要。

## 验证

- TDD 先行补充失败单测，实现后验证全绿：
  - `server/modules/bots/tests/*.test.ts`（覆盖四引擎首轮热快照、空 Bot 零信封、`/clear` 后刷新、斜杠命令直通、超长转录留头保尾、工具错误/成功摘要、`bot_memory_invalidate` 幂等与 `MEMORY.md` 移除）
  - `src/modules/chat/tests/managedMcpTools.test.tsx`
  - `npm run typecheck`、`npm run lint`、`npm run build`

## 风险

- **Claude / Codex 首轮信封回显**：实时回显经 `ChatSessionWriter.send`、历史读取经 `prepareTranscriptMessages` 均已对所有 provider 统一剥离 `[CloudCLI Bot Context]` 并转化为 `botContextBadge`，前端不会裸露信封正文。
- **首轮召回耗时**：本地 SQLite FTS5 查询在毫秒级；若配了外部记忆或远程 Embedding，已有超时与 fail-open 降级保护。

## 评审加固

1. **斜杠命令精确判定与热快照顺延（P2-1）**：以 `isLeadingCliSlashCommand` 区分真实 CLI 斜杠命令（如 `/compact`、`/skill:run`）与路由/Unix 文件路径（如 `/api/bots ...`、`/Users/...`、`/tmp ...`）；首轮输入真实斜杠命令时四家引擎均跳过前置信封，并将首轮热快照顺延至该会话的首个非斜杠交互提问。
2. **热快照独立预算与对账顺序修正（P2-2）**：将动态热快照正文按独立 `2200` 字预算裁切后再与固定 L0 指引及不可截断的 `Snapshot note` 拼接，避免 ZCode / Antigravity 的固定 L0 指引挤占裁剪近期记录与安全尾注；`buildWarmMemorySnapshotSections` 与 `buildDetachedWakeupPrompt` 在读取 `MEMORY.md` 前先执行 `reconcileWorkspaceMemoryFile`，且 `readMemorySummary` 复用 `parseMemoryDocument` 自动跳过代码块围栏。
