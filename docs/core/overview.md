# 系统全景（Overview）
> 基准：7eb37544 / 2026-12-31

> **核心文档**：本文描述整个系统的进程拓扑、目录地图、数据分布与部署方式。
> 改动 `server/index.ts`、数据库 schema、构建产物结构或部署方式时**必须同步更新本文**。
> 普通 bug 修复不动架构的不需要更新（提交时走 `--no-verify`，见 `AGENTS.md`）。

其他核心文档：[providers.md](./providers.md)（引擎接入）· [chat.md](./chat.md)（聊天链路）· [frontend.md](./frontend.md)（前端架构）· [bots.md](./bots.md)（Bot/记忆）· [im-channels.md](./im-channels.md)（IM 通道）· [execution.md](./execution.md)（多代理编排与异步接续）

## 进程拓扑

整个产品是**一个 Node 进程**：Express 同时提供静态资源、REST API 和 WebSocket。

```mermaid
flowchart LR
  B["浏览器 / PWA"] -->|HTTP 静态资源 dist/| S
  B -->|REST /api/*| S
  B -->|WS /ws · /ws/voice · /shell · /desktop-notifications · /plugin-ws/:name| S
  S["Express · server/index.ts · :3001"]
  S -->|"spawn / SDK"| E1["claude SDK"]
  S -->|stdio JSONRPC| E2["codex app-server"]
  S -->|CLI| E3["opencode"]
  S -->|协议客户端| E4["zcode 引擎"]
  S -->|ACP| E5["agy (Antigravity)"]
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
- HTTP 监听前完成数据库、会话恢复、Bot 和 IM 本地初始化。监听后才在后台发起 IM 自动连接。启动日志用 `[Startup]` 标记阶段耗时和进程累计耗时。
- 首次从旧版新增映射列才回填原生 ID；之后重启不会覆写未发送草稿的空原生 ID。
- 旧会话的项目路径修复每次初始化均可运行；仅为缺失且非空白的不同路径生成项目 ID，保持已有项目名称、ID、归档与星标。
- 启动标记：`<CLOUDCLI_DATA_DIR>/local-server.json`（生产默认 `~/.cloudcli/local-server.json`，包含 host/port/pid/appRoot），用于 CLI 与健康检查定位实例。
- **DEV 环境默认隔离**（`server/load-env.ts` 的 `applyRuntimeEnvironmentDefaults` + `server/shared/utils.ts` 的 `getCloudCliDataDir`）：`git` 检出（`npm run dev`、worktree、`dev-smoke.mjs`）默认不共享 `~/.cloudcli/` 与宿主引擎目录；未显式设置 `CLOUDCLI_DEV_SHARED_HOME=1` 时，`CLOUDCLI_DATA_DIR` 默认落到 `<APP_ROOT>/.dev-runtime`（或显式 `DATABASE_PATH` 所在目录），`auth.db`、`im.db`、`local-server.json`、`assets`、`executions`、`tasks`、`browser-use/profiles` 与五个在役引擎及 Cursor 只读历史目录（`CLOUDCLI_ANTIGRAVITY_DATA_DIR`、`ZCODE_STORAGE_DIR`、`CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`XDG_DATA_HOME`、`CLOUDCLI_CURSOR_DATA_DIR`）全部收口于该隔离目录，避免开发实例覆盖生产标记或向共享引擎目录写入临时会话。`npm` 生产安装维持 `~/.cloudcli` 与默认引擎目录不变。
- 异步任务入口只在本次 Codex 运行配置 stdio MCP；宿主凭可信运行上下文登记任务，再以独立 app-server `command/exec` 按原沙箱执行。敏感运行凭证只进 MCP 子进程环境，并从命令环境排除。管理 CLI 使用用户 JWT 调用认证接口。

## 目录地图（两层）

