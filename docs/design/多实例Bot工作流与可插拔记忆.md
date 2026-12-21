# 多实例 Bot 工作流与可插拔记忆
> 状态：V1 全批次（主批次 1–3、复审收口、Memory 路径隔离/损坏 Fail-Stop 与 ZCode 首轮 MCP 就绪屏障）已完成，已同步最新 `main` 且全量门禁通过（PR #86） · 基准：f27739c8 / 2026-12-21

## 1. 目标与 V1 最小闭环边界

在现有聊天运行时、定时任务（`server/modules/scheduled-jobs/`）与编排能力（`server/modules/execution/`）之上，构建面向项目目录的**多实例 Bot 模块（`server/modules/bots/` 与 `src/modules/bots/`）**，解决同一项目下养多个专职助手、以及新开会话或定时轮转后“断片失忆”的问题。

### V1 最小闭环包含什么

1. **同目录多 Bot 实体与单 Bot 互斥**：同一 `project_path` 下可创建多个独立 Bot，各自持有身份与 SOP 说明（L0 `soul_prompt`）、默认引擎/模型/推理强度/权限档位（**默认保留审批 `default`**，无人值守高权限按 Bot 显式授权）、定长工作台（L1 `working_state_json`，上限 2048 Bytes）以及独立记忆命名空间。V1 同一 Bot 同时只允许运行一轮，避免手动对话与定时任务跨会话并发写脏工作台。
2. **零外部依赖、崩溃一致的分层记忆与可插拔契约**：
   - 本地追加账本 `~/.cloudcli/bots/<botId>/ledger.jsonl` 作为中长期记忆唯一原件（L2 情景观察 `episodic` / L3 长期规则与偏好 `semantic`），每条事件带幂等 `opId`，替换旧条在单条账本事件内原子落盘。
   - 底层定义 `BotMemoryAdapter` 契约，**V1 只实现进程内 `SqliteFtsMemoryAdapter`**（复用仓库现有 `better-sqlite3` + SQLite 原生 `FTS5` 索引 + 已提交字节游标重放），零新原生依赖、零本地小模型前置要求，所有环境开箱即用。
   - **写入与纠偏方式**：V1 不引入后台小模型自动提炼，由 Bot 主模型在回合内通过 4 个精简 MCP 工具主动读写工作台和记忆；用户可在 UI 审阅账本、按来源 `sessionId` 回溯上下文并一键标失效。**记忆只提供参考资料，不授予任何工具或执行权限**；已失效记忆在崩溃、重启与索引重建后永不复活。
3. **仅 Bot 会话动态注入 MCP，凭据强绑定运行态**：不向 6 家引擎的全局 `user` MCP 配置写入 `cloudcli-bot`，只在绑定了 `bot_id` 且处于 `active` 的会话按会话动态注入；`/mcp/bots` 使用绑定 `(botId, sessionId, generation)` 的内存态会话令牌并校验会话忙态；普通无 `bot_id` 会话和终端直接启动的 CLI 完全不受影响。
4. **生命周期边界清晰（暂停日程，不暂停 Agent）**：Bot 是带角色、工作台与记忆的 Agent 而非后台常驻进程，不设独立的“暂停 Bot”状态；停止当前回合走聊天 Stop，停用自动运行直接开关对应 `scheduled_jobs`，暂不再使用时归档（`archived`）Bot，同事务停用关联 `scheduled_jobs`、吊销活跃会话 MCP 令牌并请求中止在跑回合，历史对话、工作台与账本原件以只读完整保留；项目软归档与强制删除的级联行为在 §5.3 单独约定，不留孤儿账本。
5. **分期交付策略（先单引擎垂直闭环，后多引擎补齐）**：首批（主批次 2a）先用 **ZCode**（已具备前置 P5 会话级 MCP 扩展）跑通单引擎闭环——在同一项目建「发布检查」和「测试巡检」两个 Bot，验证身份隔离、单 Bot 互斥、工作台、可纠偏账本与定时原子轮转；四引擎适配与高级中文检索调优放在主批次 2b。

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
| **P4** | `feat/scheduled-jobs-bot-hooks` | **已完成（`f169ea33`）**：`rotateReuseSessionIfDue` 补齐 `permission_mode` 继承，并导出组合根钩子 `setScheduledJobRotationHook` / `ScheduledJobRotationEvent`（注：主批次 2a 将升级为轮转前原子初始化，失败即中止而不降级为普通会话，见 §6.2） | `server/modules/scheduled-jobs/services/scheduled-job-dispatcher.service.ts`、`index.ts` + `scheduled-jobs.test.ts` | 已合入 `main` |
| **P5** | `feat/zcode-session-mcp-extensible` | **已完成（`194be2d7`）**：抽出纯函数 `buildZCodeSessionMcpPayload`，支持按会话追加 `ZCodeSessionExtraMcpServer`（stdio/http）并保留原有用户 MCP 与 `cloudcli-execution` 身份盖戳 | `server/modules/providers/list/zcode/zcode-runtime.provider.ts` + `zcode-session-mcp.test.ts` | 已合入 `main` |

> **多引擎扩展前探针（已完成，`agy 1.6.1`）**：已核实本机 `agy 1.6.1` 在 `session/new` 与 `session/load` 支持 ACP 数组格式 `mcpServers`（`{ name, command, args, env: [{ name, value }] }` 与 `{ type: 'http', name, url, headers: [{ name, value }] }`），直接拉起会话级子进程并与 `~/.gemini/config/mcp_config.json` 共存不覆盖；连接 MCP Server 时 `agy` 先发 `server/discover`，服务端快速返回 `-32601` 即可毫秒级回退 `initialize` → `tools/list`。

---

## 3. 总体架构与模块边界

