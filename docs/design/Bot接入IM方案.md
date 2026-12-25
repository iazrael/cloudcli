# Bot 接入 IM 方案（Vercel Chat SDK · Slack 优先）

> 状态：实施中（阶段 0、阶段 1a 与阶段 1b 已完成，待合入主分支） · 基准：6e3ee0f8 / 2026-12-24
> 对齐：Issue #87 · PR #89

## 发布前验证

控制回复在首发、失败入队与重试前核对当前工作区、Slack 用户与 CloudCLI 账号；旧控制回复缺少身份时取消投递。首次收到 429 时，入队即保存 Retry-After 指定的最早重试时间。验证首次限流后解绑、未解绑正常回复和状态中的模型显示。连接管理服务负责探测、凭据、启停和回滚，路由只处理请求和响应。检查锁续期、去重标记清理和引擎降级错误有诊断记录，日志不写凭据。

## 目标

为 CloudCLI 中已创建的项目专属 Bot（具备独立工作区、人设、分层记忆与受管 MCP 工具能力的 Agent）提供自托管的 IM 对话入口：

1. **复用单一 Agent 内核 + 通用多平台 SDK 薄封装**：采用 Vercel Chat SDK（`vercel/chat`：`chat` + 官方 `@chat-adapter/slack`，后续平滑接入飞书官方 `@larksuite/vercel-chat-adapter`、微信 `chat-adapter-weixin` 等），在 CloudCLI 侧用极薄的 `ImPlatformAdapter` 内部接口隔绝 SDK 细节；不引入第二套 Agent 运行时、第二份对话转录或第二套记忆系统。
2. **Web / Desktop 与 IM 同源会话观察**：用户在 Slack 私聊已授权的 Bot（或在受控频道 `@Bot`）即可触发真实的 CloudCLI Bot Session，私聊默认稳定复用当前活跃会话并支持 `/new` 换新，且可在 CloudCLI 页面实时观察同一 `runId` 的流式输出、工具调用与权限审批。
3. **存储物理隔离与故障域隔离**：新增独立的 `im.db`（带独立运行时锁）存放 IM 连接、身份映射、收件箱、投递队列与 SDK 状态，零侵入 `auth.db`；单个 IM 连接断网或 `im.db` 异常时仅降级停用 IM 通道，不阻塞主进程启动、网页手动聊天与定时任务调度。
4. **严格的远程信任与权限边界**：默认拒绝一切未显式绑定的外部账号；IM 触发回合强制执行远程权限上限钳制与驻留引擎降权 Fail-Closed，绝不因网页端曾开启高权限而隐式提权，也不反向污染覆盖网页端已保存的会话权限档位。

**非目标与产品边界**：

- **产品上仅绑定 Bot，不向普通会话开放 IM 绑定**：普通会话缺少固定联系人入口、工作区目录契约、长期记忆与单飞锁，手机端查看普通会话直接使用 CloudCLI PWA 与 Web Push 即可；底层路由仍通过 `session_id` 调用 `runDetachedChatTurn`，架构不锁死未来扩展。
- 不强制依赖公网 Webhook、Vercel 云服务、Redis/Postgres 或独立网关进程，保持当前 Node/Express + SQLite + PM2/Electron 单机自托管部署形态；
- 不将 IM 消息简单包装为一次性定时任务，也不将 DM 写死为「永不更换的单一会话」；
- V1 不开放由 IM 直接选择 `bypassPermissions`、不开放 IM 卡片一键放行高危工具审批（首期审批统一回跳已鉴权的 CloudCLI 页面），也不向 Agent 注入可往任意频道主动广播消息的开放工具；
- V1 暂不将主轮 `complete` 之后由引擎后台任务经会话通道 `publishSessionEvent` 产出的延迟汇报回推至 IM。

## 范围

### 分阶段交付边界

- **阶段 0：供应链准入与独立最小 PoC（不改业务代码）**
  - 锁定 `chat` 与 `@chat-adapter/slack >= 4.33.0`（规避早期版本丢弃 `retry_num > 0` 重投事件问题），按 `AGENTS.md` 外部安全门完成安装脚本（`allowScripts`）、锁文件摘要、出网域名与零遥测核查；
  - 用独立测试 Slack App（Socket Mode）在常驻 Node 进程中实测长连接建连、主动断线 Listener 释放、Socket Mode ACK 时序、`post + edit` 节流限流以及 `HTTPS_PROXY` 代理环境穿透能力。
- **阶段 1a（V1a 核心闭环）：Slack 单工作区单连接 DM 闭环**
  - 连接拓扑：`1 个 IM Connection = 1 个 Slack App 安装身份（Socket Mode）= 1 个目标 Bot`（首期禁止同一 Slack App 安装身份绑定多个 Bot，每 Bot 先聚焦单连接跑通闭环）；
  - 独立 `im.db` + 独立运行时锁（`<imDbPath>.runtime.lock`）+ `installMode === 'git'` 默认禁连守卫；
  - `im-credentials`（本地 `0600` 原子写 + 内存库纯内存隔离 + `env:` 白名单前缀）；
  - 显式管理员身份白名单绑定（校验 `users.is_active = 1`）；
  - DM 默认 1 对 1 固定复用当前活跃 Session；落地统一的 IM 指令与 Skills 路由（入站先去前导空白以兼容 Slack ` /cmd` 写法，并同时支持 `!cmd` 与原生 `/cmd`；覆盖 L1 控制指令 `help`/`skills`/`status`/`stop`/`new`/`clear`、L2 白名单引擎指令 `/compact`、L3 动态白名单 Provider Skills 透传）；
  - `/stop` 经网关受控中止（按 `expectedRunId` 核验并调用 `completeRunIfCurrent` 结算，支持无在跑 run 时撤回排队消息）；
  - 持久 `im_inbox` / `im_outbox`、Bot 三路单飞（`tryAcquire` + 释放通知 + `hasBackgroundWork`/`hasSessionWork` 防撞）、驻留引擎降权 Fail-Closed（ZCode 严格降权、Claude `startedWithBypass` 强制回收重启、Antigravity 句柄隔离、明示 Codex `acceptEdits` 语义差异）；
  - 终态分段可靠投递（先转平台格式如 Slack `mrkdwn`，再按约 3500 字符闭合代码围栏切分 + 无正文/审批超时/中断/报错 `terminal_notice` 兜底）+ 审批提示回跳 CloudCLI + 空人设提案提示；
  - 单 Bot 编辑态设置弹窗（分「基本与人设 / IM 连接」两 Tab；单 Bot 工作台与记忆保留在现有 `BotMemoryPanel` 侧栏入口不重复放置；不动全局 `Settings.tsx` 的「Bot 记忆」；新建 Bot 保持轻量弹窗、不显示 IM 配置）。