```
server/
  index.ts                 进程入口：路由挂载、静态资源、WS、监听与停机
  load-env.ts              最早按「显式环境变量 > .env.worktree > .env」加载端口与配置；npm 生产默认 ~/.cloudcli/auth.db，git 开发模式默认隔离至 .dev-runtime 与独立引擎目录
  error-response.ts        全局错误中间件的响应翻译（AppError 保留自身；请求体不合法保留 4xx；其余通用 500）
  modules/
    providers/             ★ 引擎接入层（registry + 5 家在役 provider + Cursor 只读历史 + services），见 providers.md
    websocket/             ★ WS 网关（/ws 聊天、/ws/voice 流式语音、/shell 终端、通知、插件代理），见 chat.md
    task-continuations/    ★ 异步任务接续（任务登记、隔离 worker、事务型发件箱、状态机、非抢断派发器与崩溃恢复）
    auth/                  JWT 注册/登录/刷新 + authenticateToken 中间件
    database/              better-sqlite3 连接、schema、migrations 与 repositories
    assets/                聊天上传资产（~/.cloudcli/assets）的上传与读取
    agent/                 无头 Agent API（API key / 平台模式鉴权）；回合生命周期端点：abort、状态查询、按 `sessionId` 单独续聊、`wait:false` 异步提交与结果查询（`agent.routes.ts`）
    bots/                  项目级多实例 Bot 服务、工作台议程与工作区记忆内核，见 bots.md
    im-channels/           Bot IM 通道适配层（Slack 与微信双平台驱动，独立 im.db + 运行时锁），见 im-channels.md
    execution/             统一任务执行与多代理编排内核（SQLite 五表、工作树、回调发件箱、MCP + REST），见 execution.md
    notifications/         Web Push（VAPID，默认 `https://github.com/iazrael/cloudcli`，可通过 `VAPID_SUBJECT` 覆盖；多设备订阅共存时单设备退订不关总开关，失败日志脱敏并带 30s 超时）+ 桌面通知 WS + 出站 Webhook（用户配置 URL + 签名密钥，密钥仅创建时展示；只发 run 生命周期事件，接收方按事件 id 去重；主动停止 `aborted` 不推 Web Push/桌面通知，权限推送正文改用短操作摘要）
    plugins/               插件注册表、插件子进程、WS 代理
    scheduled-messages/    定时消息与排队消息（调度器 → 无附着 chat turn）
    scheduled-jobs/        定时任务（cron 循环或 run_at 仅一次 + 运行历史；reuse/new 两种会话模式，reuse 可设 rotate_after_days 到龄换新会话并归档旧会话；永不打断在跑回合）
                           含 agent 侧受管 MCP 桥 `cloudcli-scheduled-tasks`（Settings 全局开关 + 启动对账）
    browser-use/           浏览器自动化（MCP 桥接）与手动遥控浏览器（实时画面、点击/滑动/输入、手机/电脑视口切换，同池 30 分钟 TTL 回收）
    local-proxy/           把服务器本机端口上的服务转发给远程浏览器（票据 + 会话 cookie）
    commands/  diagnostics/  media/  voice/  cli/  git/  file-tree/  worktrees/  projects/  settings/  system/  user/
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
    bots/  downloads/  executions/  project-creation-wizard/  version-upgrade/
    command-palette/  onboarding/  quick-settings-panel/  …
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
| 各引擎会话原件 | `~/.claude` / `~/.codex` / `~/.cursor` / `~/.local/share/opencode` / `~/.zcode` / `~/.gemini/antigravity*` | CloudCLI 不复制原件。Cursor 仅按既有索引读原生正文，不再扫描；在役引擎的同步器解析后把元数据 upsert 进 SQLite（`sessions` 表含 `jsonl_path`、`title_source`、`name_locked` 与 `auto_title_status`）；所有标题写入统一经 `sessionsDb.applySessionTitle()`（及 `createSession()` 事务内同构裁决）按 `placeholder < content < engine < ai < engine_user < user` 优先级原子执行并输出 `[SessionTitle]` 日志；`name_locked=1` 兼容标记 `title_source='user'`；`auto_title_status` 仅记录本地一次性自动命名任务的执行结果（`NULL`/`generated`/`failed`/`legacy`），不再负责拦截同步器；用户置顶的行带 `isPinned=1`，项目内会话分页仍由服务端按「置顶优先、再按活跃时间倒序」分页（前端排序须与之保持一致）；跨项目「对话」流（`GET /api/providers/sessions/recent`）已改为纯按活跃时间倒序分页，跨项目活跃置顶会话改为经 `GET /api/providers/sessions/pinned` 全量拉取并在独立置顶区展示（见 [frontend.md](./frontend.md) 与 [providers.md](./providers.md)）。fork 出的会话带祖先链上下文（`getForkAncestors` 递归 CTE 沿 `forked_from_session_id` 同项目同 provider 上溯，止于归档、缺失、跨项目或跨 provider 的祖先，UNION 去重防环）；项目会话接口与 WS 摘要携带该上下文，侧栏把 fork 会话缩进挂到祖先树下，祖先不占分页位；祖先被删除、改名或行 upsert 时上下文实时保活 |
| 运行结束记录 | 服务进程内存（有界，约百条） | `server/modules/diagnostics`：每个 run 为什么结束（见 [chat.md](./chat.md)）。刻意不入库——它服务于"刚刚出了什么事"，重启即弃；`GET /api/diagnostics/runs` 读出，前端诊断报告把它和浏览器侧证据合成一份文件 |
| 回合失败最终错误（每会话一行） | `session_turn_failures` 表 | 通知编排层 `notifyRunFailed`（及静默 Codex 回合失败路径）落库（引擎转录普遍只留逐次重试行或未落盘）；Antigravity 与 Codex 历史读取各自通过 `overlayStoredTurnFailure` 在重载后补回/改写时间线末尾的最终失败原因（Codex 仅在 rollout 未记录末尾错误且无更新消息时追加，新回合开始或成功结束时清理）；会话删除不级联清理，孤儿行无害 |
| 进行中的会话工作与重启中断记录 | `session_work` 表 | 工作结束即删；服务启动时仍未结束的行记为中断，历史在该处显示提示（见 providers.md「服务重启中断提示」）；随会话级联删除 |
| 语音回合回执 | `voice_turn_receipts` 表（`auth.db`） | 保存短期语音请求回执（身份、会话、状态、`runId` 和时间），不含音频或转写正文，用于重启核对与防重发 |
| 执行编排索引与发件箱 | `execution_batches` / `execution_tasks` / `execution_runs` / `execution_cancellation_tombstones` / `execution_callbacks`（`auth.db`） + 事件流 `~/.cloudcli/executions/<runId>/events.jsonl` | 详见 [execution.md](./execution.md) |
| Bot 工作台议程、自主复查与单 Bot 梦境配置 | `auth.db` 的 `bot_agenda_settings`（含单 Bot 免打扰、每日复查/推进上限、自动推进开关、通知与 IM 推送开关、待拍板提醒间隔与次数、定时梦境窗口与模型配置及归档停用触发器）、`bot_agenda_items`（含提醒计数、推进计数、挂起推进队列与在途主会话指针）、`bot_agenda_events` | 详见 [bots.md](./bots.md) |
| Bot 本地使用遥测（日聚合） | `auth.db` 的 `bot_telemetry_daily`（90 天滚动清理，纯数字计数与耗时） | 100% 本地零外传，详见 [bots.md](./bots.md) |
| 多实例 Bot 控制面与工作区记忆 | `bots` / `bot_profile_proposals` + `sessions.{bot_id,bot_l0_snapshot}` + `scheduled_jobs.bot_id` + `scheduled_job_runs.launched_at` + 工作区 `.bot/`（含 `.bot/AGENTS.md`、`.bot/MEMORY.md`、`.bot/STATE.md` 等） | 严格「一工作目录一专属 Bot」，记忆收归工作区，详见 [bots.md](./bots.md) |
| Bot IM 通道状态与凭据 | `im.db`（`IM_DATABASE_PATH` 或 `DATABASE_PATH` 同目录）+ `im-credentials.json`（`0600`） | 物理隔离于 `auth.db`，带独立运行时锁与 `CLOUDCLI_ENABLE_IM` / `CLOUDCLI_DISABLE_IM` 守卫，详见 [im-channels.md](./im-channels.md) |
| 前端构建产物 | `dist/`（vite build） | Express 静态托管 + SPA fallback |
| 服务端构建产物 | `dist-server/` | `tsc + tsc-alias` 先产出 `dist-server.next`，`scripts/promote-dist-server.mjs` 原子晋升（保留 `dist-server.old`；`preserver` 钩子启动前自愈） |

