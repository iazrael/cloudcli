# 多实例 Bot 工作流与可插拔记忆
> 状态：已批准 · 基准：553a52f7 / 2026-12-20

## 1. 目标与 V1 最小闭环边界

在现有聊天运行时、定时任务（`server/modules/scheduled-jobs/`）与编排能力（`server/modules/execution/`）之上，构建面向项目目录的**多实例 Bot 模块（`server/modules/bots/` 与 `src/modules/bots/`）**，解决同一项目下养多个专职助手、以及新开会话或定时轮转后“断片失忆”的问题。

### V1 最小闭环包含什么

1. **同目录多 Bot 实体**：同一 `project_path` 下可创建多个独立 Bot，各自持有身份与 SOP 说明（L0 `soul_prompt`）、默认引擎/模型/推理强度/权限档位、定长工作台（L1 `working_state_json`，上限 2048 Bytes）以及独立记忆命名空间。
2. **零外部依赖的分层记忆与可插拔契约**：
   - 本地追加账本 `~/.cloudcli/bots/<botId>/ledger.jsonl` 作为中长期记忆唯一原件（L2 情景观察 `episodic` / L3 长期规则与偏好 `semantic`）。
   - 底层定义 `BotMemoryAdapter` 契约，**V1 只实现进程内 `SqliteFtsMemoryAdapter`**（复用仓库现有 `better-sqlite3` + SQLite 原生 `FTS5` BM25 + 时间/重要度加权），零新原生依赖、零本地小模型前置要求，所有环境开箱即用。
   - **写入方式**：V1 不引入后台小模型自动提炼，由 Bot 主模型在回合内通过 4 个精简 MCP 工具主动读写工作台和记忆；用户可在 UI 审阅账本、按来源 `sessionId` 回溯上下文，并一键标记跑偏条目失效。
3. **仅 Bot 会话动态注入 MCP，零污染普通会话**：不向 6 家引擎的全局 `user` MCP 配置写入 `cloudcli-bot`，只在绑定了 `bot_id` 的会话启动引擎时按会话动态注入；普通无 `bot_id` 会话和终端直接启动的 CLI 完全不受影响。
4. **停用即停定时任务、数据全量保留**：停用或归档 Bot 时自动停用关联的 `scheduled_jobs`（`enabled = 0`），保留历史 `sessions` 绑定、`scheduled_jobs` 记录及 `~/.cloudcli/bots/<botId>/` 账本原件，不物理删数据。

### V1 明确不做（延后至 V2+ 按需演进）

- **不做外部向量/容器驱动**：暂不接入 `hindsight`（OrbStack / 外置 SSD）与 `sqlite-vec`（需要额外 Embedding 服务与原生扩展构建白名单）。V1 仅保留 `BotMemoryAdapter` 契约与 `rebuildFromLedger` 接口，后续按需外挂。
- **不做后台小模型异步提炼队列**：不引入宿主机 Ollama / oMLX 前置依赖，避免弱模型总结强模型回合导致降智与幻觉扩散。若 V2 新增可选后台提炼，在未配置算力时也必须降级为当前的「Bot 主动调 MCP 维护」模式。
- **不做服务端工作流状态机（`bot_workflow_runs`）**：V1 直接把 SOP 步骤写在 L0 `soul_prompt` 中，配合 L1 `working_state` 与已有 `cloudcli-execution` 运行，避免半确定性状态机卡死与并发隔离问题。
- **不做睡眠期自动生成 `skills/` 与 `scripts/` 审批系统**：复用 CloudCLI 既有的 `skills` 体系与项目内受版本控制的脚本，不在 Git 仓外维护第二套待审脚本流水线。
- **不做 LLM 流量代理**：服务端继续只做引擎宿主，不拦截各引擎发往模型供应商的底层 HTTP 请求。

---

## 2. 独立前置需求（可先于主模块独立合并）

在动手写 `server/modules/bots/` 之前，先落地以下 5 项独立、无业务耦合的前置改动（已按源码核实文件与边界，可并行在独立 worktree 执行并合入 `main`）：