- **阶段 1b（V1b 体验与运维增强）**
  - 1500ms 流式预览（终态第一段通过 `target_message_ts` `edit` 覆盖预览消息，遇到 `message_not_found` 自动降级为新发消息）；
  - L4 自定义 Markdown 命令（从 `commands.routes.ts` 抽取共享 `commandsService` 支持 `.claude/commands/*.md` 模板展开）、可选 `/btw` 旁问（按 `supportsSideQuestions`）与 Slack 单入口 `/bot <cmd>` Slash Command 映射；
  - `needs_reconciliation` 记录在单 Bot 设置页的查看与人工确认归档操作；
  - `im.db` 保留期定时脱敏清理（7 天清正文、30 天保幂等键）；
  - 同 Bot 挂载多个不同 IM 连接的管理能力。
- **阶段 1.5：受控群聊扩展**
  - 仅限管理员显式确认过信任边界的专属群聊工作区 Bot 开启（私人工作区 Bot 默认禁止群聊）；同时校验频道白名单 + 发送者白名单，仅响应明确 `@Bot` 或已绑定线程追问；
  - Slack 频道 / 飞书话题群按 `thread_ts` 一串一 Session；未来微信群因无原生 Thread，退化为「1 群 = 1 活跃 Session + `/new`」。
- **阶段 2：多平台与多模态增强（另行立项）**
  - 飞书长连接适配器（`@larksuite/vercel-chat-adapter`）、微信适配器（`chat-adapter-weixin`）与 Teams/Telegram 接入；
  - 限额附件安全下载与类型校验、一次性签名 Nonce 平台卡片审批。

### 代码与文档触及范围

- **新增后端模块**：`server/modules/im-channels/`（遵循 `$backend-module-standards`，仅经 `index.ts` 暴露模块装配入口）。
- **既有后端最小正交衔接**：
  - `server/shared/types.ts`：扩展 `BotRunSource` 与跨模块 IM 共享类型；
  - `server/modules/bots/bots-runtime.service.ts`：支持 `'im'` 运行来源、显式 `permissionCeiling` 与白名单门控的 `allowSlashPassthrough`，抽取共享的 `createVerifiedBotSession`；
  - `server/modules/commands/`（V1b）：从 `commands.routes.ts` 抽取共享的自定义命令扫描与 `$ARGUMENTS` 展开服务供 IM 路由复用；
  - `server/modules/providers/list/{zcode/zcode-runtime.provider.ts,claude/claude-runtime.provider.ts}`：补齐驻留引擎降权 Fail-Closed（ZCode 严格降权失败抛错、Claude `startedWithBypass` 降权时拒绝复用并重启进程）；
  - `server/modules/websocket/services/{chat-websocket.service.ts,chat-run-registry.service.ts,chat-session-writer.service.ts}`：补齐 `CLIENT_RESERVED_RUNTIME_OPTIONS`、为 `runDetachedChatTurn` 增加进程内 `onRunCreated` / `onOutboundEvent` 回调、IM 回合跳过回写 `sessions.permission_mode`、按来源区分审批超时文案、暴露按 `(sessionId, expectedRunId)` 的受控中止方法；
  - `server/index.ts`：挂载 `/api/im-channels` 受保护路由，多播 `setBotDeactivationHook` 与 `setSessionInvalidationHook`，处理进程启停清理。
- **前端模块**：`src/modules/bots/`（单 Bot 编辑态设置弹窗含「基本与人设 / IM 连接」两 Tab；不动全局 `Settings.tsx` 的「Bot 记忆」）、`src/shared/api.ts`（统一收口 IM API 调用）及对应 `src/modules/i18n/locales/` 翻译。
- **核心架构活文档（代码落地阶段同步更新）**：`docs/core/overview.md`、`docs/core/chat.md`、`docs/core/providers.md`、`docs/core/frontend.md`（按实际触及范围更新）。

## 方案

### 1. 架构分层与模块边界

```mermaid
flowchart LR
  Slack[Slack Socket Mode] <--> Adapter["@chat-adapter/slack + Chat"]
  Future[后续飞书 / 微信 / Teams] -.-> Adapter
  Adapter <--> ConnMgr["im-connection-manager (薄 ImPlatformAdapter)"]
  ConnMgr --> Router[im-conversation-router.service.ts]
  Router --> ImDB[(im.db)]
  Router --> Dispatcher[im-dispatcher.service.ts]
  Dispatcher <--> ImDB
  Dispatcher --> Gateway["runDetachedChatTurn / abortDetachedChatTurn (websocket barrel)"]
  Gateway --> BotsRT["botsRuntime.prepareSessionTurn (bots barrel)"]
  BotsRT --> AuthDB[(auth.db)]
  Gateway --> RunReg[chatRunRegistry / ChatSessionWriter]
  RunReg -- "onRunCreated / onOutboundEvent" --> Dispatcher
  Dispatcher --> Outbox[Outbox Worker]
  Outbox --> ConnMgr
```

| 能力域 | 权威归属 | 边界约束 |
| :--- | :--- | :--- |
| 平台 Socket/长轮询建连、事件解包、格式转换、线程发送/编辑、限流头解析 | `chat` + `@chat-adapter/slack`（后续扩展飞书/微信适配器） | 严格隔离在 `im-connection-manager.service.ts` 内部，对外只暴露极薄的平台无关接口（连接启停、入站标准事件、出站 `post/edit/testAuth`），业务层不散落平台专有字段 |
| 连接启停、凭据隔离、外部身份授权、会话映射、收发幂等队列、重启对账 | `server/modules/im-channels/` + `im.db` | 不复制第二份 Bot / Project / Session 实体，不建立第二份聊天转录 |
| Session 创建、Bot 单飞互斥、人设/记忆注入、引擎调用、工具审批、受控中止与转录归档 | 既有 `websocket` + `bots` + `providers` + `auth.db` | IM 统一走 `websocket` 共享网关，不绕过 `prepareSessionTurn`、不裸调 Provider Runtime，也不借道 `/api/agent` |

#### `server/modules/im-channels/` 文件组织（遵循 `$backend-module-standards`）

全部采用 TypeScript，不创建模块局部 `types.ts` / `interfaces.ts` / `utils.ts`（单文件私有类型就近声明，多处复用类型放入 `server/shared/types.ts`）：

