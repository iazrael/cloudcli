# 工作区 Bot、记忆系统与 IM 通道
> 基准：f6b5a525a / 2026-12-29
> **核心文档**：本文描述多实例 Bot 控制面、工作区记忆与双向对账、工作台议程与自主复查、后台整理以及 IM 通道。改动 `server/modules/bots/**`、`server/modules/im-channels/**` 或 `src/modules/bots/**` 时**必须同步更新本文**。
> 普通 bug 修复不动架构的不需要更新（提交时走 `--no-verify`，见 `AGENTS.md`）。

相关文档：[overview.md](./overview.md)（全景与数据库）· [providers.md](./providers.md)（引擎接入）· [chat.md](./chat.md)（聊天链路）· [frontend.md](./frontend.md)（前端架构）

## 定位与不变式

- **一工作目录一专属 Bot**：`bots.project_path UNIQUE`（按真实目录查重，项目仍用原绝对路径关联）。归档后仍占用原目录；永久删除后才能重新绑定，前端目录选择器置灰已绑定目录。
- **控制面与记忆分层**：`auth.db` 只保存控制面元数据，记忆全部落在工作区，不保存 `~/.cloudcli/bots/` 宿主副本。
- **权限默认安全**：默认权限档 `acceptEdits`（自动接受编辑），`bypassPermissions` 须按 Bot 显式授权（并提示 Worker 权限传导风险）。
- **引擎清单单一来源**：`shared/protocol/capabilities.ts` 的 `BOT_COORDINATOR_PROVIDERS`（当前覆盖 `zcode` / `claude` / `codex` / `antigravity` / `opencode`），前后端校验与选择器共用。

## 数据分布与工作区布局

### `auth.db` 控制面表

| 表 / 列 | 用途 |
| --- | --- |
| `bots` | Bot 元数据（`bot_id`、`project_path`、`slug`、`name`、`default_provider`/`model`/`effort`、`permission_mode`、`soul_prompt`、`working_state_json`、`status`） |
| `bot_profile_proposals` | 人设提案记录（`proposal_id`、来源会话、人设摘要哈希、`applied_at`、`notified`）；更新 Bot 时带 `proposalId` 在同一事务中写人设与确认记录，重复确认不重写，旧卡缺记录时状态为 `unknown` |
| `bot_agenda_settings` / `bot_agenda_items` / `bot_agenda_events` | 工作台议程、自主复查（免打扰时段 `quiet_start`/`quiet_end`、每日上限 `max_daily_checks`）与单 Bot 定时梦境配置（`dream_enabled`、窗口与 3 模式梦境模型）；含触发器：项目归档或 Bot 失活时同时停用巡检与梦境，用户停用仅置 `enabled=0`（不改 `dream_enabled`），`enabled=0` 时释放租约并撤销待发重试 |
| `sessions.{bot_id, bot_l0_snapshot}` | 会话与 Bot 的绑定及冻结的交互指引快照 |
| `scheduled_jobs.bot_id` / `scheduled_job_runs.launched_at` | Bot 定时任务归属与启动许可盖戳 |
| `app_config` 键 `bot_memory_embedding_settings` / `bot_consolidation_settings` | 全局 Embedding 检索与后台日常整理/标题引擎配置 |

### 工作区文件（`<projectPath>/`）

| 路径 | 职责 |
| --- | --- |
| `.bot/AGENTS.md` | Bot 角色设定与运行守则（受控标记块，幂等初始化，与项目根目录 `AGENTS.md` 分离；首次初始化安全迁移根 `AGENTS.md` 中的受控块，不覆盖项目规范） |
| `.bot/MEMORY.md` | 可人工编辑的长期记忆（带 `<!-- mem:<recordId> -->` 锚点；首次初始化安全迁移带 CloudCLI 特征的根 `MEMORY.md`，非 Bot 文档仅复制不删原文件） |
| `.bot/STATE.md` | 与 `bots.working_state_json` 同源派生与对账的工作台状态 |
| `.bot/episodes/` | 近 3 天未完会话交接摘要（`YYYY-MM-DD.md`） |
| `.bot/knowledge/<slug>.md` | 梦境整理按主题拆分的长期专题笔记（最多 12 篇，slug 严格正则校验，由 `.bot/index.db` 按 H1/H2/H3 增量切片召回） |
| `.bot/knowledge/memory-archive.md` | 超出高水位（28 条或 3200 字）滞回归档至 20 条 / 2200 字以内的冷记忆 |
| `.bot/dream-state.json` / `.bot/dream-proposal.json` / `.bot/dream-backups/` | 梦境整理上次运行状态/输入指纹脏度门控、待确认高危变更提案（删除专题、核心记忆大幅变动或批量清理非空交接），及落盘前滚动保留 5 份的回滚备份（含 `.bot/MEMORY.md`、专题笔记与待清理 `episodes/`） |
| `.bot/activity.jsonl` | 滚动保留最近 200 条的 Bot 后台动态记录（梦境整理、白天增量整理、工作台自主复查、自动标题 `title_generation`、超水位冷归档，附 `usage` token/费用明细与近 7 天汇总），查询时与绑定 `scheduled_job_runs` 按时间倒序归并 |
| `.bot/ledger.jsonl` | 追加式事件原件（幂等 `opId`、`supersedesRecordId` 单事件替换、来源分级 `sourceType`/`principal`/`trustLevel`、循环写满 `fsync`、崩溃尾行截断恢复与 Fail-Stop 损坏检测；支持按 `opId` 纯追加补偿撤销；不按 `botId` 拒收旧条目，删 Bot 保留 `.bot/` 后新建 Bot 可无缝继承） |
| `.bot/index.db` | schema v4 唯一派生 SQLite 索引（账本混合视图含 `last_op_id`/`source_type`/`principal`/`trust_level` + 工作区 Markdown H1/H2/H3 增量切片，含 CJK 2/3-gram FTS5 与可选向量余弦 RRF 重排） |
| `.bot/consolidation-cursors.json` | 按 `sessionId` 持久化的后台整理增量游标与重试检查点 |