| 编号 | 分支建议 | 目标与核实依据 | 主要改动范围 | 验收方式 |
| --- | --- | --- | --- | --- |
| **P1** | `fix/mcp-stdio-forward-frame` | **已完成（`e3746f23`）**：修复 `server/shared/mcp-stdio.ts` 中 `forward` 分支把完整 JSON-RPC 响应再套一层 `sendResult` 的缺陷，并消除缺 `.env` 时的噪声输出 | `server/shared/mcp-stdio.ts`、`server/load-env.ts` + 单测 | 已合入 `main` |
| **P2** | `feat/db-sqlite-wal-busy-timeout` | **已完成（`27c00a2c`）**：为非 `:memory:` 连接启用 `PRAGMA journal_mode = WAL`（失败打 warn 降级），全连接启用 `PRAGMA busy_timeout = 5000` | `server/modules/database/connection.ts` + `connection.test.ts` | 已合入 `main` |
| **P3** | `feat/codex-shell-env-exclude` | **已完成（`62510502`）**：常驻与短连接路径统一合并用户原有 `exclude` 并追加可扩展列表 `MANAGED_SESSION_SHELL_ENV_EXCLUDES`（含 `CLOUDCLI_EXECUTION_SESSION`） | `server/modules/providers/list/codex/codex-runtime.provider.ts` + `codex-runtime.test.ts` | 已合入 `main` |
| **P4** | `feat/scheduled-jobs-bot-hooks` | **已完成（`f169ea33`）**：`rotateReuseSessionIfDue` 补齐 `permission_mode` 继承，并导出组合根钩子 `setScheduledJobRotationHook` / `ScheduledJobRotationEvent` | `server/modules/scheduled-jobs/services/scheduled-job-dispatcher.service.ts`、`index.ts` + `scheduled-jobs.test.ts` | 已合入 `main` |
| **P5** | `feat/zcode-session-mcp-extensible` | **已完成（`194be2d7`）**：抽出纯函数 `buildZCodeSessionMcpPayload`，支持按会话追加 `ZCodeSessionExtraMcpServer`（stdio/http）并保留原有用户 MCP 与 `cloudcli-execution` 身份盖戳 | `server/modules/providers/list/zcode/zcode-runtime.provider.ts` + `zcode-session-mcp.test.ts` | 已合入 `main` |

> **实施前还需 1 次轻量探针**：在主模块进入阶段 2 前，对本机 `agy acp` 跑一次 `session/new` / `session/load` 传入 `mcpServers` 的真机探针，确认 stdio 条目字段格式及与 `~/.gemini/antigravity/mcp_config.json` 是合并还是覆盖（或确认统一采用已验证过的 `type: 'http'` 直连本机 `/mcp/bots`）。

---

## 3. 总体架构与模块边界

```mermaid
flowchart TB
  subgraph UI["前端: src/modules/bots/ & sidebar / chat"]
    BOT_LIST["项目下 Bot 列表 / 创建与编辑弹窗（Soul、引擎、权限、启停）"]
    BOT_DRAWER["会话头 Bot 徽章 + 工作台（L1）与记忆账本（L2/L3）双栏抽屉"]
  end

  subgraph Core["新增后端模块: server/modules/bots/（仅经 index.ts 暴露）"]
    SVC["bots.service<br/>Bot CRUD / 停用级联停定时任务 / L1 工作台 2KB 原子补丁"]
    CTX["bot-context.service<br/>会话系统级指令快照 + 脱离唤醒轮上下文拼装"]
    MGR["bot-memory-manager.service<br/>ledger.jsonl 原件读写 + 失效标记 + 索引同步/重建"]
    AD_FTS["sqlite-fts-memory.adapter<br/>better-sqlite3 + FTS5 混合打分（实现 BotMemoryAdapter）"]
    MCP["bots-mcp.routes & bots-mcp-forward<br/>/mcp/bots（4 个 bot_* 工具，动态会话级注入）"]
  end

  subgraph Existing["既有模块接线（由 server/index.ts 组合根注入）"]
    DB["database: auth.db（bots 表 + sessions/scheduled_jobs.bot_id）"]
    WS["websocket: dispatchRun 解析 Bot 上下文与动态会话 MCP"]
    SJ["scheduled-jobs: 轮转钩子继承 bot_id 与停用联动"]
    PROV["providers: 4 家 Coordinator 引擎会话级动态 MCP 与系统指令透传"]
  end

  UI --> Core
  MCP --> SVC
  MCP --> MGR
  CTX --> SVC
  CTX --> MGR
  MGR --> AD_FTS
  Core --> DB
  WS -.组合根钩子.-> CTX
  WS -.组合根钩子.-> MCP
  SJ -.组合根钩子.-> SVC
  MCP -.会话级配置.-> PROV
```