- `index.ts`：模块唯一公共出口，导出 `createImChannelsModule(...)`。
- `im-database.service.ts`：管理 `im.db` 连接单例、路径跟随、独立 `<imDbPath>.runtime.lock` 运行时锁、独立 `im_schema_migrations`、WAL 与 `busy_timeout = 5000`、损坏 Fail-Closed 保护及关闭回调。
- `im-credentials.service.ts`：读写 `~/.cloudcli/im-credentials.json`（强制目录 `0700`、临时文件 `0600` + 原子 `rename`）、内存库模式纯内存存储、受前缀白名单约束的 `env:VAR_NAME` 引用，对外仅输出掩码摘要。
- `im-state-adapter.service.ts`：基于 `im.db` 的 `im_sdk_state` 表实现 Chat SDK `StateAdapter` 薄适配器（仅承载 SDK 线程订阅与短期锁，不承担业务可靠队列职责）。
- `im-connection-manager.service.ts`：封装薄平台适配接口，按 `connectionId` 独立持有 `Chat` + 平台 Adapter 实例，管理启动恢复、运行时串行热启停、连通性自检（`auth.test`）、断线退避重连及销毁时 Listener 清理。
- `im-command-router.service.ts`：负责入站前导空白与 `@Bot` 提及预处理、`/` 与 `!` 前缀归一化、L1 控制指令处理、L2 引擎指令白名单、L3 `providerSkillsService.listSkills` 动态白名单校验及 V1b L4 自定义 Markdown 命令展开。
- `im-conversation-router.service.ts`：执行连接/工作区/用户/频道白名单校验、过滤 Bot 自身回显与编辑/删除系统事件、调用 `im-command-router` 分流指令与普通消息、计算 `canonical_thread_key` 并协调受管 Bot Session 绑定与失效校验。
- `im-dispatcher.service.ts`：负责 `im_inbox` 异步领取、Bot 单飞排队（`tryAcquire` + 唤醒 + 后台工作防撞）、流式事件聚合、终态分段与 V1b 预览衔接、审批提示与空人设提示入队、重启崩溃对账及 `im_outbox` 退避投递。
- `im-channels.routes.ts`：薄 Express 路由（挂载于 `/api/im-channels`，由 `authenticateToken` + `parseAuthenticatedBody` 保护），仅做请求参数解析校验与结果格式化。
- `tests/*.test.ts`：模块内单元与集成测试套件。

### 2. 与现网 `main` 代码的四处正交衔接改造

#### 2.1 新增 `BotRunSource = 'im'`、显式权限上限与驻留引擎降权 Fail-Closed

核对现网 `bots-runtime.service.ts`、`chat-websocket.service.ts` 与各引擎运行时，有四处关键边界需要收口：
- `prepareSessionTurn` 中 `input.source === 'interactive'` 允许直接采用 `bypassPermissions`；非 `interactive` 分支走 `buildDetachedWakeupPrompt` 且不触发空闲巩固；
- `chat-websocket.service.ts` 的 `initialPermissionMode` 兜底读 `session.permission_mode`，且每次起跑都会回写 `sessionsDb.setSessionPermissionMode(sessionId, permissionMode)`；
- **ZCode 驻留降权吞错**：`server/modules/providers/list/zcode/zcode-runtime.provider.ts` 的 `configureSessionMode` 在 `session/setMode` 失败时，仅当 `residentBetweenTurns === false || strictResume === true` 才抛错，否则只打 warn 并继续按 Web 留下的 `yolo` 执行；
- **Claude 驻留反向降权未拦截**：`server/modules/providers/list/claude/claude-runtime.provider.ts` 的 `continueTurn` 只挡了「普通进程升到 `bypassPermissions`」，未挡「已带 `--dangerously-skip-permissions` 启动的空闲常驻进程切回 `default`/`acceptEdits`」。

改造约定：
1. 将 `BotRunSource` 扩充为 `'interactive' | 'scheduled' | 'callback' | 'im'`，并在 `BotSessionTurnInput` 新增显式 `permissionCeiling?: string`（IM 必须由服务端传入 `connection.remotePermissionMode`，绝不兜底信任 `sessions.permission_mode`）与 `allowSlashPassthrough?: boolean`（IM 默认 `false`）。
2. 在 `botsRuntime.prepareSessionTurn` 中将 `'im'` 归入**受限远程交互态**：
   - **对话与记忆同交互态**：启用 `bot_l0_snapshot` 首轮冻结、首轮未命名会话标题派生、`buildInteractiveFirstTurnCommand` / `buildInteractiveAutoRecallCommand` 记忆召回，以及回合释放时的空闲/压缩自动巩固；
   - **受控斜杠透传（白名单门控）**：仅当 `im-command-router.service.ts` 校验命中 L2 白名单引擎指令（`/compact`）或 L3 已登记 Provider Skill 时，才将规范化后的无前导空格 `/<cmd>` 与 `allowSlashPassthrough: true` 传入 `prepareSessionTurn`，跳过 `[CloudCLI Bot Context]` 信封包裹以保证四家引擎原生识别；其余未通过白名单校验的 IM 输入一律保持 `allowSlashPassthrough: false`，阻止任意未知 CLI 内部命令（如 `/login`、`/permissions`、`/mcp`）裸透传进引擎。
   - **权限取交集钳制**：有效权限取 `minRank(permissionCeiling, bot.permissionMode)` 并与 `providerCapabilitiesService.getProviderCapabilities(provider).permissionModes` 对齐；V1 连接级 `remotePermissionMode` 仅允许 `'default' | 'acceptEdits'`（默认 `'default'`），从根源封死经 IM 触发 `bypassPermissions`。
   - **明示 Codex `acceptEdits` 语义差异**：现网 `resolveCodexExecutionPolicy`（`server/shared/utils.ts`）中 Codex 的 `acceptEdits` 对应 `approvalPolicy: 'never'` + `workspace-write`（工作区内命令不弹审批直接执行），与 Claude/ZCode 仅自动放行文件编辑不同；文档与前端 IM 权限选择处必须显式说明。
3. **驻留引擎降权 Fail-Closed**：
   - ZCode：IM 回合下发严格降权标志（如 `strictPermissionMode: true` 或 `strictResume: true`），`session/setMode` 失败立即抛错中止本轮，绝不吞错留在 `yolo`；
   - Claude：`continueTurn` 新增反向拦截——当 `startedWithBypass && next.sdkOptions.permissionMode !== 'bypassPermissions'` 时强制拒绝复用空闲常驻进程，回收后以钳制权限启动新进程；
   - Antigravity：确认 ACP session manager 继续按 `skipPermissions` 严格区分句柄，绝不向非 bypass 回合复用 bypass 句柄。
4. 在 `chat-websocket.service.ts` 中，当 `extraRuntimeOptions.botRunSource === 'im'` 时，钳制后的 `permissionMode` 仅作用于本轮 `runtimeOptions` 与 `clampedBotToolsSettings`，**不调用 `sessionsDb.setSessionPermissionMode`**，避免反向覆盖网页端已保存的会话权限。

#### 2.2 网关观察回调、保留字段补齐与受控中止入口

现网 `runDetachedChatTurn` 传入 `ws = null` 且仅在整轮结束后返回 `{ started, busy, error }`；同时 `CLIENT_RESERVED_RUNTIME_OPTIONS` 当前漏掉了 `unattendedApprovalTimeoutMs`，且超时拒绝文案硬编码了 `Unattended scheduled run`。

改造约定：
1. 将 `unattendedApprovalTimeoutMs`、`onRunCreated`、`onOutboundEvent` 统一补进 `CLIENT_RESERVED_RUNTIME_OPTIONS`，杜绝外部 WS 客户端伪造。
2. 为 `runDetachedChatTurn` 新增两条纯进程内观察回调：
   - `onRunCreated?: (info: { runId: string; appSessionId: string }) => void`：在 `chatRunRegistry.startRun` 分配 `runId` 后、调用引擎 `runtime.run` 前同步触发，供 `im_inbox` 持久化 `run_id` 与 `/stop` 精确校验；
   - `onOutboundEvent?: (message: NormalizedMessage) => void`：在 `ChatSessionWriter.send` 完成 `enforceNormalizedMessageContract`、剥离 `[CloudCLI Bot Context]` 信封并经 `decorateOutboundEvent` 编号后同步回调，与网页实时流严格同源同序。