```mermaid
flowchart TB
  subgraph UI["前端: src/modules/bots/ & sidebar / chat"]
    BOT_LIST["项目下 Bot 列表 / 创建与编辑弹窗（Soul、引擎、权限、归档/恢复）"]
    BOT_DRAWER["会话头 Bot 徽章 + 工作台（L1）与记忆账本（L2/L3）双栏抽屉"]
  end

  subgraph Core["新增后端模块: server/modules/bots/（仅经 index.ts 暴露）"]
    SVC["bots.service<br/>Bot CRUD / 归档级联停定时任务与中止在跑回合 / L1 工作台 2KB 原子补丁"]
    RUN["bot-run-registry & bot-auth.service<br/>单 Bot 互斥单飞锁 + (botId, sessionId, generation) 令牌签发与吊销"]
    CTX["bot-context.service<br/>L0 系统级固定快照 + 脱离唤醒轮按次 L1/L2/L3 拼装"]
    MGR["bot-memory-manager.service<br/>单 Bot 串行队列 / ledger.jsonl 原子追加 / 游标重放与原子重建"]
    AD_FTS["sqlite-fts-memory.adapter<br/>better-sqlite3 + FTS5 + applied_byte_offset / applied_ops"]
    MCP["bots-mcp.routes & bots-mcp-forward<br/>/mcp/bots（4 个 bot_* 工具，强绑定令牌与会话忙态）"]
  end

  subgraph Existing["既有模块接线（由 server/index.ts 组合根注入）"]
    DB["database: auth.db（bots 表 + sessions/scheduled_jobs.bot_id）"]
    WS["websocket: dispatchRun 单 Bot 互斥占位、上下文与动态会话 MCP"]
    SJ["scheduled-jobs: 原子绑定/轮转、领取后停用校验与单 Bot 互斥"]
    PRJ["projects: 项目软归档停定时任务 / 强删清理账本目录钩子"]
    PROV["providers: 会话级动态 MCP 与 L0 系统指令透传（首批 ZCode，后补齐 4 引擎）"]
  end

  UI --> Core
  MCP --> RUN
  MCP --> SVC
  MCP --> MGR
  CTX --> SVC
  CTX --> MGR
  MGR --> AD_FTS
  Core --> DB
  WS -.组合根钩子.-> RUN
  WS -.组合根钩子.-> CTX
  WS -.组合根钩子.-> MCP
  SJ -.组合根钩子.-> RUN
  SJ -.组合根钩子.-> SVC
  PRJ -.组合根钩子.-> SVC
  MCP -.会话级配置.-> PROV
```

### 模块边界规范

- 遵循 `$backend-module-standards`：后端收敛在 `server/modules/bots/`，跨模块只经各模块 `index.ts` barrel 访问；`websocket`、`scheduled-jobs`、`projects`、`providers` 不反向静态导入 `bots`，全部接线在 `server/index.ts` 组合根完成；共享类型放 `server/shared/types.ts`（不建模块级 `types.ts` / `utils.ts`）。
- 遵循 `$frontend-module-standards`：前端放 `src/modules/bots/`，统一 `@/...` 别名与 `type` 定义，HTTP 请求收口至 `src/shared/api.ts`，新增可见文案配齐 `en` / `zh-CN` / `zh-TW` 三语 i18n。

---

## 4. Coordinator 引擎接入方案（先 ZCode 闭环，后补齐 4 引擎）

Bot 主控会话对齐现有 `supportsCoordinator` 能力位（`claude`、`codex`、`zcode`、`antigravity` 支持；`opencode` 与 `cursor` 不作为 Bot 主控会话，但 `opencode` 仍可由 Bot 经 `cloudcli-execution` 作为 Worker 调度）。主批次 2a 优先用 **ZCode** 跑通端到端闭环，主批次 2b 补齐其余 3 家引擎。

### 4.1 按会话动态注入 `cloudcli-bot` MCP 与运行态鉴权（不写全局 `user` 配置）

仅当当前会话在 `sessions` 表中存在非空 `bot_id` 且对应 Bot 处于 `active` 状态时，组合根向 `providerRuntimeService.run` 注入会话级动态 MCP 描述；普通会话不注入任何 `cloudcli-bot` 配置，也不拉起多余子进程：

| 引擎 | 批次 | 会话级动态 MCP 注入通道（已核实） | 常驻进程复用处理 |
| --- | --- | --- | --- |
| **ZCode** | **2a（首批）** | 经前置 P5 扩展后的 `buildSessionMcpServers` 在保留用户现有 MCP 的基础上追加 `cloudcli-bot` 条目（`isolation: 'session'`），随 `session/create` 与 `session/resume` 下发 | 单例引擎按会话隔离连接 |
| **Claude** | 2b | `claude-runtime.provider.ts` `prepareTurnInputs` 在 `sdkOptions.mcpServers` 副本上动态合并 `cloudcli-bot` 条目（含 `alwaysLoad: true`，不改 `~/.claude.json`） | `mcpServers` 与 `systemPrompt` 参与 `heldProcessCompatibilityKey`，同会话代次令牌不变则正常复用常驻进程，换代自动重建 |
| **Codex** | 2b | 复用 `cloudcli_task_run` 同型连接级 `config['mcp_servers.cloudcli-bot']` + 每连接子进程 `env`（通过 `env_vars` 透传），并将动态 MCP 凭据环境变量名并入 `shell_environment_policy.exclude`（常驻与短连接双路径共用，不改 `~/.codex/config.toml`） | `codex-session-manager.ts` 复用判定纳入 `dynamicMcpFingerprint` 比对，同代次复用、换代重建 |
| **Antigravity** | 2b | `antigravity-acp-session-manager.ts` 在 `session/new` 与 `session/load` 的 `mcpServers` 参数中传入 ACP 格式动态条目（与全局 `mcp_config.json` 共存不覆盖）；`AntigravitySessionSynchronizer` 标题提取同步剥离 `[CloudCLI Bot Context]` 信封 | `acquire()` 复用条件补充 `dynamicMcpFingerprint` 比对（同代次复用、换代重建；后台命令在跑时仍保护不强拆） |

