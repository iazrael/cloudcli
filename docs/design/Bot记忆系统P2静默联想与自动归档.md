# Bot 记忆系统 P2：回合前按需静默联想、MEMORY.md 自动归档与外部记忆解耦

> 状态：已实现并完成验证（Bot 服务端单测 + 多引擎回归 102/102、前端单测 45/45、`typecheck` / `lint` / `build` 全绿） · 基准：690c9e1f / 2026-12-23

## 目标

在 P0（首轮热快照）、P1（后台纠错替换与 `MEMORY.md` 双向对账）与 Schema v3（账本 + Markdown 双路向量混合检索）基础上，补齐长会话与长期运行的两项通用基础能力，同时守住外部记忆引擎的可插拔边界，不把架构锁死在本地特供实现上：

1. **回合前按需静默联想（Pre-turn Auto-Recall）**：在交互续轮发送前按需检索高置信度历史记忆（冷知识、往期 `episodes/`、外部记忆引擎命中）并以轻量信封注入，低信息量短句或无高相关命中时保持零包裹直通。
2. **`MEMORY.md` 超预算自动归档（Hot-to-Cold Compaction）**：按高低双水位滞回机制将超预算冷条目从根目录 `MEMORY.md` 归档至 `.bot/knowledge/memory-archive.md`，保持 `MEMORY.md` 精简可读，且与 P1 双向对账、失效清理无缝协同。
3. **外部记忆适配器生命周期补齐（Anti-Lock-in Boundary）**：补齐 `BotExternalMemoryProvider` 的 `invalidate?` 钩子、带 `AbortSignal` 的并行召回与本地墓碑过滤，使 P2 编排层成为对 Mem0、Zep / Graphiti 或自建记忆桥同样生效的通用注入底座。

## 三层解耦边界（防闭门造车与防耦合约束）

对照业界主流记忆形态（OpenClaw/Letta 的工作区文件冷热分层、Mem0 的语义蒸馏检索、Zep/Graphiti 的时序图谱失效模型），CloudCLI 保持严格的三层职责切分，避免跨层硬编码：

| 层级 | 所在模块 | 职责边界 | 外部记忆引擎演进兼容性 |
| --- | --- | --- | --- |
| **编排与注入层** | `bots-runtime.service.ts`、`bot-context.service.ts`、`bot-context-envelope.ts` | 前置噪声门、会话级注入去重、硬超时 Fail-open、`[CloudCLI Bot Context]` 信封组装与剥离 | **零存储假设**：仅调用 `BotMemoryManager.recall()`，无论是内置 SQLite 还是外部 Mem0 / Graphiti 命中均走同一注入与前端胶囊管道 |
| **门面与路由层** | `bot-memory-manager.service.ts`、`BotExternalMemoryProvider` | 统一协调本地账本與外部记忆插件：扇出并行 `recall`、镜像 `retain`、同步 `invalidate`、按本地墓碑兜底拦截已作废外部命中 | **双向闭环**：补齐 `provider.invalidate?()` 后，外部图谱/向量库不再因“只写不删”在静默联想中复活已淘汰旧规则；后续可平滑扩展 `external-primary` 路由模式 |
| **本地工作区存储层** | `bot-workspace.store.ts`、`markdown-hybrid-index.service.ts` | 维护面向人类与原生 Coding CLI 的 `AGENTS.md` / `MEMORY.md` / `.bot/knowledge/` 冷热分层及 `.bot/index.db` 派生索引 | **本地自治**：`MEMORY.md -> memory-archive.md` 仅属本地文件冷热搬迁，不产生账本伪事件，不向外部 Provider 触发多余的删除或重写 |

## 范围

- **共享协议与前端胶囊**：
  - `server/shared/types.ts`、`shared/protocol/chatEvents.ts`、`src/shared/types.ts`（`BotContextBadge['mode']` 增加 `'recall'`）
  - `server/shared/bot-context-envelope.ts`（支持 `mode=recall` 信封打包与剥离）
  - `src/modules/i18n/locales/{zh-CN,zh-TW,en}/chat.json`（新增 `botContextBadge.recall` 三语文案）