3. 审批超时拒绝文案按 `botRunSource` 区分（`im` 提示 IM 回合等待审批超时，不再一律写 `Unattended scheduled run`）。
4. 在 `websocket` 模块暴露受控中止方法 `abortDetachedChatTurn({ sessionId, expectedRunId })`：
   - 核验 `chatRunRegistry.getRun(sessionId)` 处于 `running` 且 `run.runId === expectedRunId`（绝不误杀同会话里网页端发起的 run）；
   - 调用 `providerRuntimeService.abort(run.provider, sessionId)` 成功后，紧跟 `chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0, aborted: true, reason: 'client_abort' })` 完成网关结算与诊断归因；
   - 禁止 `im-channels` 绕开网关直接裸调 `providerRuntimeService.abort`。

#### 2.3 抽取共享的受管 Bot Session 原子创建入口

将 `bots-runtime.service.ts` 中 `scheduledJobBotHook.createBoundBotSession` 的原子创建与回滚围栏抽取为 `botsRuntime.createVerifiedBotSession(input)` 并通过 `BotsRuntime` 暴露：
- 创建前调用 `verifyBotActiveForRun(botId)` 校验 Bot 处于 `active` 且所属 Project 未归档、未处于强制删除中；
- 默认值规则：IM 建会话时 `provider` 取 `bot.defaultProvider`，`model`/`effort` 取 `bot.defaultModel`/`bot.defaultEffort`，新建会话初始 `sessions.permission_mode` 写入钳制后的远程权限档位；
- 若用户后续修改了 `bot.defaultProvider`，已有的 `im_conversations` 映射继续沿用原 Session 的引擎，直到用户发 `/new` 或旧 Session 被归档/删除后才按新默认引擎建会话；
- 执行 `createAppSession` + `bindCreatedBotSession` 后，立即回查 `sessionsDb.getSessionById(createdSessionId)` 确认 `verified.bot_id === bot.botId`；任一步骤抛错立即 `sessionsDb.deleteSessionById(createdSessionId)` 清理残余，绝不留下未绑定 `bot_id` 的普通可执行会话。

#### 2.4 组合根生命周期钩子串联（`server/index.ts`）

核对现网 `botsService.createProjectDeleteLifecycleHook()`（`server/modules/bots/bots.service.ts`）内部在项目归档/强删时**已经会调用 `botDeactivationHook(botId, 'project_archived' | 'project_force_deleted')`**。因此在 `server/index.ts`：
- **仅在 `setBotDeactivationHook` 单点多播**至 `botsRuntime.onBotDeactivated` 与 `imChannelsModule.onBotDeactivated`，即可完整覆盖 Bot 归档、Bot 删除、项目归档、项目强删四类事件，避免同时多播 `setProjectDeleteLifecycleHook` 造成双触发；触发时 IM 模块立即停用关联连接、取消尚未进入引擎的 `im_inbox` 消息、将关联 `im_conversations` 标记为 `invalidated` 并取消待发 `im_outbox`。
- **多播 `setSessionInvalidationHook`** 至 `botsRuntime.onSessionInvalidated` 与 `imChannelsModule.onSessionInvalidated`：会话被 `archived` 或 `deleted` 时将对应 `im_conversations` 置为 `invalidated`（下次 IM 消息自动新建受管 Bot Session，绝不向已删/已归档会话续写）；网页端执行 `/clear`（`reason === 'cleared'`）时保留 `im_conversations` 映射。

### 3. `im.db` 存储架构、防抢连守卫与跨库一致性

#### 3.1 路径派生、独立运行时锁、开发态防抢连与损坏隔离

- **路径派生**：跟随 `getDatabasePath()`：
  - 若 `isInMemoryDatabasePath(getDatabasePath())` 为 `true`（单测与内存沙箱），`im.db` 自动使用独立内存库 `:memory:`，并经 `onConnectionClosed` 注册同步释放钩子，测试间零状态串扰；
  - 文件模式下默认位于 `path.join(path.dirname(getDatabasePath()), 'im.db')`（支持 `IM_DATABASE_PATH` 覆盖），开启 `journal_mode = WAL` 与 `busy_timeout = 5000`。
- **独立运行时锁**：文件模式下为 `im.db` 增加独立单实例锁 `<imDbPath>.runtime.lock`（复用 `server/modules/database/runtime-lock.ts` 同款 PID + token 校验与陈旧锁回收逻辑），防止另一进程配置独立 `DATABASE_PATH` 却指向同一 `IM_DATABASE_PATH` 导致双连接抢占同一 Slack App Token。
- **开发服与测试环境防误连生产**：对齐 `server/index.ts` 的 `shouldSyncManagedMcp` 守卫逻辑——仅当 `installMode === 'npm'`（或显式设置 `CLOUDCLI_ENABLE_IM=1`）且未设置 `CLOUDCLI_DISABLE_IM=1`、非 `NODE_ENV === 'test'`、非 `smoke:dev` 时，才自动拉起外部 IM 长连接。本地 `npm run dev`（`installMode === 'git'`）默认不自动连外部 IM，避免和宿主机 PM2 生产实例抢 Slack Socket Mode 分片。
- **损坏 Fail-Closed 保护**：若磁盘已存在 `im.db` 文件但无法打开、被锁或迁移失败，IM 模块进入 `disabled_error` 告警态并拒绝启动任何连接，**严禁静默删库重建空库**（防止幂等去重表丢失导致平台重投消息被重复执行）；此时 `auth.db`、Web UI、Bot 手动会话与定时任务照常工作。

#### 3.2 核心表结构（全部位于 `im.db`）