**数据库改动规则**：改 `schema.ts` 必须同时写 `migrations.ts` 增量迁移（初始化走 INIT_SCHEMA_SQL，存量库走迁移链），并更新本文。


## 认证与安全边界

- **JWT**：`server/modules/auth/auth.middleware.ts`。密钥取 env `JWT_SECRET`，否则自动生成入库（`app_config.jwt_secret`）。token 7 天有效，半衰期自动刷新（响应头 `X-Refreshed-Token`）。`/api/*` 一律 `Cache-Control: no-store` 且关闭 ETag——304 会让浏览器把缓存里旧 200 的过期刷新 token 交回前端；前端对响应头 token 也只接受未过期且不早于当前 token 的（`storeRefreshedAuthToken`）。WS 走 query string 或 Authorization 头鉴权（`websocket-auth.service.ts`）。
- **执行 MCP 与 REST**：`/mcp/execution` 在通用 `/api` 鉴权之外单独挂载，仅接受本机非浏览器请求并校验传输层凭据；`/api/executions` 与 `/api/settings/execution` 挂在 `authenticateToken` + `parseAuthenticatedBody` 之后。详情见 [execution.md](./execution.md)。
- **IM 会话 MCP**。本机 HTTP 监听就绪后由 IM 调度器注入 `/mcp/im`，只接受本机非浏览器直连和当前 IM 回合的授权。详见 [im-channels.md](./im-channels.md)。
- **Bot 记忆 MCP、人设确认、REST 与 IM 通道**：`/mcp/bots`（仅本机非浏览器直连、绑定会话代次的不透明令牌）、`/api/bots` 与 `/api/im-channels`（JWT 鉴权、凭据脱敏）以及失活/强删生命周期接线详见 [bots.md](./bots.md) 与 [im-channels.md](./im-channels.md)。
- Git 面板和编排统一在主仓 `.worktrees/` 创建链接工作树，必要时写入 Git 本地 `info/exclude`。子目录项目保留仓库相对路径。
- **可选 API key**：普通 `/api` 请求受 `validateApiKey` 保护；任务桥接和签名媒体读取入口在此前挂载并使用各自专用凭据；agent 模块另走 API key / 平台双模鉴权。
- **请求体在鉴权后解析**（上游 #1805）：`express.json/urlencoded` 不再全局挂载，而是按挂载点跟在鉴权中间件之后（`parseAuthenticatedBody`，50MB）；自鉴权的入口（任务桥、执行 MCP、签名媒体、登录、agent API 的 key 鉴权）用 1MB 的 `parsePublicBody`，未认证客户端无法让服务器缓冲大载荷。
- **凭据比较恒定时间**（上游 #1804）：`secretsMatch`（`server/shared/utils.ts`）用于 `x-api-key` 与 Browser MCP 令牌比较，杜绝时序侧信道。
- **模型目录的 API key 读取**：`/api/providers` 整体要求 JWT，只有 `GET /:provider/models` 经 `authenticateTokenOrApiKeyWhen` 同时接受用户 API key（`X-API-Key` 或 `Authorization: Bearer ck_…`，不读查询串），供调 `/api/agent` 的自动化查可用模型；该挂载下的写操作与 MCP 配置仍只认 JWT。
- **上传白名单**：`chat.send` 的附件只放行 `~/.cloudcli/assets` 直接子文件，防止任意路径读。
- **文件搜索**：在路径索引内按匹配等级、路径长度、字典序取前 K 项，只为入选路径读取文件元数据；返回条数受限不代表索引完整，响应继续区分 `truncated` 与 `indexIncomplete`。
- **`file:` 链接白名单与项目内软链**：会话里引擎产出的本地文件链接走只读端点，目录白名单含工作区根（`WORKSPACES_ROOTS`，兼容 `WORKSPACES_ROOT`，默认用户主目录）、`~/Downloads`、各引擎数据根（含 Antigravity 用户级技能目录 `~/.gemini/config/skills`，`getAntigravitySkillsRoot`）与系统临时目录（`server/modules/file-tree` 的 `externalReadOnlyRoots` 与 `resolveReadablePath`），以及运维通过 `CLOUDCLI_EXTRA_READ_ROOTS`（按 `path.delimiter` 分隔的绝对路径，Windows 为 `;`）追加的只读根，只应列具体目录、勿放开整个 home，防止越权读盘；这些只读根经 `realpath` 前缀比对防符号链接逃逸，且 `CLOUDCLI_EXTRA_READ_ROOTS` 同样允许项目内软链目录只读展开与预览。项目内软链目录如需像普通子目录一样读写、上传、重命名、删除，须将目标父目录显式配置到 `WORKSPACES_ROOTS`（或 `WORKSPACES_ROOT`，排除系统关键目录，不含默认的 home 回退）；删除软链本身只 `unlink` 链接、不删除目标目录内容。
- **独立预览源**（`server/modules/local-proxy`）：聊天里的本机 HTTP 链接由主站 JWT 端点换取 60 秒、绑定用户/目标的一次性票据，不能直接在主域服务项目 HTML。独立回环监听器兑换票据，303 跳回原路径；仅在其专属 HTTPS 域名使用 host-only 会话 cookie，最多八小时且不能超过签发 JWT 有效期。主站拒绝预览 Host/Origin 的 HTTP 与 WebSocket。主站无旧代理路径或 Referer 回退。
- **部署**：设 `CLOUDCLI_PUBLIC_URL=https://app.example.com`（已有公网主站 URL），`CLOUDCLI_PREVIEW_ORIGIN=https://preview.example.com`（优先用独立主机名，只有一个主机名时可只换 HTTPS 端口，见下）、`CLOUDCLI_PREVIEW_PORT=3032`。Cloudflare Tunnel 或反向代理分两条规则：`app.example.com → http://127.0.0.1:3030`（以实际主站端口为准），`preview.example.com → http://127.0.0.1:3032`，保持原始 Host；只信真实 Host，勿把预览转给主站。只有一个主机名时（如 Tailscale），主站与预览都用 HTTPS 且端口不同即可：`CLOUDCLI_PREVIEW_ORIGIN=https://<主机名>:8444`，加 `tailscale serve --bg --https=8444 http://127.0.0.1:3032`。登录令牌存在主站源的 localStorage，浏览器按源（含端口）隔离，主站也不认 cookie，所以预览页读不到登录；此时主站按主机名加端口识别预览流量。**只有该主机名上能访问到的所有 HTTPS 服务都可信时才能这样用**，因为 cookie 不分端口，双向都会暴露：其他端口的服务会随浏览器请求收到 `__Host-cloudcli_preview`（HttpOnly 只挡页面脚本，不挡服务端），在会话到期前可凭它访问当前预览目标，哪怕该服务自己不用 cookie；反过来，预览页能读到其他服务的非 HttpOnly cookie，并能带着 cookie 向它们发请求。做不到就用独立主机名。不需要改主域证书策略或开放第二个公网监听端口。应使用从未托管其他内容的独立主机名；主站 URL 缺失、配置不合法或与预览域同主机名同端口时禁用预览，不影响主站。没有配置/端口占用不影响主站；远程预览不可用，不回退。退出主站不会撤销已签发 JWT 或预览会话（最多八小时或 JWT 到期，重启清空）。Platform 免登录模式没有 JWT 截止时间，不能签发预览票据。本机用户仍可直开 localhost。
- **边界**：目标固定为会话绑定的回环 HTTP 端口。预览支持资源、根路径 API、表单及流式上传；兑换响应使用 no-referrer，预览页面响应使用 same-origin（允许原生表单，跨源不发送 Referer）；不转发登录 Cookie、Authorization、上游 Set-Cookie 或跨端口重定向。项目自定义登录 Cookie、Service Worker/PWA 安装、HMR WebSocket 不受支持。单个预览域与主站隔离，但不同预览共享该域；换项目前请关闭旧预览标签，切勿在同一浏览器并行预览不同信任级别的项目。旧标签可能访问新会话目标；使用独立浏览器配置文件分隔。项目 HTML 自行发起的跳转不属于代理重写范围。

