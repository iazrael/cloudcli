# 统一任务执行、多代理编排与异步任务接续

> 基准：1b556ce92 / 2027-01-01
> **核心文档**：本文描述 `/mcp/execution` 多代理编排内核、Worker 工作树与回调发件箱、以及 `task-continuations` 异步任务接续机制。改动 `server/modules/execution/**`、`server/modules/task-continuations/**` 或 `src/modules/executions/**` 时**必须同步更新本文**。
> 普通 bug 修复不动架构的不需要更新（提交时走 `--no-verify`，见 `AGENTS.md`）。

相关文档：[overview.md](./overview.md)（全景与数据库）· [providers.md](./providers.md)（引擎接入与能力）· [chat.md](./chat.md)（聊天链路与运行登记）· [frontend.md](./frontend.md)（前端架构）

## 模块边界

指定已退役的 Cursor，不能创建或恢复执行任务。内核在派发前核对任务和已绑定 Worker 会话的实际引擎；旧的异步接续返回 `invalid` 并标明 `PROVIDER_RETIRED`，不会以其他引擎接管原线程。历史任务仍按自身身份保留；重启不投递仅含 Cursor 的旧批次，也不拆写混合批次中带 Cursor 结果的回调。只含可运行结果的回调仍正常投递。退役回调不能手动重试或忽略；退役任务不能逐条清理，批量清理只处理仍可运行引擎的记录。

| 子系统 | 位置 | 策略 |
| --- | --- | --- |
| 多代理编排（Execution） | `server/modules/execution/` + `src/modules/executions/` | 一个总控会话经 MCP/REST 派发多个隔离工作树 Worker，完成/批次封存后非抢断回投总控 |
| 异步任务接续（Task Continuations） | `server/modules/task-continuations/` | Codex 长耗时后台命令在独立 `app-server command/exec` worker 中执行，完成后非抢断续开汇报回合 |

两者均复用 `providerRuntimeService`、`chatRunRegistry` 与 `runDetachedChatTurn`，应用会话在聊天界面可见、可审批。

## 多代理编排：服务端内核

### 能力发现与引擎接入

- 从 provider 注册表发现已安装且声明 `supportsTaskExecution` 的引擎，通过 `supportsCoordinator` 声明是否支持模型不可见的传输层会话级 MCP 身份绑定。
- 当前五家核心引擎（`claude`、`codex`、`zcode`、`opencode`、`antigravity`）均声明 `supportsTaskExecution = true` 与 `supportsCoordinator = true`（具体会话级注入通道与常驻上限见 [providers.md](./providers.md)）。
- 引擎自身常驻容量通过 `IProviderRuntime.getExecutionMaxConcurrency` 实时读取（未声明按 `null` 处理），调度器据此夹值。

### 受管桥与鉴权边界

- **端点**：`/mcp/execution` 在通用 `/api` 鉴权之外单独挂载（`parsePublicBody` 1MB），仅接受本机非浏览器请求并拒绝代理头。
- **凭据**：外部静态 `CLOUDCLI_EXECUTION_TOKEN`（至少 32 字符，受 `CLOUDCLI_EXECUTION_ROOTS` JSON 数组真实路径限制）或受管 stdio 桥 `cloudcli-execution` 携带的受管令牌。
- **会话身份**：经 `CLOUDCLI_EXECUTION_SESSION` 环境变量随引擎进程传入桥、再以 `x-cloudcli-execution-session` 头到达服务端，由 `resolveManagedSessionCaller` 复核全局开关、会话活跃态、非 Worker 身份与权限档后结算为总控身份；无会话头等同外部编排器；Worker 会话带会话头也在服务端拒绝。关闭聊天编排开关后带会话头的调用立即失去总控身份。
- **环境变量**：`CLOUDCLI_EXECUTION_TOKEN`、`CLOUDCLI_EXECUTION_ROOTS`、`CLOUDCLI_EXECUTION_DIR`（默认 `~/.cloudcli/executions`）。Codex shell 命令环境排除 `CLOUDCLI_EXECUTION_SESSION` 等受管变量。
- **诊断日志**：拒绝记 `[ExecutionMCP] 拒绝请求`，桥转发失败向 stderr 记 `[ExecutionMCPBridge] 转发失败`，不含令牌。

### MCP 工具与 REST 路由

