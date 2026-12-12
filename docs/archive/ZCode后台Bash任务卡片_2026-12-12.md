# ZCode 后台 Bash 任务卡片

> 已存档：方案已实施并验证（`cf3f0e68..4a629236`），现状事实已并入 [providers.md](../core/providers.md) 的 background 登记簿与 ZCode 段落。
> 状态：已落地（2026-12-12）
> 基准：cf3f0e68 / 2026-12-12
> 分支：`feat/zcode-bash-background-strip`
> 目标：zcode 会话里 Bash `run_in_background` 的后台命令现在完全不进输入框上方的 background 卡片（任务在跑，页面看起来 idle，也无法感知进度）。把它接入既有 background 工作注册表，让卡片出现、完成时收卡，完成通知同时以通知行进时间线。

## 现状与根因（均已核实）

- 卡片链路只有一条：runtime 的 `backgroundTasks.list`（strip 列表）→ 网关 `background_tasks_status` 帧 → 客户端 timeline store（`src/modules/chat/utils/sessionTimelineStore.ts` 的 `setBackgroundState`）。zcode 的列表来自 `zcodeBackgroundWork`（`zcode-runtime.provider.ts` 的 `backgroundTasks.list = listStripTasks`）。
- `zcodeBackgroundWork` 唯一写入方是 `recordSubagentLifecycle`，它只吃 `task_status` 帧；而 normalizer 只把引擎的 `subagent_spawned`/`subagent_stopped` 翻译成 `task_status`。后台 Bash 从头到尾不在链路里。
- 共享注册表 `BackgroundWorkRegistry.listStripTasks` 已支持 `local_bash`（渲染为 `Bash` 卡），OpenCode 适配器已有同类接入（`opencode-background-work.ts` 的 `readBackgroundLaunch`/`readBackgroundNotice`），zcode 缺的只是喂信号的路径。

### 引擎侧事实（0.16.9，从本机引擎 bundle 与在线会话库实证）

- **启动应答**：后台化的 Bash 调用立即完成，tool 结果 content 为
  `Command running in background with ID: exec_<uuid>. …`；另有两条变体
  （assistant 模式超预算 `… was moved to the background with ID: exec_…`、
  用户手动后台化 `… backgrounded by user with ID: exec_…`）。启动调用的
  `tool_use` 帧带完整 input（`run_in_background: true`、`description`、`command`）。
- **完成通知**：引擎向会话注入一条 synthetic user 消息，content 是
  `<task-notification>` XML（`<task-id>exec_…</task-id>`、`<tool-use-id>call_…</tool-use-id>`、
  `<output-file>`、`<status>completed|failed</status>`、`<summary>`）。
- **实时传输**：该注入消息经 `message.upserted` 事件送达，payload 形状
  `{ content: string, attachments?, toolCalls?, type?, compactBoundary? }`（引擎 bundle 的
  wire 映射 `UserMessage → "message.upserted"` 与其 payload schema）。cloudcli normalizer
  现在不认这个类型，整类事件静默丢弃 —— 这是完成侧收不到信号的根因。
- **无宿主侧停止**：引擎 bundle 里的 `tasks/list|cancel|get|result` 是 MCP 协议方法，
  `task_stop` 是 agent 自己的工具调用类型；app-server 协议没有面向宿主的后台命令停止
  接口。与注册表既有注释一致（“Codex, ZCode and Antigravity cannot stop one … pass none”），
  zcode 的卡片保持只展示、不带 per-task 停止句柄。

## 方案（全部在 zcode provider 模块内，无前端改动）

复用 Claude/Code 的既有管线：`task_use`/`tool_result`/`task_notification` 帧都是 runtime
listener 已在处理的消息种类，只加两个钩子；strip、running-sessions poll、订阅 ack、客户端
渲染全部自动跟随注册表。

### 1. normalizer：认领 `message.upserted`（只开一个窄口子）

`zcode-live-event-normalizer.ts`：

- `EVENT_TYPE_ALIASES` 增加 `'message.upserted' → 'message_upserted'`。
- `normalize()` 增加 `message_upserted` 分支：仅当 `payload.content` 以
  `<task-notification>` 开头时，解析 `task-id`/`tool-use-id`/`status`/`summary`，发一帧
  `kind: 'task_notification'`（带 `taskId`、`toolUseId`、`status`、`summary`）。其余
  message_upserted（用户正常输入、assistant 消息等）一律返回 `[]`，流行为零变化。