## 构建与部署

非平台版可从侧边栏 Logo 和版本号打开版本弹窗，查看版本、构建和发布说明。固定运行目录有可部署提交、任务进行中或源码配置异常时，侧栏显示部署入口。源码已是当前构建时隐藏部署入口，仍可打开版本弹窗。部署预览展示提交总数和最近的提交，GitHub 仓库可打开完整比较。源码有未提交改动时明确提示会一并构建，Git 原地更新则拒绝脏工作区和分叉历史。

发布说明可能先于 npm 包可用，用户可稍后重新检查。npx 和无法自动替换的安装显示手动更新提示。升级弹窗展示执行步骤和日志，验证成功后刷新，失败可重开检查。HTTP 就绪时 IM 连接可能仍在建立。

Web 端按安装方式选择升级来源。PM2 托管的 Git 仓库支持拉取和重建。固定运行目录优先部署 `CLOUDCLI_SOURCE_REPO` 指向的同机源码，未配置时可安装 npm 稳定版。POSIX 下的可写 npm 全局安装由 PM2 或 CLI 监督进程负责重启，后者通过 IPC 协调服务子进程和执行器。其他安装只显示发布说明及适用的手动命令。

**统一升级规划与执行器**：`server/modules/system` 负责探测环境并输出统一升级计划（`installStrategy`、`versionSource`、`availableMode`、`canStart`、`blockReason`、`statusError`），前端只按计划展示。点击升级或部署后，服务端同步占用本安装的 `update.lock`、写入 `state.json`（按安装目录隔离在 `~/.cloudcli/updates/<目录名>-<哈希>/`，路径派生函数 `resolveUpdateDirectory` 由 `shared/processLock.js` 统一提供给服务端与 CLI），并拉起**当前运行安装自身携带**的 `scripts/self-update.mjs`（随 `package.json` `files` 一并打入运行包，不由待部署源仓库提供执行器）。PM2 场景下执行器先二次 detach 脱离服务进程树，接管 `update.lock` 并抢占全局 `~/.cloudcli/deploy.lock`，所有外部命令均在独立进程组与超时守卫下运行，且在修改运行环境或停机后对终止信号执行回滚恢复保护：

