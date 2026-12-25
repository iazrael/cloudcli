# 系统全景（Overview）

> 基准：8171d0df / 2026-12-24

> **核心文档**：本文描述整个系统的进程拓扑、目录地图、数据分布与部署方式。
> 改动 `server/index.ts`、数据库 schema、构建产物结构或部署方式时**必须同步更新本文**。
> 普通 bug 修复不动架构的不需要更新（提交时走 `--no-verify`，见 `AGENTS.md`）。

其他核心文档：[providers.md](./providers.md)（引擎接入）· [chat.md](./chat.md)（聊天链路）· [frontend.md](./frontend.md)（前端架构）

## 进程拓扑

整个产品是**一个 Node 进程**：Express 同时提供静态资源、REST API 和 WebSocket。

```mermaid
flowchart LR
  B["浏览器 / PWA"] -->|HTTP 静态资源 dist/| S
  B -->|REST /api/*| S
  B -->|WS /ws · /shell · /desktop-notifications · /plugin-ws/:name| S
  S["Express · server/index.ts · :3001"]
  S -->|"spawn / SDK"| E1["claude SDK"]
  S -->|stdio JSONRPC| E2["codex app-server"]
  S -->|CLI| E3["cursor / opencode"]
  S -->|协议客户端| E4["zcode 引擎"]
  S -->|CLI print / ACP| E5["agy (Antigravity)"]
  S -->|本轮 stdio MCP| M["Codex task bridge"]
  M -->|经已挂载的 REST API| S
  S -->|独立 app-server command/exec| W["脱离宿主的任务 worker"]
```

要点：

- **服务端是引擎的宿主**，不是代理。引擎子进程/SDK 由服务端拉起，会话原件落盘在各引擎自己的数据目录，服务端只做索引、归一化与转发。
- 入口 `server/index.ts`：组装 Express、挂全部 REST 路由、挂 WS（`server/modules/websocket`）、托管 `dist/`、SPA fallback、启动异步任务恢复与派发、优雅停机。异步任务 worker 是脱离宿主生命周期的子进程。优雅停机同时关掉常驻引擎进程（Codex 驻留会话、Claude 空闲常驻与为后台工作留着的进程、ZCode 协议客户端、Antigravity 的 ACP 子进程），不让引擎活过宿主。
- 装配层把网关的事件发布入口交给 provider 运行时：常驻引擎在回合结束后自发汇报回合时，事件经 `chatRunRegistry` 的会话通道发出，运行时自己不发包、不编号。装配层也把任务桥接的登记入口与凭证的签发、作废交给运行时，并单独挂载桥接入口 `/api/tasks/mcp/invoke`（在通用 API Key 中间件之前，自行鉴权）。宿主任务的任务条也在这里接线：`setCodexHostTaskSource` 把任务模块的卡片列表和停止交给 Codex 运行时，`setTaskActivityListener` 在任务开始或结束时经会话通道重发整张任务条（机制见 providers.md「Codex 异步任务结果续开」）。
- 端口：`SERVER_PORT` 默认 **3001**，`HOST` 默认 `0.0.0.0`；开发模式 Vite 跑 5173 并把 API 代理到 3001（`vite.config.js`）。`SERVER_PORT=0` 合法：由 OS 分配空闲端口，实际端口以监听回调打印的 `Server listening on bound port <n>` 为准（spawn 真实服务器的测试用它消除端口竞争）。认证是多凭证的（users 表），但业务数据模型是单用户的——projects/sessions 等表没有 user 归属，WS 广播（如 `session_upserted`）按连接全体发送、不按用户过滤。
- HTTP 连接配置：`server/http-timeouts.ts` 在监听前配置 origin 的连接空闲时间；默认覆盖常见代理的默认空闲池时间，但自定义代理仍需保证其空闲池先于 origin 过期。`HTTP_KEEP_ALIVE_TIMEOUT_MS` 可覆盖默认值，单位为毫秒，必须是 Node 定时器范围内的正整数；非法配置使启动失败。请求头接收超时保持大于连接空闲超时。默认值与校验范围以实现为准，PM2 实例的覆盖值写在 `~/.pm2/ecosystem.config.cjs`。
- **统一的错误响应**：`server/error-response.ts` 把落到全局错误中间件的异常翻成 HTTP 状态与 JSON 体。应用自己抛的 `AppError` 保留自己的状态、code 与 details；请求体本身不合法（body-parser 拒收的坏 JSON、超限的体、被中断的请求）保留它给出的 4xx，不再一律报成 500——手写请求里 Windows 路径的反斜杠没转义，读起来是客户端写错了，不是服务器故障。其余异常一律通用 500，原始消息不进响应体，只进服务端日志。
- **单实例数据库运行时锁**（`server/bootstrap-runtime-lock.ts` → `server/modules/database/runtime-lock.ts`）：`server/index.ts` 在 `load-env.ts` 之后、任何业务模块（含认证中间件）打开 SQLite 之前，按 `DATABASE_PATH` 原子抢占 `<dbPath>.runtime.lock`（临时文件 + `linkSync`，不支持硬链的文件系统回落 `wx`，记录 `{ pid, token, port, appRoot, startedAt }`；内存库跳过）。锁指向存活进程或文件无法解析时按 fail-closed 报错退出并提示使用独立 `DATABASE_PATH`，死进程遗留的陈旧锁通过 `.reclaim.lock` 串行回收；停机与进程 `exit` 时先关库再校验 PID 与令牌归属后释放。
- 启动标记：`~/.cloudcli/local-server.json`（host/port/pid/appRoot），用于 CLI 与健康检查定位实例。
- 异步任务入口只在本次 Codex 运行配置 stdio MCP；宿主凭可信运行上下文登记任务，再以独立 app-server `command/exec` 按原沙箱执行。敏感运行凭证只进 MCP 子进程环境，并从命令环境排除。管理 CLI 使用用户 JWT 调用认证接口。

