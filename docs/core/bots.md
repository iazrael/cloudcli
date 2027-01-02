# 工作区 Bot 与记忆系统
> 基准：1b556ce92 / 2027-01-01
> **核心文档**：本文描述多实例 Bot 控制面、工作区记忆与检索、工作台议程与自主复查、后台整理与前端模块。改动 `server/modules/bots/**` 或 `src/modules/bots/**` 时**必须同步更新本文**。
> 普通 bug 修复不动架构的不需要更新（提交时走 `--no-verify`，见 `AGENTS.md`）。

相关文档：[im-channels.md](./im-channels.md)（IM 通道）· [overview.md](./overview.md)（全景与数据库）· [providers.md](./providers.md)（引擎接入）· [chat.md](./chat.md)（聊天链路）· [frontend.md](./frontend.md)（前端架构）· [scheduling.md](./scheduling.md)（定时任务）

## 定位与不变式

- **退役引擎不接班**：旧 Bot 若仍指定 Cursor，其记录和工作区记忆保留。运行准入拒绝，后台自动整理和记忆复查不为它启动代理。显式配置的整理引擎若已退役也报告错误，不把它当未配置而使用默认值。

- **一工作目录一专属 Bot**：`bots.project_path UNIQUE`（按真实目录查重）。归档后仍占用原目录；永久删除后才可重新绑定，前端目录选择器置灰已绑定目录。
- **控制面与记忆分层**：`auth.db` 仅存控制面元数据与工作台状态，长期记忆与索引全落在工作区 `<projectPath>/.bot/`，不在 `~/.cloudcli/` 存副本。
- **工作台单一真相源**：`auth.db`（`bot_agenda_items` 与 `bots.working_state_json`）是工作台唯一可写真相源；`.bot/STATE.md` 仅为单向只读导出快照，手改不反向入库。
- **权限默认安全**：默认权限档为 `acceptEdits`，`bypassPermissions` 须按 Bot 显式授权并提示 Worker 权限传导风险。新建 [IM 连接](im-channels.md) 默认继承 Bot 权限，可单独调低。
- **引擎清单单一来源**：`shared/protocol/capabilities.ts` 的 `BOT_COORDINATOR_PROVIDERS`（`zcode` / `claude` / `codex` / `antigravity` / `opencode`），前后端共用。

## 数据分布与工作区布局

### `auth.db` 控制面表

| 表 / 列 | 用途 |
| --- | --- |
| `bots` | Bot 元数据（`bot_id`、`project_path`、`slug`、`name`、`default_provider`/`model`/`effort`、`permission_mode`、`soul_prompt`、`working_state_json`、`status`） |
| `bot_profile_proposals` | 人设提案记录（`proposal_id`、来源会话、人设哈希、`applied_at`、`notified`）；带 `proposalId` 更新时同事务落库，重复确认不重写，缺记录显示 `unknown` |
| `bot_agenda_settings` / `bot_agenda_items` / `bot_agenda_events` | 工作台议程、自主复查（免打扰、每日复查/推进上限、自动推进开关、通知与 IM 推送开关、待拍板复提醒间隔与次数、`agenda_model_mode`/自定义模型）与单 Bot 定时梦境配置；项目归档或 Bot 失活时触发器停用巡检与梦境并释放租约、取消待发重试与挂起推进 |
| `sessions.{bot_id, bot_l0_snapshot}` | 会话绑定与冻结的静态交互指引快照 |
| `scheduled_jobs.bot_id` / `scheduled_job_runs.launched_at` | Bot 定时任务归属与启动许可盖戳 |
| `app_config`（`bot_memory_embedding_settings` / `bot_consolidation_settings`） | 全局 Embedding 检索与默认后台引擎配置（含按行为 `overrides`：`consolidation` / `dream` / `agenda_check` / `title_generation`） |
| `bot_telemetry_daily` | 纯本地日聚合功能遥测（梦境、议程复查、召回、撤销、Embedding 与外部知识库，90 天滚动清理，零外传） |