- 帧身份：沿用引擎事件 id，刷新历史后由持久行接管，不产生双份。
- 与 runtime 内联创建的 cancelled-notice 帧同 kind：那两个不带 `taskId`/`toolUseId`，
  runtime 按字段区分，互不干扰。

### 2. runtime：登记与收卡钩子

`zcode-runtime.provider.ts`：

- **登记**（run listener 的帧处理处）：`tool_use` 帧且 `toolName === 'Bash'` 且
  `toolInput.run_in_background === true` 时，把 `toolUseId → description ?? command 首行`
  记入模块私有 pending 表；同一 `toolUseId` 的 `tool_result` 到达时：
  - content 匹配后台应答（`…background… ID: exec_<uuid>`，三条变体共用一个正则）→
    `zcodeBackgroundWork.start(appSessionKey, { taskId: execId, toolUseId, taskType: LOCAL_BASH_TASK_TYPE, description })`
    并 `broadcastBackgroundTasks`；pending 表清掉。
  - 不匹配（普通完成 / 出错 / 权限拒绝）→ 只清 pending，不登记。
- **收卡**：`task_notification` 帧带 `taskId`/`toolUseId` 时，从注册表摘除（先按 exec id
  再按 toolUseId 找，覆盖应答文案漂移时的 fallback key），摘到才广播。帧本身照常发给
  客户端 —— 客户端 store 已把 `task_notification` 帧折叠成通知行（与 cancelled-notice
  同一机制），完成通知因此第一次能实时出现在时间线里。
- **watcher 放行**（`armSubagentWatcher`）：现在只转发子代理生命周期事件；增加放行
  `message_upserted` 派生出的 `task_notification` 帧。回合结束后后台命令才完成的场景
  （最常见：等通知唤醒）由此收卡。watcher 的退出条件是注册表空，bash 卡会让它一直
  待命到最后一张卡收完，无需另设机制。
- **引擎失联 settle**（`settleAgentsOfLostEngine`）：现在给所有残留任务硬编码
  `LOCAL_AGENT_TASK_TYPE`；改为按每个任务自身的 `taskType` 发 settle 帧，bash/agent
  各归各类。

### 3. 解析函数（单用途，就近私有）

- 后台应答识别：runtime 文件内模块私有正则 + 提取函数。
- `<task-notification>` 块解析：normalizer 文件内模块私有（与前端
  `useChatMessages.parseTaskNotification` 语义对齐但独立实现，字段集不同：前端还要
  `<result>`，服务端要 `task-id`/`tool-use-id`）。

## 明确不做

- **宿主侧停止后台命令**：引擎无接口，卡片不带停止句柄（strip 对无 `taskId` 的卡本就不出
  per-task 停止键）。
- **服务重启后 strip 重建**：注册表是进程内存态，重启后 agent 与 bash 卡同样为空，
  等下一个实时信号；zcode agent 今天就是这个限制，不在本任务拉开差距。
- **历史行渲染改动**：完成通知的持久行是普通 user 文本行，前端 `parseTaskNotification`
  已把它渲染成通知行；刷新后与实时帧视觉一致，无需改历史映射。
- **`queuesInput`**：不声明，走默认排队（BackgroundSendDialog 可强制发送），与 agent 卡
  的既有行为一致。

## 验证

- normalizer 单测：task-notification 事件 → 帧（字段齐全）；普通 user 消息 → `[]`；
  非 XML content → `[]`。
- runtime 单测（沿用 `zcode-runtime.provider.test.ts` 的 harness）：
  - `run_in_background` 的 tool_use + 应答 tool_result → 注册表出现 bash 任务、广播 strip；
  - 权限拒绝（tool_result 不匹配应答）→ 不登记；
  - `task_notification` 帧 → 注册表摘除、广播空 strip、帧照发；
  - 引擎失联 → bash/agent 各按自身 taskType settle。
- 收尾：`npm run typecheck`、`npm run lint`、相关测试文件全绿。

## 风险与回滚

- `message.upserted` 的 payload 形状是从引擎 bundle schema 读出的（schema 校验过的
  `{content}` 必有），若未来引擎改形状，解析不命中 → 卡片退回今天的“不显示”，无副作用。
- 应答文案漂移（引擎改措辞）同理：不命中就不登记，pending 表在 tool_result 终态清掉，
  不泄漏。
- 改动集中在 zcode 模块 + normalizer 一个新分支，revert 单提交即可回滚。