## 目录地图（两层）

```
server/
  index.ts                 进程入口：路由挂载、静态资源、WS、监听与停机
  load-env.ts              最早加载 .env；DATABASE_PATH 默认 ~/.cloudcli/auth.db
  error-response.ts        全局错误中间件的响应翻译（AppError 保留自身；请求体不合法保留 4xx；其余通用 500）
  modules/
    providers/             ★ 引擎接入层（registry + 6 家 provider + services），见 providers.md
    websocket/             ★ WS 网关（/ws 聊天、/shell 终端、通知、插件代理），见 chat.md
    task-continuations/    ★ 异步任务接续（任务登记、隔离 worker、事务型发件箱、状态机、非抢断派发器与崩溃恢复）
    auth/                  JWT 注册/登录/刷新 + authenticateToken 中间件
    database/              better-sqlite3 连接、schema、migrations 与 repositories
    assets/                聊天上传资产（~/.cloudcli/assets）的上传与读取
    agent/                 无头 Agent API（API key / 平台模式鉴权）；回合生命周期端点：abort、状态查询、按 `sessionId` 单独续聊、`wait:false` 异步提交与结果查询（`agent.routes.ts`）
    bots/                  项目级多实例 Bot 服务（L0/L1 校验、归档/删除级联、项目归档/强删生命周期钩子）与崩溃一致账本/FTS5 记忆内核
    im-channels/           Bot IM 通道适配层（Vercel Chat SDK · Slack Socket Mode 优先，独立 `im.db` + 独立运行时锁、`0600` 凭据存储、默认拒绝白名单与出站二次鉴权、先落库再 ACK、控制回复首发与失败入队前复核用户绑定，补发缺失身份的旧控制回复时取消投递、四层 Slash/Skills/L4/`/btw` 路由、1500ms 流式预览、原子保序收发件箱、`im_session_intents` 孤儿会话回收、7/30 天保留期脱敏与重启对账）
    execution/             统一任务执行与多代理编排内核（SQLite 五表、全局并发队列、工作树与受控合并、非抢断回调发件箱、MCP + REST API）
    notifications/         Web Push（VAPID）+ 桌面通知 WS + 出站 Webhook（用户配置 URL + 签名密钥，密钥仅创建时展示；只发 run 生命周期事件，接收方按事件 id 去重；主动停止 `aborted` 不推 Web Push/桌面通知，权限推送正文改用短操作摘要）
    plugins/               插件注册表、插件子进程、WS 代理
    scheduled-messages/    定时消息与排队消息（调度器 → 无附着 chat turn）
    scheduled-jobs/        定时任务（cron 循环或 run_at 仅一次 + 运行历史；reuse/new 两种会话模式，reuse 可设 rotate_after_days 到龄换新会话并归档旧会话；永不打断在跑回合）
                           含 agent 侧受管 MCP 桥 `cloudcli-scheduled-tasks`（Settings 全局开关 + 启动对账）
    browser-use/           浏览器自动化 service + 本地 MCP 桥接
    local-proxy/           把服务器本机端口上的服务转发给远程浏览器（票据 + 会话 cookie）
    voice/  cli/  git/  file-tree/  worktrees/  projects/  settings/  system/  user/
                           其余领域模块（每个 = routes + services 的薄模块）
  shared/                  interfaces.ts（IProvider 契约）、types.ts（NormalizedMessage、
                           ServerEventKind、AsyncTaskRecord 等）、message-unification.ts、utils.ts
src/
  modules/
    chat/                  ★ 聊天前端（composer、transcript、tools、实时 hooks、store、导出）
    project-workspace/     工作区外壳（布局、标签页、项目/会话列表状态）
    sidebar/  settings/  auth/  provider-auth/  mcp/  skills/  git-panel/  file-tree/
    code-editor/  shell/  standalone-shell/  i18n/  plugins/  browser-use/
    scheduled-jobs/        工作区 Scheduled 标签页 + composer 任务入口（循环/仅一次，见 chat.md / frontend.md）
    voice/  command-palette/  onboarding/  quick-settings-panel/  …
  shared/                  api.ts（fetch 封装）、types.ts、context/（全局 Context）、ui/（通用组件 + 引擎 Logo）
  App.tsx                  路由：/ 与 /session/:sessionId 两个工作区路由
docs/
  core/                    ★ 本套核心文档（中文）
  architecture/            上游自带的聊天运行时深度文档（英文，6+1 篇）
  README.upstream.md       上游原始英文 README 备份
```

## 数据与持久化