### 工作区文件（`<projectPath>/.bot/`）

| 路径 | 职责 |
| --- | --- |
| `.bot/AGENTS.md` | Bot 人设与运行守则（受控标记块，与项目根 `AGENTS.md` 分离；支持双向同步） |
| `.bot/MEMORY.md` | 可人工编辑的长期记忆（带 `<!-- mem:<recordId> -->` 锚点，与账本双向对账） |
| `.bot/STATE.md` | 自 `auth.db` 单向导出的只读快照，首行带 `AUTO-GENERATED` 声明，写入失败仅告警不阻断 DB |
| `.bot/episodes/YYYY-MM-DD.md` | 近 3 天未完会话交接摘要；运行时定时自动清理超过 30 天的历史交接文件（即使关闭梦境也生效） |
| `.bot/knowledge/<slug>.md` | 梦境整理按主题拆分的长期专题笔记（最多 12 篇，slug 正则校验，按 H1/H2/H3 切片召回） |
| `.bot/knowledge/memory-archive.md` | 超出高水位（28 条或 3200 字）滞回归档至 20 条 / 2200 字以内的冷记忆 |
| `.bot/dream-state.json` / `.bot/dream-proposal.json` / `.bot/dream-backups/` | 梦境运行指纹与脏度门控、待确认高危变更提案、落盘前滚动保留 5 份的回滚备份 |
| `.bot/activity.jsonl` | 滚动保留最近 200 条的后台动态（梦境、增量整理、自主复查、自动标题、冷归档，附 `usage` 明细），查询时归并绑定 `scheduled_job_runs` |
| `.bot/ledger.jsonl` | 追加式事件原件（幂等 `opId`、`supersedesRecordId` 替换、单值 `slotKey` 自动覆盖、`validUntilMs` 显式有效期、来源分级、`fsync` 落盘与尾行恢复；按 `opId` 纯追加撤销；删 Bot 保留 `.bot/` 后新建可继承） |
| `.bot/memory-candidates.json` | 长期记忆候选观察池（上限 50 条、14 天 TTL，支持透传 `slotKey`/`validUntilMs` 并直接拒绝已过期的 `validUntilMs`；常规推断先入池观察，跨会话复现 2 次自动晋升，或经梦境提炼/人工确认晋升） |
| `.bot/memory-stats.json` | 独立于派生索引的召回活跃度统计（每条账本 `recordId` 的命中次数与最后命中时间，微批落盘，重建 `index.db` 不丢失，并反哺在线召回打分与梦境评估） |
| `.bot/index.db` | schema v5 唯一派生 SQLite 索引（账本视图含 `slot_key`/`valid_until_ms` + Markdown 切片，CJK 2/3-gram FTS5 与可选向量余弦 RRF 重排，账本/镜像 Markdown 分块/外部记忆源召回与默认列表统一过滤已过期记录） |
| `.bot/consolidation-cursors.json` | 按 `sessionId` 持久化的后台整理增量游标与重试检查点 |

- `.bot/`（子目录工作区写入 `/<rel>/.bot/`）自动加入真实 Git 仓的 `.git/info/exclude`（兼容 linked worktree）。
- Bot 列表与详情只对已选中的 Bot 汇总任务数、启用任务数、活跃会话数及最近会话 ID；一条 SQLite 读语句取得同一快照，不加载任务提示词或聊天记录。
- 创建写盘失败自动回滚 `bots` 行；读取/列表按单 Bot 隔离文件系统异常并通过 `workspaceSyncError` 报告。
- 工作台写操作遵循 DB-first：事务更新 `bots.working_state_json` 与 `bot_agenda_items` 后，再 best-effort 单向导出 `.bot/STATE.md`。

## 记忆内核与检索

### 串行队列、删除栅栏与重建