```sql
-- 1. IM 连接表：同一平台安装身份全局唯一绑定单一连接与单一 Bot
CREATE TABLE im_connections (
  connection_id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,                      -- V1: 'slack'；后续: 'lark' | 'weixin'
  display_name TEXT NOT NULL,
  external_installation_id TEXT NOT NULL,      -- Slack: "{team_id}:{app_id}"
  workspace_id TEXT NOT NULL,                  -- Slack team_id (T...)
  bot_id TEXT NOT NULL,                        -- 逻辑引用 auth.db bots.bot_id
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'disconnected', -- unconfigured | connecting | connected | error | disabled
  last_error TEXT,
  credential_ref TEXT NOT NULL,                -- 本地 0600 凭据条目 ID 或 "env:VAR_NAME"（受白名单前缀约束）
  credential_mask TEXT NOT NULL,               -- 脱敏掩码摘要，禁止存明文
  group_mode TEXT NOT NULL DEFAULT 'disabled', -- V1: 'disabled'；阶段 1.5: 'allowlist_mention'
  allowed_channel_ids_json TEXT NOT NULL DEFAULT '[]',
  remote_permission_mode TEXT NOT NULL DEFAULT 'default', -- 'default' | 'acceptEdits'
  approval_timeout_ms INTEGER NOT NULL DEFAULT 600000,    -- 默认 10 分钟未响应自动拒绝并释放单飞锁
  max_queue_depth INTEGER NOT NULL DEFAULT 5,
  inbox_ttl_ms INTEGER NOT NULL DEFAULT 900000,           -- 排队超 15 分钟过期取消
  config_version INTEGER NOT NULL DEFAULT 1,              -- 每次改权限/解绑/停用自增，供起跑前复核
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (platform, external_installation_id)
);

-- 2. 身份授权映射表：仅认平台稳定 user_id，默认拒绝未绑定账号
CREATE TABLE im_identity_bindings (
  binding_id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  external_user_id TEXT NOT NULL,              -- Slack user_id (U...)
  principal_user_id INTEGER NOT NULL,          -- 逻辑引用 auth.db users.id（默认绑定操作管理员，核验 is_active=1）
  scope TEXT NOT NULL DEFAULT 'dm_only',       -- 'dm_only' | 'dm_and_allowlisted_channels'
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (connection_id, workspace_id, external_user_id)
);

-- 3. 会话映射表：每个 IM 槽位指向当前活跃 Session；DM 支持 /new 原地换绑 session_id
CREATE TABLE im_conversations (
  conversation_id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  conversation_kind TEXT NOT NULL,             -- 'dm' | 'channel_thread' | 'group_room'
  canonical_thread_key TEXT NOT NULL,          -- DM: "dm:{workspaceId}:{channelId}:{userId}"；群串: "th:{workspaceId}:{channelId}:{rootThreadTs}"
  bot_id TEXT NOT NULL,
  session_id TEXT NOT NULL,                    -- 逻辑引用 auth.db sessions.session_id
  status TEXT NOT NULL DEFAULT 'active',       -- 'active' | 'invalidated' | 'needs_reconciliation'
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (connection_id, canonical_thread_key)
);

-- 4. 持久收件箱表：幂等去重、FIFO 排队与崩溃边界追踪
CREATE TABLE im_inbox (
  inbox_id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,               -- "{platform}:{workspaceId}:{eventId_or_channel_msgTs}"
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  reply_thread_ts TEXT,                        -- 主 DM 为 NULL（直接回主 DM）；DM 内 Thread 或群 Thread 为根 thread_ts
  external_user_id TEXT NOT NULL,
  principal_user_id INTEGER NOT NULL,
  canonical_thread_key TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  session_id TEXT,
  run_id TEXT,
  prompt_text TEXT,                            -- V1b 终态保留期后定期清空正文，仅保留幂等键与状态元数据
  status TEXT NOT NULL,                        -- received | queued | dispatching | running | completed | failed | cancelled | needs_reconciliation
  config_version_at_accept INTEGER NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  lease_expires_at INTEGER,
  engine_launched INTEGER NOT NULL DEFAULT 0,  -- 0: 尚未进引擎；1: onBeforeEngineLaunch 已触发，禁止自动重跑
  error_code TEXT,
  error_message TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (connection_id, idempotency_key)
);
CREATE INDEX idx_im_inbox_bot_queue ON im_inbox (bot_id, status, created_at);

-- 5. 持久投递队列表：与 Agent 运行解耦，承载分段回复与 429 退避重发
CREATE TABLE im_outbox (
  outbox_id TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  run_id TEXT,
  segment_key TEXT NOT NULL,                   -- "approval:{reqId}" | "proposal_notice:{toolId}" | "final:0" | "final:1" | "terminal_notice"
  channel_id TEXT NOT NULL,
  thread_ts TEXT,                              -- 与入站 reply_thread_ts 对齐；主 DM 可为空
  target_message_ts TEXT,                      -- V1b 用于首段 edit 覆盖预览消息；遇 message_not_found 降级新发
  content_markdown TEXT NOT NULL,
  status TEXT NOT NULL,                        -- pending | sending | sent | failed_permanent | cancelled
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (inbox_id, segment_key)
);
CREATE INDEX idx_im_outbox_pending ON im_outbox (status, next_retry_at);

-- 6. Chat SDK 薄状态表：仅存线程订阅与短期锁
CREATE TABLE im_sdk_state (
  namespace TEXT NOT NULL,
  state_key TEXT NOT NULL,
  state_value TEXT NOT NULL,
  expires_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (namespace, state_key)
);
```

#### 3.3 跨库一致性与保留期清理策略

- **无跨库外键、四道实时核验**：在「消息接纳入库 → Dispatcher 领取 → `onBeforeEngineLaunch` 启动前 → Outbox 投递前」四个检查点实时查询核心 `botsService` / `sessionsDb` / `usersDb`（明确校验 `user.is_active === 1`）以及 `im_connections.config_version`，确保连接停用、用户解绑、账号停用或 Bot 归档在竞争窗口内均 Fail-Closed 中止。
- **跨库建会话防孤儿**：Dispatcher 为新 `canonical_thread_key` 创建受管 Bot Session 后立即在 `im.db` 写入 `UNIQUE(connection_id, canonical_thread_key)` 映射；若唯一键冲突或写入异常，立即在 `catch` 分支调用 `sessionsDb.deleteSessionById` 销毁新建会话（销毁仍失败则记结构化告警日志并置 `needs_reconciliation`）。
- **独立数据保留期（V1b）**：定时任务定期将已终态超过 7 天的 `im_inbox.prompt_text` 与已送达 `im_outbox.content_markdown` 置空脱敏，同时保留 `idempotency_key` 至少 30 天以覆盖重投窗口；**清理逻辑严格限定在 `im.db` 表内，禁止级联删除 `auth.db` 会话或 `.bot/` 记忆**。

### 4. Slash 指令与 Skills 路由设计

IM 端没有网页版的 `/` 自动补全菜单，且 Slack 客户端会对行首 `/` 做本地 Slash Command 拦截。因此由 `im-command-router.service.ts` 统一承接指令预处理、多前缀归一化、四层路由与动态白名单。

#### 4.1 跨平台入站预处理与触发前缀

1. **剥离提及与前导空白（关键预处理）**：
   - 群聊模式下先剥离消息头部的 `@Bot` 提及标记；
   - 随后**严格去除所有前导空白字符**（含普通空格、Tab、NBSP `\u00a0`、全角空格 `\u3000`）后再判断是否命中指令前缀；
   - **Slack 免注册兼容**：由于 Slack 客户端只拦截严格位于行首的 `/`，用户在 Slack DM 中直接输入 **` /new`**、**` /commit`**（`/` 前加一个空格）即可绕过 Slack 客户端拦截，经本层预处理去掉前导空白后正常命中 `/new`、`/commit`。
2. **多前缀统一归一化**：
   - 同步支持 **`/`**（飞书/微信原生输入，以及 Slack 的 ` /cmd` 写法）、**`!`**（如 `!stop`、`!commit`，在 Slack 下无需记空格）以及 V1b 可选的 **Slack 单入口 Slash Command `/bot <cmd>`**（经 Chat SDK `onSlashCommand` 归入同一路由器，无需为每个 Skill 单独在 Slack 后台注册）；
   - 凡需透传给引擎的 L2/L3 指令，统一规范化为**无前导空格的标准 `/<name> <args>`** 后再交由 `bots-runtime`，确保各引擎 CLI 与 `isLeadingCliSlashCommand` 稳定识别。