| 数据 | 位置 | 说明 |
| --- | --- | --- |
| SQLite（账号/会话元数据/配置/任务） | `~/.cloudcli/auth.db`（`DATABASE_PATH` 可改） | 连接单例 `server/modules/database/connection.ts`，表定义 `schema.ts`，迁移 `migrations.ts` |
| 异步任务目录与产物 | `~/.cloudcli/tasks/<taskId>` | 后台命令日志 `output.log` 与原子结果 `result.json`，支持宿主断电/崩溃重启后自动扫描补录入库 |
| 聊天上传资产 | `~/.cloudcli/assets` | 存储清理开启时，`inline-*`、`zcode-*` 按时间清理（读历史时重新生成），上传文件只在选中“同时删除对话”且无人引用时清理。`server/modules/assets`；聊天发送只信任该目录**直接子文件**（`chat-websocket.service.ts` 过滤） |
| 插件本体与启用状态 | `~/.cloudcli/plugins` + `~/.cloudcli/plugins.json` | `server/modules/plugins`（注册表扫描 + 子进程管理）；首次访问时从旧 `~/.claude-code-ui` 一次性自动迁移（`migrateLegacyPluginPaths`）；生产安装用 `npm install --ignore-scripts --include=dev` 补齐构建依赖，装完对 `node-pty` 等原生模块 `npm rebuild`（`plugin-registry.service.ts`） |
| 各引擎会话原件 | `~/.claude` / `~/.codex` / `~/.cursor` / `~/.local/share/opencode` / `~/.zcode` / `~/.gemini/antigravity*` | 云 CLI 不复制、不改写；同步器只读解析后把元数据 upsert进 SQLite（`sessions` 表含 `jsonl_path` 与 `auto_title_status`）；会话名跟随引擎标题，用户在应用内改过名的行带 `name_locked=1` 永不被引擎覆盖；`auto_title_status` 持久化本地自动标题的一次性结果（`NULL`/`generated`/`failed`/`legacy`），避免重启丢状态或失败后重复重试；用户置顶的行带 `isPinned=1`，项目内会话分页和跨项目「对话」流都由服务端按「置顶优先、再按活跃时间倒序」分页，前端排序必须与之一致，否则翻页会错位。fork 出的会话带祖先链上下文（`getForkAncestors` 递归 CTE 沿 `forked_from_session_id` 同项目同 provider 上溯，止于归档、缺失、跨项目或跨 provider 的祖先，UNION 去重防环）；项目会话接口与 WS 摘要携带该上下文，侧栏把 fork 会话缩进挂到祖先树下，祖先不占分页位；祖先被删除、改名或行 upsert 时上下文实时保活 |
| 运行结束记录 | 服务进程内存（有界，约百条） | `server/modules/diagnostics`：每个 run 为什么结束（见 [chat.md](./chat.md)）。刻意不入库——它服务于"刚刚出了什么事"，重启即弃；`GET /api/diagnostics/runs` 读出，前端诊断报告把它和浏览器侧证据合成一份文件 |
| 回合失败最终错误（每会话一行） | `session_turn_failures` 表 | 通知编排层 `notifyRunFailed` 落库（引擎转录普遍只留逐次重试行、不留最终错误）；agy 历史读取用它把重载后时间线末尾的折叠错误行改写为用户在推送里看到的最终错误（`antigravity-sessions.provider.ts` 的 `overlayStoredTurnFailure`，仅末行为错误且记录更新时生效）；会话删除不级联清理，孤儿行无害 |
| 进行中的会话工作与重启中断记录 | `session_work` 表 | 工作结束即删；服务启动时仍未结束的行记为中断，历史在该处显示提示（见 providers.md「服务重启中断提示」）；随会话级联删除 |
| 执行编排索引与发件箱 | `execution_batches` / `execution_tasks` / `execution_runs` / `execution_cancellation_tombstones` / `execution_callbacks`（`auth.db`） + 事件流 `~/.cloudcli/executions/<runId>/events.jsonl` | 主体隔离幂等（`UNIQUE(principal_key, request_id)`）、显式批次封存、按 `worker_session_id` 接管手动续聊、非抢断回调租约与崩溃恢复。启动仅恢复数据库记录，脚本进程停止情况不明时保留现场 |
| Bot 工作台议程与自主复查 | `auth.db` 的 `bot_agenda_settings`、`bot_agenda_items`、`bot_agenda_events` | 按专属工作区 Bot 单一事实源维护（`.bot/STATE.md` 与 `bots.working_state_json` 同源派生与对账，消除双轨拆分），自主复查默认关闭且仅限用户在工作台顶栏切换总开关。Web 对话、IM 通道、定时巡检与复查回合共用 `bot_agenda`（`list`/`upsert`/`resolve`）；`resolve(outcome='dropped')` 自动联动 `BotMemoryManager.retain` 沉淀长期 `decision` 记忆至 `MEMORY.md`。到期项合并至专用复查复用会话（7 天自动轮转）经 `runDetachedChatTurn` 在 Bot 无人值守权限上限内只读取证，支持每日 12 次配额、忙时礼貌退让、5/15/60 分钟失败退避熔断与 22:00–08:00 免打扰通知重试；项目/Bot 归档、用户停用或全局定时任务关闭时自动置 `enabled=0` 并撤销待发重试。 |
| 多实例 Bot 控制面与工作区记忆 | `bots` 表 + `sessions` 的 `bot_id`/`bot_l0_snapshot` 列 + `scheduled_jobs.bot_id` 列 + `scheduled_job_runs.launched_at` 列（`auth.db`） + 工作区 `{AGENTS.md, MEMORY.md, .bot/{STATE.md, episodes/, knowledge/, ledger.jsonl, index.db, consolidation-cursors.json}}` | 严格遵守「一工作目录一专属 Bot」（创建时按真实目录查重，项目仍用原绝对路径关联，`bots.project_path UNIQUE`，归档后仍占用原目录，永久删除后才能重新绑定，前端目录选择器置灰已绑定目录），默认权限档位 `acceptEdits`（自动接受编辑，`bypassPermissions` 须按 Bot 显式授权）；`auth.db` 仅保存控制面元数据，Bot 记忆全部收归工作区（无 `~/.cloudcli/bots/` 宿主副本）。工作目录在磁盘存在时由 `bot-workspace.store.ts` 幂等初始化 `AGENTS.md`（受控标记块，不覆盖已有项目规范）、`MEMORY.md`、`.bot/STATE.md`、`.bot/episodes/`、`.bot/knowledge/` 并将 `.bot/`（子目录工作区写入 `/<rel>/.bot/`）写入真实 Git 仓库根的 `.git/info/exclude`（兼容普通仓与 linked worktree；创建写盘失败自动回滚 `bots` 行，读取/列表按单 Bot 隔离文件系统异常并通过 `workspaceSyncError` 报告同步故障，更新走先写 Markdown 再刷 DB 镜像）；`.bot/ledger.jsonl` 是工作区级追加事件原件（带幂等 `opId`、`supersedesRecordId` 单事件替换、循环写满 `fsync`、崩溃尾行截断恢复与 Fail-Stop 损坏检测；不按 `botId` 拒收旧条目，同目录删旧 Bot 保留 `.bot/` 后新建 Bot 可无缝继承记忆）；`.bot/index.db`（schema v3）为唯一派生 SQLite 库，同库合并维护账本混合视图（`applied_ops`/`invalidated_tombstones`/`memory_records`（含 `embedding_json`/`embedding_dim`/`embedding_model`）/`memory_fts` + `ledger_applied_byte_offset`/`ledger_embedding_model` 游标）与工作区 Markdown H1/H2/H3 增量切片混合索引（`md_files`/`md_chunks`/`md_chunks_fts`，CJK 2/3-gram + BM25 零配置降级，配置 Embedding 后账本与工作区 Markdown 双路均启用 FTS5 + 向量余弦相似度 RRF 混合重排，且单次 `recall()` 仅计算一次 query 向量双路共享、探测失败即单次快速降级 FTS5；嵌入请求按 32 条切批串行发送，单批失败保留已成功批并由下次同步/召回自动补算，仅全部成功时写入完成标记；支持设置页「Bot 记忆」（`app_config` 键 `bot_memory_embedding_settings`，经 `/api/bots/settings/embedding*` 提供热生效读写、API Key 脱敏、`/test` 连通性探针、`/models` 模型列表拉取及一键恢复环境变量，显式 `clearApiKey` 持久化 `apiKeyCleared` 标记阻止同源回退读 env Key，跨 origin 变更自动丢弃旧 UI Key）覆盖 `CLOUDCLI_BOT_EMBEDDING_{URL,MODEL,API_KEY,TIMEOUT_MS,MIN_COSINE}`；同时支持在「Bot 记忆」设置页通过 `app_config` 键 `bot_consolidation_settings`（`/api/bots/settings/consolidation`）配置全局后台记忆整理引擎、模型与思考等级（`bot_default` 跟随各 Bot 自身引擎，`custom` 固定指定五家 Coordinator 引擎之一并热生效）），缺失或旧版 `.bot/index.db` 时直接走临时库 + `rename` 单次原子全量重建账本与 Markdown 切片（显式重建在 `MEMORY.md` 非空时先对账吸收手写行，缺失/清空时从账本恢复）；`BotMemoryManager` 按规范化工作区路径串行加锁，所有写操作在队内执行前复核 Bot 归属、活跃态与删除栅栏，目录缺失时快速失败（`BOT_WORKSPACE_UNAVAILABLE`），权限/I/O 异常显式透传不静默返空；同步维护 `MEMORY.md`（`<!-- mem:<recordId> -->` 锚点，标失效/替换自动清理或重绑；手改 `MEMORY.md` 新增无锚点行、修改锚点行正文或删除行时按 `index_meta.memory_md_reconciled_sha256` + `memory_md_reconciled_ids` 基线双向对账入 `.bot/ledger.jsonl` 并原地回填锚点、保护未完成镜像的账本提交且抑制自写回声；超过 28 条或 3200 字高水位时按保留分滞回归档冷条目至 `.bot/knowledge/memory-archive.md` 回落至 20 条 / 2200 字以内，归档项保留原锚点与账本活跃态，与对账、失效清理及索引重建联动防回灌）与可选外部记忆提供者（`BotExternalMemoryProvider`：支持通用 HTTP 桥 `CLOUDCLI_BOT_EXTERNAL_MEMORY_URL`（`/retain` 与 `/invalidate` 均静默兼容只读桥 `404`/`501`）及内置只读 `QmdExternalMemoryProvider`（`CLOUDCLI_BOT_QMD_{URL,COLLECTIONS,SEARCH_MODE,TIMEOUT_MS,SCORE_DISCOUNT,API_KEY}` 直连本机 `qmd` HTTP daemon `POST /query` 与无状态 `POST /mcp` `get`，支持 `lex`/`hybrid`/`deep` 档位、召回结果按集合白名单过滤后再补读 YAML frontmatter 空片段（短时缓存，补读超时保留原摘要）、受白名单与路径穿越守卫约束的 `readDocument()` 只读原文分段读取、分数折扣封顶 `0.88`、稳定路径+标题哈希 `recordId`、同路径防自环过滤与 `external-ref` 来源标注）；`BotMemoryManager.recall()` 并行外部召回具备独立子超时软预算（QMD 默认 `600ms`，最高 `1000ms`，低于续轮 `1200ms` 总上限），超时/故障仅降级外部结果为 `[]` 并完整保留本地账本与工作区命中，支持并行 `AbortSignal` `recall`、`retain` 与 `invalidate` 同步及本地墓碑兜底过滤，fail-open 不影响本地原件）；Claude/Codex 会话首次运行时将角色快照冻结写入 `sessions.bot_l0_snapshot`（修改角色设定仅影响新会话或 `/clear` 清空快照后）；Bot 归档同事务停用关联定时任务并撤销未启动（`launched_at IS NULL`）的在途运行记录；已归档 Bot 可经 `DELETE /api/bots/:botId` 永久删除（经 `runWorkspaceExclusive` 串行排空工作区队列并阻止在途写入复活账本，解绑会话并删定时任务，根目录 `AGENTS.md`/`MEMORY.md` 始终保留，仅 `cleanWorkspaceMeta=true` 时清理 `.bot/` 目录并在失败时返回 `workspaceMetaCleanupError`）；项目强删（`force=true`）置位 `isProjectForceDeleting` 发射围栏、释放 `.bot/index.db` 句柄并同事务清理定时任务与控制面行（保留工作区磁盘文件） |
| Bot IM 通道状态与凭据 | `im.db`（`IM_DATABASE_PATH` 或 `DATABASE_PATH` 同目录）+ `im-credentials.json`（`0600`） | 物理隔离于 `auth.db`，带独立 `<imDbPath>.runtime.lock`；损坏或被锁时 Fail-Closed 降级停用 IM 而不影响主站；内存库测试模式切纯内存；`installMode === 'git'` 默认不自动拉起外部连接（需 `CLOUDCLI_ENABLE_IM=1`）；凭据支持受白名单前缀（`CLOUDCLI_IM_*`/`SLACK_*`）约束的 `env:` 引用 |
| 前端构建产物 | `dist/`（vite build） | Express 静态托管 + SPA fallback |
| 服务端构建产物 | `dist-server/` | `tsc + tsc-alias` 先产出 `dist-server.next`，`scripts/promote-dist-server.mjs` 原子晋升（保留 `dist-server.old`；`preserver` 钩子启动前自愈） |