- `BotMemoryManager` 按规范化工作区路径串行加锁，所有写操作在队内复核归属、活跃态与删除栅栏。
- 只读 `recall()` 脱离写队列（SQLite WAL 并发读，冷重建走单飞初始化）；目录缺失报 `BOT_WORKSPACE_UNAVAILABLE`，权限/I/O 异常显式透传。
- 首轮快照（`buildWarmMemorySnapshotSections`）先同步组装本地工作台、`.bot/MEMORY.md`、专题与近期交接，后台异步对账，对 `recall()` 设 `2500ms` 超时 fail-open。
- 缺失或旧版 `.bot/index.db` 时走临时库 + `rename` 原子重建。手改 `.bot/MEMORY.md` 按 `index_meta` 基线哈希与 ID 双向对账入账本并回填锚点，抑制自写回声。
- `atomicWriteUtf8` 写临时文件后循环写满、`fsyncSync`、原子 `rename` 并尽力 `fsync` 父目录。

### 来源分级与一键撤销

- `BotMemoryLedgerRecord` 与 `.bot/index.db`（schema v5）记录 `sourceType`、`principal`、`trustLevel`、`slotKey`、`validUntilMs` 与 `lastOpId`。
- `POST /api/bots/:botId/memory/ops/:opId/undo` 执行纯追加补偿事件：撤销 `upsert` → `invalidate`；撤销替换 → 单事件作废新值并恢复旧值（若旧值已过期则保留过期时间且不回写 `.bot/MEMORY.md` 复活为永久记忆）；撤销 `invalidate` → 分配新 `recordId` 恢复；手改 `.bot/MEMORY.md` 触发替换或冷对账时继承原记录的 `slotKey` 与 `validUntilMs`。

### 混合索引与向量检索（默认关闭）

- Markdown 与账本先在各自语料的 tier/category 范围内做全词匹配（AND），无命中才回退任一词（OR）；两者共享筛选策略，不共享语料权重或向量候选上限。账本召回排除失效记录，历史查阅可显式包含。
- 无 UI 配置且未设 `CLOUDCLI_BOT_EMBEDDING_URL` + `MODEL` 时返回 `enabled: false, source: 'none'`，完全跳过向量计算，仅跑 FTS5。
- 启用 Embedding 后，账本与 Markdown 切片双路共用内部 `rankRowsByVectorCosine` 与 `fuseFtsAndVectorRrf` 辅助函数做余弦过滤与 RRF 融合；单次 `recall()` 只算一次 query 向量。
- 探测失败单次快速降级 FTS5；嵌入按 32 条切批串行发送。设置页「Bots → 检索与知识库」（`/api/bots/settings/embedding*`）热生效并覆盖环境变量；`clearApiKey` 阻止同源回退 env Key。

### 外部知识库

- Bot 通过 `BotExternalMemoryProvider` 召回外部记忆和读取原文。未配置 provider 时，外部召回返回空列表，外部原文读取返回 `null`。 provider 遇到不归自己处理的 URI 时返回 `null`，让下一个 provider 尝试。归属自己的 URI 仍按各自规则校验。
- `CLOUDCLI_BOT_QMD_URL` 启用内置只读 QMD provider，例如 `http://127.0.0.1:8181`。provider 直接调用 QMD 的 `POST /query` 检索和 `POST /mcp` 的 `get` 读取 `qmd://` 文档。`CLOUDCLI_BOT_QMD_{COLLECTIONS,SEARCH_MODE,TIMEOUT_MS,SCORE_DISCOUNT,API_KEY}` 可配置集合、检索模式、超时、分数折扣和上游凭据。
- 外部召回采用独立子超时（默认 `600ms`，可由 `provider.recallTimeoutMs` 覆盖）。超时或故障时保留本地命中。外部结果带 `external-ref` 和来源标注。
- `GET /api/bots/settings/external-memory` 返回脱敏的 QMD 配置，`POST /api/bots/settings/external-memory/test` 执行实时检索探测。

## 会话上下文