#### 4.2 四层指令路由与安全边界

| 层级 | 包含内容 | 处理方式 | 安全边界 |
| :--- | :--- | :--- | :--- |
| **L1：IM 控制指令**（不进引擎，毫秒级回复） | `help`、`skills`、`status`、`stop`、`new`、`clear` | 路由层直接执行并回复：`help` / `skills` 列出本 Bot 可用控制指令 + 实时发现的 Skills（V1b 含自定义命令）；`status` 返回当前绑定会话、引擎/模型、权限上限与排队数；网页弹窗型内置指令（`config` / `memory` / `models` / `cost`）明确回复引导前往 CloudCLI 页面或由 `status` 覆盖只读摘要 | 只读查询或受控会话生命周期；不暴露内部绝对路径与凭据 |
| **L2：受控引擎原生指令**（固定白名单） | V1a：`compact`（需 `supportsCompaction`）；V1b：可选 `btw`（需 `supportsSideQuestions`） | 规范化为 `/compact` 后走正常入队派发，并显式传 `allowSlashPassthrough: true` 跳过 `[CloudCLI Bot Context]` 信封包裹；压缩完成后照常触发 Bot 自动记忆整理 | 仅放行已验证安全的引擎指令，禁止把 `/login`、`/permissions`、`/mcp` 等交互式 CLI 指令透传进引擎 |
| **L3：已登记 Provider Skills**（动态白名单） | 实时查询 `providerSkillsService.listSkills(session.provider, { workspacePath: bot.projectPath })` 命中的 Skill（如 `commit`、`plugin:skill`） | 命中后规范化为 `/<skillCommand> <args>`，显式传 `allowSlashPassthrough: true` 跳过信封包裹，由 Claude / Codex / ZCode / Antigravity 原生加载执行 | **动态白名单**：只对真实存在的 Skill 放行信封跳过；整轮执行仍受 IM 远程权限上限钳制、驻留引擎降权 Fail-Closed 与审批回跳约束 |
| **L4：自定义 Markdown 命令**（V1b） | 复用从 `commands.routes.ts` 抽取的共享 `commandsService`，扫描 `.claude/commands/*.md` 与 `~/.claude/commands/*.md` | 校验路径位于允许目录内，读取 `.md` 并将 `$ARGUMENTS` / `$1..$N` 展开成普通 Prompt 文本，再按正常 IM 消息（带记忆联想与权限钳制）送入引擎 | 服务端仅做纯文本模板替换，不执行任何 shell；展开后交引擎执行仍受远程权限上限管住 |
| **未命中任何已登记指令** | 未知 `!foo` / `/foo`（先沿用与 `isLeadingCliSlashCommand` 一致的路径规则，将 `/Users/...`、`/api/...` 等放行作普通文本） | 明显指令形式但未命中 L1–L4 时，直接回复「未找到该指令或 Skill，发 ` /help` 或 `!help` 查看可用列表」，不裸透传给引擎 CLI | 防止拼错命令误触发引擎内部命令，同时给用户即时反馈 |

#### 4.3 分阶段范围

- **V1a**：入站前导空白预处理（支持 Slack ` /cmd`）+ `/` 与 `!` 双前缀 + L1 控制指令 + L2 `compact` + L3 Provider Skills 动态白名单透传；
- **V1b**：抽取共享 `commandsService` 支持 L4 自定义 `.claude/commands/*.md` 展开 + 可选 `btw` 旁问 + Slack 单入口 `/bot` Slash Command 映射。

### 5. 消息收发管线、单飞协同、回复策略与重启对账

```mermaid
sequenceDiagram
    participant U as Slack 授权用户
    participant SDK as Chat SDK (Socket Mode)
    participant In as Inbound Handler
    participant DB as im.db
    participant Disp as IM Dispatcher
    participant RT as websocket 网关 + BotsRuntime

    U->>SDK: 发送私聊消息 (或 /stop /new /clear)
    SDK->>In: 规范化事件回调
    In->>In: 过滤 Bot 回显/系统事件 + 校验连接、用户白名单与 is_active
    In->>DB: INSERT OR IGNORE im_inbox (唯一幂等键)
    In-->>SDK: 毫秒级返回 (完成协议 ACK) + 异步添加处理中回执
    Disp->>DB: 按 bot_id 单飞领取最早 queued 记录
    Disp->>RT: preempt 巩固 + tryAcquire + 检查后台工作 + 启动 (botRunSource='im')
    RT-->>Disp: onRunCreated(runId) -> 写回 im_inbox.run_id
    RT-->>Disp: onOutboundEvent(text / permission_request / complete)
    Disp-->>SDK: (V1b) 运行中每 1500ms 节流 edit 预览 (Best-Effort)
    Disp->>DB: 终态/审批卡/兜底通知写入 im_outbox 持久分段
    Disp->>SDK: Outbox Worker 遵循 429 Retry-After 投递至原对话/线程
```

1. **Inbound「快入库、异步跑」硬约束**：
   - Chat SDK 默认 `concurrency` 策略及线程锁不适合包裹长耗时代码任务；Inbound Handler **只做协议过滤、白名单与用户活跃态校验、以及 `im_inbox` 同步落库即刻返回**，绝不在回调内 `await` Agent 运行。
   - 若阶段 0 实测发现 `@chat-adapter/slack` 在 Handler 执行前已提前发送 Socket Mode WebSocket ACK，则在适配器入口挂载薄拦截确保同步 `im_inbox` 落盘处于最前；如 SDK 封装层存在极窄进程崩溃窗口，在文档与运维状态中如实标注。
2. **DM 回复规则与核心控制指令执行细节**（指令解析与全量清单见 §4）：
   - **DM 回帖位置**：用户在主 DM 直接发消息时 `reply_thread_ts = null`，直接回在主 DM（不强开孤立 Thread）；用户在 DM 内主动针对某条消息开 Thread 追问时，共用该 DM 活跃 Session，并在该 Thread 内回复（`reply_thread_ts = rootThreadTs`）。
   - **`stop`**：校验发送者 `principal_user_id` 与 `connection_id` 一致后，若存在当前 IM 发起的活跃 `run_id`，调用网关 `abortDetachedChatTurn({ sessionId, expectedRunId })` 受控中止（不误杀网页端 run），同时取消同会话尚未起跑的排队 `im_inbox`；若当前无在跑 run 但有排队消息，直接撤回排队消息并明确反馈。
   - **`new`**：仅在当前无在跑 IM 回合时执行（忙时提示先 ` /stop` 或等待结束）；调用 `createVerifiedBotSession` 新建受管 Bot Session，原地更新 `im_conversations.session_id` 指向新会话（旧会话保留在 CloudCLI 历史中并触发一次记忆整理），回复确认已开启新会话。
   - **`clear`**：检查目标 Session 引擎的 `supportsContextClearing` 能力位；支持则清空上下文并保留 `im_conversations` 映射，不支持则明确提示改用 ` /new`。