**数据库改动规则**：改 `schema.ts` 必须同时写 `migrations.ts` 增量迁移（初始化走 INIT_SCHEMA_SQL，存量库走迁移链），并更新本文。


## 认证与安全边界

- **JWT**：`server/modules/auth/auth.middleware.ts`。密钥取 env `JWT_SECRET`，否则自动生成入库（`app_config.jwt_secret`）。token 7 天有效，半衰期自动刷新（响应头 `X-Refreshed-Token`）。`/api/*` 一律 `Cache-Control: no-store` 且关闭 ETag——304 会让浏览器把缓存里旧 200 的过期刷新 token 交回前端；前端对响应头 token 也只接受未过期且不早于当前 token 的（`storeRefreshedAuthToken`）。WS 走 query string 或 Authorization 头鉴权（`websocket-auth.service.ts`）。
- **执行 MCP 与 REST**：`/mcp/execution` 在通用 `/api` 鉴权之外单独挂载，仅接受本机非浏览器请求并校验传输层凭据（外部静态 `CLOUDCLI_EXECUTION_TOKEN`，或受管 stdio 桥 `cloudcli-execution` 携带的受管令牌：带会话头时按总控身份结算，不带时等同外部编排器；无工具参数令牌，Worker 会话带会话头也在服务端拒绝）；`/api/executions` 与 `/api/settings/execution` 挂在 `authenticateToken` + `parseAuthenticatedBody` 之后。聊天编排由全局设置控制，关闭后带会话头的调用立即失去总控身份。外部静态凭据独立。详情见 providers.md「本机执行 MCP」。
- **Bot 人设确认**：`bot_profile_proposals` 按 Bot 保存提案 ID、来源会话、人设摘要哈希和确认时间。新卡片通过更新 Bot 时的 `proposalId` 确认，数据库在同一事务里更新人设和确认记录。重复确认不重写配置。旧卡可继续应用，缺少记录时状态为 `unknown`。
- **Bot 记忆 MCP、REST 与运行态接线**：`/mcp/bots` 在通用 `/api` 鉴权之外单独挂载（`parsePublicBody` 1MB），仅接受本机非浏览器直连请求，并通过绑定 `(botId, sessionId, generation)` 的内存态不透明 Bearer 令牌与三合一忙态校验防越权（工具入参严格模式，不接受 `botId` 或令牌，暴露 `bot_agenda`、`bot_state_get`、`bot_state_patch`、`bot_memory_recall`、`bot_memory_read`、`bot_memory_retain`、`bot_memory_invalidate`、`bot_profile_propose` 8 个工具并透传 `opId` 幂等与 `409 BOT_MEMORY_OP_CONFLICT`，其中 `bot_agenda` 面向 Web/IM/定时/复查全回合统一维护工作台议程而禁止工具修改总开关，`bot_memory_retain` 仅写入 `semantic` 长期记忆、强制 `importance >= 4`、剥离前导日记日期前缀并在未传 `supersedesRecordId` 时拦截 `AGENTS.md` 人设副本与近似重复长期记忆，`bot_profile_propose` 生成唯一 `proposalId` 区分同人设不同目标的提案）；`/api/bots` 管理 REST 路由挂在 `authenticateToken` + `parseAuthenticatedBody` 之后（含只读议程看板 `GET /:botId/agenda`、唯一硬熔断开关 `PUT /:botId/agenda/settings`、默认按 `semantic` 过滤的 `GET /:botId/memory` 与 `DELETE /api/bots/:botId`，仅允许删除已归档 Bot 并解绑会话，已无 `/pause` 路由）；受管 MCP 权限边界：`cloudcli-bot`、`cloudcli-execution`、`cloudcli-scheduled-tasks` 在 Claude/ZCode/Antigravity 自动放行，`cloudcli-browser` 仍按原策略审批；仅在活跃 Bot 会话按会话动态注入 `cloudcli-bot`（覆盖 ZCode / Claude / Codex / Antigravity / OpenCode 五家 Coordinator 引擎，经 `cloudcli bots-mcp` stdio 桥转发），组合根在启动时调用 `botsRuntime.startup()` 挂接活跃 Bot 工作区文件监听，并经 `setBotSessionTurnHook`、`setScheduledJobBotHook`、`setScheduledJobRotationHook`、`setBotDeactivationHook`、`setSessionInvalidationHook`、`setProjectDeleteLifecycleHook` 完成单 Bot 互斥、AC-3 起跑前二次校验、AC-4 原子会话初始化、工作区文件监听（`AGENTS.md`/`MEMORY.md`/`.bot/STATE.md` 变化经 `broadcastBotsChanged` 推送轻量 `bots_changed` WS 帧实时刷新前端）以及 `BotTitleGenerator`（交互首轮同步以剥离信封后的首句种好回落标题，并后台复用 `bot_consolidation_settings` 整理模型且强制 `effort=low` 经 `runEphemeralAgentPrompt` 异步生成短标题、尊重 `name_locked` 并在失败/超时时静默保留回落标题）与 `BotAutoConsolidator`（按 `sessionId` 独立维护 5 分钟空闲队列并持久化增量游标至 `.bot/consolidation-cursors.json`（待重试的整理计划必须包含提取时的工作台快照，校验失败时保留游标并丢弃无效计划），在空闲、`/clear`、定时轮转、上下文压缩完成（手动 `/compact` 与引擎自动压缩）四处预装已绑定 `scheduled_jobs` 清单、本轮已执行的 `bot_memory_retain/invalidate` 操作及混合检索预召回的相关长期记忆（覆盖 `.bot/knowledge/memory-archive.md` 冷归档 `recordId` 白名单），经 `runEphemeralAgentPrompt` 按留头保尾双窗口分别判断未完会话交接、工作台变更和长期事实；交接摘要仅在存在未完事项时写入 `.bot/episodes/YYYY-MM-DD.md` 供近 3 天热快照续接而不再双写 `episodic` 永久账本，工作台与长期事实分别同步至 `.bot/STATE.md` / `MEMORY.md`（跳过 `compact` 通知行、`isCompactSummary` 全量摘要与纯 `/compact` 指令，支持按白名单 `[id=<recordId>]` 单事件替换冲突旧记忆与作废过期规则）并广播 `bots_changed`，压缩成功后同步清空该会话内存态联想去重集以便压缩后按需重召回，前台抢占经同步 `preempt` + 每步 `await` 代次复核 + 工作台 CAS 比对保证零脏写且绝不改写 `AGENTS.md`）。
- **Bot IM 通道 REST 与生命周期**：`/api/im-channels` 挂在 `authenticateToken` + `parseAuthenticatedBody` 之后，对外只返回掩码凭据摘要；组合根在 `setBotDeactivationHook` 与 `setSessionInvalidationHook` 单点多播给 `imChannelsModule`，Bot/项目失活时自动停用连接并取消未启动收发任务。
- Git 面板和编排统一在主仓 `.worktrees/` 创建链接工作树，必要时写入 Git 本地 `info/exclude`。子目录项目保留仓库相对路径。
- **可选 API key**：普通 `/api` 请求受 `validateApiKey` 保护；任务桥接和签名媒体读取入口在此前挂载并使用各自专用凭据；agent 模块另走 API key / 平台双模鉴权。
- **请求体在鉴权后解析**（上游 #1805）：`express.json/urlencoded` 不再全局挂载，而是按挂载点跟在鉴权中间件之后（`parseAuthenticatedBody`，50MB）；自鉴权的入口（任务桥、执行 MCP、签名媒体、登录、agent API 的 key 鉴权）用 1MB 的 `parsePublicBody`，未认证客户端无法让服务器缓冲大载荷。
- **凭据比较恒定时间**（上游 #1804）：`secretsMatch`（`server/shared/utils.ts`）用于 `x-api-key` 与 Browser MCP 令牌比较，杜绝时序侧信道。
- **模型目录的 API key 读取**：`/api/providers` 整体要求 JWT，只有 `GET /:provider/models` 经 `authenticateTokenOrApiKeyWhen` 同时接受用户 API key（`X-API-Key` 或 `Authorization: Bearer ck_…`，不读查询串），供调 `/api/agent` 的自动化查可用模型；该挂载下的写操作与 MCP 配置仍只认 JWT。
- **上传白名单**：`chat.send` 的附件只放行 `~/.cloudcli/assets` 直接子文件，防止任意路径读。
- **`file:` 链接白名单**：会话里引擎产出的本地文件链接走只读端点，目录白名单含工作区根（`WORKSPACES_ROOT`，默认用户主目录）、`~/Downloads`、各引擎数据根与系统临时目录（`server/modules/file-tree` 的 `externalReadOnlyRoots` 与 `resolveReadablePath`），以及运维通过 `CLOUDCLI_EXTRA_READ_ROOTS`（按 `path.delimiter` 分隔的绝对路径，Windows 为 `;`）追加的只读根，只应列具体目录、勿放开整个 home，防止越权读盘；全部只读，realpath 前缀比对防符号链接逃逸，写路径仍只锁项目根。
- **独立预览源**（`server/modules/local-proxy`）：聊天里的本机 HTTP 链接由主站 JWT 端点换取 60 秒、绑定用户/目标的一次性票据，不能直接在主域服务项目 HTML。独立回环监听器兑换票据，303 跳回原路径；仅在其专属 HTTPS 域名使用 host-only 会话 cookie，最多八小时且不能超过签发 JWT 有效期。主站拒绝预览 Host/Origin 的 HTTP 与 WebSocket。主站无旧代理路径或 Referer 回退。
- **部署**：设 `CLOUDCLI_PUBLIC_URL=https://app.example.com`（已有公网主站 URL），`CLOUDCLI_PREVIEW_ORIGIN=https://preview.example.com`（优先用独立主机名，只有一个主机名时可只换 HTTPS 端口，见下）、`CLOUDCLI_PREVIEW_PORT=3032`。Cloudflare Tunnel 或反向代理分两条规则：`app.example.com → http://127.0.0.1:3030`（以实际主站端口为准），`preview.example.com → http://127.0.0.1:3032`，保持原始 Host；只信真实 Host，勿把预览转给主站。只有一个主机名时（如 Tailscale），主站与预览都用 HTTPS 且端口不同即可：`CLOUDCLI_PREVIEW_ORIGIN=https://<主机名>:8444`，加 `tailscale serve --bg --https=8444 http://127.0.0.1:3032`。登录令牌存在主站源的 localStorage，浏览器按源（含端口）隔离，主站也不认 cookie，所以预览页读不到登录；此时主站按主机名加端口识别预览流量。**只有该主机名上能访问到的所有 HTTPS 服务都可信时才能这样用**，因为 cookie 不分端口，双向都会暴露：其他端口的服务会随浏览器请求收到 `__Host-cloudcli_preview`（HttpOnly 只挡页面脚本，不挡服务端），在会话到期前可凭它访问当前预览目标，哪怕该服务自己不用 cookie；反过来，预览页能读到其他服务的非 HttpOnly cookie，并能带着 cookie 向它们发请求。做不到就用独立主机名。不需要改主域证书策略或开放第二个公网监听端口。应使用从未托管其他内容的独立主机名；主站 URL 缺失、配置不合法或与预览域同主机名同端口时禁用预览，不影响主站。没有配置/端口占用不影响主站；远程预览不可用，不回退。退出主站不会撤销已签发 JWT 或预览会话（最多八小时或 JWT 到期，重启清空）。Platform 免登录模式没有 JWT 截止时间，不能签发预览票据。本机用户仍可直开 localhost。
- **边界**：目标固定为会话绑定的回环 HTTP 端口。预览支持资源、根路径 API、表单及流式上传；兑换响应使用 no-referrer，预览页面响应使用 same-origin（允许原生表单，跨源不发送 Referer）；不转发登录 Cookie、Authorization、上游 Set-Cookie 或跨端口重定向。项目自定义登录 Cookie、Service Worker/PWA 安装、HMR WebSocket 不受支持。单个预览域与主站隔离，但不同预览共享该域；换项目前请关闭旧预览标签，切勿在同一浏览器并行预览不同信任级别的项目。旧标签可能访问新会话目标；使用独立浏览器配置文件分隔。项目 HTML 自行发起的跳转不属于代理重写范围。