### 模块边界规范

- 遵循 `$backend-module-standards`：后端收敛在 `server/modules/bots/`，跨模块只经各模块 `index.ts` barrel 访问；`websocket`、`scheduled-jobs`、`providers` 不反向静态导入 `bots`，全部接线在 `server/index.ts` 组合根完成；共享类型放 `server/shared/types.ts`（不建模块级 `types.ts` / `utils.ts`）。
- 遵循 `$frontend-module-standards`：前端放 `src/modules/bots/`，统一 `@/...` 别名与 `type` 定义，HTTP 请求收口至 `src/shared/api.ts`，新增可见文案配齐 `en` / `zh-CN` / `zh-TW` 三语 i18n。

---

## 4. 4 家 Coordinator 引擎接入方案（基于源码实锤）

Bot 主控会话对齐现有 `supportsCoordinator` 能力位（`claude`、`codex`、`zcode`、`antigravity` 支持；`opencode` 与 `cursor` 不作为 Bot 主控会话，但 `opencode` 仍可由 Bot 经 `cloudcli-execution` 作为 Worker 调度）。

### 4.1 按会话动态注入 `cloudcli-bot` MCP（不写全局 `user` 配置）

仅当当前会话在 `sessions` 表中存在非空 `bot_id` 且对应 Bot 处于 `active` 状态时，组合根向 `providerRuntimeService.run` 注入会话级动态 MCP 描述；普通会话不注入任何 `cloudcli-bot` 配置，也不拉起多余子进程：

| 引擎 | 会话级动态 MCP 注入通道（已核实） | 常驻进程复用处理 |
| --- | --- | --- |
| **Claude** | `claude-runtime.provider.ts` `prepareTurnInputs` 在 `sdkOptions.mcpServers` 副本上动态合并 `cloudcli-bot` 条目（不改 `~/.claude.json`） | `mcpServers` 已参与 `heldProcessCompatibilityKey`，同会话内容不变则正常复用常驻进程 |
| **Codex** | 复用现有 `cloudcli_task_run` 的连接级 `config['mcp_servers.cloudcli-bot']` + 每连接子进程 `env` + `shell_environment_policy.exclude`（不改 `~/.codex/config.toml`） | `codex-session-manager.ts` 复用判定纳入会话动态 MCP 指纹，确保变化时换代 |
| **ZCode** | 经前置 P5 扩展后的 `buildSessionMcpServers` 在保留用户现有 MCP 的基础上追加 `cloudcli-bot` 条目（`isolation: 'session'`），随 `session/create` 与 `session/resume` 下发 | 单例引擎按会话隔离连接 |
| **Antigravity** | `antigravity-acp-session-manager.ts` 在 `session/new` 与 `session/load` 的 `mcpServers` 参数中传入动态条目（具体采用 stdio 或本机 HTTP 经前置轻量探针最终定型） | `acquire()` 复用条件补充动态 MCP 指纹比对 |

> **鉴权与隔离**：`/mcp/bots` 挂在通用 `/api` 中间件之前，使用 `parsePublicBody`（1MB），仅接受本机直连非浏览器请求（无 `Origin` / 代理头），校验服务端内存态短期会话令牌（或受管桥接令牌 + `x-cloudcli-bot-session` 会话头）。服务端查 `sessionsDb.getSessionById(sessionId)`，仅在会话未归档、非 Worker、绑定了 `bot_id` 且对应 Bot 状态为 `active` 时放行（不强绑 `chatRunRegistry.isProcessing`，避免流式回合结束与工具调用边界出现短暂竞态误拒，隔离强度与 `cloudcli-execution` 一致），由服务端解析不可伪造的 `botId`。工具入参不出现 `botId` 或任何 token。

### 4.2 上下文注入策略（不破坏常驻、不脏标题与气泡）

按引擎能力分层注入，总预算控制在 **~800 Tokens 以内**（L0 精简角色/SOP + L1 `working_state` + 最近 3–5 条高权重 L2/L3 摘要 + 一句“按需使用 `bot_*` 工具读写状态与记忆”的指引）：