固定目录部署和 npm 更新都检查持久数据路径。服务按当前进程配置判断可用性，执行器在清理暂存目录前和切换前复查进程、PM2 配置和运行包 `.env`。检查覆盖整个 `runtime`、`runtime-previous` 和暂存目录，也解析软链接与尚未创建的文件路径。命中时只报告配置名。路径判断见 `shared/updatePackage.js`，切换顺序见 `scripts/update/fixed-runtime.mjs`。

- **`git-checkout` 策略**：`ff-only` 拉取（`pull`）→ 依赖变更时先硬链接备份 `node_modules.old` 再停机装依赖 → 前端构建到 `dist.next`、服务端原子晋升 → 替换 `dist`；失败或健康检查未通过时先停掉可能在跑的新服务，再回退提交与 `*.old` 并拉起旧版（停不掉则保留 `*.old` 并阻断后续更新直至人工确认），验证成功后清理 `*.old`。
- **`fixed-runtime` 策略**：在源仓库构建（`pnpm build`，从产物 `dist/build-info.json` 读取实际目标提交）并打包（`pnpm pack` 落入 `~/.cloudcli/deploy`）→ 在独立的 `~/.cloudcli/runtime-next-<pid>` 完成两档源回退的生产依赖安装（剥离代理直连默认源 → 失败后显式走官方源 + 代理）及 `better-sqlite3` / `node-pty` 原生兜底 → 校验 `ecosystem.config.cjs` 固定入口后原子切换 `~/.cloudcli/runtime`（旧版移至 `~/.cloudcli/runtime-previous`）；失败或健康检查未通过时自动换回 `runtime-previous` 并重新校验就绪，验证成功后原子更新全局 `cloudcli` CLI 软链并只保留最新 2 个历史部署包。
- **npm 发布包**：服务端查询官方 registry 中 `@azrael/cloudcli` 的稳定版，提交时重新校验用户确认的版本。执行器在独立目录安装精确版本，验证包名、版本、入口与原生依赖后再切换。全局安装只替换包目录，保留其外部的命令链接。健康检查同时匹配版本和构建提交，失败时恢复旧目录并重启。
- **执行边界**：`scripts/self-update.mjs` 负责持锁、阶段、信号和回滚，`scripts/update/` 提供安装策略、进程与服务控制。服务端和 CLI 共用 `CLOUDCLI_RUNTIME_HOME`（默认 `~/.cloudcli`）。未取得锁不得清理构建目录，状态或日志写入失败不能阻断恢复。
- **统一重启与健康判定**：PM2 托管的安装共用启动/重启（首次迁移自动重建固定路径条目，后续原地 `--update-env` 重启）、`/health` **连续三次以目标 `commit` 应答**的成功判定以及成功后的 `pm2 save`；执行器中途死亡时由服务端在下次读状态时收敛为失败。