## 构建与部署

Web 端默认只通知新版本。只有"git 仓库目录安装 + PM2 托管"的实例提供一键更新；其他安装（npm 全局、固定运行目录、平台托管等）的 `GET /api/system/update/status` 返回 `supported: false`，`POST /api/system/update` 返回 HTTP 410 和可读错误，不执行安装或重启命令。

**UI 自更新**：`server/modules/system` 定时 `git fetch` 当前分支的上游，与本地 HEAD、运行中构建（`dist/build-info.json`，vite 构建时写入完整 commit）比较——落后上游给「更新并重启」，HEAD 超前于运行构建给「构建并重启」。点击后服务端同步占用本安装的更新锁、写任务状态并拉起 `scripts/self-update.mjs`；状态、日志和锁按安装目录分开存放在 `~/.cloudcli/updates/<目录名>-<哈希>/`。脚本接管更新锁，并持有 `~/.cloudcli/deploy.lock`，与 `scripts/deploy.mjs` 互斥。它先二次 detach 脱离服务进程树（否则 PM2 的 tree-kill 会连带杀掉它），再 ff-only 拉取 → 依赖变了才先用硬链接备份 `node_modules`，再停服务装依赖 → 前端构建到 `dist.next`、服务端照常原子晋升 → 替换 `dist` → `pm2 restart`。被替换的依赖和两份构建留在 `*.old`，直到 `/health` 连续三次以目标提交（`commit` 字段）应答；此前任一步失败，包括重启后 3 分钟内没有确认，都先停掉可能在跑的新服务，再回到原提交、换回 `*.old` 并拉起旧版本；停不掉就不动文件，保留 `*.old` 并报错，之后的更新在确认当前构建能正常运行前拒绝执行，不删这些备份。结果只由脚本记录，成功后执行 `pm2 save` 并删除 `*.old`。脚本中途死亡时，服务在下次读状态时把任务记为失败。工作区有未提交改动或与上游分叉时拒绝执行。