`.bot/`（子目录工作区写入 `/<rel>/.bot/`）自动加入真实 Git 仓库根的 `.git/info/exclude`（兼容普通仓与 linked worktree）。创建写盘失败自动回滚 `bots` 行；读取/列表按单 Bot 隔离文件系统异常并通过 `workspaceSyncError` 报告；更新先写 Markdown 再刷 DB 镜像。

## 记忆内核、检索与外部知识库

- **串行与删除栅栏**：`BotMemoryManager` 按规范化工作区路径串行加锁，所有写操作在队内复核 Bot 归属、活跃态与删除栅栏；只读 `recall()` 脱离写队列（基于 SQLite WAL 并发读，仅冷重建时走单飞初始化，不阻塞于慢 Embedding/后台整理），目录缺失报 `BOT_WORKSPACE_UNAVAILABLE`，权限/I/O 异常显式透传。首轮快照装配（`buildWarmMemorySnapshotSections`）先同步组装本地工作台/`.bot/MEMORY.md`/专题/近期交接，后台异步对账，并对 `recall()` 加 `2500ms` 硬超时 fail-open。
- **来源分级与一键撤销**：`BotMemoryLedgerRecord` 与 `.bot/index.db`（schema v4）记录 `sourceType`、`principal`、`trustLevel` 与 `lastOpId`；`POST /api/bots/:botId/memory/ops/:opId/undo` 执行纯追加补偿事件（撤销 `upsert` → `invalidate`；撤销替换 `upsert` → 单事件原子作废新记录并恢复旧值；撤销 `invalidate` → 分配新 `recordId` 恢复原内容）。
- **重建与双向对账**：缺失或旧版 `.bot/index.db` 时走临时库 + `rename` 原子全量重建。手改 `.bot/MEMORY.md` 新增无锚点行、修改正文或删除行时，按 `index_meta.memory_md_reconciled_sha256` + `memory_md_reconciled_ids` 基线双向对账入 `.bot/ledger.jsonl` 并回填锚点，抑制自写回声并与冷归档防回灌联动。`atomicWriteUtf8` 写入临时文件后循环写满、执行 `fsyncSync` 再原子 `rename` 并尽力 `fsync` 父目录。
- **向量检索（Embedding）**：配置 Embedding 后账本与工作区 Markdown 双路均启用 FTS5 + 向量余弦相似度 RRF 重排；单次 `recall()` 只计算一次 query 向量双路共享，探测失败单次快速降级 FTS5；嵌入按 32 条切批串行发送。设置页「Bots → 检索与知识库」（`/api/bots/settings/embedding*`）热生效并覆盖 `CLOUDCLI_BOT_EMBEDDING_{URL,MODEL,API_KEY,TIMEOUT_MS,MIN_COSINE}`；显式 `clearApiKey` 持久化 `apiKeyCleared` 标记阻止同源回退读 env Key，跨 origin 变更自动丢弃旧 UI Key。
- **外部记忆提供者（`BotExternalMemoryProvider`）**：
  - 通用 HTTP 桥：`CLOUDCLI_BOT_EXTERNAL_MEMORY_URL`（`/retain` 与 `/invalidate` 兼容只读桥 `404`/`501`）。
  - 内置只读 `QmdExternalMemoryProvider`：`CLOUDCLI_BOT_QMD_{URL,COLLECTIONS,SEARCH_MODE,TIMEOUT_MS,SCORE_DISCOUNT,API_KEY}` 直连本机 `qmd` HTTP daemon `POST /query` 与无状态 `POST /mcp` `get`，支持 `lex`/`hybrid`/`deep` 档位、集合白名单过滤、frontmatter 空片段补读、受白名单与路径穿越守卫约束的 `readDocument()` 只读分段读取、分数折扣封顶 `0.88`、同路径防自环与 `external-ref` 来源标注。
  - 状态与探测：`GET /api/bots/settings/external-memory` 返回脱敏配置摘要（不暴露 API Key 明文），`POST /api/bots/settings/external-memory/test` 执行实时召回连通探测。
  - `recall()` 外部召回带独立子超时软预算（QMD 默认 `600ms`，最高 `1000ms`，低于续轮 `1200ms` 总上限），超时或故障仅降级外部结果为 `[]`，不影响本地命中。

## 会话上下文

首轮交互、工作台复查、定时任务和执行回调都使用工作台、核心长期记忆、近期交接和与当前输入相关的长期记忆。召回时排除已经出现在核心记忆中的内容。交互续轮按需召回，复查、定时执行与回调每次刷新。人设来自 `.bot/AGENTS.md` 并以 `<bot_persona source=".bot/AGENTS.md">` 内联注入（原生系统提示 3 家经 `botSystemPrompt` 冻结于 `sessions.bot_l0_snapshot`，信封 2 家随首轮注入；脱离唤醒在快照过期或信封引擎时内联最新人设）。项目根 `AGENTS.md` 仍只读参与查重与梦境防抄录，不被 Bot 改写。后台整理使用增量对话及相关记忆，不把旧交接再次当作新事实。

## 运行时接线、上下文信封与 MCP