| 引擎 / 场景 | 注入通道 | 为什么不会破坏常驻或转录 |
| --- | --- | --- |
| **Claude** | `sdkOptions.systemPrompt = { type: 'preset', preset: 'claude_code', append: snapshot }` | **快照在会话首次起跑（及 `/clear` 后首轮）时固化，后续同会话轮次透传同一稳定快照或保持原值**，不触动 `heldProcessCompatibilityKey`，零污染用户消息、标题、编辑重发与导出 |
| **Codex** | `thread/start`（新会话首轮）与空闲 `thread/resume` 传入 `developerInstructions` | 原生系统指令通道，不进用户输入气泡，不影响 Codex 自动标题提取首句 |
| **ZCode / Antigravity（或无 systemPrompt 通道引擎）的交互首轮** | 仅在 `!session.provider_session_id`（含新会话首轮与清空上下文后首轮）附带固定起止标记的 `[CloudCLI Bot Context]` 信封 | **必须在适配器边界统一处理**：① 各家历史/实时归一化器剥离信封头为结构化 `botContextBadge`（或折叠元数据），不在前端写引擎分支；② 会话标题/首句摘要提取跳过该信封；③ 编辑第一条消息和复制原文只取信封后的用户真实输入 |
| **定时唤醒 / 编排回调（`runDetachedChatTurn`）** | 直接在任务提示词前附带紧凑 `[CloudCLI Bot Context]` 摘要 | 无人工输入框与编辑重发诉求，直接交付执行目标与最新 L1 工作台 |

> **边界规则**：`!session.provider_session_id` 在新会话首轮与 `/clear`（`detachProviderSession`）后均为真，两者都恰好需要重新加载一次 Bot 上下文快照；若首轮在拿到 `provider_session_id` 后、产生任何助手回复前即失败，用户在第二轮重试时按常规轮次处理，模型仍可通过 `bot_state_get` 随时拉回完整工作台。

---

## 5. 数据模型与磁盘布局

### 5.1 磁盘布局

```text
~/.cloudcli/
├── auth.db                          # 控制面：bots 表（L0 + L1）与既有表 bot_id 列（启用 WAL + busy_timeout）
└── bots/
    └── <botId>/
        ├── ledger.jsonl             # 唯一真相源：仅追加写的 L2/L3 记忆事件流（UTF-8 JSONL）
        └── index-fts/
            └── memory.db            # 派生索引：SqliteFtsMemoryAdapter 专用 SQLite（FTS5 + 账本字节游标，可删后一键重建）
```

> 所有控制面与账本索引默认落在 `~/.cloudcli/` 本机路径，不引入外置盘软链与离线裂脑复杂度；`memory.db` 是纯派生索引，损坏或升级 schema 时可随时从 `ledger.jsonl` 全量重建。

### 5.2 SQLite 表结构与增量迁移（对齐单用户数据模型）

与仓库现有 `projects` / `sessions` 保持一致：**业务数据归属项目目录而非某个登录用户**，不建 `user_id ... ON DELETE CASCADE` 外键，避免删除登录凭证误清项目 Bot。`schema.ts` 与 `migrations.ts` 同步更新：