- **后端 Bot 记忆与运行时**：
  - `server/modules/bots/markdown-hybrid-index.service.ts`（`BotExternalMemoryProvider` 新增可选 `invalidate?` 及 HTTP `/invalidate` 转发）
  - `server/modules/bots/bot-workspace.store.ts`（`MEMORY.md` 冷条目迁入 `.bot/knowledge/memory-archive.md`、读取归档锚点集合、跨主文件与归档文件同步移除失效锚点）
  - `server/modules/bots/bot-memory-manager.service.ts`（外部 `invalidate` 镜像 + 并行 `AbortSignal` 召回 + 本地墓碑过滤外部脏命中 + 高低水位自动归档 + 对账/`rebuildFromLedger`/`mergeRecallHits` 归档协同）
  - `server/modules/bots/bot-context.service.ts`（前置噪声门 `shouldAttemptAutoRecall` 与 `buildInteractiveAutoRecallCommand`）
  - `server/modules/bots/bots-runtime.service.ts`（会话级已注入记忆去重集 `sessionInjectedMemoryKeys` 与续轮静默联想接线）
- **架构活文档与测试**：
  - `docs/core/{overview,chat,providers}.md`
  - `server/modules/bots/tests/{bots-runtime,bot-memory,bot-hybrid-memory,bots.service}.test.ts`

## 方案

### 1. 外部记忆适配器补齐（`BotExternalMemoryProvider`）

- 在 `BotExternalMemoryProvider` 新增可选方法：
  `invalidate?(input: { botId: string; projectPath: string | null; targetRecordId: string; opId: string }, signal?: AbortSignal): Promise<void>`。
- `createExternalHttpMemoryProvider` 对实现方发送 `POST <baseUrl>/invalidate`（返回 `404` 或 `501` 时静默忽略以兼容仅实现 `/recall` + `/retain` 的轻量桥，其余异常走既有 fail-open 告警日志）。
- 当本地执行 `invalidate(targetRecordId)`、P1 手删 `MEMORY.md` 对账作废、或 `retain({ supersedesRecordId })` 单事件替换旧记录时，同步异步通知外部 Provider 作废旧 `recordId`。
- `BotMemoryManager.recall()` 增加可选 `signal?: AbortSignal`：外部 Provider 召回与本地双路召回共享信号，且合并结果前用本地 `invalidated_tombstones` 过滤外部返回的同 `recordId` 条目，防止外部服务短暂离线漏收作废事件后回流过期记忆。

### 2. 回合前按需静默联想（模块 A）

- **触发条件**：`input.source === 'interactive'`，且该回合不是首轮热快照回合（已有 `providerSessionId` 且不在 `deferredWarmSnapshotSessions` 中）。Claude / Codex 的 `sessions.bot_l0_snapshot` 保持纯静态不变。
- **前置零成本噪声门（`shouldAttemptAutoRecall`）**：
  1. 命中 `isLeadingCliSlashCommand`（真实 CLI 斜杠命令）直接跳过；路由或文件路径开头的提问正常放行；
  2. 剥离代码块围栏与 URL 后，若有效 CJK 字符 `< 4` 且拉丁词 `< 2` 直接跳过；
  3. 归一化后命中纯确认/承接短句集（如 `好`、`好的`、`可以`、`继续`、`收到`、`是的`、`ok`、`yes`、`continue`、`go ahead` 等）直接跳过。
- **限时检索、会话去重与置信度过滤**：
  - 使用 `AbortController` 施加 `1200ms` 硬超时调用 `memoryManager.recall({ botId, query, limit: 6, signal })`，超时或异常立即 Fail-open 返回原始 `userPrompt`。
  - `BotsRuntime` 维护内存态 `sessionInjectedMemoryKeys: Map<sessionId, Set<string>>`（每会话上限 128 个键；首轮热快照注入的 `MEMORY.md` 行指纹与召回 `recordId` 先行写入；`/clear`、会话归档/删除、`shutdown` 时清理）。
  - 过滤掉已在 `sessionInjectedMemoryKeys` 中出现过（按 `recordId` 或归一化正文指纹匹配）的条目，仅保留 `hit.score >= 0.50` 的命中，最多取 Top 3 条（单条 `220` 字，总正文预算 `750` 字）。
  - 若过滤后为空，返回原始 `userPrompt` 零包裹；否则记录已注入键并包裹 `[CloudCLI Bot Context botId=... botName=... mode=recall]`。