```bash
npm run build        # build:client (vite → dist/) + build:server (tsc → dist-server 原子晋升)
npm run server       # node dist-server/server/index.js —— 生产启动就这一个进程
npm run dev          # tsx 跑 server(3001) + vite HMR(5173)，开发用
npm test             # 服务端测试（tsx --test server/**/*.test.ts）
npm run test:client  # 前端测试（vitest）
npm run test:desktop # Electron 主进程逻辑，不启动桌面 GUI
node scripts/guards/pack-smoke.mjs # 构建后验证真实 npm 包安装、登录、WS 与重启；不触碰现有服务
npm run smoke:dev    # 隔离临时库 + 自动注册测试用户，跑受保护 API 冒烟（--client 同时起 Vite 供 UI 验证）
npm run lint         # oxlint src/ server/
npm run typecheck    # 前后端双 tsconfig --noEmit
```

- 本仓库生产实例用 **PM2** 托管，应用名为 `cloudcli`（npm 包名为 `@azrael/cloudcli`），服务入口固定为 `~/.cloudcli/runtime/node_modules/@azrael/cloudcli/dist-server/server/index.js`。CLI 部署入口 `pnpm run deploy`（`scripts/deploy.mjs [--bump]`）与 Web 一键部署共用同一个 `scripts/self-update.mjs` 执行器与 `fixed-runtime` 策略：CLI 启动时先预检 `deploy.lock`，再拉起后台 detached 执行器写日志到 `~/.cloudcli/deploy.log`，前台终端只 `tail -f` 跟读日志，终端断开或宿主服务重启均不中断部署。`@anthropic-ai/claude-agent-sdk` 在 `package.json` 精确钉版以避免每次暂存安装重下大二进制包。PM2 配置在宿主机，不在仓库内；重启会切断在线 WebSocket（详见根目录 `AGENTS.md`）。推送 `v*` tag 后由 `.github/workflows/publish-npm.yml` 自动发布 `@azrael/cloudcli` 到 npm。
- 提交钩子：`.githooks/`（`nexus-devflow` 主仓守卫 + lint-staged/oxlint + commitlint + 核心文档同步守卫 `scripts/hooks/check-doc-sync.mjs` + `reference-transaction` 发版锁，经 `npm run release:lock`/`release:unlock` 在发版窗口冻结 `main`）。