```sql
-- 1. Bot 定义与 L0/L1 状态主表
CREATE TABLE IF NOT EXISTS bots (
    bot_id TEXT PRIMARY KEY NOT NULL,
    project_path TEXT NOT NULL,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    avatar TEXT,
    -- active | paused | archived
    status TEXT NOT NULL DEFAULT 'active',
    default_provider TEXT NOT NULL DEFAULT 'claude',
    default_model TEXT,
    default_effort TEXT,
    -- 默认采用免确认“始终允许”档位（bypassPermissions），既避免定时无人值守唤醒卡审批等待，
    -- 也避免 Bot 调 task_dispatch 派发 Worker 时触发 ORCHESTRATION_PERMISSION_ELEVATION_BLOCKED；
    -- 写入时按所选 default_provider 的 ProviderCapabilities.permissionModes 校验合法值（可切回 acceptEdits / default）
    permission_mode TEXT NOT NULL DEFAULT 'bypassPermissions',
    -- L0: 核心人格、职责边界与 SOP 说明（上限 8192 字符）
    soul_prompt TEXT NOT NULL DEFAULT '',
    -- L1: 定长短期工作台 JSON（序列化严格封顶 2048 Bytes，原地覆写）
    working_state_json TEXT NOT NULL DEFAULT '{"activeGoals":[],"blockers":[],"nextWakeupNote":""}',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(project_path, slug),
    FOREIGN KEY (project_path) REFERENCES projects(project_path) ON DELETE CASCADE ON UPDATE CASCADE
);

-- 2. 既有表增量列（migrations.ts 中经 addColumnToTableIfNotExists 幂等补齐）
-- sessions 新增 bot_id TEXT DEFAULT NULL
--   (已核实 sessionsDb.createSession / assignProviderSessionId 只更新同步列，不会覆盖 bot_id)
-- scheduled_jobs 新增 bot_id TEXT DEFAULT NULL

CREATE INDEX IF NOT EXISTS idx_bots_project_status ON bots(project_path, status);
CREATE INDEX IF NOT EXISTS idx_sessions_bot_updated ON sessions(bot_id, updated_at) WHERE bot_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_scheduled_jobs_bot ON scheduled_jobs(bot_id) WHERE bot_id IS NOT NULL;
```

### 5.3 停用 / 归档与数据保留策略

- **停用（`status = 'paused'`）或归档（`status = 'archived'`，前端“删除/归档”走此路径）**：
  1. 在同一事务中把 `bots.status` 更新为 `paused` 或 `archived`；
  2. 将所有 `scheduled_jobs.bot_id = ? AND enabled = 1` 的定时任务自动置为 `enabled = 0`（并广播 `scheduled_jobs_changed`），保证停用 Bot 后不再触发任何定时唤醒；
  3. **保留全部历史数据**：不清空 `sessions.bot_id`、不删除 `scheduled_jobs` 记录、不物理删除 `~/.cloudcli/bots/<botId>/` 下的 `ledger.jsonl`；历史对话与记忆账本仍可只读查看，重新启用后可恢复使用（停用的定时任务由用户按需手动重开，避免意外自动狂跑）。

### 5.4 核心类型与 `BotMemoryAdapter` 可插拔契约

```typescript
export type BotMemoryTier = 'episodic' | 'semantic';

export type BotMemoryCategory =
  | 'observation'
  | 'experience'
  | 'decision'
  | 'preference';

export type BotWorkingState = {
  activeGoals: string[];
  blockers: string[];
  nextWakeupNote: string;
};

export type BotMemoryLedgerRecord = {
  recordId: string;
  botId: string;
  op: 'upsert' | 'invalidate';
  tier: BotMemoryTier;
  category: BotMemoryCategory;
  content: string;
  importance: 1 | 2 | 3 | 4 | 5;
  tags: string[];
  /** Automatically stamped by server from the active session (clickable in UI for audit). */
  sourceSessionId?: string;
  /** Optional trigger condition / applicability note for semantic rules. */
  whenCondition?: string;
  /** Optional objective reference (command/test/commit note) for human review. */
  evidenceNote?: string;
  supersededByRecordId?: string;
  recordedAtMs: number;
};

export type BotMemoryRecallInput = {
  botId: string;
  query: string;
  tiers?: BotMemoryTier[];
  categories?: BotMemoryCategory[];
  limit?: number;
  nowMs: number;
};

export type BotMemoryRecallHit = {
  recordId: string;
  tier: BotMemoryTier;
  category: BotMemoryCategory;
  content: string;
  importance: number;
  score: number;
  sourceSessionId?: string;
  whenCondition?: string;
  evidenceNote?: string;
  recordedAtMs: number;
};

export type BotMemoryAdapter = {
  readonly driver: 'sqlite-fts';
  indexRecords(botId: string, records: BotMemoryLedgerRecord[]): Promise<void>;
  recall(input: BotMemoryRecallInput): Promise<BotMemoryRecallHit[]>;
  rebuildFromLedger(botId: string, records: AsyncIterable<BotMemoryLedgerRecord>): Promise<{ indexedCount: number }>;
};
```