3. **三路单飞协同与后台工作防撞**：
   - `interruptActiveRun: false`；`im-dispatcher` **不常驻占用 `botRunRegistry.runExclusive` 等待队列**（否则会阻塞网页端 `tryAcquire`），而是采用「先 `autoConsolidator.preempt` → `tryAcquire` → 失败则保持 `queued` 等待释放事件/退避重试」的策略，保证 Web、定时任务、IM 三路公平协同不互相饿死。
   - 派发前同步检查 `providerRuntimeService.hasBackgroundWork(sessionId)` 与 `hasSessionWork(sessionId)`：若该会话仍有引擎后台任务或汇报轮在进行，暂保持 `queued` 等待，避免撞上 `PROVIDER_INPUT_DEFERRED` 被误判为运行失败。
   - 超出 `max_queue_depth` 或等待超过 `inbox_ttl_ms` 时明确向原对话回复未执行原因。
4. **跨引擎正文提取、格式转换与终态兜底**：
   - 严格沿用 `chat-session-writer.service.ts` 现网 `rememberSessionReplyPreview` 同款过滤谓词：`outbound.kind === 'text' && outbound.role === 'assistant' && !outbound.parentToolUseId && !outbound.isCompactSummary && hasVisibleText(outbound.content)`；
   - 按稳定行 `outbound.id` 维护本轮有序段落字典（流式同 `id` 覆盖更新，工具调用前后的不同 `id` 分段用双换行拼接），不暴露 `thinking`、工具原始入参/返回、系统 Prompt、内部绝对路径或凭据；
   - **格式转换与切分顺序**：先将聚合后的 Markdown 转为目标平台格式（如 Slack `mrkdwn`），再按平台安全块长度（Slack 约 `3500` 字符，优先按代码块围栏与换行切分并自动闭合跨段围栏）写入 `im_outbox`；
   - **无正文 / 异常终态兜底**：当回合以审批超时、`/stop` 中断、运行失败结束，或成功完成但无任何可见助手正文（如仅执行工具调用）时，强制写入一条明确的 `terminal_notice` 到 `im_outbox`，不让用户干等；
   - **空人设提案提示**：若监测到 `outbound.kind === 'tool_use' && outbound.toolName === 'bot_profile_propose'`，向 `im_outbox` 写入去重键 `proposal_notice:{toolId}` 的提示消息，引导用户前往 CloudCLI 页面确认人设提案；
   - **V1b 流式预览衔接**：运行中每 `1500ms` 对单条状态消息做 Best-Effort `edit` 预览；终态写入 `im_outbox` 时，第一段携带 `target_message_ts` 尝试 `edit` 覆盖该预览消息，若平台返回 `message_not_found`（例如已被人工删除）则自动清空 `target_message_ts` 降级为新发消息，后续分段正常 `post`；
   - 即使 IM 发送失败，绝不反向中止已在运行的 Agent 任务，重试仅重发 `im_outbox` 文本而不重新触发 Agent；网页端对同一 Session 主动发起的异地追问默认不反向广播至 IM。
5. **审批闭环（V1）**：
   - 监听到 `outbound.kind === 'permission_request'` 时，向 `im_outbox` 写入去重键 `approval:{requestId}` 的提示消息（含工具名与超时分钟数）；若服务端显式配置了可信 `CLOUDCLI_PUBLIC_URL` 则附带无 Token 的标准前端会话链接，否则仅提示打开 CloudCLI 审批；
   - 传入 `unattendedApprovalTimeoutMs: connection.approval_timeout_ms`，超时未审批自动拒绝并释放 Bot 单飞锁，向原对话发送明确终态提示。
6. **崩溃与重启对账矩阵**：
   - `received / queued`（`engine_launched = 0`）：未超 `expires_at` 继续派发，已超时转 `cancelled` 并告知未执行；
   - `dispatching`（`engine_launched = 0`）：尚未进引擎，安全退回 `queued`；
   - `dispatching / running`（`engine_launched = 1`）：进程重启后引擎接管结果未知，**严禁自动重跑有副作用的 Prompt**，统一置为 `needs_reconciliation`，向原对话发送一次运行中断提示并在管理界面暴露人工核对入口；
   - `completed / failed`：仅恢复 `im_outbox` 中未完成分段的投递。

### 6. 凭据安全与单 Bot 独立设置页

- **凭据存储（`im-credentials.service.ts`）**：
  - 文件模式固定存储在与 `getDatabasePath()` 同目录的 `im-credentials.json`（默认 `~/.cloudcli/im-credentials.json`，目录 `0700`、文件 `0600`），写入统一走「同目录 `0600` 临时文件 + `fsync` + 原子 `rename`」，防止并发写或崩溃损坏全量凭据；
  - 内存库模式（`isInMemoryDatabasePath(getDatabasePath()) === true`）自动切换为纯内存凭据 store，绝不因 `path.dirname(':memory:') === '.'` 向项目根目录落盘；
  - 支持只读环境变量引用，统一格式为 `env:VAR_NAME`，入口严格校验变量名白名单前缀（仅允许 `CLOUDCLI_IM_*` / `SLACK_*` 及后续平台声明前缀），禁止通过 `env:JWT_SECRET` 等读取无关敏感环境变量；
  - `im.db`、REST API 响应、前端状态、日志以及工作区 `.bot/` 均不出现明文 Token。
- **前端 UI 归属（`src/modules/bots/`，遵循 `$frontend-module-standards`）**：
  - **不动全局设置**：全局 `Settings.tsx` 中的「Bot 记忆」（`BotMemorySettingsTab`，管所有 Bot 共用的 Embedding 与后台整理模型）保持原样，不塞入单 Bot 的 IM 连接配置；
  - **新建 Bot**：保持现有轻量弹窗（名称、工作目录、默认引擎/模型、权限档位），**不显示 IM 配置**（必须先创建 Bot 落库，再配置 IM）；
  - **已有 Bot 编辑态「Bot 设置」弹窗**：API 统一收口到 `src/shared/api.ts`，分 2 个 Tab（单 Bot 短期工作台与记忆账本保留在聊天顶栏 `BotMemoryPanel` 独立入口，不在设置弹窗重复嵌入）：
    1. **基本与人设**：名称、头像、默认引擎/模型/推理强度、权限档位、`AGENTS.md` 人设编辑入口；
    2. **IM 连接**：
       - V1a：Slack 连接配置（Token 录入/更新或 `env:` 引用；显示名与 Workspace ID 均为选填，保存时留空由后端调用 `auth.test` 自动补齐并生成默认名；远程权限上限 `default` / `acceptEdits` 并附 Codex `acceptEdits` 无命令审批提示、审批超时与队列上限）、**测试连接**（`auth.test`）、**启用 / 停用连接**（明确提示仅开关 IM 入口，不影响网页聊天与定时任务）、显式 **授权 Slack 用户 ID 白名单** 增删列表，以及当前绑定的活跃会话查看与重置入口；
       - V1b：补充同 Bot 多连接管理、`needs_reconciliation` 与投递异常记录的查看与确认归档操作。