```bash
npm run build        # build:client (vite → dist/) + build:server (tsc → dist-server 原子晋升)
npm run server       # node dist-server/server/index.js —— 生产启动就这一个进程
npm run dev          # tsx 跑 server(3001) + vite HMR(5173)，开发用
npm test             # 服务端测试（tsx --test server/**/*.test.ts）
npm run test:client  # 前端测试（vitest）
npm run lint         # oxlint src/ server/
npm run typecheck    # 前后端双 tsconfig --noEmit
```

- 本仓库生产实例用 **PM2** 托管，应用名为 `cloudcli`。`pnpm run deploy` 用部署锁串行执行，先构建 tarball，在独立的 `~/.cloudcli/runtime-next-<pid>` 完成生产依赖安装和原生依赖检查，再受控切换为 `~/.cloudcli/runtime`；服务入口固定为 `~/.cloudcli/runtime/node_modules/cloudcli/dist-server/server/index.js`，上一版保留在 `~/.cloudcli/runtime-previous`，启动或健康检查失败时自动恢复。部署包 tarball 落在 `~/.cloudcli/deploy`，成功部署后只保留最新 2 个——回滚走 `runtime-previous`、源码回退走 git，不依赖部署包；失败部署不动存量。首次从其他入口迁移时会重建 PM2 进程条目，固定入口生效后的部署只做原地重启。全局 `cloudcli` 命令稳定指向该运行目录。部署脚本启动时会把自己重新拉起成 detached 后台进程（日志 `~/.cloudcli/deploy.log`），调用方只跟读日志——终端关闭或 pm2 切换重启了托管调用方的服务，都不会让部署停在半路；中断时 exit 钩子清理暂存目录并明确告知线上未变更。PM2 配置在宿主机，不在仓库内；重启会切断在线 WebSocket（详见根目录 `AGENTS.md`）。
- 提交钩子：husky + lint-staged（oxlint）+ commitlint（Conventional Commits）+ 核心文档同步守卫（`scripts/hooks/check-doc-sync.mjs`）。