> **对证据归因的务实设计**：服务端自动把当前真实的 `sourceSessionId` 盖戳到每条记录上（模型不可伪造），写入非 `preference` 的 `semantic` 记录时提示模型补充简短 `whenCondition` 与 `evidenceNote`，供用户在 UI 抽屉点击跳转原会话核验并一键标失效——不寄望于纯字符串必填校验就能“防住 LLM 幻觉”。

---

## 6. 受管 MCP（`cloudcli-bot`）与生命周期联动

### 6.1 4 个精简 MCP 工具（`/mcp/bots`）

1. `bot_state_get`：返回当前 Bot 的名称、L0 `soul_prompt`、最新 L1 `working_state` 与最近 5 条活跃记忆摘要。
2. `bot_state_patch`：原地合并更新 `activeGoals` / `blockers` / `nextWakeupNote`（服务端强制校验序列化体积 `<= 2048` Bytes，并做字段白名单清洗）。
3. `bot_memory_recall`：按关键词、分层（`episodic` / `semantic`）与类别检索本 Bot 的未失效记忆（FTS5 BM25 + 时间衰减 + 重要度融合排序，支持无关键词时按最新高权重回落）。
4. `bot_memory_retain`：追加一条记忆到 `ledger.jsonl` 并同步索引；支持传 `supersedesRecordId` 在一次操作中使旧记忆失效（更新结论/纠偏），自动绑定当前 `sourceSessionId`。

### 6.2 定时任务与轮转 / 新建会话联动

- 为 Bot 创建定时任务时写入 `scheduled_jobs.bot_id`（默认推荐 `session_mode = 'reuse'` + `rotate_after_days = 7`，同时支持 `session_mode = 'new'`），继续遵守“会话忙时记 `skipped`、永不抢断在跑回合”的既有契约；若触发时关联 Bot 状态已非 `active`，直接记 `skipped` 跳过。
- **全路径覆盖 `bot_id` 与运行参数继承**（覆盖 `reuse` 满龄轮转、`new` 每次新建、以及原绑定会话被手动删除后的回退新建）：
  1. `reuse` 满龄轮转：借助前置 **P4** 的 `setScheduledJobRotationHook`，新会话继承原会话的 `bot_id`、`model`、`effort`、`permission_mode`；
  2. `new` 模式或原绑定会话缺失：`resolveRunSession` 新建运行会话后，只要 `job.bot_id` 非空，立即通过组合根注册的会话初始化钩子（或数据库层关联查询）将 `sessions.bot_id` 设为 `job.bot_id`，并按「任务显式选项 -> 上次运行会话 -> Bot 默认 `default_model` / `default_effort` / `permission_mode`」顺序写入会话参数，确保 `runDetachedChatTurn` 起跑时不会漏掉 `cloudcli-bot` 动态 MCP 与免审批权限；
  3. 新会话首次运行由 `bot-context.service` 自动注入最新 L0 + L1 工作台 + 近期关键记忆，自然接续前序进度，无需额外后台提炼队列。

---

## 7. REST API 与前端最小可用体验

### 7.1 REST 路由（`/api/bots`，挂在 `authenticateToken` + `parseAuthenticatedBody` 之后）

- `GET /api/bots?projectPath=&includeArchived=`：列出项目下的 Bot（含状态、L1 主线目标摘要、关联定时任务数）。
- `POST /api/bots`、`PUT /api/bots/:botId`：创建与更新 Bot（名称、slug、avatar、默认引擎/模型/推理强度/权限、L0 `soul_prompt`、L1 `working_state`）。
- `POST /api/bots/:botId/pause`、`POST /api/bots/:botId/resume`、`POST /api/bots/:botId/archive`：状态流转；`pause` 与 `archive` 同事务停用关联 `scheduled_jobs` 并保留全部数据。
- `POST /api/bots/:botId/sessions`：按该 Bot 默认引擎、模型、推理强度与权限档位创建绑定会话（或返回最近活跃的未归档绑定会话）。
- `GET /api/bots/:botId/memory`、`POST /api/bots/:botId/memory/:recordId/invalidate`、`POST /api/bots/:botId/memory/rebuild`：分页查看账本记录、人工一键失效、从 `ledger.jsonl` 重建 FTS5 索引。

### 7.2 前端体验（最小侵入）