- 首轮交互、工作台复查、定时任务和执行回调共用工作台、核心长期记忆、近期交接和与当前输入相关的长期记忆；召回时排除已出现在核心记忆中的内容。
- 交互续轮按需召回，复查、定时执行与回调每次刷新。
- 人设来自 `.bot/AGENTS.md` 并以 `<bot_persona source=".bot/AGENTS.md">` 内联注入；项目根 `AGENTS.md` 只读参与查重与梦境防抄录，不被 Bot 改写。
- 原生系统提示引擎（Claude `systemPrompt` append、Codex `developerInstructions`、Antigravity ACP `_meta.antigravity.systemPrompt.append`、OpenCode `cloudcli-bot` 指令条目）经 `options.botSystemPrompt` 冻结纯静态 L0 于 `sessions.bot_l0_snapshot`（`/clear` 后刷新）。
- ZCode 交互首轮、各引擎续轮联想（`mode=recall`：`1200ms` 硬超时、去重、`score >= 0.50`）与定时/回调唤醒（`mode=wakeup`）附加 `[CloudCLI Bot Context]` 信封。
- `.bot/MEMORY.md` 采用渐进加载（≤1200 字全量，超出切为章节大纲）并附 `.bot/knowledge/*.md` 目录；`server/shared/bot-context-envelope.ts` 在出站、历史读取与标题提取边界统一剥离为 `NormalizedMessage.botContextBadge`。
- 后台整理仅使用增量对话及相关记忆，不把旧交接再次当作新事实。

## 运行时、MCP 与 REST 契约

- **MCP `/mcp/bots`**：挂载于通用 `/api` 鉴权外（`parsePublicBody` 1MB），仅接受本机非浏览器直连；使用绑定 `(botId, sessionId, generation)` 的内存态 Bearer 令牌与三合一忙态校验。
- `cloudcli-bot` 仅在活跃 Bot 会话动态注入（经 `cloudcli bots-mcp` stdio 桥转发），不写全局引擎配置；在 Claude / ZCode / Antigravity 自动放行。

| 受管 MCP 工具（严格入参，禁传 `botId`/令牌） | 能力与边界 |
| --- | --- |
| `bot_agenda` | 维护工作台议程（`list`/`upsert`/`resolve`/`dispatch`；`waiting_user` 默认开启提醒，`dispatch` 排队触发主会话按 Bot 默认权限自动推进；禁改复查总开关） |
| `bot_state_get` / `bot_state_patch` | 读写 `auth.db` 工作台摘要（`2048B` 上限，支持 CAS；单向导出 `.bot/STATE.md`） |
| `bot_memory_recall` | 按需检索 `semantic` 记忆与外部知识库 |
| `bot_memory_read` | 只读分段读取 `.bot/MEMORY.md`、`.bot/knowledge/<slug>.md`、`memory-archive` 及外部知识库文档（如 `qmd://` 或自定义 URI） |
| `bot_memory_retain` | 仅写 `semantic`（`importance` 4/5），剥离日记日期，硬规则拦截 `/tmp/`、串任务清理、报错日志与一次性提醒；支持可选 `slotKey`（同槽位自动替换旧记录）与 `validUntil`（到期自动失效）；`importance=5` 直通 `.bot/MEMORY.md`，`importance=4` 先入候选观察池并在跨会话复现 2 次时自动晋升 |
| `bot_memory_invalidate` | 标记记忆失效（含本地 tombstone 屏蔽外部命中） |
| `bot_profile_propose` | 生成人设变更提案供前端确认 |