- **10 个标准 MCP 工具**（无凭据参数）：`task_capabilities`、`task_dispatch`、`task_batch_seal`、`task_continue`、`task_get`、`task_ack`、`task_list`、`task_cancel`、`task_merge`、`task_cleanup`。
- **异步回投契约（`instructions` 与 `notifyMode`）**：`McpServer` 通过 `instructions` 告知调用方编排派发在后台运行、常规编排派发或续跑后直接结束当前回合等待自动回投即可。`task_dispatch` 的 `notifyMode` 支持 `each`（每项完成立即回投）、`batch`（整批全部终态后合并回投一次）与 `none`（关闭自动回投）；聊天总控省略时单发默认 `each`、批量 `tasks[]`（1–20 项，须带顶层 `batchId`）自动封存并默认 `batch`；`task_continue` 排队成功后自动确认上一轮并在新一轮终态自动回投结果。
- **REST 端点**（`authenticateToken` + `parseAuthenticatedBody`）：
  - `/api/executions`：`GET /`、`POST /`、`GET /capabilities`、`GET /callbacks`（`status` 查询筛选支持 `acknowledged`）、`POST /callbacks/:callbackId/{retry,dismiss}`、`POST /records/cleanup`、`GET /:taskId`、`GET /:taskId/runs/:runId/events`、`POST /:taskId/{continue,approval,cancel,merge,cleanup}`、`DELETE /:taskId`
  - `/api/settings/execution`：`GET /`、`PUT /`（仅保留总开关、初始化脚本开关、全局并发、无活动超时）

### 存储、工作树与生命周期

- **SQLite 五表（`auth.db`）**：`execution_batches`、`execution_tasks`（`UNIQUE(principal_key, request_id)` 主体隔离幂等）、`execution_runs`、`execution_cancellation_tombstones`、`execution_callbacks`。
- **事件流**：`~/.cloudcli/executions/<runId>/events.jsonl`，支持 O(1) 字节游标分页。

事件日志普通 JSON 消息复用首次序列化结果写入，保持 JSONL 原消息与 64,000 字节截断门槛；截断仍保留前 8000 个 UTF-16 码元作为预览。
- **权限与派发**：批量派发整批校验、事务入库、提交后调度；Worker 继承总控权限，独立派发默认 `acceptEdits`（支持 `default` / `acceptEdits` / `bypassPermissions`）；聊天发起的合并和清理需用户批准（免审批权限除外）；`postCreate` 脚本仅校验全局 `allowWorktreePostCreate`、`realpath` 与未变更。
- **工作树与合并**：Git 面板与编排统一在主仓 `.worktrees/` 创建链接工作树（写入本地 `.git/info/exclude`，子目录项目保留相对路径）。`task_merge` 按 `realpath(repositoryRoot)` 串行加锁，校验固化 `base_branch` / 源分支 / `expectedHeadSha` 并透传 `deleteBranch`；清理支持预期分支校验。
- **手动续聊、无活动超时与停机确认**：组合根通过 `setExecutionSessionHook`（含可选 `requestedPermissionMode`）把用户进入 Worker 会话的手动续聊纳管为 `manual_chat` run，与合并/清理共享 `taskId` 互斥锁，采纳合法 `permissionMode` 并持久化到会话行。编排派发/续跑启动 Worker 回合前立即向 Worker 会话广播实时用户提示词帧（`id: local_exec_<runId>`，仅非空白 prompt）与活动状态帧（`id: vol_exec_status_<runId>`，`status/activity_state`，`{ queued: false, reporting: false }`），无需等待引擎回显或重新 `chat_subscribed`。运行期 `timeoutSec`（默认 1800 秒）按**无活动超时**计时：收到引擎实质进展事件（文本/思考/工具/审批等，`status`/`activity_state`/`token_budget` 等状态心跳不续期）即续期，进入 `waiting_approval` 等待用户审批时暂停、恢复运行后重计；真正触发超时取消时记录明确的超时错误（`postCreate` 仍保留 180 秒进程组上限）。停止请求最多等 5 秒确认；引擎明确拒绝取消时不提前释放槽位；`aborted` 终帧已证明停止时按已确认取消结算；超时且无终帧证明则释放槽位、保留现场并禁止续跑；静止后的 `interrupted` 任务可通过 `task_cancel` 了结为已确认取消。任务摘要和轮次预览统一保留末尾 8192 字符。
- **回调发件箱与崩溃恢复**：`execution_callbacks` 通过非抢断租约发件箱 + 显式批次封存/2s 防抖合并后经 `runDetachedChatTurn` 按总控会话串行回投。启动崩溃恢复将 `queued` 取消、`preparing/running/waiting_approval` 置 `interrupted`（保留现场）、`sending` 回调置 `needs_review` 禁盲目重发。
- **结果确认**。总控主动处理结果后调用 `task_ack({taskId, runId})` 或 `task_ack({results: [{taskId, runId}, …]})`，每批最多 100 项。同一事务内校验任务归属、轮次和终态，任一失败则整批回滚。返回每项的 `changed`。确认只影响通知，不改执行结果。`task_get` 和 `task_list` 只读。返工成功入队时确认上一轮；受控合并提交已落地（含 `merged` 与仅可选 `removeAfterMerge` 清理失败的 `merged_cleanup_failed`）或清理成功后，自动确认对应的 `task.current_run_id`。直接运行 Git 或工作树脚本时需显式确认。
- **投递边界**。确认将待发送的单轮通知标记为 `acknowledged`。封批前在同一发件箱记录已确认轮次，生成批次摘要时排除这些轮次。封批后只移除待发送摘要中匹配的轮次，全部确认后停止投递。重复确认、已领取或已发送的通知均不改写。已进入人工复核的回调仍需人工处理。
- **记录清理**：`DELETE /api/executions/:taskId` 与 `POST /api/executions/records/cleanup` 仅移除已终态、已确认停机且工作树不承载未合并工作的任务；仍有未决回调返回 `409 TASK_CALLBACK_ACTIVE`；级联删除轮次、回调、任务行与 run 目录，保留取消墓碑与批次行。批量清理单次最多扫当前主体最近 500 条。