- **MCP 端点 `/mcp/bots`**：在通用 `/api` 鉴权之外挂载（`parsePublicBody` 1MB），仅接受本机非浏览器直连请求；使用绑定 `(botId, sessionId, generation)` 的内存态不透明 Bearer 令牌（同一交互用户直接发送与排队发送复用常驻令牌，切换用户或非交互身份轮换）与三合一忙态校验。
- **8 个受管工具**（入参严格模式，不接受 `botId` 或令牌）：`bot_agenda`、`bot_state_get`、`bot_state_patch`、`bot_memory_recall`、`bot_memory_read`（除外部 `qmd://` 文档外，亦支持受白名单与防穿越校验约束的本工作区 `.bot/MEMORY.md`（兼容 `MEMORY.md`）、`.bot/knowledge/<slug>.md` 与 `memory-archive`，以及 `bot://`、`knowledge/` 别名分段只读）、`bot_memory_retain`（仅 `semantic`、`importance` 4/5、剥离前导日记日期并拦截人设副本与近似重复）、`bot_memory_invalidate`、`bot_profile_propose`。`cloudcli-bot` 仅在活跃 Bot 会话动态注入（经 `cloudcli bots-mcp` stdio 桥转发），在 Claude / ZCode / Antigravity 自动放行。
- **REST 端点 `/api/bots`**（`authenticateToken` + `parseAuthenticatedBody`）：含 Bot CRUD、`/:botId/working-state`、`/:botId/resume`、`/:botId/archive`、`DELETE /:botId`（仅允许删除已归档 Bot，默认保留整个 `.bot/` 含 `.bot/AGENTS.md` 与 `.bot/MEMORY.md`，`cleanWorkspaceMeta=true` 才永久删 `.bot/`，始终不动项目根目录）、`/:botId/sessions`、`/:botId/memory`（默认 `semantic`）、`/:botId/memory/rebuild`、`/:botId/memory/dream`（手动立即触发梦境整理）、`/:botId/memory/:recordId/invalidate`、`GET /:botId/knowledge`（含只读 `archiveNote`）/ `/:botId/knowledge/:slug`（允许只读查阅 `memory-archive`）、`GET /:botId/activity`（归并 `.bot/activity.jsonl` 与绑定 `scheduled_job_runs`，支持按类型筛选与分页）、`GET /:botId/agenda`、`PUT /:botId/agenda/settings`、`GET/PUT /:botId/automation`（单 Bot 梦境与自主复查全量策略，并附绑定定时任务一览）、`/settings/embedding*`、`/settings/consolidation`、`/settings/external-memory*`。已无 `/pause` 与全局 `/settings/dream` 路由。
- **上下文信封与动态 MCP 透传**：
  - `Claude`（`sdkOptions.systemPrompt` append）、`Codex`（`developerInstructions`）与 `OpenCode`（会话指令条目 `cloudcli-bot`）经服务端保留字段 `options.botSystemPrompt` 透传冻结的静态指引与 `<bot_persona source=".bot/AGENTS.md">` 快照（首轮写入 `sessions.bot_l0_snapshot`，`/clear` 后刷新，绝不固化易变的工作台、交接与记忆快照）。
  - `ZCode` 与 `Antigravity` 交互首轮、各引擎续轮按需联想（`mode=recall`：`1200ms` 超时、去重、`score >= 0.50`）与定时/回调唤醒（`mode=wakeup`）附加 `[CloudCLI Bot Context]` 信封；其中 `.bot/MEMORY.md` 采用自适应渐进加载（≤1200 字全量注入，超出切为章节大纲并提示按需直读原文件），同时附一行 `.bot/knowledge/*.md` 专题笔记目录索引；`server/shared/bot-context-envelope.ts` 在实时出站、历史读取与标题提取边界统一剥离为 `NormalizedMessage.botContextBadge`（含可选 `contextBody`），前端零引擎分支。
  - 五家引擎的会话级动态 MCP（`options.sessionMcpServers`）均不写全局用户配置，具体注入机制见 [providers.md](./providers.md)。
- **生命周期钩子与 Fail-Closed**：组合根在启动时调用 `botsRuntime.startup()` 挂接 `.bot/{AGENTS,MEMORY,STATE}.md` 文件监听（变更推送 `bots_changed` WS 帧，事件名为 `workspace_file:.bot/<filename>`），并通过 `setBotSessionTurnHook`、`setScheduledJobBotHook`、`setScheduledJobRotationHook`、`setBotDeactivationHook`、`setSessionInvalidationHook`、`setProjectDeleteLifecycleHook` 完成单 Bot 互斥、起跑前二次校验、原子会话初始化与归档/强删清理。`chat-websocket` 在 `session.bot_id` 非空且未注册 `botSessionTurnHook` 时 Fail-Closed（返回 `BOT_RUNTIME_UNAVAILABLE`，不调用引擎）。`bot-run-registry` 维护单飞租约看门狗（默认空闲 30 分钟、硬上限 2 小时，可通过 `CLOUDCLI_BOT_LEASE_IDLE_MS` / `CLOUDCLI_BOT_LEASE_MAX_MS` 覆盖），出站流事件节流触发 `heartbeat()` 延寿；超时自动释放、唤醒排队等待者并吊销令牌、中止僵尸会话。

## 工作台议程、自主复查、标题与后台整理

