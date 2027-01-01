# 延时消息与定时任务
> 基准：1b556ce92 / 2027-01-01

调度列表与派发共用同一套 options JSON 读取规则：旧行中损坏的可选配置按空对象处理，而不丢掉任务。只对身份错误契约相同的调度与续跑入口复用读取函数；这不替代认证中间件。

## 选择发送方式

Cursor 旧会话不能再新建延时消息。既有 Cursor 定时任务保留定义，调度器不把它换成默认引擎运行；手动触发或重试也受退役检查约束。其他五家沿用原触发与恢复机制。

从聊天发送键旁的菜单进入。手机使用底部面板，桌面使用弹出层。选择「一次」可用快捷时间或指定日期和时间，选择「任务」可配置运行频率和时间。两者的执行对象不同。

| 场景 | 归属和执行 | 管理入口 |
| --- | --- | --- |
| 延时消息 | 把当前会话的一条消息留到指定时间发送 | 输入框上方、任务中心和工作区 |
| 定时任务 | 保存任务定义，可按指定时间执行一次或按计划重复运行，可新建或复用会话 | 定时任务面板，按任务查看运行历史 |

## 延时消息

`server/modules/scheduled-messages/` 保存会话、内容、发送选项和计划时间。调度器领取到期消息，同一会话的多条到期消息按顺序处理；对在途普通回合显式传入 `interruptActiveRun: true` 抢断，仅当引擎为保护后台工作返回 `result.busy && !result.started` 时才 `releaseClaimed` 退回 `pending` 等下轮重试。会话内查询仅返回该会话的消息，跨会话待发送列表按登录用户查询，关联会话读取工作区、Provider 和标题。空会话发起定时发送时统一复用 `ensureSessionForComposer` 先建会话再入队，提交时核验目标 `sessionId` 防止跨会话串发，`cancel` 校验 HTTP 响应状态。

调度器领取消息时先标为 `sent`。若引擎返回 `terminalStatus: failed`，或触发 Claude 风格的 `error` 后以非零退出码结束（`endReason: 'engine_failed'`），即使调用没有抛出异常，也会改为 `failed`，记录捕获到的错误原因并通知会话刷新；定时任务同时把 `client_abort` / `superseded` 归为失败并保留 `engineError`。失败消息不会自动重发。

任务中心汇总各工作区，工作区页只显示当前项目。待发送消息排在任务前，角标按相同范围计数。未命名会话显示会话 ID 的前八个字符，过长时加省略号。点击行跳转到对应会话，单击取消后刷新列表和计数。消息取消无需任务删除的二次确认。并发刷新见[前端架构](frontend.md#跨会话延时消息)。

## 定时任务与 Bot 身份

`server/modules/scheduled-jobs/` 管理任务定义和运行记录。启用智能体定时任务后，受管 MCP 提供创建、列举、修改、立即运行、查看历史和删除操作。会话复用时可绑定已有会话，或首次运行时创建会话供后续运行使用。复用会话轮转时保留权限模式。

`scheduled-jobs-agent.service.ts` 根据调用上下文决定身份。显式指定目标会话时使用该会话。请求每次新建会话时，只有调用引擎能唯一确定活跃调用者、调用者绑定 Bot 且指定工作目录与其一致，才继承该 Bot。目标路径不能用来从多个并发调用者中猜选一个。任务可以选用不同的执行引擎，工具参数不能直接指定 Bot 身份。

`scheduled-job-dispatcher.service.ts` 在运行前检查 Bot 是否允许执行，同一 Bot 通过运行租约避免并发执行。每次运行都刷新[Bot 会话上下文](bots.md#会话上下文)。任务中心同时展示的多代理编排由[执行模块](execution.md)管理。

## 接口、存储与关键默认值

- **REST 路由**：
  - `scheduled-messages`（`/api/scheduled-messages`）：`GET /`（按 `sessionId` 或全局待发送）、`POST /`、`DELETE /:id`
  - `scheduled-jobs`（`/api/scheduled-jobs`）：`GET/PUT /settings`、`GET /status`、`POST /mcp/sync`、`GET/POST /`（支持 `projectPath`/`sessionId`/`botId` 过滤，创建含 `rotateAfterDays`/`runAt`/`botId`）、`PATCH/DELETE /:id`、`POST /:id/run`、`GET /:id/runs`
  - MCP 桥：`POST /tools/:toolName`（`scheduled-jobs-mcp.routes.ts`）
- **受管 MCP 工具（6 个）**：`create_scheduled_task`（默认 `permissionMode: 'bypassPermissions'`，`cron`/`runAt` 二选一，`rotateAfterDays` 范围 `1–365`、`0` 关闭）、`list_scheduled_tasks`、`update_scheduled_task`、`delete_scheduled_task`、`run_scheduled_task_now`、`get_scheduled_task_runs`。
- **数据表（`auth.db`）**：
  - `scheduled_messages`：`status`（`pending|sent|failed|cancelled`）、`failure_reason`、`options`、`scheduled_for`
  - `scheduled_jobs`：`session_mode`（`reuse|new`）、`rotate_after_days`、`run_at`、`enabled`、`next_run_at`、`last_run_at`、`last_status`、`bot_id`
  - `scheduled_job_runs`：`trigger`（`schedule|manual`）、`status`（`running|succeeded|failed|skipped|missed`）、`launched_at`（可撤销启动许可）
- **默认常量**：
  - 延时/排队消息：到期轮询 `30s`、排队轮询 `2s`、排队失败重试 `60s`、最长提前 `365 天`、正文上限 `100_000` 字符。
  - 定时任务：轮询 `30s`、错过宽限 `10 分钟`、历史保留上限 `50 条`、无人值守审批超时默认 `2 分钟`（`CLOUDCLI_SCHEDULED_APPROVAL_TIMEOUT_MS` 可覆盖）。