## 多代理编排：前端监管（`src/modules/executions/`）

- API 集中在 `src/shared/api.ts`（`api.executions.*`），类型集中在 `src/shared/types.ts`；`execution_tasks_changed` 轻量帧在 `SessionTimelineStore` 与 `useProjectsState` 中作为非时间线信号转发为 `executionTasksChanged` 窗口事件。
- `ExecutionTaskStrip` 挂载在总控会话输入框上方，展示活跃、近期失败/中断、工作树未清理 Worker 及 `needs_review` 回调（重投/忽略）。
- 侧栏 `buildProjectSessionTree` 按 `orchestrationParentSessionId` 将跨引擎 Worker 折叠挂在总控会话下。
- 工作区 `ExecutionsPanel` 按项目展示任务与审批（无手动派发表单，仅在已结束、已确认停止且工作树仍在的任务卡上提供续跑输入）；跨项目入口统一在侧栏 `SidebarTasksHubDialog` 双标签（定时任务总览 + 跨项目编排任务，有待审批编排任务时显示橙色角标并自动切到编排标签）。
- 终态未确认停机使用琥珀色状态文字标识；提交数与未提交文件数允许为 `null`（表示 Git 状态未知，不可显示为 `0`）。

## 异步任务接续（`server/modules/task-continuations/`）

- **数据表与产物**：`async_tasks`、`task_continuation_events`、`task_continuation_manual_actions`（`auth.db`）+ 任务目录 `~/.cloudcli/tasks/<taskId>`（`output.log`、`result.json`、`worker.alive` 心跳、`stop` 停止请求文件）。
- **窄桥接与隔离 worker**：仅本次 Codex 运行配置 stdio MCP，宿主凭可信运行上下文登记任务，再由脱离宿主的独立 `app-server command/exec` worker 按原沙箱执行；敏感运行凭证只进 MCP 子进程环境并从命令环境排除。桥接入口 `/api/tasks/mcp/invoke` 挂在通用 API Key 中间件之前并自行鉴权；开关关闭时直接返回 `TASK_CONTINUATIONS_DISABLED`（409）。
- **非抢断派发**：集中开关默认关闭（关闭后不领取新投递，仍保存结果并核对已发回合）。派发器（`task-continuation-dispatcher.service.ts`）领取事件时检查 `chatRunRegistry.isProcessing(sessionId)` 以及 Codex 驻留引擎完整活动状态；忙则释放租约退回 `pending`，空闲时通过一次性进程恢复原生线程并传入 `toolOutput: { name: "cloudcli_task_result", output }`（转录归一化为 `status_note`）。
- **宿主任务卡片与停止**：`task-host-cards.service.ts` 仅对 `running`、无异常且 `worker.alive` 心跳新鲜（每 5s 刷 mtime，超 60s 视为已死）的任务绘制 `Bash` 卡；通过 `setCodexHostTaskSource` 与 `setTaskActivityListener` 接入 Codex 任务条，宿主任务不计入 `listBackgroundWork`（不阻塞续接派发与新消息）。停止向任务目录写入空文件 `stop`，worker 每 500ms 轮询并发 `command/exec/terminate`（重试 20 次失败则关连接）；宿主写入 `stop` 的 `cancelled` 结果在入库前取消续接通知。

异步接续 REST 与调度 REST 从认证中间件读取同一种用户编号；用户标识缺失时仍为 `401 USER_REQUIRED`，不从请求体补齐，也不改变 MCP 或工作会话的鉴权方式。