- **工作台议程与自主复查**：自主复查默认关闭，用户可在工作台顶栏或 Bot「配置 → 自动化与记忆」切换总开关并按 Bot 调整免打扰时段（默认 `22:00–08:00`，支持跨午夜）与每日复查上限（默认 `12`，范围 `1–48`）；Web 对话、IM 通道、定时巡检与复查回合共用 `bot_agenda`（禁止工具改总开关）。`resolve(outcome='dropped')` 自动联动 `BotMemoryManager.retain` 沉淀 `decision` 记忆。到期项合并到专用复查复用会话（7 天自动轮转），经 `runDetachedChatTurn` 无条件降权为真只读模式（支持 `plan` 的引擎强制下发 `'plan'` + `strictPermissionMode: true`，Codex 下发 `'default'` + `readOnlySandbox: true` 即 `sandbox: 'read-only'`），并启用 `autoDenyPermissionRequests: true` 即时拒绝任何非受管写工具或交互审批（不影响 `cloudcli-bot` MCP）。复查提示词将议程字段 JSON 隔离于随机 `nonce` 的 `<agenda_items_data>` 边界内防间接注入；运行中关闭开关会主动调用 `abortSessionRun` 中止回合，不计失败次数并在 `.bot/activity.jsonl` 记录 `status: 'preempted'`。支持忙时退让、5/15/60 分钟失败退避熔断、免打扰通知重试，并将复查结论与配额触顶记入 `.bot/activity.jsonl`。
- **自动标题（`BotTitleGenerator`）**：交互首轮同步以剥离信封后的首句经统一标题入口写入回落标题（`source='content'`）；后台复用 `bot_consolidation_settings` 整理模型且强制 `effort=low` 经 `runEphemeralAgentPrompt` 生成短标题并写入 `source='ai'`。统一裁决规则保护已具有非占位符标题的 Bot 会话不被 `engine`/`content` 覆盖，并拒绝低优先级写入覆盖 `ai` / `user`，失败静默保留回落标题。
- **后台自动整理（`BotAutoConsolidator`）**：按 `sessionId` 维护 5 分钟空闲队列，在空闲、`/clear`、IM `/new`、定时轮转、上下文压缩完成（手动 `/compact` 与自动压缩）时触发（跳过压缩噪声与纯 `/compact`，压缩成功后重置联想去重集）；经 `runEphemeralAgentPrompt` 按留头保尾双窗口分别判断未完交接（仅写入 `.bot/episodes/`，不双写 `episodic` 账本）、工作台与长期事实（工具输出标为 `[UNTRUSTED OUTPUT]` 防间接投毒，自动整理 `importance` 封顶 `4`，正则兜底降级为 `untrusted_fallback` 禁写 `.bot/MEMORY.md`；支持按白名单 `recordId` 替换冲突旧记忆与作废过期规则），实质写入、跳过与失败连同 `usage` 记入 `.bot/activity.jsonl`。旧会话整理遇到忙碌或前台抢占时重新排队，不计入失败次数。提取失败次数取本轮与游标记录的较大值，计数写入失败时仍能在本轮第三次提取时兜底。其他异常单独计数，读历史或写入等异常累计三次后停止本轮重试。待重试计划必须带提取时工作台快照；前台抢占通过同步 `preempt` + 每步 `await` 代次复核 + 工作台 CAS 比对保证零脏写且绝不改写 `AGENTS.md`。
- **梦境整理（`BotMemoryDreamService`）**：全局视角的周期/手动深度整理，互补白天的单会话增量整理。收集 `AGENTS.md`（只读）、完整 `MEMORY.md`、现有 `.bot/knowledge/*.md`、近期 `.bot/episodes/*.md`、近 14 天已结项 `bot_agenda_items` 及工作区 Markdown 文档清单（全部有效输入均计入脏度与并发检测指纹），按单 Bot `dream_model_mode` 选模型（`follow_consolidation` 跟随全局整理模型 / `bot_default` 跟随 Bot 自身 / `custom` 专属模型，effort 上限 `medium`）经无工具结构化 `runEphemeralAgentPrompt` 生成整理计划：支持 N 合 1 归并（带 `['dream-consolidated', 'dream']` 标签，替换写入同样执行人设与近似查重，仅排除明确被替换记录）、下沉拆分专题笔记至 `.bot/knowledge/<slug>.md`、在账本中作废旧条目防复活、清理空壳或日期和最近修改时间均超过 3 天的交接并立即刷 `.bot/index.db`，并将完整变更明细（新增要点、专题笔记、清理交接、备份目录、跳过/打断/失败原因）记入 `.bot/activity.jsonl`。定时调度按单 Bot 的 `bot_agenda_settings.{dream_enabled, dream_window_start, dream_window_end, timezone}`（默认关闭、`04:00–06:00`，支持跨午夜）+ 从服务启动或前台租约释放起空闲 ≥30 分钟 + 20 小时冷却 + 输入指纹脏度门控驱动，且多 Bot 串行轮询时每个 Bot 启动前独立复核实时时间窗、空闲时长与全局调度总开关；落盘前自动备份至 `.bot/dream-backups/`（滚动 5 份，含待清理 `episodes/`），硬性拒绝清空 ≥3 条或删减 >75%（≥4 条时）核心记忆的计划（`422 BOT_DREAM_SAFETY_REJECTED`）；高危变更（删除专题笔记、核心记忆大幅变动或批量清理 ≥3 份非空交接）默认暂存 `.bot/dream-proposal.json`（状态 `pending_review`），经用户在面板审阅后调用 `POST /api/bots/:botId/memory/dream/proposal/{apply,dismiss}` 应用（校验指纹防并发过期 `409 BOT_DREAM_PROPOSAL_STALE`）或驳回。专题必须完整加载才能改删，提交前复核工作区指纹，删除前再核对交接和专题；若账本提交前中断自动回滚本次新建专题，若账本提交后中断则将未删旧专题快照记入 `dream-state.json` 的 `pendingDeleteSlugs` 并在下次轮询或整理前安全补删（仅当未被手工修改），保证 12 篇容量上限。替换失败停止后续作废。前台抢占取消待写账本操作，已开始写入的单条记录完成后停止，保留已提交的改动。

### 自动整理的写入边界

- 普通问答、一次性比较和已完成且没有后续的任务留在历史。仅对确需续办的任务、阻塞或待决选择写交接，说明原因和下一步。不能根据一次查询推断长期偏好，也不能把引用文档里的待验证项当成用户待办。长期偏好、已确认决定与可复用经验可单独保留。手动记录不受自动筛选影响。
- 切换旧会话后，提取失败时先重试，不能因一次失败推进游标。定时轮转允许即时兜底。清空标记不参与提取，Codex 和 Antigravity 归档后按旧段重定位游标。补写旧批次成功后，新消息另起计数。
- 工作台复查保留因摘要限制未出现的事项和复查时间。只有议程或工作台确实更新才计作变更。引擎返回未知时走失败重试。会话创建失败按 Bot 隔离，轮转归档失败仍尝试撤销旧令牌。
- 梦境整理仅改写模型完整读过、写入前未变化的专题。新记忆写入被拒时停止后续作废。清理非空交接前复核内容与修改时间，最近一天的记录保留，无法确认结项的至少保留三天。专题未读全导致的跳过进入冷却，并发改动导致的跳过留给下一轮。整理结束通知界面刷新状态。备份轮转限于系统命名的目录，不沿软链接写到工作区外。

## IM 通道（`server/modules/im-channels/`）

IM 在 HTTP 监听前初始化本地库、派发器并恢复任务。监听后按顺序尝试连接启用的通道，每次尝试单独计时。关停时跳过余下的自动连接，等待正在启动的连接依次停止，再关闭本地库。