## 扩展检查单

| 要做什么 | 看哪里 |
| --- | --- |
| 新增 REST 领域模块 | 按 `.agents/skills/backend-module-standards` 的模块规范：`server/modules/<域>/`（routes + services），在 `server/index.ts` 挂路由 |
| 新增/改数据库表 | `database/schema.ts` + `migrations.ts` + `database/repositories/`，并更新本文 |
| 新增引擎 | [providers.md](./providers.md) 的六步清单 |
| 新增 WS 消息类型 | [chat.md](./chat.md) 的扩展检查单 |
| 新增前端大块 UI | [frontend.md](./frontend.md) + `.agents/skills/frontend-module-standards` |

## 签名媒体直连

`media` 模块把媒体授权与字节传输分开。申请入口沿用 API key、登录和平台用户规则，批量校验资源并返回短期 URL；签名读取入口只接受专用签名票据，挂在通用 API key 中间件之前。媒体票据使用从安装密钥按专用用途派生的密钥，绑定用户、用途及规范化资源，不能作为登录令牌；有效期不超过登录令牌剩余期。预览签发按固定窗口确定性计算（`iat` 取窗口起点、无随机 `jti`），同一资源在同一窗口内两次签发得到相同 URL，浏览器 HTTP 缓存以完整 URL 为键，URL 稳定才能命中缓存。具体协议类型以 `shared/protocol/signedMedia.ts` 为准。