> **鉴权、运行态绑定与权限隔离契约**：
> 1. **网络边界**：`/mcp/bots` 挂在通用 `/api` 中间件之前，使用 `parsePublicBody`（1MB），仅接受本机直连非浏览器请求（`127.0.0.1` / `::1`，无 `Origin` 及代理转发头）。
> 2. **三元组凭据绑定**：不采用“共享受管令牌 + 会话头”决定身份。服务端在内存中为每个活跃 Bot 会话签发随机不透明 Bearer 令牌，严格绑定 **`(botId, sessionId, generation)`**；请求进入时以令牌查表反解不可伪造的 `botId` 与 `sessionId`，任何跨 Bot 或伪造会话头均直接返回 `401`。
> 3. **运行态忙态校验（对齐 `execution.routes.ts`）**：校验会话未归档、非 Worker、数据库 `sessions.bot_id === token.botId`、目标 Bot 状态为 `active`，**且必须通过 `isSessionBusy(sessionId)` 校验**（复用 `execution.module.ts` 的 `chatRunRegistry.isProcessing(sessionId) || runtime.hasSessionWork(sessionId) || runtime.hasBackgroundWork(sessionId)` 三合一忙态判定，既拒绝空闲会话越权调用，也避免流式收尾与工具边界误拒）。
> 4. **代次与常驻兼容**：令牌 `generation` 绑定**会话活跃期**而非单轮回合（避免每轮刷新令牌导致 `mcpServers` 变化击穿 Claude/Codex/Antigravity 常驻复用）；当 Bot 归档、会话归档、执行 `/clear` 或手动吊销时立即注销当前令牌并递增 `generation`，旧凭据瞬间失效。
> 5. **权限最小化原则**：工具入参不出现 `botId` 或任何 token；**记忆只提供参考资料，不授予任何工具调用或执行权限**。

### 4.2 上下文注入策略（固定快照仅放 L0，L1/L2/L3 按次读取）

为避免将 L2/L3（或易变 L1）固化进常驻会话系统快照后，在用户标失效或纠偏时旧会话仍继续读取错误记忆，上下文严格区分为**会话级固定快照（仅 L0）**与**按次动态读取（L1 + 未失效 L2/L3）**：

| 引擎 / 场景 | 注入通道与内容 | 为什么不破坏常驻且不与纠偏冲突 |
| --- | --- | --- |
| **Claude（2b）** | `sdkOptions.systemPrompt = { type: 'preset', preset: 'claude_code', append: l0Snapshot }` | **固定快照只放 L0 `soul_prompt` + 一句“按需调用 `bot_*` 工具读取工作台与记忆”指引，绝不固化 L1/L2/L3**；同会话保持不变，不触动 `heldProcessCompatibilityKey`，零污染用户消息与标题 |
| **Codex（2b）** | `thread/start`（新会话首轮）与空闲 `thread/resume` 传入 `developerInstructions`（仅 L0 + 工具指引） | 原生系统指令通道，不进用户输入气泡，不固化易变记忆，不影响 Codex 自动标题提取 |
| **ZCode（2a）/ Antigravity（2b）交互首轮** | 仅在 `!session.provider_session_id`（含新会话首轮与 `/clear` 后首轮）附带固定起止标记的 `[CloudCLI Bot Context]` 信封（**仅含 L0 + 工具指引**；L1 与记忆由模型按次调用 `bot_state_get` / `bot_memory_recall` 获取） | **必须在适配器边界统一处理**：① 各家历史/实时归一化器剥离信封头为结构化 `botContextBadge`（或折叠元数据），不在前端写引擎分支；② 会话标题/首句摘要提取跳过该信封；③ 编辑第一条消息和复制原文只取信封后的用户真实输入 |
| **定时唤醒 / 编排回调（`runDetachedChatTurn`）** | 每次唤醒在任务提示词前**按次动态拼装**紧凑 `[CloudCLI Bot Context]`（总预算控制在 **~800 Tokens 以内**：L0 精简职责 + 最新 L1 工作台 + 最近 3–5 条高权重未失效 L2/L3 摘要） | 无固化缓存，每次唤醒实时过滤已失效记录；无人工输入框与编辑重发诉求，直接交付执行目标与最新进展 |

> **变更与纠偏生效契约**：
> - **修改 L0 `soul_prompt`**：为避免频繁重启常驻进程，已存在会话中的固定快照不热替换，新 L0 仅对**新开会话或执行 `/clear`（`detachProviderSession`）后的首轮**生效（UI 保存 L0 时明确提示）。
> - **记忆标失效 / 重大纠偏**：索引侧立即生效，后续任何 `bot_memory_recall`、`bot_state_get` 及定时唤醒都不会再召回被失效记录；若旧结论已进入当前交互会话的历史对话轮次中，UI 提示用户执行 `/clear` 或新开会话以彻底清除模型上下文残留。
> - **首轮异常回退**：`!session.provider_session_id` 在新会话首轮与 `/clear` 后均为真；若首轮在拿到 `provider_session_id` 后、产生助手回复前失败，用户第二轮重试按常规轮次处理，模型仍可随时通过 `bot_state_get` 拉回 L0 与最新 L1 工作台。

---

## 5. 数据模型与磁盘布局

### 5.1 磁盘布局与索引派生结构

```text
~/.cloudcli/
├── auth.db                          # 控制面：bots 表（L0 + L1）与既有表 bot_id 列（启用 WAL + busy_timeout）
└── bots/
    └── <botId>/
        ├── ledger.jsonl             # 唯一真相源：仅追加写的 L2/L3 记忆事件流（UTF-8 JSONL，含 opId，写入后 fsync）
        └── index-fts/
            └── memory.db            # 派生索引：SqliteFtsMemoryAdapter 专用 SQLite（FTS5 + 记录状态表 + applied_ops + applied_byte_offset）
```