- **物理隔离与故障降级**：独立 `im.db`（`IM_DATABASE_PATH` 或 `DATABASE_PATH` 同目录，POSIX 下初始化自动保护主库与 WAL/SHM 为 `0600`）+ 独立 `<imDbPath>.runtime.lock` + `im-credentials.json`（`0600`，支持受白名单前缀 `CLOUDCLI_IM_*`/`SLACK_*` 约束的 `env:` 引用）。损坏或被锁时 Fail-Closed 停用 IM 而不影响主站。
- **平台驱动与能力注册表（`im-platform-registry.service.ts`）**：所有平台差异（平台显示名、表情反应、流式编辑预览、屏障进度段、输入状态心跳、终态切段归属、入口防抖归属、背压重试语义、崩坏 `uncertain` 恢复、启动清 SDK 锁、异步建连状态、所有者访问策略、身份绑定管理方式、上传 scope 名称，以及手动凭据探测/创建/更新、transport 创建、报错脱敏、连通探测、入站附件读取和删连旁路库清理）统一收口到对称的 `slackPlatformDriver`（`im-slack-transport.service.ts`）与 `weixinPlatformDriver`（`im-weixin-transport.service.ts`），组合根通过不透明 `driverOverrides` 注入平台测试桩；公共服务（路由、派发、连接管理、连接 CRUD、MCP、数据库）零平台硬编码分支、零平台私有标识符泄漏，验证登录型渠道统一返回 `IM_VERIFIED_IDENTITY_REQUIRED`。
- **表结构（`im.db`）**：`im_schema_migrations`（当前 schema `v8`；`v6` 原子迁移合批屏障列并在启动时幂等修复降级期透传命令；`v7` 原子增加 `im_inbox.attachment_count`、将历史 `conn:*:wx-in` 迁移为平台中立的 `conn:*:in-media` 并清除遗留 `wx-pending*`；`v8` 原子将存量 `im_connections.remote_permission_mode` 迁移为 `'acceptEdits'` 且不递增 `config_version`、将历史残留 `status='received'` 收敛为 `'queued'` 并建立部分索引 `idx_im_inbox_merged_into` 与复合索引 `idx_im_outbox_conn_pending`）、`im_connections`（`remote_permission_mode` 默认 `'acceptEdits'`，含单渠道模型覆盖列 `model_mode` `bot_default|custom` 与 `custom_provider`/`custom_model`/`custom_effort`，不随模型偏好修改递增安全代次 `config_version`，切回 `bot_default` 保留历史 `custom_*` 以便恢复）、`im_identity_bindings`、`im_conversations`、`im_inbox`（含 `dispatch_after`、`coalesce_barrier`、`attachment_count`、`merged_into_inbox_id`、`merged_source_keys_json` 支持防抖、无说明附件挂起 `awaiting_instruction`、命令屏障解耦与合批，`status` 已移除死状态 `received`，含 `awaiting_instruction` / `merged` / `superseded`）、`im_outbox`、`im_session_intents`、`im_sdk_state`。
- **渠道级响应模型与跨引擎轮转（`resolveImConnectionModelTarget`）**：每个 IM 连接（Slack / 微信）可独立选择继承所在 Bot 默认模型或指定 `BOT_COORDINATOR_PROVIDERS` 内的专属引擎、模型与推理强度。创建或更新连接时先校验自定义模型配置，再保存凭据。派发回合时若活跃会话与目标同引擎则原地复用会话、同步写回 `sessions.{model,effort}`（含切回 `null` 引擎默认时清空旧值）并通过 `runDetachedChatTurn` 的 `options.{model,effort}` 即时生效；若跨引擎切换则自动失效旧 `im_conversations` 槽位、异步触发旧会话 `BotAutoConsolidator` 交接沉淀至 `.bot/episodes/`，再按新引擎创建并绑定新会话。`/status`、`/new`、`/btw`、`/clear` 与命令能力探测均使用渠道当前的引擎和模型。派发排队的 `/compact` 或 Skill 前，再检查当前引擎是否支持该命令。不支持时取消该条消息并通知用户，保留原会话映射。
- **自动连接守卫（`isImAutoConnectEnabled`）**：`CLOUDCLI_DISABLE_IM=1|true` 优先级最高（任意模式强制禁用），`NODE_ENV=test` 与 `CLOUDCLI_SMOKE_DEV=1` 下同样禁用；`installMode === 'git'` 默认不自动连接，需设 `CLOUDCLI_ENABLE_IM=1|true`。
- **安全与投递语义**：默认拒绝白名单 + 跨平台统一出站安全围栏（每次投递无条件复核活跃项目、用户绑定、`config_version`、频道/线程及未归档会话归属；仅允许支持流式预览的渠道在 `final:0` 或 `terminal_notice` 原地覆盖预览消息；控制回复 `ctrl_` 按自身身份复核，缺失身份的旧控制回复取消投递）；`/new` 与 `/clear` 在会话仍有未结算消息时按忙态拒绝，防止先发消息穿越到新会话执行；Slack 与微信对话的权限上限默认且最高为 `acceptEdits`（经 `resolveImPermissionCeiling` 与 Bot `permissionMode` 取交集，不将 `plan` 升权，绝不透传 `bypassPermissions`/`auto`；`/status` 展示受钳制后的生效权限并在被限制时附注），触发权限审批时在通知中附带命令/参数摘要：先按固定规则给常见凭据写法打码（规则以 `im-dispatcher.service.ts` 的 `maskCredentialLikeText` 为准），再截断到 160 字；规则认不出写法的敏感值仍会原样出现，不能当作完整的防泄漏手段；收件箱状态转换统一采用 CAS 守卫（终态不可逆、`/stop` 后禁止 `setInboxRunId` 与 `completeInboxWithOutbox` 复活或补插出件，`recoverAfterRestart` 覆盖 `running + engine_launched = 0` 崩溃窗口，派发/运行异常按 `engine_launched` 区分 `DISPATCH_ERROR`/`MID_RUN_ERROR` 并原子入队 `terminal_notice` 与清理 reaction）；同 Bot 跨会话按 `excludeConversations` 公平调度（严守单会话 FIFO 且不虚增 `attempt_count`）；先落库再 ACK；Outbox 按连接级并发单飞投递，429 独立退避（不消耗常规 8 次重试上限，受 `outboxRateLimitMaxWindowMs` 30 分钟窗口兜底），`final:*` 分段永久失败时同事务级联取消后续 `final:*` 段并发送单条 `delivery_incomplete_notice`（通道级不可达错误不补发无效提示，`progress:*` 等非终态段不连坐取消最终答复）；原子保序收发件箱、`im_session_intents` 孤儿会话回收、7/30 天保留期脱敏与重启对账。
- **消息合并与阶段感知打断**：
  - **入口短防抖与唤醒**：微信由 `WeixinBatchInbox` 按 `debounceMs: 3000` / `maxWaitMs: 8000` 合批；Slack 等非微信平台在 `im_inbox.dispatch_after` 上做相同的 3s/8s 防抖，唤醒定时器只调度未来 `dispatch_after > now` 的行，忙 Bot 到期行由 `runRegistry.onReleased` 唤醒。
  - **全命令屏障与队列合批**：`im_inbox.coalesce_barrier` 将合批屏障与 `allow_slash_passthrough` 解耦：`/compact` 与 Skill 透传（`barrier=1, passthrough=1`）、自定义 Markdown 命令展开（`barrier=1, passthrough=0`）均独立成批；`/status`、`/btw` 等同步控制命令（`/stop` 直接撤回队列除外）通过 `sealConversationCoalesceBarrier` 封口队尾（`barrier=2`）并立即冲刷前文 `dispatch_after`。`claimNextQueuedInboxBatchForBot` 与 `onBeforeEngineLaunch` 共享批次上限判断（单批最多 10 条 / 16000 字符），超限拆批不回队死循环；子行置 `status = 'merged'` 并扁平化重绑 `merged_into_inbox_id` 直指主行，按 `attachment_count` 重排附件占位序号，`in-media` 附件按时间顺序合并（单轮上限 20 件），`purgeRetentionData` 在主行进入终态前保留子行附件快照。
  - **跨平台文件等说明（`im_inbox.status = 'awaiting_instruction'`）**：收到含文件但无文字/语音指令的入站批次（或同会话已有挂起文件时的后续无说明附件）统一写入 `im_inbox` 的 `awaiting_instruction` 状态（绑定当前用户、`config_version` 与活跃会话，7 天有效，单会话最多保留 `MAX_AWAITING_INSTRUCTION_BATCHES = 20` 批，不占可执行 `max_queue_depth` 额度，`/status` 可见待补充批次数）。最后一批附件到达 5 分钟后由 `im-dispatcher` 原子认领并单次提醒（重启与重连后自动恢复提醒调度）。下一条同归属普通指令在同一事务内按序吸收挂起行并重排 `[图片/文件 N]` 序号，命令不取走挂起文件，单独发图片且无前置挂起文件时仍直接执行；`/stop`、`/new`、`/clear`、会话重置、解绑或归档统一经 `resetConversationInboundState` 取消挂起行并递增会话入站代次 `in-epoch`。
  - **阶段感知打断与零丢消息契约**：未启动引擎（`engine_launched = 0`）时在 `onBeforeEngineLaunch` 仅当后续普通消息可并入当前批次时回退重排合并；已启动引擎但尚未出现 `tool_use` / `permission_request` / `progress:N` / `tool:*` 且当前回合非命令屏障（`coalesce_barrier === 0`）时，经 `abortDetachedChatTurn({ expectedRunId, reason: 'superseded' })` 静默打断旧回合（1s 冷却、连续最多 3 次自动打断），抑制「当前回合已中止。」提示，Slack 预览改为提示已收到新补充（`dispatchRun` 在 `endReason === 'superseded'` 时统一视为 `interrupted`）。各 Provider 经网关保留回调 `onUserInputPersisted` 上报本轮输入落盘确认（且网关硬校验 `sessions.provider_session_id` 已绑定）：已落盘时旧行标 `superseded`、下一轮仅发新补充避免重复上下文；未落盘（如冷启动建连、队列撤回或 `session/send` 前被中止）时经 `requeueSupersededInbox` 无损退回 `queued` 与后续补充合并（无法并批时自动封口 `coalesce_barrier = 2` 防重打断），同时 `bots-runtime` 回滚本轮未持久化的记忆去重键并保留首轮热快照。运行中的命令屏障及进入工具/审批/进度/出件阶段的回合不再自动打断，新消息留队列并每回合最多发一次轻量提示「已收到补充，当前操作完成后一起处理。」。