| REST 端点组（`/api/bots`，JWT + `parseAuthenticatedBody`） | 主要能力 |
| --- | --- |
| CRUD 与生命周期 | `GET/POST /`、`GET/PUT/DELETE /:botId`（仅删已归档 Bot，默认保留 `.bot/`，`cleanWorkspaceMeta=true` 才删）、`PATCH /:botId/working-state`、`POST /:botId/{resume,archive}`、`GET/POST /:botId/sessions` |
| 记忆与知识库 | `GET /:botId/memory`（默认 `semantic`，默认过滤失效与已过期记录；支持 `includeInvalidated` 与 `includeExpired` 布尔查询参数，附召回命中统计）、`GET /:botId/memory/candidates`、`POST /:botId/memory/candidates/:candidateId/{promote,dismiss}`、`POST /:botId/memory/rebuild`、`POST /:botId/memory/:recordId/invalidate`、`POST /:botId/memory/ops/:opId/undo`、`GET /:botId/knowledge[/:slug]` |
| 梦境、议程与动态 | `POST /:botId/memory/dream`、`POST /:botId/memory/dream/proposal/{apply,dismiss}`、`GET /:botId/agenda`、`PUT /:botId/agenda/settings`、`GET/PUT /:botId/automation`、`GET /:botId/activity` |
| 全局设置与遥测 | `/settings/embedding*`、`/settings/consolidation`、`GET /settings/external-memory`、`POST /settings/external-memory/test`、`GET /metrics`（`days=7|30|90`，可选 `botId`；本地只读聚合，5s 内存微批刷盘 fail-open） |

- **文件监听与生命周期钩子**：`botsRuntime.startup()` 仅监听 `.bot/{AGENTS,MEMORY}.md`（`.bot/STATE.md` 为只读导出不监听），变更推送 `bots_changed` WS 帧；通过组合根钩子接入会话互斥、定时任务二次校验、归档/强删清理。
- **Fail-Closed 与单飞租约**：`session.bot_id` 非空但未注册 `botSessionTurnHook` 时返回 `BOT_RUNTIME_UNAVAILABLE`；`bot-run-registry` 维护单飞租约看门狗（默认空闲 30 分钟、硬上限 2 小时，可通过 `CLOUDCLI_BOT_LEASE_{IDLE,MAX}_MS` 覆盖），超时自动释放并吊销令牌、中止僵尸会话。

## 工作台议程、自主复查、标题与后台整理

### 议程、自主复查与两段式自动推进

- 自主复查默认关闭，可在工作台顶栏或 Bot 配置页按 Bot 开关并配置：免打扰时段（默认 `22:00–08:00`）、每日复查上限（默认 `12`，范围 `1–48`）、允许自动推进（`action_enabled`，默认开启）、每日推进上限（`max_daily_actions`，默认 `6`，范围 `1–24`）、议程通知总开关（`notify_enabled`，默认开启）、同步推 IM（`notify_im`，默认开启）、待拍板复提醒间隔（`waiting_remind_interval_hours`，默认 `8` 小时，范围 `1–72`）、最多提醒次数（`waiting_max_reminders`，默认 `2` 次，范围 `0–5`）与复查模型（`agenda_model_mode`：`follow_global` / `bot_default` / `custom`，默认 `follow_global`）。
- `resolve` 支持 `completed`、`dropped` 与 `dismissed`（误建/串任务清理，不留记忆）；`dropped` 不再无条件写长期记忆，而是通过工作台上下文自动注入近 14 天已否决待办防复发，仅在显式提供且通过卫生校验的 `decisionFact` 时才写入长期决策记忆。
- **两段式执行（轻量哨兵 + 主脑正常会话）**：
  - 第一段（只读哨兵）：到期项（含 `active` 与 `waiting_user`）合并至专用复用会话（7 天轮转；切 `provider` 时立即归档轮换，同 `provider` 改 `model`/`effort` 时同步更新复用会话），经 `runDetachedChatTurn` 降权为真只读（`plan` 或 Codex `read-only` 沙盒）并启用 `autoDenyPermissionRequests: true`。
  - 第二段（主脑推进）：哨兵发现需动手推进时调用 `bot_agenda({ action: "dispatch", id, reason, suggestedPlan })` 写入待派发队列并先释放哨兵租约；随后 `drainPendingAgendaActions` 独立领取单飞租约，按该 Bot 默认引擎、默认模型、默认推理强度与默认权限（`bot.permissionMode`）新开正常 Bot 会话（标题 `[自动推进] <议程标题>`）执行。主脑会话开启 `suppressNotifications: true` 仅抑制泛泛的 `run.stopped`/`run.failed`（保留审批卡通知），结果汇报统一收口至议程通知。设单事项最多 3 次与单 Bot 每日上限防循环，并禁止主脑递归 `dispatch`。