- **回显剥离与前端胶囊**：`stripBotContextEnvelope` 识别 `mode=recall`，实时 WS 与历史回放统一剥离信封并附带 `botContextBadge: { botId, botName, mode: 'recall' }`，气泡顶部渲染紧凑胶囊「Bot 记忆联想 · {{name}}」。

### 3. `MEMORY.md` 超预算自动归档至 `.bot/knowledge/`（模块 B）

- **高低水位滞回阈值**：
  - 高水位触发线：`MEMORY.md` 顶层已锚定列表项 `> 28 条` 或列表项正文总长 `> 3200 字`；
  - 低水位目标线：单次归档至剩余 `<= 20 条` 且列表项正文总长 `<= 2200 字`。
- **确定性保留分（零 LLM 调用）**：
  - 免归档保护：`importance === 5` 的核心红线（最多保护最新 12 条）及近 24 小时内写入/手改的条目（总条数突破 40 条硬上限时按分数放开）；
  - 保留分：`importance * 100 + categoryBonus(preference:+35, decision:+15, other:0) + recencyScore`，由低到高选出待归档条目；
  - 原地移除 `MEMORY.md` 中被归档的顶层行（保留用户自定义标题、引用说明、代码块与缩进子列表；首次归档时幂等补一行归档指引引用），追加至 `.bot/knowledge/memory-archive.md` 对应 `## 用户偏好与习惯` / `## 关键决策与原则` 章节并**保留原 `<!-- mem:<recordId> -->` 锚点**。
- **与 P1 对账、重建及检索的协同不变量**：
  1. 归档在工作区队列锁内完成后立即刷新 `index_meta`（`memory_md_reconciled_sha256` 与 `memory_md_reconciled_ids`）并执行 `syncWorkspace`，使归档切片即刻可被 FTS5 + 向量检索；
  2. 对账构建 `unmirroredActiveRecords` 及 `rebuildFromLedger` 灾备恢复缺失 `MEMORY.md` 时，读取 `.bot/knowledge/memory-archive.md` 的存活锚点集并予以排除，防止已归档冷记忆被当成“未镜像记录”重新塞回 `MEMORY.md` 或被误判为“手删”而 `invalidate`；
  3. `invalidate` 与 `supersedesRecordId` 替换同时清理 `MEMORY.md` 与 `.bot/knowledge/memory-archive.md` 中的目标锚点行；
  4. `mergeRecallHits` 对命中同一记录的账本项与 `md:.bot/knowledge/memory-archive.md#...` 派生切片去重，优先保留单条干净的结构化账本记录。

## 验证

- `bots-runtime.test.ts`：续轮短确认词/斜杠命令零包裹、跨话题高分命中注入 `mode=recall` 信封与胶囊剥离、同会话多轮不重复注入、`/clear` 后重置去重集、`>1200ms` 慢查询 Fail-open 直通。
- `bot-memory.test.ts` & `bot-hybrid-memory.test.ts`：超 28 条触发滞回归档至 20 条、保护 `importance=5` 与自定义排版、归档后手改 `MEMORY.md` 对账零误删零回灌、作废/替换同步清理 `memory-archive.md`、外部 `BotExternalMemoryProvider` 收到 `invalidate` 且离线漏删记录被本地墓碑拦截。
- 全量门禁：`server/modules/bots/tests/*.test.ts`、前端受管工具与气泡单测、`npm run typecheck`、`npm run lint`、`npm run build`。

## 风险

- **续轮联想延迟**：本地 SQLite FTS5 仅数毫秒；开启本地/远端 Embedding 或外部 HTTP 记忆桥后通常在 30–200ms 内完成，极端抖动由 `1200ms` `AbortSignal` 硬超时兜底，不阻塞正常对话。
- **用户手动从归档文件移回条目**：若用户把带 `<!-- mem:<recordId> -->` 的行复制回 `MEMORY.md`，对账检测到活跃锚点重新出现在 `MEMORY.md` 时自动认领回热区，并顺带从 `memory-archive.md` 移除重复锚点行。