- **命令路由（`im-command-router.service.ts`）**：兼容 `!` / `/` 前缀（含 Slack 绕过斜杠拦截）；L1 控制命令 `help` / `skills` / `status` / `stop` / `new` / `clear`；L2 引擎原生命令白名单 `compact` / `btw`；L4 自定义 Markdown 命令（`.claude/commands/*.md` 与 `~/.claude/commands/*.md`）；网页端专用命令（`config` / `memory` / `models` / `cost`）直接返回提示；未匹配显式命令即时报错不透传 CLI；运行中 1500ms 流式预览（终态 `edit` 覆盖，删消息则降级新发）。
- **REST 端点 `/api/im-channels`**（`authenticateToken` + `parseAuthenticatedBody`，只返回掩码凭据摘要）：Slack 与微信统一采用 `installation_owner_only` 所有者边界（仅首位且仍启用的安装所有者可创建、探测、查看、修改、绑定与删除连接；移除 `resolveDefaultImUserId` 静默回退，`IS_PLATFORM` 或缺失/非法主体一律拒绝 `401 AUTH_USER_REQUIRED`，归档 Bot 禁止新建绑定与重新启用连接但保留所有者停用/删除连接与解绑权限，`externalUserId` 校验拒绝空白与控制字符）。端点含连接健康状态（`GET /health`）、CRUD 与探测（`/bots/:botId/connections`、`/connections/:connectionId`、`/test`、`/test-draft`）、白名单绑定（`/bindings`）、会话重置（`/conversations/:conversationId/reset`）、异常与收发件箱对账确认（`/inbox`、`/issues`、`/:inboxId/acknowledge`、`/:outboxId/acknowledge`）及微信本人扫码登录流（`/bots/:botId/weixin/login` 的启动、轮询、PIN 提交、取消与显式确认）。Bot/项目失活通过 `setBotDeactivationHook` 与 `setSessionInvalidationHook` 自动停用连接并取消未启动任务。
- **IM 会话工具**。只有 IM 发起的回合注入会话级 HTTP MCP `cloudcli-im`。连接本机 `/mcp/im`，同一服务进程和会话复用配置，不写全局设置或用户正文。服务端仅在本轮登记有效调用，检查运行 ID、会话映射、收件状态、连接版本、Bot、项目和用户绑定。网页续聊没有发送授权。收件人和线程从本轮收件记录取得，工具参数不能指定。重启后按新回合重新绑定。
  - `cloudcli-im-capabilities` 查询渠道与限制。`cloudcli-im-send-message` 发送额外通知，普通回复仍自动发送。`cloudcli-im-send-image`、`cloudcli-im-send-file`、`cloudcli-im-send-voice`、`cloudcli-im-send-video` 按会话实际工作目录（含 worktree）接收文件路径和可选说明；允许 `.bot/tmp/` 等普通隐藏目录，并通过 `sessionsService.{supportsSessionArtifactDirs,listSessionArtifactDirs}` 统一允许读取当前引擎会话产物目录（含合法子目录）内的非敏感附件（不限于图片），同时拒绝越界路径、链接、敏感目录/凭据文件和超限文件。报错按越界、链接、敏感文件、超限、图片格式、不存在/无权限拆分返回；`sharp` 作为正式依赖识别图片格式。每轮最多 8 件、合计 32 MiB。CloudCLI 单件限制为微信 8 MiB、Slack 20 MiB。两边语音均按音频附件发送。
  - 微信原生发送 PNG、JPEG、WebP 和含视频轨与媒体数据的 MP4，其他视频按文件发送。仅检查容器和轨道，播放效果取决于客户端和编码。Slack 通过私有上传的文件 ID 发布 PNG、JPEG、GIF 图片块。其他图片和本地视频按文件发送。
  - Slack 能力查询调用 `auth.test`，从已授予的 scopes 读取 `files:write`。明确缺权时附件能力显示为文字，探测失败或未返回 scopes 时标记未知。该查询无法确认具体频道的上传政策。
  - 工具成功表示已入队。适配器声明支持的类型，未支持的类型按文件、文字提示的顺序降级。附件内容快照和发件记录在同一事务中保存，快照按连接和出件 ID 写入 `im_sdk_state` 的 `im-out`，复制后立即排队，终态随 IM 保留策略清理。每次投递复核身份和会话，切换会话后取消旧工具出件。Slack 图片块和普通附件均发到原频道或线程。图片说明放在标题，附件说明随上传一起提交。Slack 明确拒绝图片块时改发普通附件，私有上传可能保留。缺少 `files:write` 或明确禁止上传时降级为文字提醒。Slack 上传与微信出件遇到结果不明时等待核对。回退旧版本前先排空工具出件。