## 开发检查

`npm run lint` 使用 oxlint 检查前后端。警告与错误分开判断，不能根据退出码推断警告为零。涉及 React 状态、引用或副作用的行为变更需要单独验证，不能按机械格式修改处理。文档同步由 `scripts/hooks/check-doc-sync.mjs` 检查暂存文件和对应的 Core 文档，模块分工见[文档索引](../README.md)。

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

签发和读取都经文件服务校验项目、外部白名单和 realpath（项目内软链保留原 `sourcePath` 以便直连，配置的 `WORKSPACES_ROOTS` 逐条做系统关键目录校验，内置 `/tmp` 仅作为外部只读临时白名单而不开放为工作区或软链根）；签名读取还校验用户存在、预览时的媒体类型（图片白名单 + 音频/视频前缀，`.mp4` 查表得的 `application/mp4` 在签发前归一为 `video/mp4`，无扩展名的 octet-stream 仍 415）及打开文件的身份。`304` 前也完成授权检查。字节响应允许与票据窗口等长的私有 `max-age` 缓存，到期后浏览器用 ETag 再验证，因此被编辑的文件最迟一个窗口内刷新，且不刷新登录令牌；音视频响应支持 Range 单区间请求（可满足 206 + `Content-Range`，首字节越界 416，语法不合法或 `If-Range` 与当前 ETag 不符时回退 200 全量），并声明 `Accept-Ranges: bytes`，浏览器据此边下边播、拖动进度；SVG 以 sandbox CSP 和 `nosniff` 限制主动内容。持有者在有效期内可访问对应文件，退出登录不主动撤销已签发票据，已传输字节不能收回。路径与文件仍保存在现有位置，不迁移数据。