## 验证

### 阶段 0 PoC 验证项

- 在独立测试脚本中验证 `chat` + `@chat-adapter/slack` 在 Node ESM 与打包产物下的加载、Socket Mode 建连、断线重连与 `disconnect()` 后无残留 EventEmitter / WebSocket 句柄；
- 实测存在/不存在 `HTTPS_PROXY` 时的 Socket Mode WebSocket 与 Web API 连通性；
- 实测重复事件（`retry_num > 0`）、Socket Mode ACK 先后顺序以及高频 `edit` 触发 429 时的 `Retry-After` 表现。

### 阶段 1a 必过验收测试（单元 + 集成 + 真机 Slack App）

1. **端到端同源会话与 `/new` 换绑**：已绑定 Slack 用户在主 DM 发起对话触发真实 Bot 运行，连续追问复用同一 `sessionId` 且直接回复在主 DM，CloudCLI Web UI 实时看到同一 `runId` 流式过程与历史；在 DM 内开 Thread 追问回在原 Thread；发 `/new` 原地切到新受管 Bot Session 且旧会话留存历史。
2. **默认拒绝与高并发幂等**：未绑定用户、已停用管理员（`users.is_active = 0`）、非白名单频道、Bot 自身回显、`message_changed`/`message_deleted` 事件均不触发 Agent；同一事件重放 100 次仅产生 1 条 `im_inbox` 执行回合；并发首条消息不产生重复 `im_conversations` 或孤儿 Session。
3. **三路单飞与后台工作防撞**：Web 手动发送、定时任务与 IM 消息同时竞争同一 Bot 时严格遵循单飞锁且 IM 不阻塞网页 `tryAcquire`；存在引擎后台工作时 IM 消息有序排队等待不撞 `PROVIDER_INPUT_DEFERRED`；不同 Bot 之间并行互不阻塞。
4. **权限钳制、驻留引擎降权 Fail-Closed 与不污染验证**：先在 Web 将该 Session 切至 `bypassPermissions`（覆盖 ZCode、Claude 常驻进程与 Antigravity），再从 IM 追问同一 Session，断言当轮实际以远程钳制档位运行（ZCode 降权失败直接拒绝，Claude 常驻 bypass 进程被回收重开），且回合结束后 `sessions.permission_mode` 仍保持 Web 原值；覆盖审批通过、拒绝、超时自动拒绝（文案区分 IM 来源），以及领取后/启动前撤销连接或归档 Bot 的竞争拦截。
5. **Slash 指令、前导空白预处理与 Skills 路由**：验证 ` /cmd`（含普通空格/全角空格/NBSP + `/`）、`!cmd` 与原生 `/cmd` 经预处理后路由一致；验证 L1 `help`/`skills`/`status`/`stop`/`new`/`clear`（含 `/stop` 仅中止 `expectedRunId` 且网关记录 `client_abort`，不误杀网页端 run，纯排队时可撤回）；验证 L2 `/compact` 跳过信封并触发压缩巩固；验证 L3 命中真实 Skill 时规范化为无前导空格 `/<skill>` 跳过信封并受远程权限上限钳制；验证未知 `/login`、`!foo` 被拦截提示而非裸透传，同时 `/api/bots`、`/Users/...` 正常作为普通对话处理。
6. **四点故障注入与重启对账**：分别在「入库后未派发」「建 Session 后映射落库失败」「`onBeforeEngineLaunch` 置位后崩溃」「运行完成但 Outbox 未发出时断网/429」注入故障，验证恢复后零副作用重跑、`needs_reconciliation` 落库可查、Outbox 恢复后准确补发；验证无正文/超时/报错时的 `terminal_notice` 兜底与空人设 `bot_profile_propose` 提示。
7. **双库隔离、运行时锁、开发态防抢连与凭据安全**：验证 `im.db` 不触碰 `auth.db`，损坏时仅 IM 进入 `disabled_error` 而主站正常；验证 `<imDbPath>.runtime.lock` 阻止双进程共用 `im.db`；验证 `installMode === 'git'` 默认不自动建连；验证 `:memory:` 单测不写盘凭据文件、`env:` 白名单拒绝读取 `JWT_SECRET`。
8. **全量工程门禁**：新增 `server/modules/im-channels/tests/*.test.ts` 与前端单测，跑通真实测试 Slack App 端到端回归，并确保 `npm test`、`npm run test:client`、`npm run typecheck`、`npm run lint`、`npm run build` 全绿。

### 阶段 1b 补充验收项

- 验证 1500ms 流式预览与终态 `target_message_ts` 覆盖首段，以及预览消息被删报 `message_not_found` 时自动降级为新发消息；
- 验证保留期脱敏任务仅清空超期 `im.db` 正文而不影响幂等键、`auth.db` 与 `.bot/`；
- 验证 L4 自定义 `.claude/commands/*.md` 的 `$ARGUMENTS` / `$1..$N` 展开、路径穿越校验与远程权限钳制，以及 Slack 单入口 `/bot <cmd>` 归一化；
- 验证单 Bot 设置页的 `needs_reconciliation` 查看/归档与多连接隔离。

## 风险

1. **代理与多网络客户端不一致风险**：`@chat-adapter/slack` 底层同时涉及 `@slack/socket-mode`（`ws`）、`@slack/web-api` 与原生 `fetch`；若宿主机配置了 `HTTPS_PROXY`，不同传输层对环境变量代理的读取行为可能不一致。缓解：在阶段 0 专项实测代理穿透，必要时统一注入 `undici` / `HttpsProxyAgent` 代理配置。
2. **Socket Mode 协议 ACK 与落库之间的极窄崩溃窗口**：若第三方 SDK 在调用业务回调前已向 Slack 发送帧级 ACK，极端断电可能导致单条消息未被重投。缓解：Inbound 回调坚持零异步前置阻塞、第一时间同步写 SQLite WAL；阶段 0 核清 SDK 源码实际 ACK 时序，必要时采用薄 SocketMode Receiver 前置落库后再转交 SDK 标准化。
3. **跨引擎输出形态差异与后台任务延迟汇报限制**：Claude、Codex、ZCode、Antigravity 在多轮工具调用之间产出的中间说明文本粒度不同，且主轮 `complete` 后的后台任务汇报走会话通道而非本轮 writer。缓解：主正文统一走 `ChatSessionWriter` 已标准化的可见助手行过滤谓词并在四套引擎夹具上回归；V1 明确不回推后台任务迟到汇报，并在派发前检查后台工作状态防撞。
4. **运行时热启停的句柄泄漏风险**：用户在 UI 反复修改凭据或开关连接时，若旧 Socket Mode 客户端未彻底关闭，会导致同一 App Token 收到重复分片事件。缓解：`im-connection-manager` 对同一 `connectionId` 的启停操作加串行异步锁，确保旧实例 `shutdown/disconnect` 彻底完成后再启动新实例，并用 `im_inbox` 唯一幂等键兜底防重。