下载单独通过 `POST /api/media/download-url` 鉴权签发，票据绑定文件版本与下载用途，只能通过 `GET /api/media/download` 获取附件。下载保留原读取权限和 Range 支持，允许非预览类型，禁止缓存及中间层压缩。文件打开并复核版本后才写附件头。

签发和读取都经文件服务校验项目、外部白名单和 realpath；签名读取还校验用户存在、预览时的媒体类型（图片白名单 + 音频/视频前缀，`.mp4` 查表得的 `application/mp4` 在签发前归一为 `video/mp4`，无扩展名的 octet-stream 仍 415）及打开文件的身份。`304` 前也完成授权检查。字节响应允许与票据窗口等长的私有 `max-age` 缓存，到期后浏览器用 ETag 再验证，因此被编辑的文件最迟一个窗口内刷新，且不刷新登录令牌；音视频响应支持 Range 单区间请求（可满足 206 + `Content-Range`，首字节越界 416，语法不合法或 `If-Range` 与当前 ETag 不符时回退 200 全量），并声明 `Accept-Ranges: bytes`，浏览器据此边下边播、拖动进度；SVG 以 sandbox CSP 和 `nosniff` 限制主动内容。持有者在有效期内可访问对应文件，退出登录不主动撤销已签发票据，已传输字节不能收回。路径与文件仍保存在现有位置，不迁移数据。