微信连接的管理权只认最初安装用户且该用户仍启用，不沿用“第一位活跃用户”的普通单用户回退。详见 [IM 权限与安全边界](./im-channels.md#权限与安全边界)。

## 本机语音输入

流式字幕和 ASR worker 最终转写共用 `shared/protocol/voice.ts` 的分段拼接语义；只有隔离的 worker 加载原生模型。

本机 ASR 与现有手动朗读互相独立。聊天入口通过同步受理回调写入语音回执（`auth.db` 的 `voice_turn_receipts` 表），供重启后核对。默认未启用，不随安装下载模型。管理员操作经同一主站的已鉴权 REST（`/api/voice/stream` 负责票据与状态，`/api/voice/asr` 负责模型目录、下载/导入/切换与标点开关），内置模型目录只列固定 ID 与版本；官方归档先校验整包再校验必要文件，缓存到 CloudCLI 用户目录。下载权重仅读取显式代理环境变量（`https_proxy`/`HTTPS_PROXY`、`http_proxy`/`HTTP_PROXY`、`no_proxy`/`NO_PROXY`），不读取 macOS 系统代理。DOM、插件和语音请求不能指定下载 URL。切换仅在无活动录音时执行，独立 worker 验证及预热成功后才写入启用标记并释放旧 worker，失败保留旧模型。重启仅恢复已记录版本，不隐式下载。音频走主站同源专用 WebSocket；主进程只协调身份、容量、帧与回执，通过有界 IPC 把音频交给无监听端口的 Node 子进程。只有该进程加载 CPU 原生识别库，崩溃不应影响文字聊天；子进程不继承 provider 凭证。回执存储保留身份、会话、状态、runId 和时间，不保留录音或字幕副本。带时间戳的请求 ID 只接受最近 24 小时；回执保留 48 小时后可清理，且限制每用户 4096 条、整个宿主 32768 条。启动引擎前以 CAS 写入 runId；若未能证明已受理，重启后置为待核对，不会再发。

默认模型为 X-ASR 480ms；旧版仅含 revision 的启用标记仍解析为 Zipformer，重启只恢复已记录版本。X-ASR 160/480/960ms 与 Zipformer 使用 OnlineRecognizer 的 transducer 配置，三档仅 encoder 权重与内部 chunk 长度不同（960ms 精度最高、延迟最大），decoder、joiner 与词表逐字节一致；Paraformer INT8 可选中英或普通话/粤语/英语，仍使用同一工作进程的 OnlineRecognizer，仅切换至 encoder + decoder，无 joiner 或离线二次识别。两款 Paraformer 均按固定 Hugging Face 提交下载三个校验文件（含词表），不下载 FP32；从设置中的导入路径可离线安装。自动分段重置前和手动停止时给 Paraformer 补 1 秒静音作右侧上下文，非额外的实时等待。模型来源：[中英](https://huggingface.co/csukuangfj/sherpa-onnx-streaming-paraformer-bilingual-zh-en/tree/8e40c43232a1c5c66c82111efc5820d3accca11b)、[三语](https://huggingface.co/csukuangfj/sherpa-onnx-streaming-paraformer-trilingual-zh-cantonese-en/tree/86931b152d37c908528b44d30b431c24a19770da)（[原始权重及许可证](https://modelscope.cn/models/dengcunqin/speech_paraformer-large_asr_nat-zh-cantonese-en-16k-vocab8501-online)）。另支持可选本地 **CT-Transformer** 标点恢复子模型（独立按需开启与离线导入，与 6 款固定流式识别模型解耦，热切下载/预热期间禁用起录）。

## 会话标题写入

会话的 `title_source` 和标题一起保存。按优先级从高到低依次为应用内手动改名、引擎内手动改名、本地 AI 标题、引擎自动标题、消息内容和占位标题。Bot 已有有效标题时，引擎自动标题和内容兜底不能覆盖它。具体的同级更新和占位判断以 `server/shared/utils.ts` 的 `decideSessionTitle` 为准。

同步器和异步标题生成器提交候选值。会话仓库在同一 SQLite 事务中读取最新值、判断来源并写入，防止异步任务覆盖刚完成的改名。排查时按会话 ID 查 `[SessionTitle]` 日志中的调用方、来源变化和原因。

## Git 提交历史

`GET /api/git/commits` 接受可选的 `offset`（默认从头读取）和 `limit`，返回 `commits` 和 `hasMore`。每页读取当前引用，期间若分支发生变化，重新打开提交页可从头刷新。

## Git 身份

应用身份按用户保存。显式写入和恢复宿主全局配置由 `server/modules/user/user.service.ts` 处理，先记录宿主原值，恢复时区分未设置和有值的字段。首次引导可以跳过 Git 配置。普通保存只更新应用身份。写入全局配置前先保存未提交的表单修改，失败即停止。恢复时移除原来不存在的字段，恢复成功后清除备份，失败时保留重试入口。

### 跨端业务协议

Bot 与 IM 中两端实际一致的线格式类型分别位于 `shared/protocol/bot-contracts.ts` 和 `im-contracts.ts`，经前后端原有的 shared types 入口导出。仅前端使用的展示投影与仅服务端使用的存储记录保持独立；协议类型不负责运行时校验或权限决策。