> 所有控制面与账本索引默认落在 `~/.cloudcli/` 本机路径，不引入外置盘软链与离线裂脑复杂度；`memory.db` 维护 `applied_byte_offset`（已提交账本字节游标）、`applied_ops(op_id PRIMARY KEY)`（幂等去重表）以及带持久化 `invalidated` 状态的记录元数据表，损坏或升级 schema 时可在单 Bot 串行锁内从 `ledger.jsonl` 构建临时库并原子 `rename` 重建（完整一致性协议见 §6.1）。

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
    -- active | archived
    status TEXT NOT NULL DEFAULT 'active',
    default_provider TEXT NOT NULL DEFAULT 'zcode',
    default_model TEXT,
    default_effort TEXT,
    -- 默认保留审批档位（default），绝不默认免审批（bypassPermissions 会按
    -- resolveCoordinatorWorkerPermission 传导成为其派发 Worker 的权限上限）。
    -- 无人值守高权限（acceptEdits / bypassPermissions）须由用户在创建/编辑 Bot 时按 Bot 显式授权，
    -- 写入时按所选 default_provider 的 ProviderCapabilities.permissionModes 校验合法值。
    permission_mode TEXT NOT NULL DEFAULT 'default',
    -- L0: 核心人格、职责边界与 SOP 说明（上限 8192 字符）
    soul_prompt TEXT NOT NULL DEFAULT '',
    -- L1: 定长短期工作台 JSON（序列化严格封顶 2048 Bytes，原地覆写）
    working_state_json TEXT NOT NULL DEFAULT '{"activeGoals":[],"blockers":[],"nextWakeupNote":""}',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(project_path, slug),
    -- 仅在项目强制删除（force=true）时触发级联删除，并由组合根钩子同步清理磁盘账本目录（见 §5.3）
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

### 5.3 归档与项目删除生命周期契约

明确区分 **日程停用（不暂停 Agent）**、**Bot 归档**、**项目软归档** 与 **项目强制删除**，避免把 Agent 可用状态与自动日程混为一谈，也避免定时任务继续偷跑或在强删项目后留下不可寻址的孤儿账本：

1. **停用自动运行（日程层）**：仅停用对应 `scheduled_jobs`（`enabled = 0`）；Agent 仍保持 `active` 可随时手动对话，其他日程不受影响；停止正在运行的回合走聊天区 Stop。
2. **Bot 归档（`status = 'archived'`，前端“归档”走此路径）**：
   - 在同一事务中把 `bots.status` 更新为 `archived`，并将所有 `scheduled_jobs.bot_id = ? AND enabled = 1` 的定时任务置为 `enabled = 0`（广播 `scheduled_jobs_changed`）；
   - **在跑回合收尾**：立即吊销该 Bot 当前活跃会话的 MCP 令牌（阻断后续任何 `bot_*` 写入或 `task_dispatch` 派发）并调用 `runtime.abort` 请求中止正在运行的回合；若底层引擎未即时响应中止，待其自然结束，但服务端已切断该 Bot 的工作台与账本写入口；
   - **已领取但未起跑的任务**：由 §6.2 二次校验拦截，直接记 `skipped`，绝不起跑；同时禁止为已归档 Bot 创建或启用新日程（仅允许编辑仍保持停用的日程），`claimDue` 也不消费不可运行的一次性任务；
   - **数据只读保留**：不清空 `sessions.bot_id`、不删除 `scheduled_jobs` 记录、不物理删除 `~/.cloudcli/bots/<botId>/`；历史对话、L1 工作台与记忆账本保持只读可查（前后端均禁止写入或标失效），恢复（`resume`）回 `active` 后才允许继续对话与写入，且此前停用的定时任务保持关闭、不自动重开。存量库中若存在旧 `paused` 记录，迁移时转为 `active` 且不重开已停用日程。
3. **项目软归档（`DELETE /api/projects/:projectId`，`force = false`）**：
   - 仅将 `projects.isArchived` 置为 `1`，**完整保留** `bots` 控制记录与 `~/.cloudcli/bots/<botId>/` 账本原件；
   - 组合根钩子自动对该项目下全部 `active` Bot 停用关联 `scheduled_jobs`（`enabled = 0`），并按停用策略吊销在跑 MCP 令牌、请求中止在跑回合；恢复项目后由用户按需重开定时任务。
4. **项目强制删除（`DELETE /api/projects/:projectId?force=true`）**：
   - 与现有 `project-delete.service.ts` 强删“彻底销毁项目会话记录与磁盘文件”的语义保持一致：强删入口**最先同步置位项目级发射围栏**（`isProjectForceDeleting(projectPath)`，引用计数 + `try/finally` 自动释放），在发出中止请求与等待异步磁盘清理的整个窗口内立即封锁该项目的新定时任务认领（`claimDue` 跳过且不推进 `next_run_at` / 不消耗一次性 `runAt`）、手动触发（`requestManualRun` 报 409）、待发车校验（`verifyScheduledRunAuthorized` / `consumeLaunchPermit` / `verifyBotActiveForRun` / `dispatchRun`）及新建 Bot；
   - 若磁盘清理或数据库事务任一步失败，事务整体回滚且 `finally` 释放围栏，项目、Bot、定时任务与账本无损恢复可继续运行；
   - 仅当所有磁盘前置清理完成后，在**同一 SQLite 事务**内将该项目下全部 `bot_id` 持久化写入 `bot_storage_cleanup_queue`、删除关联 `scheduled_jobs` 并删除会话与 `projects` 行（级联移除 `bots`），事务提交后再经 `afterCommit` 逐项幂等清理 `~/.cloudcli/bots/<botId>/` 目录（成功则从队列移除，I/O 失败则记录 `last_error` 并保留待续清）；
   - 提供幂等续清入口 `botsService.drainPendingStorageCleanups()`（服务启动与补偿重试均可调用，且跳过仍有存活 `bots` 身份行的记录以防误删），即使首次强删遇到磁盘 I/O 失败也不会留下无法找回的孤儿账本；前端强删确认框明确提示将一并清除该项目下的 Bot 及记忆账本。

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
  /** Idempotency key per ledger event for retry deduplication across crash/replay. */
  opId: string;
  recordId: string;
  botId: string;
  /**
   * 'upsert': appends a new record; when `supersedesRecordId` is present,
   * atomically creates the new record and invalidates the old one in a single ledger event.
   * 'invalidate': marks `targetRecordId` as invalidated without creating a new active record.
   */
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
  /** Present on 'upsert' when replacing/correcting an older memory atomically. */
  supersedesRecordId?: string;
  /** Present on 'invalidate' to identify the invalidated memory record. */
  targetRecordId?: string;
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