- **待拍板提醒与多通道推送**：新建或首次切入 `waiting_user` 默认 `notify=true` 并自动排定 `waiting_remind_interval_hours` 后复查；待拍板到期后先由哨兵核实（若已解决直接自动 `completed` 结项不催办），仍在待拍板则按间隔再提醒至上限次（默认 2 次），达到上限后自动转入静默复查不再打扰。通知关闭（`notify_enabled=0`）时后台照常静默检查与推进；开启时在非免打扰时段同步投递 Desktop/Web Push 及经 `server/index.ts` 注入的 IM 主动通知（见 [im-channels.md](./im-channels.md)）。
- 提示词将议程 JSON 隔离于随机 `nonce` 的 `<agenda_items_data>` / `<agenda_action_data>` 边界内；运行中关闭开关会主动 `abortSessionRun`，不计失败次数并记 `preempted`。
- 支持忙时退让、5/15/60 分钟退避熔断与免打扰通知重试，复查与主脑推进结论、耗时与配额触顶记入 `.bot/activity.jsonl`。

### 自动标题（`BotTitleGenerator`）

- 交互首轮同步以剥离信封后的首句写入回落标题（`source='content'`）。
- 后台经 `resolveBotBackgroundEngine` 统一解析（优先全局 `overrides.title_generation`，其次全局默认后台引擎，最后回落 Bot 主引擎；继承共享默认时 `effort` 保持 `low`），调用 `runEphemeralAgentPrompt` 生成短标题并写入 `source='ai'`；高优先级保护规则防止被 `engine`/`content` 覆盖。

### 增量整理（`BotAutoConsolidator`）

- 按 `sessionId` 维护 5 分钟空闲队列，在空闲、`/clear`、IM `/new`、定时轮转、上下文压缩完成时触发（跳过压缩噪声与纯 `/compact`，压缩后重置去重集）。
- 经 `runEphemeralAgentPrompt` 按留头保尾双窗口分别判断未完交接（仅写 `.bot/episodes/`）、工作台与长期事实（附用户近期撤销/标失效反面样例）；工具输出标 `[UNTRUSTED OUTPUT]`，`importance=5` 高确信规则直通 `.bot/MEMORY.md`，`importance=4` 常规推断先入 `.bot/memory-candidates.json` 候选观察池（跨会话复现 2 次自动晋升），正则兜底降级为 `untrusted_fallback` 禁写 `.bot/MEMORY.md`。
- 遇忙碌或前台抢占重新排队不计失败；提取失败与其余异常分别累计，连续 3 次异常停重试；通过同步 `preempt`、每步代次复核与工作台 CAS 保证零脏写且绝不改写 `AGENTS.md`。

### 梦境整理（`BotMemoryDreamService`）