- **微信私聊适配（`im-weixin-transport.service.ts` / `im-weixin-login.service.ts`）**：
  - 精确锁定公开 npm 包 `@azrael/chat-adapter-weixin@0.4.0-beta.1`（`ILINK_PROTOCOL_VERSION === '3.0.0-beta-1'`）并仅在启用微信时懒加载；包缺失或损坏只影响微信，不阻断 Slack 与主进程启动。
  - **所有者与身份边界**：Slack 与微信连接统一执行 `installation_owner_only` 访问策略，扫码/创建、探测、列表、修改、绑定、会话、对账与删除接口仅向首位且仍启用的安装所有者开放（禁用 `IS_PLATFORM` 与默认用户回退，首位失活不移交权限；Bot 归档后仍允许所有者停用/删除连接及解绑）。连接服务统一检查连接访问权、过滤列表并限制解绑。微信本人绑定随扫码确认原子创建，禁止手动增删微信绑定或修改微信身份/凭据，重新授权不得更换微信账号或本人身份；凭据仅存于 `0600` 专用凭证文件（不接受 `env:` 插值，Windows 暂不落盘），协议续传上下文等私有状态保存在 `im.db`。
  - **微信文字来源日志**：按 UTC 时间查 `[ImWeixinTransport] Inbound text` 与 `[ImWeixinTransport] Inbound command`。该日志只记时间和来源。`weixin_text` 表示插件已提供文字，包括普通文字和微信附带的语音转写，两者在插件内已合并。`local_asr` 表示 CloudCLI 在本机识别了音频。
  - **斜杠命令**。微信私聊支持与 Slack 相同的 `/`、`!` 指令（控制命令、`/compact`、`/btw`、Skills 与自定义 Markdown 命令、未知指令提示），共用 `ImCommandRouter`；命令批次只含文本，不经媒体/语音路径，`/btw` 不做表情回应。帮助与 Skills 回复文案已按平台通用措辞描述。
  - **批量收件**。适配器按本人私聊和绑定版本将事件、附件字节写到 `<im.db>.weixin/<连接 ID>.sqlite` 后才推进游标。静默 3 秒（`debounceMs: 3000`）、首条起 8 秒（`maxWaitMs: 8000`）或满 10 条封批，命令不参与合批、作为屏障批次立即投递，群聊、编辑和表情不入批。批次 ID 作为 IM 幂等键的一部分，队列满时保留重试。停用、重启保留待处理批次，显式删除连接时一并清理该库。启动和每分钟清除已交付批次内容，保留去重记录。回退前须先处理完待收批次与未确认出件。
  - **文件与媒体输入**。传输层不维护私有文件等待状态机：无说明文件批次通过标准 `ImInboundEvent`（`hasInstruction` / `hasFileAttachment` / `attachmentCount`）交由公共 `im_inbox` `awaiting_instruction` 状态机托管；异步读取附件或 `in-media` 缓存重放期间核验绑定、`config_version`、活跃会话与 `in-epoch` 归属，归属变化直接丢弃批次而不重读或串会话。按消息顺序插入图片和文件序号，实际附件写入聊天 assets 目录并按现有资产保留规则管理。用 sharp 识别图片格式，通过 `runDetachedChatTurn` 的附件选项交给模型。语音优先取微信转写，无文本时用 silk-wasm 或 ffmpeg 解码并交给本机 ASR。失败时记录阶段并跳过该语音。
  - **回复与交付**。收件附件描述统一保存在连接级 `in-media`，出件附件快照统一保存在连接级 `im-out`；通用契约不携带微信字段，仅在微信 transport 内隔离兼容升级前遗留的 `final:weixin-files`/`wx-out` 待投递行（成功投递后清理，缺失显式报错，普通文本不走该路径）。工具附件经适配器按顺序投递。运行中保留输入状态提示，不发送编辑型流式预览；在主时间线遇到工具调用或审批屏障时，将已定稿且未发送的正文按 `progress:N` 独立出件行提前发出（至少 20 字、最小间隔 10 秒、每回合最多 4 条，受同一 `im_outbox` 顺序屏障与二次鉴权约束），已发过进度段且正常收尾无剩余正文时不再补发空回复兜底文案。
  - **分段**。`im-message-segments.ts` 接受长度参数与可选正文渲染器。微信目标 200～600 字，单条最多 1000 个字素，优先按段落、行和句子拆分，代码优先按行拆。Markdown 源超过 4000 个 UTF-16 单元时发开头预览（上限 960 字素）和原文文件，超出附件预算时提示查看 CloudCLI。调度器分段渠道与 `/btw` 旁问共用同一分段器（`IM_DEFAULT_SEGMENT_LIMITS`：目标 1000、上限 3500 字素），不传渲染器保留 mrkdwn 原文，长代码块每条消息独立补齐围栏；标题行照旧独立成段。
  - **崩溃恢复**。下一次取得独占 `im.db` 运行锁后、启动连接前仅释放微信遗留 SDK 租约锁，保留游标、回执与 Slack 锁；意外断链（如租约失效）标记 `error` 并清理失效 transport。出件以持久 `outbox_id` 为 `sendId`，短回复用 `postText`，多段或带附件的回复用 `postOrdered`，确认未尝试的分段可复用原编号继续发送，发前校验失败或会话不可用按永久失败/可重试区分，仅真正投递结果不明（含发送中进程退出）进入 `uncertain` 待核对并阻塞同回复后续分段，人工放弃后一并取消余段。已知缺口：已完成离线端到端验收，尚未经真机微信扫码实测。