- **项目工作区入口**：在项目工作区增加「Bots」标签页或侧栏折叠组，展示当前项目的 Bot 卡片（名称、状态徽章、当前主线目标一句话、快捷「对话」「停用/启用」「配置」按钮）。
- **对话无缝融合**：打开 Bot 会话复用现有 `ChatInterface`，仅在会话头部展示所属 Bot 徽章与「工作台与记忆」抽屉按钮；已归档/停用 Bot 的历史会话照常可读，但明确提示当前 Bot 已停用。
- **双栏管理抽屉**：
  - 「工作台（L1）」：直接查看与手动编辑 `activeGoals`、`blockers`、`nextWakeupNote`（实时展示 2KB 占用进度条）。
  - 「记忆账本（L2/L3）」：支持按关键词/层级筛选，展示来源会话可点击跳转链接、`whenCondition` / `evidenceNote`，支持一键标记“失效”与“重建索引”。

---

## 8. 实施批次与验收清单

### 实施顺序

1. **前置批次（P1–P5，并行独立落地并合并 `main`）**：见第 2 节表格。
2. **主批次 1 — 数据层、账本与 FTS5 检索内核**：
   - `schema.ts` + `migrations.ts` + `bots.db.ts`；`bots.service.ts`（含停用级联停定时任务与 2KB 工作台校验）。
   - `ledger.jsonl` 追加读写器 + `sqlite-fts-memory.adapter.ts` + `bot-memory-manager.service.ts`（含 `rebuildFromLedger`）。
   - 单测覆盖：`ledger` 追加/失效过滤、FTS5 中文与英文分词检索、删库重建一致性、2KB 校验、停用级联停定时任务且保留数据。
3. **主批次 2 — `/mcp/bots`、按会话动态 MCP 注入与上下文装配**：
   - 先跑 1 次 `agy acp` `mcpServers` 真机探针定型 Antigravity 动态注入格式。
   - 实现 `/mcp/bots`（4 工具）+ `cloudcli bots-mcp` stdio 桥 + 4 家引擎按会话动态注入与复用键更新 + 系统级/首轮上下文注入与信封剥离。
   - 组合根 `server/index.ts` 接入 `websocket` 与 `scheduled-jobs` 轮转钩子。
   - 单测覆盖：非 Bot / 归档 / Worker / 伪造或缺失令牌 / 已停用 Bot 会话拒访、同项目多 Bot 隔离、普通会话零注入、定时任务在 `reuse` 轮转与 `new` 新建（含原绑定会话被删回退）两条路径下均继承 `bot_id` 与 Bot 默认 `permission_mode`、非 `active` Bot 定时触发自动 `skipped`、清上下文 `/clear` 后首轮重注、标题提取不被信封污染。
4. **主批次 3 — REST API、前端 Bot 面板与核心文档同步**：
   - `/api/bots` 路由 + `src/modules/bots/`（Bot 列表、创建/编辑弹窗、会话头徽章、工作台与账本双栏抽屉、三语 i18n）。
   - 同步更新 `docs/core/{overview,providers,chat,frontend}.md` 与 `docs/README.md`，并在主批次完成后运行 `npm test`、`npm run test:client`、`npm run typecheck`、`npm run lint`、`npm run build`。

### 风险与缓解

| 风险 | 缓解措施 |
| --- | --- |
| Antigravity ACP 对动态 stdio `mcpServers` 格式或覆盖行为与预期不符 | 批次 2 前置跑真机探针；若 stdio 存在覆盖或格式限制，Antigravity 直接走已验证过的 `type: 'http'` 直连本机 `/mcp/bots` |
| FTS5 默认 tokenizer（`unicode61`）对无空格中文长句召回偏弱 | 在 `SqliteFtsMemoryAdapter` 中对中文检索使用 `trigram` 虚拟表或基于字符 2-gram 预分词写入 FTS5 列，并在单测里钉死中英文召回用例 |
| Bot 会话里模型忘记主动更新工作台或记录记忆 | 在 L0 默认系统指引中明确关键节点（完成阶段目标、遇到阻塞、定时巡检结束前）调用 `bot_state_patch` / `bot_memory_retain`；UI 抽屉支持人工随时补记与编辑 |
| 核心架构文档同步守卫拦截提交 | 主批次 3 同步更新 `docs/core/{overview,providers,chat,frontend}.md` |