- 收集只读 `AGENTS.md`、完整 `MEMORY.md`（附每条来源、年龄、重要度与召回命中次数）、`.bot/memory-candidates.json` 待观察候选、用户近期手动撤销反例、`.bot/knowledge/*.md`、近期 `episodes/`、近 14 天已结项议程及 Markdown 清单并计算输入指纹。
- 按单 Bot `dream_model_mode`（`follow_consolidation` / `bot_default` 继承前台时 effort 封顶 `medium`；`custom` 严格尊重用户所选 `high`/`xhigh`/`max` 并将超时自动放宽至 `150s`）无工具生成计划：执行 30 天反事实价值重审与主动淘汰、N 合 1 知识提炼、候选晋升/忽略、拆分专题笔记、防 1-to-1 润色洗白护栏、清理过期交接并刷 `.bot/index.db`。
- 定时调度按单 Bot 窗口（默认关闭、`04:00–06:00`）、空闲 ≥30 分钟、20 小时冷却与脏度门控驱动，多 Bot 串行轮询前独立复核实时窗口与总开关。
- 落盘前自动备份至 `.bot/dream-backups/`（滚动 5 份）；硬性拒绝清空 ≥3 条或删减 >75%（≥4 条时）核心记忆（`422 BOT_DREAM_SAFETY_REJECTED`）。
- 高危变更（删专题、核心大幅变动、批量清理 ≥3 份非空交接）暂存 `.bot/dream-proposal.json`（`pending_review`，附计划淘汰条目与晋升候选预览），审阅后应用（校验指纹防过期 `409 BOT_DREAM_PROPOSAL_STALE`）或驳回。
- 账本提交前中断自动回滚新建专题；提交后中断把待删旧专题记入 `pendingDeleteSlugs` 下次安全补删；前台抢占取消待写操作，保留已提交改动。

### 自动整理的写入边界

- 普通问答、一次性比较和已完成无后续的任务留在历史；仅对确需续办的任务、阻塞或待决选择写交接。
- 切换旧会话提取失败先重试，不推进游标；定时轮转允许即时兜底；清空标记不参与提取，补写旧批次成功后新消息另起计数。
- 工作台复查保留因摘要上限未出现的事项和复查时间，仅真实变更才计更新；未知返回走失败重试。
- 梦境整理仅改写完整读过且未变化的专题；新记忆被拒时停止后续作废；清理非空交接保留最近 1 天记录，未确认结项的至少保留 3 天；备份轮转不沿软链接越界。

## 前端模块（`src/modules/bots/`）

各 Bot 面板用 `useBotChangeRefresh` 订阅当前 Bot 的变更；无 Bot ID 的变更广播给所有已启用的面板。议程读取产生的 `agenda_read` 不触发议程自刷新。全局设置与 Bot 自动化使用 `src/shared/utils.ts` 中同一份后台模型选择规则；切换模型只保留新模型显式支持的推理档位。

- **共享契约与缓存**：类型与常量收口于 `src/shared/types.ts` 与 `src/shared/constants.ts`，API 收口于 `src/shared/api.ts`（`api.bots.*`、`api.imChannels.*`）；`useBotsList` 提供按 `projectPath + includeArchived` 键控的 SWR 缓存，账号变更/失效时清空。
- **侧栏与聊天工作台**：`SidebarBotsList` 展示工作区卡片与 `agendaUnread` 徽章；`BotSessionBar` 提供身份、权限上限、归档/恢复/删除与配置入口；`BotMemoryPanel` 为三标签停靠面板（窄屏抽屉）：「工作台」（只读议程与自主复查开关）、「长期记忆」（梦境卡与含待淘汰/晋升明细的提案审阅、专题与冷归档查阅、待观察候选晋升/忽略区、搜索筛选、来源/槽位/有效期/已过期/召回命中徽章、按 `opId` 撤销与重建索引）、「动态」（7 天 token/费用汇总与筛选时间线）。`MessageComponent` 与 `BotReplyAvatarHeader` 展示 `botContextBadge` 与回合级查阅徽章。
- **配置弹窗与全局设置**：`BotFormModal` 编辑态含「基本与人设 / 自动化与记忆 / IM 连接」三标签（`BotAutomationTab` 配梦境与自主复查，`BotImChannelsTab` 与 `WeixinLoginCard` 配 Slack/微信，见 [im-channels.md](./im-channels.md)）；`BotDeleteConfirmDialog` 区分默认保留 `.bot/` 与勾选删除；全局「Bots」设置页（`BotMemorySettingsTab`）拆为「后台模型」与「检索与知识库」双子 Tab，后者含 Embedding 与 QMD 状态探测卡（`BotExternalMemorySection`）。