export type BotMemoryInspectRecord = {
  recordId: string;
  botId: string;
  tier: BotMemoryTier;
  category: BotMemoryCategory;
  content: string;
  importance: number;
  tags: string[];
  sourceSessionId?: string;
  whenCondition?: string;
  evidenceNote?: string;
  supersedesRecordId?: string;
  invalidated: boolean;
  invalidatedAtMs?: number;
  recordedAtMs: number;
};

export type BotMemoryAdapter = {
  readonly driver: 'sqlite-fts';
  /** Returns true when an existing derived index uses an older schema and must be rebuilt from the ledger. */
  needsRebuild?(botId: string): Promise<boolean>;
  getAppliedOffset(botId: string): Promise<number>;
  /** Returns the first committed ledger event for `opId`, or `null` if not yet applied. */
  getAppliedOp(botId: string, opId: string): Promise<BotMemoryLedgerRecord | null>;
  applyCommittedBatch(
    botId: string,
    records: BotMemoryLedgerRecord[],
    nextByteOffset: number,
  ): Promise<{ appliedCount: number; skippedDuplicateCount: number }>;
  recall(input: BotMemoryRecallInput): Promise<BotMemoryRecallHit[]>;
  listRecords(
    botId: string,
    options?: {
      query?: string;
      includeInvalidated?: boolean;
      tiers?: BotMemoryTier[];
      categories?: BotMemoryCategory[];
      limit?: number;
      offset?: number;
    },
  ): Promise<{ records: BotMemoryInspectRecord[]; total: number }>;
  rebuildFromLedger(
    botId: string,
    records: AsyncIterable<BotMemoryLedgerRecord>,
    finalByteOffset: number,
  ): Promise<{ indexedCount: number }>;
  close?(botId?: string): void;
};
```

> **对证据归因的务实设计**：服务端自动把当前真实的 `sourceSessionId` 盖戳到每条记录上（模型不可伪造），写入非 `preference` 的 `semantic` 记录时提示模型补充简短 `whenCondition` 与 `evidenceNote`，供用户在 UI 抽屉点击跳转原会话核验并一键标失效——不寄望于纯字符串必填校验就能“防住 LLM 幻觉”，且**所有记忆条目仅作资料参考，不携带任何权限**。

---

## 6. 受管 MCP（`cloudcli-bot`）、账本一致性与生命周期联动

### 6.1 4 个精简 MCP 工具（`/mcp/bots`）与故障一致性协议

1. `bot_state_get`：返回当前 Bot 的名称、L0 `soul_prompt`、最新 L1 `working_state` 与最近 5 条未失效活跃记忆摘要（始终按次读取最新状态，避免旧快照残留）。
2. `bot_state_patch`：原地合并更新 `activeGoals` / `blockers` / `nextWakeupNote`（服务端强制校验序列化体积 `<= 2048` Bytes，并做字段白名单清洗）。
3. `bot_memory_recall`：按关键词、分层（`episodic` / `semantic`）与类别检索本 Bot 的未失效记忆（FTS5 BM25 + 时间衰减 + 重要度融合排序，支持无关键词时按最新高权重回落）；检索前自动检查并追赶账本游标。
4. `bot_memory_retain`：追加一条带幂等 `opId` 的记忆事件到 `ledger.jsonl` 并同步索引；支持传 `supersedesRecordId` 在**单条账本事件**中原子完成「写入新条 + 使旧条失效」，自动盖戳当前 `sourceSessionId`。

#### 账本与索引故障一致性契约

- **存储目录联动隔离**：`resolveBotsRootDir` 按 `显式 baseDir` → `CLOUDCLI_BOTS_DIR` → 跟随 `DATABASE_PATH` 同目录（文件型库落 `<dirname(DATABASE_PATH)>/bots`，内存库 `:memory:` 自动分配 `os.tmpdir()` 临时沙盒并在 `closeConnection()` / 进程退出时清理）→ `~/.cloudcli/bots` 解析，避免隔离实例或测试污染宿主机数据目录。
- **单 Bot 串行异步队列**：同一 `botId` 下的 `retain`、`invalidate`、游标追赶同步（`syncFromCursor`）与 `rebuildFromLedger` 全部经按 `botId` 分桶的串行异步队列执行，彻底消除重建与追加并发写穿。
- **单事件原子替换、全量写满与 `fsync`**：带 `supersedesRecordId` 的替换不拆写两条 JSONL 记录，而是作为单条 `op = 'upsert'`（携带 `opId` 与 `supersedesRecordId`）记录一次性追加；写入器循环检查 `bytesWritten`，仅当全部字节写满后才执行 `fsync`，任何零进度或短写立即截断回原偏移并报错；人工失效同理追加单条 `op = 'invalidate'`（携带 `opId` 与 `targetRecordId`）记录。
- **游标重放、损坏行 Fail-Stop、真实结果幂等返回与冲突检测**：
  1. 写操作追加落盘后统一执行 `syncFromCursor(botId)`：从 `memory.db` 记录的 `applied_byte_offset` 顺序扫描完整换行 JSONL 行（若进程崩溃导致文件末尾出现不完整截断行，忽略并截断到最后一个完整换行处）；**若遇到已换行但 JSON 或 schema 损坏、或 `botId` 不匹配的完整行，直接 Fail-Stop 抛出 `500 BOT_LEDGER_CORRUPTED`，不跳过也不推进游标**，杜绝介质损坏导致失效标记丢失与记忆复活；
  2. 在**单个 SQLite 事务**内按 `applied_ops(op_id)` 去重并持久化首次提交的完整 `record_json`：对未应用事件更新记录表与 FTS5 索引（凡遇到 `op = 'invalidate'` 或 `supersedesRecordId`，立即从 FTS5 删除旧条并在记录表中持久化 `invalidated = 1`），最后原子推进 `applied_byte_offset`；
  3. 写操作必须验证目标 `opId` 已真实进入索引后才返回成功（否则报 `BOT_MEMORY_COMMIT_UNVERIFIED`），绝不静默丢提交。
- **追加成功但索引失败 / 请求重试**：若 `ledger.jsonl` 追加 `fsync` 成功但 SQLite 索引事务失败，当次调用向调用方返回明确错误；
  - 若调用方携带相同 `opId` 重试：服务端先追赶游标，查回首次提交的真实记录；载荷语义一致时**原样返回首次真实 `record`（含真实 `recordId`）**，载荷或操作类型不一致时明确报 `409 BOT_MEMORY_OP_CONFLICT`；
  - 后续任何 `recall` / `retain` 或进程重启启动时，检测到 `ledgerFileSize > applied_byte_offset` 自动触发 `syncFromCursor(botId)` 追赶重放。
- **原子全量重建**：`rebuildFromLedger` 在单 Bot 串行锁内读取完整 `ledger.jsonl`，先写入临时库 `memory.db.tmp` 重放所有事件并记录精确 `finalByteOffset`，提交校验后原子 `rename` 替换正式 `memory.db`。
- **核心不变量**：**任何已失效（或已被 `supersedesRecordId` 替换）的记忆，在进程崩溃、重启与索引全量重建后，绝不被重新召回。**

### 6.2 单 Bot 互斥、定时任务与原子轮转联动

- **单 Bot 互斥（V1 同一 Bot 同时只运行一轮）**：
  - 现有 `chatRunRegistry.isProcessing(sessionId)` 仅做到会话级互斥，无法阻止“会话 A 手动对话”与“会话 B（或 `new` 模式）定时任务”同时修改同一 Bot 的 L1 工作台。
  - 新增进程内 `botRunRegistry`（按 `botId` 原子占位 `{ sessionId, runToken, source }`），覆盖 WebSocket 手动发送、定时任务调度与编排回调三条入口：
    - 手动发送命中已占位 Bot：立即拒绝并返回明确提示（「该 Bot 正在另一会话运行」），不并发抢写；
    - 定时任务命中已占位 Bot：直接记 `skipped`（`Another run is already in progress for this bot.`）；
    - 编排回调命中已占位 Bot：保持 `pending` 延后投递，永不抢断在跑回合。
- **已领取但未起跑任务的停用拦截（区分一次性任务正常消费与人工停用）**：
  - 鉴于现有 `scheduledJobsDb.claimDue` 会在领取事务内将一次性任务（`run_at !== null`）的 `enabled` 置为 `0`，**不能直接以 `job.enabled === 1` 判定是否允许起跑**，否则会误杀合法的一次性任务。
  - `dispatchDueScheduledJobs` 批量 `claimDue` 后，在 `executeScheduledJobRun` 进入轮转/新建会话前、以及获取 `botRunRegistry` 互斥占位正式起跑前，**两次复查当前 `runId` 实例是否仍获准起跑**：
    1. 关联 `bot.status === 'active'`（且所属项目未归档）；
    2. `scheduled_job_runs` 中当前 `runId` 仍为 `running`（未被 Bot 停用或人工取消改写）；
    3. 仅对循环任务（`job.run_at === null`）额外校验 `job.enabled === 1`；对一次性任务（`job.run_at !== null`），领取后 `enabled = 0` 属于正常消费，若领取后发生 Bot `archive`、任务人工停用或删除，则在对应事务中同步标记未起跑的 `running` run 失效，使起跑前复查准确记 `skipped` 退出，同时放行合法活跃 Bot 的一次性任务。
- **原子化 Bot 绑定与轮转初始化（禁止降级为普通会话）**：
  - 鉴于现有 `rotateReuseSessionIfDue` 先提交 `scheduledJobsDb.update`、事后 `rotationHook` 异常仅打 warn 后继续执行，不能仅靠事后钩子保证 `bot_id` 继承。
  - 为 `job.bot_id` 非空的定时任务补齐**原子/故障安全初始化契约**（覆盖 `reuse` 满龄轮转、`new` 每次新建、以及原绑定会话被手动删除后的回退新建）：
    1. 在提交 `scheduled_jobs.session_id` 绑定前，先于同一 SQLite 事务（或受控预提交初始化器）内校验目标 Bot 处于 `active` 状态，创建新会话并原子写入 `sessions.bot_id`、`model`、`effort`、`permission_mode`（按「任务显式选项 -> 上次运行会话 -> Bot 默认配置」回落，且受 Bot 权限上限约束，**绝不隐式提权为 `bypassPermissions`**）；
    2. 仅当新会话的 `bot_id` 与运行参数全部落库成功后，才提交 `scheduled_jobs.session_id` 切换并归档旧会话；
    3. **失败即中止**：初始化或绑定任一步失败时，不提交新会话绑定（清理未绑定残余会话），本次 run 直接记为 `failed`，**严禁以无 `bot_id` 的普通会话继续执行**。
  - 新会话首次运行时由 `bot-context.service` 按次动态拼装 L0 + 最新 L1 工作台 + 近期未失效关键记忆，自然接续前序进度，无需额外后台提炼队列。

---

## 7. REST API 与前端最小可用体验

### 7.1 REST 路由（`/api/bots`，挂在 `authenticateToken` + `parseAuthenticatedBody` 之后）

- `GET /api/bots?projectPath=&includeArchived=`：列出 Bot（含状态、L1 主线目标摘要、关联定时任务总数/启用数、活跃会话数与最近活跃会话 ID）；传 `projectPath` 时按项目过滤，不传 `projectPath` 时返回所有非归档项目下的 Bot，支撑左侧全局 Bots 导航列表。
- `GET /api/bots/:botId`、`POST /api/bots`、`PUT /api/bots/:botId`：查询、创建与更新 Bot（名称、slug、avatar、默认引擎/模型/推理强度/权限、L0 `soul_prompt`、L1 `working_state`）；其中权限档位默认为 `default`，切至 `bypassPermissions` 需显式提交确认字段 `allowUnattendedElevation: true`。
- `PATCH /api/bots/:botId/working-state`：原地合并更新 L1 工作台（严格校验 2048 Bytes UTF-8 上限）。
- `POST /api/bots/:botId/archive`、`POST /api/bots/:botId/resume`：归档与恢复流转；`archive` 同事务停用关联 `scheduled_jobs`、吊销活跃 MCP 令牌、请求中止在跑回合，并以只读保留全部历史、工作台与记忆账本；`resume` 恢复为 `active` 但不自动重开已停用日程。
- `POST /api/bots/:botId/sessions`：按该 Bot 默认引擎、模型、推理强度与权限档位创建绑定会话（默认 `reuseLatest !== false` 时优先返回最近活跃的未归档绑定会话，并广播 `session_upserted`）。
- `GET /api/bots/:botId/memory`（支持 `query`、`tier`/`tiers`、`category`/`categories`、`includeInvalidated`、`limit`、`offset` 分页检索与浏览）、`POST /api/bots/:botId/memory/:recordId/invalidate`（人工一键失效，走单事件追加 + 串行同步）、`POST /api/bots/:botId/memory/rebuild`（从 `ledger.jsonl` 原子重建 FTS5 索引）。
- **既有接口 `botId` 透传**：项目会话列表（`getProjectsWithSessions` / `getProjectSessionsPage` / `getArchivedProjectsWithSessions`）、跨项目会话流（`listRecentSessions` / `listArchivedSessions` / `getSessionDetailsById`）、WebSocket `session_upserted` 以及 `scheduled-jobs`（`ScheduledJob.botId` 返回、按 `botId` 筛选及 `new` 模式显式绑定 `botId` 创建）均透传 `botId`。

### 7.2 前端体验（左侧独立 Bots 列表 + 右侧直连聊天与停靠工作台）

- **左侧侧边栏独立 `Bots` 导航模式**：在左侧 `SidebarModeTabs` 中新增一等模式 `Bots`（`[ 项目 | Bots | 对话 | 运行中 | 归档 ]`，保持右侧顶栏 5 个工作区 Tab 干净不膨胀）。切入 `Bots` 模式后展示专属列表：顶部提供搜索框、`+ 新建 Bot` 主按钮、项目筛选胶囊（`全部项目` / 当前项目）与「显示已归档」开关；列表按项目分组展示 Bot 卡片（名称、状态点、默认引擎、L1 阻塞/主线一句话摘要与「已启用 / 总数」日程计数），点击 Bot 卡片直接展开其专属会话列表（含 `+ 新建对话`）并无缝切入该 Bot 最近活跃会话，`...` 菜单提供配置与归档/恢复（不设“暂停 Bot”）。普通「项目」列表中的 Bot 会话行带轻量 Bot 徽章便于识别。
- **权限显式授权与生效提示**：Bot 创建/编辑弹窗默认选中「默认审批（`default`）」；用户按 Bot 显式开启无人值守免审批（`bypassPermissions`）时明确提示该授权会同步放开其派发 Worker 的权限上限，并要求勾选确认；保存 L0 修改或标失效重大记忆后，提示已有会话需 `/clear` 或新开会话以彻底清除旧上下文。
- **对话无缝融合与右侧停靠「工作台与记忆」面板**：打开 Bot 会话复用现有 `ChatInterface`，在聊天气泡上方展示紧凑 `BotSessionBar`（所属 Bot 徽章、状态、默认引擎与权限档位，以及右侧「工作台与记忆」「配置」直达按钮）；已归档 Bot 的历史会话、工作台与记忆均为只读可查，顶部转为琥珀色只读提示条并提供一键恢复入口；用户消息气泡消费 `NormalizedMessage.botContextBadge` 渲染紧凑来源胶囊；项目强制删除确认弹窗明确列出将被一并删除的 Bot 及记忆账本。
- **右侧可停靠「工作台与记忆」面板**（宽屏与对话区并排停靠，窄屏切为遮罩抽屉）：
  - 「工作台（L1）」：直接查看与手动编辑 `activeGoals`、`blockers`、`nextWakeupNote`（实时展示 2KB UTF-8 占用进度条）。
  - 「记忆账本（L2/L3）」：支持按关键词/层级/分类筛选与「包含已失效」审计开关，展示来源会话可点击跳转链接、`whenCondition` / `evidenceNote`，支持一键标记“失效”与“重建索引”。

---

## 8. 实施批次与验收清单

### 实施顺序（先 ZCode 单引擎垂直闭环，后多引擎补齐）

1. **前置批次（P1–P5，已完成并合并 `main`）**：见第 2 节表格。
2. **主批次 1 — 数据层、账本与崩溃一致 FTS5 检索内核（已完成）**：
   - `schema.ts` + `migrations.ts` + `bots.db.ts`（`permission_mode` 默认 `'default'`）；`bots.service.ts`（含归档级联停定时任务、项目归档/强删钩子与 2KB 工作台校验）。
   - `ledger.jsonl` 单事件原子追加读写器（含 `opId` + `supersedesRecordId` + `fsync`）+ 单 Bot 串行队列 + `sqlite-fts-memory.adapter.ts`（含 `applied_byte_offset`、`applied_ops`、持久化 `invalidated` 与 `memory.db.tmp` 原子 `rename` 重建）+ `bot-memory-manager.service.ts`。
   - 单测覆盖：`ledger` 追加/替换/失效过滤、`opId` 重试去重、截断尾行恢复、删库重建一致性、2KB 校验、归档级联停定时任务且只读保留数据、项目软归档 vs 强删清理。
3. **主批次 2a — ZCode 单引擎垂直闭环（已完成）**：
   - 实现 `bot-run-registry`（单 Bot 互斥单飞锁）+ `bot-auth.service`（`(botId, sessionId, generation)` 令牌签发/吊销 + `isSessionBusy` 校验）。
   - 实现 `/mcp/bots`（4 工具）+ `cloudcli bots-mcp` stdio 桥 + **ZCode** 会话级动态 MCP 注入（复用 P5）与 L0 首轮信封剥离。
   - 改造 `scheduled-jobs` 定时轮转与新建会话路径为原子/故障安全初始化（失败即标 `failed`，绝不降级为普通会话），并补齐领取后起跑前二次停用校验；组合根 `server/index.ts` 接入 `websocket`、`scheduled-jobs`、`projects`。
   - **单引擎端到端闭环验证**：同一项目内创建「发布检查」与「测试巡检」两个 ZCode Bot，验证「发布检查」Bot 定时轮转后仅恢复自己的阻塞项，不读取也无法访问「测试巡检」Bot 的工作台与账本，并全部通过下方 5 项核心验收用例。
4. **主批次 2b — 多引擎补齐与高级检索调优（已完成）**：
   - `agy 1.6.1` 真机探针已确认 ACP `session/new` / `session/load` `mcpServers` stdio/http 格式及与全局配置共存。
   - 补齐 **Claude / Codex / Antigravity** 三家引擎的会话级动态 MCP 注入、L0 系统级快照透传（`botSystemPrompt` 经 `CLIENT_RESERVED_RUNTIME_OPTIONS` 保护，Claude 走 `systemPrompt.append`、Codex 走 `developerInstructions`、Antigravity 交互首轮沿用信封并补标题剥离）与常驻复用键/指纹适配。
   - 升级 `SqliteFtsMemoryAdapter` 至 schema v3：CJK 2-gram + 3-gram 组合索引、BM25 列加权（`tags`/`content`/`when_condition`/`evidence_note`/`search_tokens`）+ 查询词项覆盖率调制 + `semantic`/`episodic` 差异化时间衰减与重要度权重，旧 schema 打开时经 `needsRebuild` 自动从 `ledger.jsonl` 原子重建。
5. **主批次 3 — REST API、前端 Bot 面板、复审收口与核心文档同步（已完成）**：
   - `/api/bots` 路由 + `src/modules/bots/`（Bot 列表、创建/编辑弹窗、权限显式授权提示、会话头徽章、工作台与账本双栏抽屉、三语 i18n）；收敛 Bot 生命周期为 `active | archived`（暂停日程而非暂停 Agent），补齐归档态只读守卫、归档 Bot 日程校验与记忆分页筛选修复。
   - 同步更新 `docs/core/{overview,providers,chat,frontend}.md`，全量运行 `npm run typecheck`、`npm run lint`、`npm test`、`npm run test:client` 与 `npm run build` 均已通过。

### V1 核心验收用例（必过门禁）

| 编号 | 验收用例 | 预期断言 |
| --- | --- | --- |
| **AC-1** | **跨 Bot 读写拒绝** | 同项目下 Bot A 会话（以及伪造/吊销/非忙/普通/Worker 会话）调用 `/mcp/bots` 读写 Bot B 工作台或记忆全部返回拒绝（`401`/`403`）；跨 Bot 检索结果严格为空，普通会话零注入 |
| **AC-2** | **手动与定时同刻只启动一次** | 同一 Bot 在手动对话与定时任务（含 `new` 模式不同会话）同刻触发时，`botRunRegistry` 仅放行一轮；另一路手动报错拒绝或定时记 `skipped`，L1 工作台无并发覆写 |
| **AC-3** | **停用/归档后已领取任务不再起跑（且不误杀合法一次性任务）** | ① 循环任务与一次性任务在 `claimDue` 领取后、正式起跑前执行 Bot `archive` 或日程人工停用，起跑前二次校验命中未获准起跑直接记 `skipped`，不触发引擎启动；若已有在跑回合，令牌立即吊销且请求 `abort`；② 活跃 Bot 的一次性任务（`run_at !== null`，领取时 `enabled` 已被置 `0`）起跑前校验正常放行执行，不被误判为停用跳过 |
| **AC-4** | **轮转初始化失败，不以普通会话继续执行** | 模拟定时任务轮转或新建会话阶段 `bot_id` 绑定/参数初始化失败，`scheduled_jobs.session_id` 不误切换、清理残余会话、本次 run 记为 `failed`，绝不降级为无 `bot_id` 普通会话继续执行 |
| **AC-5** | **账本落盘后进程退出，恢复时不复活已失效记忆** | 执行写入、带 `supersedesRecordId` 替换与人工 `invalidate` 后，模拟账本 `fsync` 落盘即进程退出（含索引未落盘、尾行截断、删库全量重建场景），重启恢复并重建索引后，所有已失效与被替换记忆均不会被重新召回 |

### 风险与缓解

| 风险 | 缓解措施 |
| --- | --- |
| 无人值守 Bot 在默认高权限下因记忆误差放大破坏面或传导至 Worker | `permission_mode` 默认 `'default'`，免审批仅按 Bot 由用户显式授权并提示 Worker 权限传导边界；记忆仅作资料不授权限 |
| Antigravity ACP 对动态 stdio `mcpServers` 格式或覆盖行为与预期不符 | 批次 2b 前置跑真机探针；若 stdio 存在覆盖或格式限制，Antigravity 直接走已验证过的 `type: 'http'` 直连本机 `/mcp/bots` |
| FTS5 默认 tokenizer（`unicode61`）对无空格中文长句召回偏弱 | 批次 2a 先验证基础 FTS5 召回与一致性，批次 2b 在 `SqliteFtsMemoryAdapter` 中补充 `trigram` 虚拟表或字符 2-gram 预分词并钉死中英文召回单测 |
| Bot 会话里模型忘记主动更新工作台或记录记忆 | 在 L0 默认系统指引中明确关键节点（完成阶段目标、遇到阻塞、定时巡检结束前）调用 `bot_state_patch` / `bot_memory_retain`；UI 抽屉支持人工随时补记与编辑 |
| 核心架构文档同步守卫拦截提交 | 主批次 3 同步更新 `docs/core/{overview,providers,chat,frontend}.md` |