## 前端模块（`src/modules/bots/`）

- **共享契约与缓存**：类型与常量收口于 `src/shared/types.ts`、`src/shared/constants.ts`（`BOT_COORDINATOR_PROVIDERS`、`BOTS_CHANGED_EVENT`、`BOT_SOUL_PROMPT_MAX_CHARS`、`BOT_WORKING_STATE_MAX_BYTES`），API 收口于 `src/shared/api.ts`（`api.bots.*`、`api.imChannels.*`）；`useBotsList` 提供按 `projectPath + includeArchived` 键控的 SWR 内存缓存并在账号变更/失效时清空代次。
- **侧栏 `Bots` Tab（`SidebarBotsList`）**：平铺卡片展示所属工作区与引擎图标、`agendaUnread` 未读提醒数（由 `bots_changed` 刷新）；普通「项目」列表中的 Bot 会话显示轻量徽章。
- **聊天融合与停靠工作台**：`BotSessionBar`（身份、权限上限、归档只读/恢复/删除、配置入口）+ `BotMemoryPanel`（三标签停靠面板，窄屏切抽屉）：
  - 「工作台」：只读议程观察窗（顶栏自主复查开关、展开检查记录、引用到输入框）。
  - 「长期记忆」：`semantic` 账本视图（顶部梦境整理状态卡与「立即做梦」按钮、高危变更待确认提案审阅卡支持一键「确认应用 / 驳回」、专题笔记与只读冷归档 `memory-archive.md` 展开查阅、搜索、分类筛选、来源徽章、基于 `opId` 一键撤销、显示已失效、来源跳转、标失效与原子重建索引）。
  - 「动态」：统一后台时间线（顶部展示近 7 天调用次数 / token / 费用汇总，按梦境 / 增量整理 / 自主复查 / 自动标题 / 定时任务 / 冷归档筛选、展示单条 token/费用徽章与梦境变更明细、跳转来源会话与分页加载）。
  `MessageComponent` 渲染可展开的 `botContextBadge`；`BotReplyAvatarHeader` 按回合聚合展示 `bot_memory_recall` / `bot_memory_read` / `bot_state_get` 查阅徽章。
- **配置弹窗与安全护栏**：`BotFormModal` 创建态轻量弹窗，编辑态为「基本与人设 / 自动化与记忆 / IM 连接」三标签：`BotAutomationTab` 独立配置单 Bot 定时梦境（开关、时间段、3 模式专属模型选择器）、工作台自主复查（开关、免打扰时段、每日上限与今日已用）并只读展示绑定定时任务；`BotImChannelsTab` + `ImPlatformIcon` + `WeixinLoginCard` 管理 Slack 与微信连接（顶栏平级互斥展开表单与扫码流、单连接卡片与新建 Slack 表单均内置「跟随 Bot 默认 / 渠道专属模型」二态切换 + `UnifiedModelPicker` + `ReasoningEffortControl` 及跨引擎自动换会话提示、内置「远程权限上限」`acceptEdits` / `default` 二态切换并在 Bot 为 `bypassPermissions` 时提示 IM 硬上限为 `acceptEdits`、`uncertain` 出件以琥珀色区分）；展示 `.bot/AGENTS.md` 只读摘要与打开编辑器入口，开启 `bypassPermissions` 须显式确认，对 Codex `acceptEdits` 提示无命令审批；`BotDeleteConfirmDialog` 区分默认保留整个 `.bot/` 与勾选永久删除 `.bot/`（高亮警示含 `.bot/AGENTS.md` 人设与 `.bot/MEMORY.md` 长期记忆）；`ProjectDeleteBotsWarning` 提示项目删除影响范围。
- **全局设置**：设置页「Bots」（`BotMemorySettingsTab`，拆分为「后台模型」与「检索与知识库」双子 Tab）分别承载全局日常整理/标题引擎（`BotConsolidationSettingsSection`）以及 Embedding 服务与外部只读知识库状态探测卡（`BotExternalMemorySection`）；`UnifiedModelPicker` Portal 层级高于设置弹窗 `z-[9999]`。

单个 Bot 的配置按基本与人设、自动化与记忆、IM 连接分区。开关控制关联字段是否展开，状态与操作提示按需显示。全局 Bot 设置管理后台整理模型、向量检索和外接知识库。权限选择沿用[共享控件](frontend.md#推理强度控件)。定时运行的身份继承见[定时任务](scheduling.md#定时任务与-bot-身份)。
