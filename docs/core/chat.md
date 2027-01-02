# 聊天链路（Chat Pipeline）
> 基准：1b556ce92 / 2027-01-01
> **核心文档**：改动 `server/modules/websocket/**` 或 `src/modules/chat/**` 时**必须同步更新本文**。
> 普通 bug 修复不动架构的不需要更新（提交时走 `--no-verify`，见 `AGENTS.md`）。

一个值得先记住的模型：**同一段对话有两条路**。实时事件从 WebSocket 下来，持久化历史从 REST 上去；前端 `SessionTimelineStore` 采用**三区互斥的回合级单权威模型**（持久化历史 `serverMessages` + 仅限当前在途/待结算回合的 `liveOverlay` + 永不落盘的本地 `ephemeralNotices`），同一回合在任意时刻只由一个数据源拥有渲染权，回合结束且持久化追平后整批原子切权清零，杜绝两路混排重复与孤儿实时行滞留。Claude 聊天回合通过 `streamsText` 开启部分消息流式推送（每 50ms 批刷 `stream_delta`）：重连或重试重启消息时带 `startsStreamedText`，定稿整段 `text` 带 `replacesStreamedText`，客户端据此原地重置或丢弃 `__streaming_<sessionId>` 行后再落入定稿正文（不影响 `full_turn` 归属锚点），在 `tail_append` 降级路径下已落盘正文（仅扫描本轮末尾非工具之后的助手文本行）的前缀也会回收未关闭的流式行。

深度细节（帧表、握手、滚动、工具视图的逐文件分析）在上游自带文档 `docs/architecture/`（英文，6 篇）。**注意**：其中《04 message store》《05 scrolling》写作早于本 fork 的重构，消息存储与滚动以本文为准。

## 发送侧：一次 turn 的旅程（服务端）

已退役的 Cursor 会话只走历史读取。服务端用数据库中的会话归属校验发送和续聊；即使请求改写为其他引擎，也不启动新回合。WebSocket 发送返回 `PROVIDER_RETIRED`，不显示“已发送”或回退到 Claude。终端按 app ID、当前或已替换的 native ID 区分旧会话；普通项目 Shell 不受影响。历史分页与缺失转录的语义见 [Provider 架构](./providers.md#可运行引擎与只读历史)。

审批附言与拒绝原因：`PermissionRequestsBanner` 对实际将拒绝消息透传给引擎的 `claude`、`opencode`、`zcode` 提供可选拒绝原因输入框（`ToolPermissionRequest` 卡片内独立状态、支持 Enter 提交并防 IME 组合误触、插件提交期间随按钮一并禁用）；`codex` 与普通 `antigravity` 工具拒绝丢弃 `decision.message`，不展示该输入框。

| 步骤 | 位置 |
| --- | --- |
| 会话先创建（REST） | `POST /api/providers/sessions` → `sessionsService.createAppSession` → `sessionsDb`；app session id 是服务端生成的 `randomUUID`，URL/帧/store 全用它 |
| `chat.send` 入口 | `server/modules/websocket/services/chat-websocket.service.ts` 的 `handleChatSend`：`resolveSendTarget`（会话行以 DB 为准，不信任客户端）→ `dispatchRun`（`readClientRuntimeOptions` 剥离 `cwd`/`projectPath`/`forceNewSession` 等服务端保留字段；附件过滤只放行 `~/.cloudcli/assets` 直接子文件、记录 model/effort；`beforeRun` 准入前先做缺目录诊断 `describeMissingWorkingDirectory`——仅 ENOENT/ENOTDIR，报「文件夹不存在于本机」并发 `notifyRunFailed`，排程轮同路径受益） |
| 运行登记 | `chat-run-registry.service.ts`：`startRun` / `replayEvents` / `completeRunIfCurrent`；**run 属于服务端不属于 socket**——断线存活、多端同看、无观察者也能跑；每个 run 有稳定 `runId`，Agent API 的 `GET /api/agent/runs/:runId/events?after=seq` 用会话 `seq` 水位续读；完成后事件缓冲保留约 5 分钟供补发，过期后只有持久化历史/结果可用；当带 `replacesStreamedText` 的定稿助手文本入缓冲时，仅清空同 provider 前序 `stream_delta` 的 `content` 并扣减字节计数，保留原 `seq` 槽位以维持客户端连续 `seq` 重放契约 |
| 工具回执 | 人设提案和创建定时任务的消息独立显示，不参与工具分组。已应用的人设折叠显示。任务卡片展示创建时的计划，当前状态以任务管理页为准。 |
| Bot 人设确认 | `bot_state_get` 默认返回最近创建的提案状态，传 `proposalId` 可查本 Bot 的指定提案。确认后在来源会话下一次普通交互中附带回执，跳过斜杠命令，不主动发消息、不改冻结快照。 |
| Bot 工具发现 | 引擎通过会话级 `cloudcli-bot` MCP 获取工具说明和参数，通用提示词只保留身份和行为规则。桥接进程从环境变量读取会话令牌，未授权请求由服务端拒绝。Claude、Codex、Antigravity 和 OpenCode 沿用已冻结的提示词快照，新会话或 `/clear` 后重新生成。 |
| Bot 工作台议程与复查 | Bot MCP 会话令牌绑定 `(botId, sessionId, generation)`（交互会话同一用户直接发送与排队发送复用常驻令牌，切换用户或转为非交互身份时轮换），对 Web 交互、IM 通道、定时任务与复查回合开放统一的 `bot_agenda`（禁止工具修改总开关）。到期复查由调度轮询复用 Bot 单飞锁，在专用复查复用会话上经 `runDetachedChatTurn`（受 Bot 无人值守权限上限钳制 + 只读取证提示词）执行并写回议程与事件历史。 |
| Bot 定时任务记忆 | 定时任务成功后按会话安排空闲整理。引擎报错、中断或结果未知时不触发。调度抢锁时保留待整理计时器，确定会话后只重置当前会话的计时器。自主复查使用专用会话，不触发这项整理。 |
| 定时任务入口 | `scheduled-jobs` 模块的调度器到点调 `runDetachedChatTurn`（与一次性定时消息、IM 通道共用同一条无附着通道；IM 通道传入 `botRunSource: 'im'`、`sessionMcpServers`、`permissionCeiling`、`allowSlashPassthrough`、`onRunCreated` 与 `onOutboundEvent` 进程内观察回调，跳过回写 `sessions.permission_mode` 并透传 `strictPermissionMode: true`，中止经 `abortDetachedChatTurn({ sessionId, expectedRunId, reason? })` 走 `completeRunIfCurrent` 结算，`reason: 'superseded'` 在 `dispatchRun` 收尾时统一按 `interrupted` 结算而不记为成功）：`reuse` 任务跑在绑定会话（未指定 `sessionId` 时首次运行自动新建并回绑会话，之后持续复用）、`new` 任务先 `createAppSession` 再跑；`reuse` 设了 `rotateAfterDays` 时，绑定会话满龄（按会话 `created_at`）的那次先新建会话、改绑任务、归档旧会话再跑；新会话沿用旧会话的 `model`/`effort`，否则会静默回落到引擎当前的默认模型，同时继承绑定会话行的 `permission_mode`（编排派发的 worker 会话因此不回落默认档）；换绑时经 `setScheduledJobRotationHook` 通知消费方（server 入口代注册，`ScheduledJobRotationEvent` 带 `job`/`previousSessionId`/`newSessionId`，钩子异常只记日志、不失败轮转与本次触发）；`new` 任务（以及没有模型选择的复用会话）在起跑前按“任务最近一次运行的会话 → 同项目同 provider 的最近会话 → provider 目录默认”解析并写入 `model`/`effort`，`options.model` 可显式覆盖（已有自身模型的复用会话在起跑时不透传任务旧 `model`/`effort`，换绑已有会话时自动剥离旧 `model`/`effort` 并将不兼容的 `permissionMode` 回退到目标引擎可用档位，防止覆盖会话自身模型或提交非法权限），目录默认解析失败只记 warn 不拦截起跑（该次按引擎默认模型跑）——侧边栏只留一个活会话，历史载入成本不随时间无限增长（压缩不缩短 transcript），在跑中的会话不轮换；会话忙时记 `skipped`，**永不打断**在跑回合（一次性消息的 interrupt 语义只属于用户手选的时刻）。任务分 cron 循环与 `runAt` 仅一次两种：仅一次的认领事务里直接置 `enabled=0`，跑完读作已完成。`scheduled_job_runs.launched_at` 区分「已领取未启动（`NULL`）」与「引擎已接管（非空）」：停用任务/归档 Bot/归档项目只撤销未启动记录为 `skipped`；项目强删（`force=true`）期间经 `isProjectForceDeleting` 同步封锁该项目的新任务认领（不推进 `next_run_at` 也不消耗一次性 `runAt`）、手动触发与待发车校验（强删失败时自动恢复）；`dispatchRun` 在调 `runtime.run` 前零异步间隙同步执行 `onBeforeEngineLaunch` 消费可撤销启动许可（`consumeLaunchPermit` 事务校验并盖戳 `launched_at`）并复核 `isProjectForceDeleting`，终态写入经 `finishRunIfRunning` 仅在 `status='running'` 时生效，杜绝唤醒记忆加载与强删磁盘清理窗口内的引擎误调用或覆盖 `skipped`。绑定了 `bot_id` 的任务由组合根经 `setScheduledJobBotHook` 接线：起跑前及唤醒记忆加载后均复查 Bot/项目活跃（一次性任务按 `runId` 许可放行而不被 `claimDue` 置 `enabled=0` 误杀），按 `botId` 持单飞锁，轮转/新建采用失败即中止原子初始化（先落库验证 `sessions.bot_id` 与受 Bot 权限上限钳制的配置再切换绑定，失败清理残余会话并标 `failed`，绝不降级为普通会话）。agent 侧同一能力经受管 MCP `cloudcli-scheduled-tasks` 暴露（`cron` / `runAt` 二选一），默认绑定调用它的会话；整个功能由 Settings 的全局开关驱动，关闭后任务不触发、Tab 与 composer 任务入口隐藏。轮询 pass 只同步执行「领取+起跑」（`claimInFlight` 仅防领取重入），回合后台化跟踪（`activeRunPromises`，settle 即广播 `scheduled_jobs_changed`），单个慢/挂起回合不再阻塞后续轮询的领取；无人值守回合（定时与手动立即运行）带审批卡超时（默认 2 分钟，`CLOUDCLI_SCHEDULED_APPROVAL_TIMEOUT_MS` 可覆盖），超时经 `resolveToolApproval` 自动拒绝以释放会话与 Bot 锁 |
| 统一分发 | `server/modules/providers/services/provider-runtime.service.ts` → `IProviderRuntime.run(command, options, writer, context)` |
| 出站写入 | `chat-session-writer.service.ts`（`ChatSessionWriter`）：**先过线上契约闸门**（`server/shared/normalized-message-contract.ts`：信封坏了整条丢、协议未声明的字段剥掉并点名记录，见 [providers.md](./providers.md)），再吞掉 `session_created`、把 provider 原生 id 重映射为 app session id、给每事件打**单调 `seq`**、扇出给所有 watching socket；可选 `onPermissionLifecycle` 观察者在 `permission_request`/`permission_cancelled` 出站时回调，供无人值守定时回合挂审批超时定时器（provider 无关）；可选 `onCompactionLifecycle` 观察者在 `outbound.compact` 出站时上报 `running`/`done`/`failed`，`dispatchRun` 在 `finally` 中先经 `completeRunIfCurrent` 结算 run 再调 `releaseBotTurn({ compacted })`，使压缩成功后的 Bot 增量整理不因会话仍忙被跳过 |
| 终态 | 每次运行**恰好一个 `complete`**（成功/失败/中止都是）；`error` 是信息性行，不终止 run |

### 非抢断式异步任务接续、排队消息与定时消息对比

服务端支持三种脱离用户直接点击的自主回合（Detached Chat Turn），它们在抢占策略上有着严格的架构边界：

- **定时消息（Scheduled Messages）**：采用**显式抢断**策略（`interruptActiveRun: true`）。调度到期后直接抢占当前正在执行的交互回合，确保定时指令准时送达。composer 横幅提供两个动作：铅笔撤回先调取消接口，成功才把文本放回该会话的输入框（定时消息不带附件，只还原文本；取消失败横幅原样保留）；X 直接取消并丢弃正文。新建、取消、被调度器领取和发送失败都会向该会话广播 `scheduled_messages_changed` 帧（不含消息正文），页面收到后重读该会话的定时消息列表。
- **排队消息（Queued Messages）**：采用**非抢断式空闲占用**策略，服务端是唯一发送方。页面经追加接口写入 `auth.db` 的 `session_drafts.queued_message`，服务端在事务中合并文字和附件，后提交的设置用于整条消息。主轮回复时等待；Claude 声明 `supportsInputAcceptance`，服务端可在后台任务继续运行时尝试原进程续轮。准备设置期间消息仍可编辑、追加或删除，提交前原子领取未变的快照；变化或不能安全续轮就继续等待。同一会话只有一次准备尝试。领取包装在原 JSON 列中保留已领取快照和后续追加，普通引擎起跑确认或支持输入确认的引擎由 SDK 消费输入后，只移除已领取消息；启动失败恢复原顺序。命令不能与其他消息合并，领取中的命令也不能追加普通消息。确认后广播 `queued_message_dispatched`，只带会话 id 和实际提交内容的 SHA-256 指纹，不广播正文；页面只回显指纹匹配的本地消息，其他内容由历史补齐，并重载服务端队列。进程重启恢复未确认领取，跨进程崩溃窗口不提供恰好一次投递保证。浏览器镜像只用于首屏恢复，旧 `queued_message_<sessionId>` key 不读不迁。
- **异步任务接续（Task Continuation）**：采用**非抢断式空闲占用**策略（`interruptActiveRun: false`）。后台长耗时命令执行完成并原子落库后，派发器（`task-continuation-dispatcher.service.ts`）在领取事件时检查 `chatRunRegistry.isProcessing(sessionId)`。若用户正在输入或当前有正在进行的运行，派发器**主动释放租约并退回 pending**，等待下一次会话空闲轮询；仅当会话完全空闲时才启动唤醒回合，并将任务结果（`toolOutput`）送入引擎，转录落盘为 `status_note` 消息行。集中开关默认关闭；关闭后不领取新投递，但继续保存任务结果并核对已经发送的回合。 Codex 驻留开启时还要检查引擎的完整活动状态，不能只看网关前台运行。管理模块在独占借用处再次判断；确定尚未提交的忙状态经运行时和网关返回 `busy`，派发器把事件从 sending 退回 pending，不转成人工核对。接续使用管理模块创建的一次性进程恢复原生线程，工具结果回合结束后关闭；普通聊天继续跨轮驻留。

### 排队消息与草稿协议

草稿文本保存只修改文本，不能携带队列副本，也不能因本地为空删除其他页面的排队消息。文本保存失败时保留本地文本并重试，重载时仍采用服务端权威队列；追加与清空请求按作用域串行。旧 PUT 携带非空 `queuedMessage` 快照时返回 `LEGACY_QUEUE_WRITE`，不修改数据；携带 null 时只保存文本，保留服务端队列。旧草稿 DELETE 也只清文本。拒绝旧快照或保留旧页面试图取消的队列时，经会话通道提示复制输入文字和排队内容后刷新确认；提示不结束当前回合，断线后可重放。尚无会话的新聊天草稿可以继续安全保存。

编辑、删除和立即发送固定使用点击时的会话和消息快照，服务端在事务中核对；消息已领取或被其他页面修改时返回冲突，页面保留或重新加载卡片。编辑和立即发送先恢复附件，再等取消确认；附件读取或取消失败就保留原队列。立即发送失败时尝试重新排队，无法重新排队则恢复可编辑文字和附件。排队失败将文字放回原会话，置于等待时新输入的文字之前；输入同步按会话保存，返回会话时读取当前草稿，失败缓存只保存浏览器附件。退出登录后，上传、取消和失败恢复的迟到结果不能重新写入旧用户数据。追加没有收到服务端确认时不自动重试，错误提示要求同时核对排队卡片和对话记录。卡片显示最终权限，说明追加时最新设置作用于整条排队消息。

领取包装保存在原 JSON 列中，旧版本派发器不能识别。回滚旧版本前须暂停领取并处理未确认的领取记录；没有表结构迁移不代表可以直接切回旧派发器。

### 路由会话未解析时拒发

`/session/<id>` 解析进 `selectedSession` 之前，composer 的 `routeSessionId` 既是草稿作用域的首选（解析完成后 `sessionKey` 与它相等，作用域无缝衔接），也是发送闸门——`handleSubmit`（含在途排队、`/btw`、steer、普通发送）、`executeCommand`、旁问入口（Alt+Enter 汇聚的 `askSideQuestionFromComposer`）在「路由命名了本视图尚未绑定的会话」时一律拒绝，文字留在原地并出错误行（`input.routeSessionUnresolved`）；清空上下文与两个定时面（列表 hook id、提交动作）同规则，未绑定时定时列表隐藏。守卫读 `commandTargetRef`，不依赖重渲染。

### 一次提交只产生一次发送

从点击发送到消息被后端接收之间存在一段异步窗口：排队请求、以及新会话在 `POST /api/providers/sessions` 里分配 id。窗口期内会话 id 还不存在，因此一次提交被重放就会各自开出一个新会话。以下闸门共同保证"一次提交 = 一个会话 = 一次 run"：

- **发送选项**：桌面和手机共用 `ComposerSendMenu`，按会话状态和引擎能力展示排队、追加指令、旁问、定时发送、停止或立即发送。排队、立即发送和空会话定时发送统一复用 `ensureSessionForComposer` 完成会话创建与草稿/附件搬迁（`useScheduledMessages.schedule` 拦截跨会话不匹配，`cancel` 校验 HTTP 响应状态）。输入框中按 Ctrl+Shift+Enter（Mac 上用 ⌘+Shift+Enter）与点击「追加指令」共用同一处理逻辑和可用条件。
- **附件闸门**（`useChatComposerState.ts` 的 `handleSubmit` 入口）：输入框里有未完成或失败的附件时，`handleSubmit` 在清空输入框之前返回 false，文字不动。按钮、Enter 和命令展开都走这一个判断，发送按钮的禁用只负责显示。排队消息的自动发送带自己的附件描述符，不受闸门影响。运行中按钮保持排队外观并禁用，不会变成停止，停止走活动条。
- **composer 闩**（`src/modules/chat/hooks/useChatComposerState.ts`）：`submittingScopesRef` 按草稿作用域（会话 id，新会话未分配 id 前是 `project:<id>`）同步挡住窗口期内同一作用域的重复提交（第二次点击、再按一次 Enter、排队卡片的立即发送）。闩只锁发起提交的那个作用域：新会话还在等 session id 时切到别的会话，那边照常能发；新会话拿到 id 后，这个 id 也加进闩里，直到本次提交结束。同一项目里再开一个新会话共用 `project:<id>`，在前一个拿到 id 之前仍被挡住，发送按钮保持转圈，输入框里的文字不丢。提交被接受的瞬间就清空输入框并把发送按钮切成 spinner，点击立刻可见。提交失败时在唯一的 catch 里把消息放回它来的地方——手动提交回输入框，排队消息回队列——并渲染一条 error 行，不允许静默丢消息。`handleSubmit` 返回「本次提交是否被受理」，提交失败也返回 false，排队卡片的立即发送据此决定是否放回队列；排队消息只作为参数传入，从不写进输入框，用户正在输入的下一条消息因此不受影响。socket 未连接时提交直接失败（不分配会话、不回显、不发帧），文字留在输入框并给出 error 行，因为断开的 socket 会静默丢掉发送帧。
- **附件上传幂等**（`server/modules/assets/services/upload-replay.service.ts`）：每个附件有一个标识，自动重试和手动重试都复用它。后端在解析 multipart、写入文件前登记上传，按已鉴权用户和上传入口隔离，同标识的并发请求等待首次结果，成功响应丢失后也复用已存文件。
- **会话网关幂等**（`sessionsService.createAppSession`）：每次提交携带一个 `clientRequestId`，短 TTL 内重复请求返回首次分配的同一个 session（若该会话已被删除则重新分配）。这挡的是前端闩看不见的重放——请求重试、另一个标签页。
- **run 登记**（`chatRunRegistry.startRun`）：同一会话已有 run 在跑时，重复的 `chat.send` 得到 `RUN_IN_PROGRESS` 协议错误而不是第二次运行。

`POST /api/providers/sessions` 的 `initialMessage` 只作标题来源，客户端只发前缀，不发整条消息——它正处在用户等待的那段窗口里。

### 语音回合与聊天提交

语音入口在安全上下文且模型就绪后以固定 `40×40` 触控槽位常驻挂载：空草稿待机时独占右下角青绿圆形主按钮，有草稿/附件或会话运行中时青绿圆底伪元素向心缩放淡出为发送/停止键左侧的青绿色线性图标按钮（不可用时退回浅灰半透明原位禁用，不闪烁卸载），右侧发送槽位通过常驻滑轨双向展开/收起平滑推拉麦克风位移。连接、录音、定稿期间暂隐用量条与输入框背景模糊采样层，禁止录音舱与字幕镜像区文本选择，将底栏原地切换为三段式录音舱（左圆形 `✕` 取消、中计时与实时声波、右同锚点 `↑` 完成发送），输入区锁定手动编辑、保留原草稿及附件，镜像层在 `useLayoutEffect` 中与紧凑态自动撑高、尾部追滚同帧同步，区分已固化深色文本与流式浅灰尾句并保持句尾呼吸光标节点常驻不重建。录音音量仅从既有 PCM 样本计算 RMS，最多每秒十次通过 CSS 变量驱动纯 `transform` / `opacity` 合成（按钮光环、句尾光标伪元素光晕与固定高度 `scaleY` 声波柱），不触发 Flex 重排或阴影重绘，也不持久化、不额外上传、不把音量放入聊天渲染状态。

语音经同源 `/ws/voice` 传输，与普通 `chat.send` 共用 `submitInteractiveChatTurn → dispatchRun`。短时票据绑定登录用户；先建立应用会话并验证目标，起录时携带当前草稿中已上传完成的附件（经与 `chat.send` 相同的上传目录白名单校验，受理成功后仅清除本次发出的附件并在实时 `local_voice_<runId>` 用户帧中附带 `images` / `files` 资源引用供气泡即时渲染；附件未就绪或可选标点模型下载/预热热切期间禁用语音）。松手时冻结输入框里已有的草稿文字并随 `finish` 帧发出，服务端在网关内把它与识别文本按换行合并为同一条普通正文，复用现有 `submit.text` 契约：长度上限、已知命令拦截等正文校验作用于合并后的规范化文本（仅拦截系统内置命令、当前引擎原生斜杠命令及能力推导的 `/compact`/`/btw`、已发现的引擎 Skill 与自定义 Markdown 命令，不误伤以 `/` 开头的绝对路径等普通正文，各类拒发原因通过明确协议错误码如 `command_not_supported`、`message_too_long`、`session_busy`、`unanswered_questions`、`target_changed`、`provider_retired`、`target_rejected` 返回前端本地化提示），实际提交保留原样（草稿首行缩进不被裁掉）；`ready` 帧以 `supportsDraft` 声明该能力，旧服务端自动退回仅发送转写。显式给出但非法（类型错误或原始长度超过字符上限）的草稿在识别完成前整条拒绝（`draft_invalid` / `draft_too_long`），草稿与转写都保留在输入框供重试，前端对超限草稿在发送前即本地失败以保留已显示字幕；草稿存在时静音录音仍按 `empty_audio` 拒绝。语音 WS 的帧字节上限相应放大以容纳携带草稿的 finish 帧，超限文本帧仍按 1009 断开，音频帧的逐帧校验保持不变。只有明确完成的完整音频才由识别子进程输出最终文本。停止录音后两秒内未收到 AudioWorklet 的尾帧确认时，取消本次发送、保留已识别字幕并提示重试。发起时、结束时和引擎启动前均核对会话、项目、Bot 是否可用及会话绑定是否发生变化；正在处理、等待授权或有未答问题卡的会话拒绝语音，不抢占、不排队、不代答，也不把识别出的斜杠命令当作操作执行。

语音协调器以持久回执关联 `turnId` 与 `runId`，Codex 未答问题卡从现有规范化历史和实时重放行核对，录音结束后再次读取、启动前核对快照。回执在真正调用引擎之前同步原子领取启动许可；回执已存在时重连只查询，不再发送。该入口按交互用户身份执行 Worker/Bot 的普通权限限制及运行互斥，不模拟发送按钮、socket 或定时任务。Claude 使用 SDK 的输入消费回调确认，其他现有引擎确认的是普通 Chat 网关已接收运行；实际成功和错误仍由原引擎聊天流与历史表示，不承诺外部引擎 exactly-once 或回执即已写入外部历史。聊天入口确认时同步按用户、turnId、runId 写入受理标记。重启时凭该标记恢复已受理状态，仅领取启动许可的回合显示待核对，禁止自动重发。前端在发送 finish 前仅将账号、会话、clientRequestId 与 10 分钟有效期写入本机短期回执缓存；完整页面刷新/PWA 恢复后仅查询原回执和历史，不重发。退出登录或切换账号清理缓存，里面没有音频、字幕、令牌或其他凭据。

短点（物理按下 `< 300ms`）仅做原地微按压而不闪现大光环，进入免提录音后 `↑` 按钮维持持续呼吸内晕与克制版双圈外扩涟漪，再点发送箭头结束；长按（物理按下总时长 `>= 300ms`）录音松开即发送。按住期间原生非被动 `touchstart` / `window` 级触摸监听阻断 iOS 长按放大镜与页面滚动，子图标穿透点击确保状态切图标不断触，且活跃触摸期间忽略 `pointercancel` 以防底栏切态或微滑误杀长按发送；持续按住满 `340ms` 进入录音（或主动向取消方向滑动 `>= 28px`）才解除外框裁剪，在按钮上方 `56px` 弹出拇指避让浮标（展示实时声压小波形与「松开发送 / 松手取消」提示），同时绽放放大浮球、持续波动呼吸的淡绿内环与约 `300px` 大尺寸双圈交替外扩脉冲波（免提松手后回落常规尺寸涟漪）；向左、向上或左上斜滑越过阈值进入取消区（浮标、浮球与脉冲环随滑动进度由青绿渐变为珊瑚红，仅在取消区内松手时取消，回退阈值内恢复），左侧按钮也可直接取消。连接阶段用声波提示并保留读屏播报，输入框不显示连接文字。接近时限时计时与声波变色。未录到声音的轻提示以带指针浮动气泡悬于语音按钮正上方（零底栏占位、不挤动模型栏），约 1.8 秒后淡出消失，普通重渲染不重置计时。

录音和定稿期间禁用其他发送入口，包含定时发送和快捷预设。页面刷新后恢复持久化草稿。回执未确认时可以查询或关闭提示，不能据此重发旧回合。延时发送和重复任务见[定时任务](scheduling.md)。

### 录音中断与回执

`useVoiceInput` 起录时停止朗读，采集期间抑制提示音与会话名播报。在等待连接时先缓冲音频，连接就绪后按序补发。持续收不到帧或仅收到数字静音时，在同一回合尝试重建采音链路。音频路由临时中断时先尝试恢复，在宽限期内恢复则继续录音，失败时诊断只记录错误类别。iOS 每回合释放音频上下文，切后台也清理共享上下文。

项目草稿转为首个会话草稿时，听写预览随会话迁移。录音期间其他入口更新了草稿时，后续字幕基于最新草稿继续显示。等待回执期间保留用户新编辑的内容。迟到的成功回执仅移除原会话中这次实际提交的附件。重试只可替换同一用户、请求 ID 匹配且仍在录音的回合，不能替换已进入定稿或提交的回合。

音频模型见[系统全景](overview.md#本机语音输入)，草稿和回执的持久化见[前端架构](frontend.md#语音回合与草稿)。

### 附件上传与恢复

附件一加入输入框就开始上传，发送时只带服务端返回的附件描述符，不再上传文件。上传队列 `src/modules/chat/utils/attachmentUploadQueue.ts` 按草稿作用域保存附件项，全局最多同时上传 3 个，每个附件一个请求，切换会话不打断上传。这样慢网下每个文件有独立的 Cloudflare 响应窗口，一个失败不影响其他文件。移除附件会中止它的请求；输入框卸载或退出登录时中止全部上传。

```mermaid
stateDiagram-v2
  [*] --> queued: 添加
  [*] --> tooLarge: 超过大小上限
  queued --> uploading: 有空闲名额
  uploading --> done: 服务端返回描述符
  uploading --> failed: 重试用完或不可重试
  failed --> queued: 手动重试
```

上传进度由 `authenticatedUpload` 通过 XHR 上报，它的鉴权处理和错误语义与 `authenticatedFetch` 一致，进度封顶 99%，收到响应才算完成。文件树上传共用这个函数。百分比保存在队列里，每个缩略图用 `useSyncExternalStore` 单独订阅，进度变化不重渲染输入框。上传失败只显示在缩略图上，不写时间线。

聊天通过 `src/shared/api.ts` 的 `uploadChatAttachments` 上传文件，功能模块只编排重试。请求头 `X-Upload-Request-Id` 表示一次上传；服务端在边界校验标识，首次结果是该标识对应的权威结果，同一标识不得用于另一批文件。`/api/assets/files` 与兼容图片入口 `/api/assets/images` 共享去重机制，但互不复用结果。不带标识的旧客户端按独立请求处理。

浏览器按 HTML 规范把 multipart 的 `filename` 参数写成 UTF-8 原始字节，服务端所有 Multer 实例都显式用 `defParamCharset: 'utf8'` 解码，中文等非 ASCII 文件名原样保留。落盘文件名仍是 UUID 前缀加 ASCII 白名单字符，原名只作显示名和 provider 提示里的附件名。

```mermaid
flowchart TD
  A[已鉴权上传请求] --> B{同用户、同入口、同标识有记录?}
  B -->|处理中| C[等待首次上传]
  B -->|已成功| D[复用首次结果，不再落盘]
  B -->|无记录| E{缓存有空位?}
  E -->|否| F[返回服务暂不可用，保留现有记录]
  E -->|是| G[登记处理中，再解析并保存文件]
  G -->|成功| H[缓存文件描述符并开始有效期]
  G -->|失败| I[移除记录并返回错误]
  C --> H
  H --> D
```

缓存只保留文件描述符和进行中的 Promise，不保存文件内容；成功记录按有效期释放，进行中的上传不因时间到期被移除；上传中途断线时，存储适配器终止写流、清理未完成文件后释放失败记录，容量满时拒绝新标识而不驱逐仍有效的结果。容量、有效期以服务实现为准。缓存属于当前进程，重启和成功记录过期后无法复用；文件本身保留，历史消息路径不受缓存清理影响。这不是跨进程、永久去重协议。

浏览器只重试网络传输异常和明确列出的临时 HTTP 状态，包括 Cloudflare 的 520 到 524，错误文案不参与重试判断；成功响应的读取中断也可重试。无效成功数据、取消操作和普通客户端错误直接失败。重试用完后附件项变为失败，由用户手动重试或移除。发送失败时附件项以已完成状态放回，编辑排队消息时按序配对恢复的文件和描述符，都不重传。用户移除或放弃的已上传文件保留在附件目录，没有清理机制。重传可能消耗额外带宽，去重保证缓存有效期间不重复保存。文件树上传使用项目文件语义，未接入聊天上传重试。

### 模型选择与分组呈现（ComposerModelMenu）

`src/shared/ui/ComposerModelMenu.tsx` 目前只被聊天输入框使用（项目编排面板的手动派发表单已移除）；空态跨供应商模型弹窗已抽离为共享组件 `src/shared/ui/UnifiedModelPicker.tsx`（由 `ProviderSelectionEmptyState` 与 `BotFormModal` 共用）。调用方传入作用域键（`scopeKey`）、模型和推理强度选项并管理选择状态；组件按视口宽度（`640px`）单实例切换移动端贴底 Bottom Sheet（模态抽屉各关闭路径归还触发器焦点）与桌面端 `380px` Popover（点选与 `Escape` 归还焦点，点击外部不抢夺输入焦点；上方空间不足且下方更充裕时自动向下翻转，短空间回退为整层纵向滚动以防模型列表被压缩为 `0px`）。

- 聊天中点选模型立即更新勾选、推理选项和发送用的模型。同一会话按点击顺序保存，只有最后一次选择能清除待保存状态；保存失败时显示提示并恢复最近确认的模型，保留独立的推理强度选择。已有会话保存成功后才更新新会话默认值。
- 模型区首屏直出：当 `ProviderModelOption` 带有 `group` 字段时按 `ComposerMenuHeading` 分组渲染；无分组且超过 4 项的扁平列表首屏展示前 3 项（及当前命中的尾部项），其余折叠至“更多模型”。
- 推理强度与执行模式动态解耦：组件将模型声明的 `effortOptions` 动态投影为单行推理深度分段条与底部执行模式开关卡片（`ultra` / `ultracode` / `persistent` / `thinking`，无模式项时隐藏），对外仍透传单一 `effort` 字符串；关闭执行模式时按 `scopeKey + model` 隔离的“当前作用域记忆深度 → 模型默认深度 → `default`”安全回退，避免跨会话或跨模型串用深度。
- 选项标识与展示解耦：底层 `value` 允许包含 Provider 前缀（例如 `account:bigmodel-individual-coding-plan/GLM-5.3-Flash`）以保障后端唯一路由；触发器与列表项通过前缀剥离与简称缩写，确保用户可见区域始终展示友好名称，绝不泄露内部原始 ID。

### 子 agent 卡片只认 `Agent`

前端把工具名等于 `Agent` 的 `tool_use` 行渲染成子 agent 面板（`useChatMessages` 的 `isSubagentContainer`，常量来自 `shared/protocol/subagent.ts`），不按引擎分支，也不看 `Task`：`Task` 只指任务清单类工具。面板的状态先看历史行上的 `subagent`：它给出 `running` 以外的状态就是定论，唯一例外是带 `resumed` 的实时状态（ZCode 用 `SendMessage` 复活了已结束的 agent，由 `resumed: true` 的 `started` 置上、同一任务后续事件沿用），这次运行比历史记录新，以实时为准；否则看 `task_status` 事件（实时，按 `toolUseId` 折回这张卡）；两者都没有时才看工具结果：结果带错误标记（引擎拒绝了这次派发，例如 agent 类型不存在）读作 `failed`，其余有结果读作完成，没有结果读作运行中。状态文案和 `stopped` 的提示语走 `chat` 命名空间的 `subagent.*` 键。面板的 `subagent`、`subagentActivity` 由转换函数从后端行的 `subagent`、`subagentTools` 原样带上；直播送来的、`parentToolUseId` 指向某张 `Agent` 卡的行（工具调用、定稿文本、思考，含对应工具结果）不进主线程，而是折成这张卡的时间线，历史行自带 `subagentTools` 时以历史为准，复活中的卡则把直播行接在历史时间线后面。转换缓存按被折进的子行（含它们的结果）是否变化失效。

折叠的归属规则：行的 `parentToolUseId` 沿父链找到最外层的 `Agent` 调用，行就折进那张顶层卡；agent 里再派的 agent 只是外层卡时间线里的一步，它名下的行也折进同一张外层卡。父链沿途的非 agent 调用不影响结果（取最外层的 `Agent`），父链成环时在闭合处截断，环里的 agent 仍是卡片。父链走不到任何 agent 且止于本页没有的调用时：会话还在运行（有前台回复或后台工作）且这是直播行（带 `seq`）才先不进主线程、等卡片到了再折入，避免先出现在主线程又跳走；历史行（卡片可能在未加载的页里）和会话已经结算后的行照常显示在主线程，不会永远消失；父调用存在但不是 `Agent`（Bash、workflow）的行照常留在主线程。

运行中的卡片（后端和直播都没给出结算状态）在折叠的标题下多一行进度：步数和最新一步（`Bash: npm test` 这样的“工具名: 输入要点”，由 `describeLatestStep` 生成）；展开时显示最新的步骤，更早的收在“显示更早的 N 步”后，结算后恢复为从头显示。卡片默认仍是折叠的。

批准和提问卡片的 `context.subagent`（`toolUseId`、`description`）由 provider 在边界填入，横幅在卡片上方显示“来自子 agent：<description>”。一轮成功结束（`complete`）时，带 `context.subagent` 的卡片保留（派它的后台 agent 可能还在跑，要撤回由服务端发 `permission_cancelled`），其余卡片随这一轮清掉；失败或中止的结束清掉全部。没有前台回复在跑时到达的批准卡片只把会话记成后台工作（`onSessionProcessing(id, { awaitingApproval: true })`），不会让它变成前台“处理中”。各引擎怎样把自家的派 agent 形态翻成 `Agent` 行、怎样保证结算，见 [providers.md](./providers.md)「子 agent 卡片」。

### 旁问（Side Questions）

不进主时间线的独立提问，由能力位 `supportsSideQuestions` 门控显隐。入口：发送菜单（含 `/btw` 斜杠命令）与消息行上的旁问按钮；旁问的问题与回答包含在对话导出中。服务端 `side-questions.service` 把旁问建在会话 fork 机制上（各引擎实现见 providers.md「fork 的两种存储形态决定读法」：claude 原生 stdin 优先、fork 副本回落；codex 一次性 off-disk fork；opencode deny-all 副本；antigravity 独立只读 ACP 进程（`strict` + `permissions.deny` + 权限回调只读白名单）；zcode 基于 `selection_side_chat` 的只读临时分支）。问题与回答以 `side_question` 事件帧（`running` / `done` / `error` 三态）送达（opencode 走私有 `/api/event` SSE 流），渲染在转录旁的旁车列：不进主时间线、不算引擎自发回合、不改变会话忙碌状态。

## 断线恢复

`chat-run-registry.service.ts` 在网关进程启动时生成 `streamEpoch`，并为每个会话跨回合续增 `seq`；序号、受众和重放缓存挂在会话通道上，回合的 writer 与会话级发布入口共用这条通道。传输事件身份是 `(streamEpoch, sessionId, seq)`，重放保留原身份，引擎不能指定网关代次。历史行继续使用引擎行 ID 和 `providerRowKey`，不参加传输事件账。

例如，页面已连续处理到事件 931，再收到事件 818，`SessionTimelineStore.applyServerEvent` 会直接退出，文字、思考和完成指令都不再执行。页面仅处理到 817 却先收到 931 时，Store 委托 `sessionEventReplay.ts` 暂存后续事件并补订阅。缺口补齐后，每条事件先改状态、登记成功，再执行对应指令，然后处理下一条。状态应用失败不前进游标。

新页面没有已确认代次且游标为 0 时，通过订阅的 `replayScope=current_run` 声明支持当前轮回放。服务端在运行中的会话上仅回放本轮开始后的事件，并在确认帧的 `replayAfterSeq` 声明起点；已完成轮次由 REST 分页历史承载，避免最近一页历史之外的旧回答、错误被当作新输出追加。客户端仅在首次建立代次时接受该基线，本轮缓冲存在缺口仍进入历史恢复。已有代次的重连继续按原游标跨轮补发；未声明能力的旧页面保留原协议路径。

`chat.subscribe` 携带已确认代次和连续应用游标。`chat_subscribed.lastSeq` 是服务端产生进度，不能当作页面应用进度；`replayFromSeq` 声明完整重放窗口下界。缺口超出窗口、缓存超限或服务端重启时，Store 关闭旧流段，保留可见输出，使用确认中的后台任务和权限快照对账，并通过历史刷新建立恢复基线。历史失败不推进基线。完成态不补事件，确认声明需要历史对账的位置。共享预算以 `shared/protocol/frames.ts` 的 `CHAT_REPLAY_LIMITS` 为准。

运行中会话的非过期确认帧开启一段**回放积压**（`lastSeq` 即其末帧）：积压内的事件照常逐帧应用到时间线，只把对视图的通知推迟到末帧，或 3 秒内末帧未到时放弃等待，再统一通知一次——长回合在新页面上回放几千帧时，逐帧通知等于逐帧重渲染转录。过期确认不开积压，由历史恢复接管；新的确认帧或恢复完成会先结束上一段积压。

恢复失败会保留错误提示并退避重试；成功后清除提示。观察者通知失败不重复应用已提交状态，也不阻断后续连续缓存；错误仍沿接收链报告。

新 socket 的确认建立代次，确认前的事件有界暂存；同连接代次冲突报告错误并补订阅。没有代次的旧服务端保留旧接收行为，不启用新过滤。完整修复需要前后端同时更新，旧页面需要重载。

- WS 鉴权用 query token 或 Authorization 头（`websocket-auth.service.ts`）；30s 心跳在 `websocket-server.service.ts`。
- `websocket_reconnected` 帧是前端 `src/shared/context/WebSocketContext.tsx` 本地合成的，用于各订阅方追赶。

## 权限批准

- 引擎运行时发 `permission_request` 帧 → 前端 `src/modules/chat/context/PermissionContext.tsx` → 用户应答 `chat.permission-response` → `chat-websocket.service.ts` `handlePermissionResponse` → `providerRuntimeService.resolveToolApproval` 广播到各引擎的 `permissions` 网关（`server/shared/types.ts` `ProviderRuntimePermissionGateway`）。
- `chat.subscribe` 应答（`chat_subscribed`）携带处理中状态与挂起权限，多标签/重连后权限卡不丢（历史教训：挂起列表裸字符串契约破裂产生"僵尸权限卡"，已由形状校验 + `toolCallId` 缓存键收口）；已应答或撤回的请求通过 `permission_resolved` / `permission_cancelled` 实时及重放撤销，防止旧卡片死灰复燃。
- 引擎侧：claude 走 SDK 的 `canUseTool` 回调；zcode 走引擎权限桥 + 四档权限模式映射（`chat.send` 的 `options.permissionMode` → 引擎 set_mode；客户端未携带时服务端回填会话行存储的 `permission_mode`——编排派发的 worker 会话在 `createAppSession` 时由执行内核写入，手动续聊因此不回落默认档）；codex 走 app-server 的反向 JSON-RPC 请求（`item/{commandExecution,fileChange,permissions}/requestApproval`），该请求在被应答前整个 turn 都是阻塞的，因此**必须**应答——run 结束时仍挂着的一律发 `permission_cancelled` 并按拒绝收尾。能力有无由矩阵的 `supportsPermissionRequests` 表达。前端新会话的初始 `permissionMode` 统一从用户偏好读取对应引擎的设置页默认值，未发送草稿内的临时选择在新建会话、切项目或进入已有会话时重置（见 [frontend.md](./frontend.md#provider-相关前端零分支原则)）。
- 批准记忆（`rememberEntry`）各引擎语义不同：claude 往 `allowedTools` 追加一条规则，codex 改答 `acceptForSession`（由引擎自己记住本会话）。
- **谁来复核由引擎配置决定，适配器不覆盖**：codex 的 `approvals_reviewer`（`user` / `auto_review` / `guardian_subagent`）决定请求是否在到达客户端前就被自动裁决；在 `thread/start` 里写死这个值等于悄悄推翻用户自己的设置。

权限卡片的推送通知由网关统一发（`ChatSessionWriter.send` 看到 `permission_request` 就调用通知服务），各引擎适配器不再各自发一份；没有前台回复在跑时到达的卡片（后台 agent 在一轮结束后发出的请求）不会把会话记成“处理中”，只记成后台工作。同一网关还认带 `asyncQuestions` 的助手 `text` 行（引擎回合中途的异步提问，如 Codex 的 `request_user_input_async`）：回合继续跑、没有终止推送可指望，writer 对每条提问行补发一条 `action_required` 推送（code `question.asked`，dedupeKey 带行 id），走与权限卡相同的 actionRequired 偏好开关；webhook 通道仍只转发 run 生命周期事件，提问不外发。

**审批附言**：`slot: "permission-card"` 插件可在审批卡上附一句说明（如「只执行这一步」），经 `POST /api/providers/permissions/:requestId/respond` 提交，同步拿到结构化回执 `PermissionDecisionReceipt`；`decisionCommitted` 区分「引擎已应答」与「卡片仍待处理」，提交前校验失败、过期、已被处理都不会降级成普通同意。附言的投递进度以 `approval_note_status` 帧在会话通道广播、不进历史：`queued_after_cards` → `accepted_by_engine` → `recorded_in_session` → `read_by_model`，终态另有 `failed` 与 `cancelled`（停止时还没发出的附言记 `cancelled`，已应答的审批决定不撤回）。附言在引擎转录里落定后，运行时补发一条与历史行同 id 的直播用户行（`msg_<引擎会话>_<步骤号>`），刷新后由历史接手。附言状态只存服务端内存（每会话最近 10 条、最多 200 个会话，重启即清），`chat_subscribed.approvalNoteStatuses` 随订阅带回，刷新与重连不丢。投递时序、转录核对与回执语义见 providers.md「审批附言」。

回合结束的推送正文也由 writer 统一供料：run writer 构造时清掉该会话的通知回复预览，之后每条 `text`+`assistant` 帧都刷新它（五家引擎的出站消息都过这一处，runtime 零改动）；已完成（`completed`）通知把预览作为推送正文，通知标题优先读取 `sessionsDb.getSessionName`（DB 实时标题），无已存标题时再回退回合启动快照 `event.meta.sessionName`；用户主动停止（`run.stopped` 且 `stopReason === 'aborted'`）跳过 `webPush` 与 `desktop` 通道（`webhook` 不受影响）。`permission.required` 推送正文改由 `buildPermissionRequiredBody` 生成工具操作短摘要（不透传原始 `toolInput`、不带引擎名前缀）。失败的最终错误文本由通知编排层落 `session_turn_failures` 表（见 [overview.md](./overview.md)），历史读取方据此让重载后的时间线与推送一致。

## 后台任务与输入排队

- **跨轮常驻的开关**：网关组装运行参数时带 `residentBetweenTurns: true`，告诉运行时这个会话的后续轮次也从这里进来，可以把引擎进程留到下一轮（Claude 的空闲常驻，见 providers.md「Claude 后台任务生命周期」）。`/api/agent`、提交信息生成这类一次性调用方不带这个参数，进程照旧在回合结束时退出。
- **引擎后台驻留契约**：Claude 等引擎支持在回合中开启后台执行（如后台 `Bash`、Agent 或定时唤醒）。广播任务条的引擎是 Claude、Antigravity、Codex、ZCode；OpenCode 没有后台登记，不发任务条。当前轮次的文本回复完成后发出 `complete`，但底层后台进程仍在运行，引擎 runtime 保持挂起。`TaskCreate` 只创建待办项，不属于后台执行。
- **状态同步与广播**：
  - `ActiveBackgroundTask` 表示输入框需要展示的执行任务，具体字段以共享协议为准。
  - `chat_subscribed` 握手帧与 `status(background_tasks)` 同时携带卡片列表 `backgroundTasks` 和后台等待状态 `backgroundWorkPending`，供实时更新与重连恢复；归一化网关放行两者。
  - 两种帧还说明新消息要不要等这批工作：状态帧和订阅确认都用 `backgroundWorkQueuesInput`，缺省为要等。Claude 发 `true`，页面保留队列直到原进程完成输入确认，不能安全续轮就继续等待（见 providers.md「Claude 后台任务生命周期」）。
  - 两种帧还说明这批工作能不能用 `chat.abort` 停：状态帧用 `canInterrupt`，订阅确认用 `backgroundCanInterrupt`。字段缺省按能停处理；ZCode 一轮结束后 agent 还在跑，此时发 `false`，后台阶段的活动不给停止按钮，排队照旧。
  - 卡片描述任务本身，等待状态还包括任务完成后的汇报回复。任务完成或唤醒到期时卡片立即消失，后续回复结束后才解除等待。未提供等待字段的引擎按卡片列表判断。
  - **已完成 run 的晚到帧**（`ChatSessionWriter.extraAudience`）：已完成的 run 只要会话仍有后台状态（retention guard 为真），其 writer 后续发出的帧同时投递给会话当前 audience——后来的一轮（如被拒的消息）会顶掉它在登记表里的位置，之后重连的 socket 已挂不到它上面。`status/background_tasks` 快照帧不看 guard、总是投递：runtime 先结算任务再广播清空后的任务条，这一帧发出时 guard 已为假。
- **输入防打断与智能排队**：
  - 新消息要不要排队由 `useChatSessionState` 的 `isInputBlocked` 决定：主轮正在回复时，支持 steer 的引擎（能力位 `supportsSteering`）由 composer 提供 Steer 入口，把消息经 `chat.steer` 送进在途回合——模型在下个工具调用边界读到并继续，服务端回 `chat_steer_accepted` 确认接走；拒收（`STEER_UNAVAILABLE`：回合已结束或引擎不能写入在跑回合）时客户端按普通发送重发，输入不丢。steer 消息的 id 是 v4 UUID；回显按 id 认领，Claude 直接以该 uuid 落行，Codex 回显行 id 是引擎自生成的、发送 id 由引擎记在 `clientId` 里随行带回（用户 `text` 行的 `clientMessageId`），配对优先用它。不支持 steer 的引擎主轮正在回复时一定排队；只剩后台工作时，按该会话的 `backgroundWorkQueuesInput` 决定。要排队时发送转入 `queuedDraft`，阻止新一轮打断后台子进程；Claude 的后台阶段先排队，服务端确认原进程可续轮并由 SDK 消费输入后才移除排队卡，任务条和活动指示照常显示。Codex 只剩宿主任务（`cloudcli_task_run` 起的命令）时同样不排队，见 providers.md「Codex 异步任务结果续开」。任务条的提示跟着走：主轮回复中写“本轮结束后发送”，后台工作挡输入时写“任务完成后自动发送”，不挡时写“可直接发送，后台任务继续运行”。
  - **后台发送确认对话框**：会话忙的原因只有后台任务（无在途回复、无已排队草稿）且非强制发送时，点发送先弹 `BackgroundSendDialog`：取消=原样退回文本与附件，不发送；排队=走既有静默排队路径；仍要发送=带 `forceInterrupt: true` 直发（仅表示客户端跳过排队闸门直接发送新 run；服务端不读 `forceInterrupt` 字段）。两条既有行为不变：在途回复期间发送仍静默排队；Claude held-process（`isInputBlocked=false`）发送仍直发并行、不弹窗。
  - **编辑已发送消息被后台工作挡住**：Claude 的编辑要另起进程（见 providers.md「Claude 后台任务生命周期」），后台工作还挂在原进程上时起新进程会杀掉它，所以运行时以 `PROVIDER_INPUT_DEFERRED` 拒收这次输入；Antigravity 的编辑通过原生 ACP `session/fork` 回退并切换会话句柄，有活跃后台命令或未决卡片时在 `rewindSession` 以 `SESSION_BUSY` 拒绝回退。前端在提交前就挡住：Claude 会话有后台任务时编辑按钮置灰并给出原因，提交也被拒——编辑态和已输入的正文原样留着，等后台工作结束（或被停掉）再重试，不清空输入框。服务端另有一道兜底：交互式帧（`chat.send` / `chat.edit-send`）被拒时给出一条说明原因的 `error` 帧，而不是引擎内部的交接措辞；排队与定时消息这类无人重试的派发仍按静默语义走。
  - **自动释放**：后台执行和后续回复均结束且无新状态阻塞时，由服务端调度器发出排队消息（见上文「排队消息」），页面不发送。服务端的后台驻留检查也包含后续回复；关掉页面、切走会话或断线都不改变等待条件，也不会让消息丢失。排队卡片跟随草稿存储：服务端发出后卡片消失，其他设备排的队也会显示。
  - **强制发送逃生通道**：排队卡片提供 `forceSendQueuedDraft`（`isForced: true`），允许用户显式跳过等待立即发送。只有主轮已经结束、只剩后台工作时才给这个按钮（`canForceSendQueuedDraft`）：主轮还在回复时服务端拒绝第二个运行（`RUN_IN_PROGRESS`），按钮只会失败。服务端不读请求里的 `forceInterrupt`。Claude 不提供强制发送按钮，原进程能续轮时由服务端自动提交，不能续轮时继续等待。ZCode 回合结束后 agent 还在跑时提供此按钮，ZCode 新开一轮不停 agent，所以按钮写“立即发送，后台任务继续运行”。
  - **会话忙状态与取消**：主轮还在回复时到达的任务条帧（Codex、ZCode 在轮内派出又收回的 agent）只更新卡片，不把会话改记成后台活动，也不触发完工提示；轮结束后是否进入后台阶段由 `complete` 决定。实时完成帧和订阅确认在后台等待期间保留会话的后台活动，切走会话的自动发送也等到后续回复结束。后台结束帧只清后台活动，不清新主轮的活动；这条判定不依赖时钟，两个阶段在同一毫秒交接也成立。
  - **停止入口**：任务卡保留启动调用的身份，独立停止使用引擎提供的停止句柄，两者不可混用。后台任务栏仅在所有卡片均有停止句柄时提供中止，逐个发送 `chat.stop-task`，不打断同时运行的主轮。顶部停止和 Esc 共用会话取消入口：主轮正在响应时发送 `chat.abort`。本轮起的后台工作是否保留由引擎决定：Claude 只打断这一轮，后台 Bash 继续跑、后台 agent 由 CLI 停掉（见 providers.md「Claude 后台任务生命周期」）；Antigravity、Codex 的后台工作随这一轮结束；仅剩可单独停止的后台任务时逐个停止；没有独立句柄或只剩汇报回复时发送 `chat.abort` 结束驻留会话。服务端接受仍有后台工作的完成态会话取消，不重复发送主轮的完成帧。卡片和排队状态都等待引擎确认，停止请求本身不清状态，失败仍显示错误。
  - **停止失败**：找不到运行任务、缺少任务句柄、引擎拒绝停止和会话取消失败均保留现有活动，不解除排队；发送被 `RUN_IN_PROGRESS` 拒绝时同样保留，因为拒绝本身说明还有运行在进行。异常响应携带所属会话；`TASK_STOP_FAILED` 与 `ABORT_FAILED` 分别表示任务停止和会话取消的引擎异常，错误仍进入聊天记录。
  - **可视化呈现**：输入框上方通过 `BackgroundTaskIndicator` 实时展示运行中的后台任务（工具名、命令、动态已用时间）。提交按钮只在停止能起作用、且输入框里没有可以直接发出的内容时显示成停止；会话忙但停不了时保持发送按钮，空输入时禁用，输入内容后点击按排队/后台发送确认对话框规则处理；Claude held-process 阶段输入了内容，点击发送仍直发并行、不弹窗。
  - **完工庆祝防误报**：`useChatRealtimeHandlers` 在收到 `complete` 时，若会话仍有后台等待，则暂不触发完工音效与窗口标题提示；待后台等待解除时统一触发。卡片消失本身不表示汇报回复已结束。

## 会话名播报（通知音后）

通知音的四个播放点（权限批准转变、run 完成、本 fork 的后台任务收尾、`permission_request`）统一走 `src/shared/spokenSessionNames.ts` 的 `playSessionNotification({event, sessionId})`：提示音后按 `speakSessionNames` 偏好（默认关，且被 Sound 开关门控）用浏览器语音读「项目, 会话名」，Web Locks 串行化、5s 重播窗口内不重复同句。会话名只来自事件自带的 sessionId 在 `useProjectsState` 共享的项目列表里的行名（无名字不读占位符）；事件不带 sessionId 时经 store 的 fallback 落到当前查看会话（fork 与上游「宁可不读」的差异：真实服务端事件都带 id，fallback 只服务传输合成帧）。注销/换用户时项目列表撤回，等待中的播报一并丢弃。

## run 的结束原因（诊断契约）

每个 run 无论怎么结束，都只从 `chat-run-registry.service.ts` 里 `complete` 那一个分支离开，
所以结束原因在那里**统一记录一次**，与引擎无关：`engine_completed` / `engine_failed` /
`client_abort` / `superseded` / `dispatch_failed`。前三个之外的两个由调用方在发出终止
`complete` 前标记（`completeRun` / `completeRunIfCurrent` 的 `reason` 是必填参数），
引擎自己结束的则按 exitCode 判定。

为什么必须是这条契约：引擎落盘的 transcript 只能记下「这一轮被中断了」，永远说不出是谁中断的——
用户按了停止、调度消息抢占、派发阶段抛错、还是引擎进程自己没了，在它眼里长得一模一样。
少了这个字段，一次「聊着聊着就断了」的报障就只能靠猜。

记录进 `server/modules/diagnostics`（有界内存日志 + 进程日志），`GET /api/diagnostics/runs`
读出来，前端诊断报告把它和自己那半边证据合成一份文件（见 [frontend.md](./frontend.md)）。
跨引擎一致性由 `chat-run-registry.test.ts` 对四个在用引擎逐一钉住。

## 落盘同步（run 之外的第二条持久化路）

run 结束 → `sessions-watcher.service.ts`（chokidar，watch 根由各引擎 `getSessionWatchTarget()` 声明）→ `session-synchronizer.service.ts` `synchronizeFile` → `sessionsDb` upsert → `session-upserted-broadcast.service.ts` 推 `session_upserted`（侧边栏增量，归 projects 状态管，不归 chat；会话摘要带 `isPinned`，增量插入的行也能排到置顶组，并跳过已归档项目下的会话）。会话离开活跃列表（归档：自动归档手动/定时、单会话归档；强制删除）由同一服务推 `session_removed`（批量 `sessionIds` 一帧，前端按 id 从 projects 树剔除，幂等）。历史读取走 `GET /api/providers/sessions/:sessionId/messages`（尾偏移分页：`offset: 0` 是最新一页），读密集缓存见 `session-history-cache.service.ts`。

后台聊天完成时，`showCompletionTitleIndicator` 在浏览器标题前添加 `[Done]`。工作区的基础标题更新与提醒共用共享工具；自动名称晚于完成通知到达时保留标记，用户返回后按通知期限清除，切换会话则清除上一会话的标记。

`session_upserted` 带一个可选的 `metadataOnly` 标记：只带新名字的增量（OpenCode 引擎名称或 Codex 自动标题）打这个标记。带标记的增量只许改名字，不许重读消息、不许打待看标记、不许改列表排序与活跃时间；不带标记的增量保持原义（会话有动静，客户端要重新看）。产生方必须能确认变化来源，不能靠「两个推送里的名字不同」反推。前端收到带标记的增量后，当前会话的副本要换新对象才能带上新名字；重读消息的副作用因此只能挂在会话 id 上，不能挂在会话对象上。

## 接收侧：WS 帧 → React 的四层

```mermaid
flowchart LR
  WS["WebSocketContext 单例"] -->|"帧同步分发，永不 per-frame setState"| H["useChatRealtimeHandlers<br/>执行副作用指令"]
  H -->|"applyServerEvent：<br/>协议路由表驱动时间线状态"| S["SessionTimelineStore<br/>框架无关：三区互斥（server / liveOverlay / ephemeralNotices）<br/>分页 · 流式缓冲 · resume seq · 原子切权"]
  S -->|"notify → setTick（唯一提交边界）"| A["useSessionStore"]
  A --> N["useChatMessages<br/>normalizedToChatMessages + WeakMap 缓存"]
  N --> V["ChatMessagesPane → MessageComponent / ToolRenderer"]
```

- **`src/shared/context/WebSocketContext.tsx`**：全局单例，`subscribe(listener)`；帧绝不直接进 React state。帧类型 `ServerEvent` 是按 `kind` 判别的联合（`shared/protocol/frames.ts`，无索引签名），读字段前必须先用 `frameNarrowing.ts` 的谓词确定帧种类，详见 [frontend.md](./frontend.md)。
- **`src/modules/chat/hooks/useChatRealtimeHandlers.ts`**：纯副作用层——外来帧（`websocket_reconnected`/侧边栏事件）前置分发，其余全部交给 store 的 `applyServerEvent`，按返回的副作用指令执行（通知音、权限列表、processing/idle、补刷）。
- **`src/modules/chat/utils/sessionTimelineStore.ts`**（`SessionTimelineStore`）：不 import React。每会话一个三区互斥 slot（Zone 1 `serverMessages` / Zone 2 `liveOverlay` / Zone 3 `ephemeralNotices` + 分页元数据 + 流式分段缓冲 + 重连 resume seq）。`applyServerEvent` 是时间线状态的唯一入口：内部路由表 `SERVER_EVENT_ROUTES` 一行定义一个 kind 的 flush 门/动作，并产出副作用指令；交互发送走 `beginOptimisticTurn`，本地提示与错误走 `appendEphemeralNotice`。
- **`src/modules/chat/hooks/useSessionStore.ts`**：React 适配器，每次应用挂载建一个 store，`notify` 触发重渲染——**非 React → React 的唯一提交边界**。`StreamingMarkdown` 与 `Markdown` 对 `isLocalCommandStdout` 行透传 `breaks` 以保留终端输出换行。
- **渲染层对引擎无感**：`MessageComponent` 等共用渲染组件**不得**按引擎名分支。引擎的私有包装在各自适配器归一化掉（例如 Codex 的 `<proposed_plan>` 由适配器拆成与 Claude 一致的 `ExitPlanMode` 计划卡，实时/会话读取/持久化三条路都做），详见 [providers.md](./providers.md)。
- **工具卡片**：`ToolRenderer` 通过工具名查询显示配置，实时与历史工具行共用同一入口。Antigravity 的 `update_steps` 在显示配置里把步骤标题和状态转换为 Checklist 清单项，兼容数组和 JSON 数组字符串，并支持 `pending`/`in_progress`/`done`/`completed`/`failed`/`skipped` 状态。参数无法解析时保留原始输入和结果。
- **渲染层**：空态/加载态由 ChatInterface 直接渲染（无消息时 Pane 不挂载）；`ChatMessagesPane` 只承载 transcript——它把状态层给的 `transcriptItems` 交给 virtua 虚拟化渲染，自己不再决定显示哪些行。`ChatMessage` 是纯视图模型：`type` 为 `user|assistant|error` 三值联合，assistant 子形态靠 `isToolUse`/`isThinking` 等 is* 旗标区分，由 convertRow 每次从 NormalizedMessage 重建，不落盘（JSON 导出是唯一序列化面）。

### 两条硬不变量（store 与渲染器的契约，方法实现必须保持）

1. **行身份复用**：前翻旧页或替换尾部时，字节等价的行对象必须复用缓存实例——React memo、转换缓存、DOM 锚定全靠它。
2. **更新只有两种形态**：按消息 id / toolId 的原地 upsert（思考、tool_use、流式行），或保持等价行身份的全量替换。没有第三种。

模块内的次级排序契约见 `sessionTimelineStore.ts` 头注释：内容帧先 flush 流式缓冲再落表（路由表的 flush 门），但带 `parentToolUseId` 的子代理步骤不过这道门——它们画在 Agent 卡片里，是另一个代理的活，五个引擎都会把它们实时插进父会话的流；让它们 flush，父回复会被切成"每个子步骤一截"，正式行只能认领最后一截，其余碎片和正式行并排成重复。同理，子代理的 `text` 行也不认领父会话的流式占位行或乐观用户行；服务端覆盖剪枝必须先于内容级短路；旧页拉取期间的偏移漂移要先做一次有界最新页校准；流式行时间戳锚定在分段开始且不刷新。

### 回合级单权威所有权（三区互斥与原子切权）

- **Zone 1 `serverMessages`**：来自 REST 的持久化权威历史，支撑分页前插与尾部桥接刷新。
- **Zone 2 `liveOverlay`**：仅承载**当前在途或待结算这一轮**（或一次后台自发汇报段）的实时行；`phase` 区分 `'running'` 与 `'settling'`，`ownership` 区分两种模式：
  - **`'full_turn'`（常态）**：发送页、编辑重发页、以及 `chat_subscribed` 携带完整回放（`replayCompleteForCurrentRun: true`）且具备 `activeRunBaseRowId` 的旁观页，独占 `baseServerRowId` 之后的整个当前回合。`computeMerged` 仅取 `serverMessages[0..cutIdx]`（若 `serverMessages[cutIdx + 1]` 已落盘为本轮首条 `user` 行且与叠加层首条用户行同源——稳定引擎 id / `providerRowKey` 相同，或 `local_*` 乐观行正文一致，则无缝延展前缀接管该用户行以立刻获得真 ID、附件 URL 与 `transcriptAnchorId`，并跳过叠加层对应行；正文不等的引擎注入 user 行如 `<task-notification>` 不能顶替乐观气泡）拼接 `liveOverlay.rows`——`prefixEnd` 之后的同回合半截持久化步骤在运行中绝不混入视图，数学上消除切标签、后台挂起、中途刷新导致的双份并排；当刷新仅变更被遮蔽的同回合服务端行时，`merged` 复用原数组引用避免无效重渲染。当长回合把 `baseServerRowId` 挤出最新分页窗口（`hasMore === true` 且开启时已有历史）时，整页视作本轮之后；但锚点行只是换了 id 时，页里仍有不晚于锚点时间的行，或行数多于开启后新增的总数，此时从最后一条旧行之后切开，尚未落盘的提示词才不会消失——锚点来自 `chat_subscribed` 时即视为"开启时已有历史"，因为刷新页的补发常先于历史页到达，按当时还空着的 slot 判断会在历史页落地后退回 `tail_append`，把补发的整轮再画一遍；若锚点未知（`undefined`）或已被外部重写，降级走 `'tail_append'`。
  - **`'tail_append'`（降级路径）**：仅用于 `stale` 断线缺口恢复（`closeTransportStream` 会自动把既有 `full_turn` 降级）、无 `turnBaseRowId` 的 detached run 旁观页（定时任务/排队消息/Agent API）、或后台自发汇报段。新建 Worker 会话（`!strictResume && !provider_session_id`）启动 run 时服务端显式传入 `baseRowId: null`；前端 `beginOptimisticTurn` 支持 `useActiveRunContext` 以复用 `activeRunContext` 的完整回放锚点，且在 `mergeTailAppend` 中当 `baseServerRowId === null && hasMore` 时丢弃首条乐观提示词，避免跨分页重连后把开场提示词误拼到最新页末尾。以 `serverMessages` 为基线，按精确 `id`、`toolId`、最新回合内工具指纹、`providerRowKey`、已结算 `tool_result`、`thinking` 内容与无 key 开放流末行精确相等过滤增量，回合结束后同样走统一原子切权整体清零。该路径下没有行身份的流式段（`isOpenStreamRow` / `isStreamedTextPlaceholder` 且无 `providerRowKey`）由 `reconcileTailAppendUnkeyedStream` 对最新落盘回合裁决保留/顶替：正文按 compact 后尾 24 字命中落盘正文、工具/思考按引擎稳定 id 或 toolId 对认，重试耗尽后按收敛规则兜底——引擎静默等待后台命令时回复已落盘而直播段收不到终帧，不对账就会画两遍（见 [引擎 · Antigravity（存档汇总）](../archive/引擎-Antigravity_2026-12-25.md)）。
  - **容量只限可裁的嵌套行**：叠加层只对挂在本回合某个调用下的可裁行计容量——子代理步骤（带 `parentToolUseId`）与 `task_status` 事件；每个任务每类事件的最新一条始终保留且不计入 500 上限，卡片靠它读状态，所以受保护事件很多时保留的嵌套行总数（500 条可裁嵌套行 + 全部受保护事件）可以超过 500。可裁嵌套行超过 `MAX_LIVE_NESTED_ROWS`（500）时从最旧开始丢弃，因此每条被丢的行后面至少有 500 条更新的嵌套行，旧的整体 500 行上限同样会丢掉它。本回合自己的行切权前一律保留：`full_turn` 下只有叠加层画它们，按条数裁头会把长回合的开头整段切掉（跑 workflow 的回合，子代理步骤与进度事件成千上万）。
- **Zone 3 `ephemeralNotices`**：所有永不落盘的本地消息（`protocol_error_*`、`__replay_recovery_error_*`、`/memory`、`/clear` 等本地命令提示、composer 校验失败错误、以及失败/中止回合在磁盘无记录时迁出的终态 `error` 卡），不创建 `liveOverlay`、不参与历史对账。
- **原子切权与落盘延迟保护**：
  - 每次 `complete`（含 `aborted: true`）将 `liveOverlay.phase` 置为 `'settling'` 并触发当前查看会话的历史刷新（非活跃会话留在 `'settling'`，切回激活时由 `needsSettle` 无视 30s `isStale` 立即刷新）；后台任务从 `pending: true → false` 时同样触发刷新。尾部桥接刷新发现最新页与缓存后缀无重叠（行被重写或过滤）时，不保留旧后缀，直接用权威最新页替换（旧页随滚动重拉），与切回会话重新取页等价，避免视图停在旧状态直到手动切会话。
  - 成功回合切权前校验四项：顶层 `user` 行按 id / `providerRowKey` / 乐观行正文逐一配对（覆盖 `chat.steer` 轮内插话；引擎注入的 `<task-notification>` 等 user 行不算提示词副本，也不能用来提前切权）、基础输出存在、无 `contentCompleteness === 'truncated'` 滞后（保护 Antigravity `transcript_full.jsonl` 追平）、以及末段正文进度已追平（防多步长回合前半段已落盘但结论未刷盘时早切丢尾）。
  - 暂未就绪时保留 `liveOverlay` 并由 `useChatSessionState` 按 `300ms → 800ms → 2000ms` 最多短重试 3 次（期间收到 `session_upserted` 自然合流）；就绪后立即原子清零 `liveOverlay` 与流式缓冲，内存态与 F5 刷新字节等价；3 次耗尽后若磁盘已有非截断助手回复则稳态收敛切权，避免跨引擎正文清洗差异留下永久幽灵行。
  - 后台自发汇报段（无 `complete` 帧，含 ZCode `SendMessage` 复活旧 `Agent` 卡片原地更新 `subagentTools` 而尾部行 ID 不变的场景）在 `hasPendingBackgroundWork === false` 且完成历史刷新、无 `truncated` 滞后时直接原子切权。
  - 协议协同：`chat.send` / `chat.edit-send` 可选附带客户端锚点 `turnBaseRowId?: string | null`（服务端在入口做类型与长度校验后记入 `ChatRun.baseRowId`）；`chat_subscribed` 在 `isProcessing: true` 时可选附带 `activeRunId`、`activeRunBaseRowId` 与 `replayCompleteForCurrentRun`（`channel.lastDroppedSeq <= run.replayAfterSeq`）。Antigravity ACP 翻译器将 `usage_update` 纳入段落闭合边界，先发 `stream_end` 再发 `status(token_budget)`，避免无工具步骤的相邻回复拼成一段。
  - **外来帧没有 id 就不进时间线**：`appendRealtime` 入表前直接丢弃无 `id` 帧，避免卡死重放账本游标；`liveOverlay` 内同引擎 `id` 帧原地顶替并保留首次落位时间戳，`vol_` 临时 id 不折叠；引擎正式文本行认领 `streamingPlaceholderId`，Codex 回显用户行顶替首个 `local_*` 乐观行；`history_truncated` 截断 `serverMessages`、清旧 `liveOverlay` 并把替换乐观行重锚到存活尾部。

**提问卡的选择在渲染层兜底折叠。** 用户对 `AskUserQuestion` 的选择，服务端只在历史读取时由 `prepareTranscriptMessages` 从结果确认句折进调用的 `input.answers`（见 [providers.md](./providers.md)）；直播回合内结构化记录还没落盘，结果只有确认句，卡片读不到折入的答案会错显成 Skipped。因此 ToolRenderer 渲染提问卡（`contentType: 'question-answer'`）时做同一折叠兜底：结果已附到卡上且 `input.answers` 为空时，按 `toolUseResult.answers` → 结果 JSON → 确认句（`User has answered your questions: "问题"="回答".` / `Your questions have been answered: "问题"="回答".`）的顺序折出答案，按问题文本对齐；引擎写"用户未回答"的结果句不含确认措辞，折不出答案，卡片照常显示 Skipped。折叠只改渲染入参，不动时间线数据。

**Codex 的回合中途提问是卡片而不是正文。** `request_user_input_async` 不结束回合：提问作为 `agentMessage`（`delivery: "async"` + `questions`）下发，正文是引擎自己拼的「标题 + 选项行」。服务端收进 `text` 行的 `asyncQuestions`（id 是官方客户端回信用的 `questionItemId`）、把应答信封解析成用户行的 `answeredQuestions`（正文换成回答本身），实时与历史共用一条路径（见 [providers.md](./providers.md)）。前端 `collectAsyncQuestions` 只从行推导未答/已答，无平行状态：助手行正文恰为提问标题时不重复渲染正文，正文下渲染可点提问卡（点选项即答），已答后卡片折叠成一行（点按展开完整问题与只读选项，选中项标出）；输入框上方有 `AsyncQuestionBar` 待回答条；`AskUserQuestionPanel`、`McpElicitationPanel`、`AsyncQuestionBar` 三种提问面板均支持折叠为标题栏，折叠态用 `hidden` 保留内部草稿/输入状态不卸载，且折叠期间释放抢焦点与数字快捷键；用户行正文就是回答，与前一行提问卡相邻即配对，被工具行或正文隔开时气泡上沿才引用所答问题。回答发送：回合在跑时经 `chat.steer` 插话进当前回合，`answeredQuestions` 随 options 走、由服务端包成官方信封（信封只在服务端构造，不经 websocket）；回合已结束按 `chat.send` 普通发送，服务端同样包信封。插话被拒（`STEER_UNAVAILABLE`）时前端转排队兜底，排队选项带上答案；回答在途（回显未到）时卡片按钮禁用，状态随插话卡片的生命周期清理。

**已知缺口（不伪造，写在这里）**：在 `tail_append` 降级路径运行中，zcode 的 thinking 行因两路 id 不同（实时是开段事件的 `${id}_reasoning`，落盘是 `(message_id, part_id)`）仍靠 `sessionThinkingRows.ts` 的整段正文相等判重，回合结束切权后整体清零。zcode 的 assistant **正文**不受此影响：两路都发布 `zcode-message:<message_id>` 作为 `providerRowKey`，走身份对账。

**压缩行在转换之后统一折叠。** 各引擎的压缩行（带 `compact`）与摘要行（`isCompactSummary`）见 [providers.md](./providers.md)。
`normalizedToChatMessages` 逐行转换完后由 `foldCompactionRows` 走一遍：摘要折进紧邻的压缩行（历史里摘要在后、实时可能在前，两种顺序都折），
结束行顶替紧邻上方的进行中行并带走已折入的摘要，早于最近一次结束的进行中行不论位置一律丢弃（它只在实时流里，合并后可能排到历史之后），另丢掉摘要的未标记副本（只看 assistant 行）和有真压缩行时 CLI 的单词 `Compacted`。
折叠放在转换之后而不是逐行做，是因为逐行缓存的输出会被复用，跨行改写只能产出新对象。

### 渲染性能优化

- 思考块按稳定 id 归组 upsert（`src/modules/chat/utils/sessionThinkingRows.ts`）。Antigravity 将 `agent_thought_chunk` 的文本转为 `thinking`，以原生会话和 `step-N` 对应历史 `PLANNER_RESPONSE.thinking` 的步骤编号。正文与工具独立成行，思考内容不进入回复预览。
- 流式文本由 `transcript/StreamingMarkdown.tsx` 渲染：按 `streamingMarkdown.ts` 切"已定稿前缀 + 待定尾块"两段 `MarkdownBody`，前缀字节稳定命中 memo，每 100ms tick 只重解析尾块。
- **转录是虚拟列表**：`ChatMessagesPane` 用 virtua 的 `Virtualizer` 渲染，只有视口附近的行在 DOM 里；行高由 virtua 实测，估高与真高的差值由它改写滚动偏移吸收。这取代了原先「服务端分页 + `visibleMessageCount` 切片 + 懒挂载占位」三层各管一段、互相错拍的结构——现在「渲染哪些行」只有 `transcriptItems` 一个来源。视口外预渲染余量（`bufferSize`）是 1200px，不用 virtua 默认的 200px：消息行渲染重，iOS 惯性滑动由合成线程推进、一次能走几千 px，余量太小就会划进还没挂载的区域，露出一块空白。另外 virtua 的余量只作用于滚动前进侧——向下读时视口上侧是零余量，行一出视口就被卸载，回滚重读要在慢设备上花数秒重挂载重行。所以 `ChatMessagesPane` 再叠一层**读位保留窗口**：滚动回调里按 virtua 句柄把「当前读位 ±3 个视口」覆盖到的行下标经 `keepMounted` 并入挂载范围（250ms 节流，只推迟卸载不新增挂载），回滚重读时行还在 DOM 里，不再出现空白带。
- 视口行为归 `hooks/useTranscriptViewport`：贴底跟随、距顶两屏预取旧页、按下标跳转。底部留白（末行下方 12/16px，活动条可见时 48/56px）由该钩子按 `sm` 断点和活动条可见性统一计算，既作为 `ChatMessagesPane` 内层包装的 `paddingBottom`，也作为 `scrollToIndex(..., { align: 'end', offset })` 的 `offset` 计入贴底距离；virtua 只量滚动容器内容盒，留白若只放在包装 padding 里，`align: 'end'` 会把末行停在浮动活动条背后。留白变化时若仍贴底会重新对齐，用户上滑查看历史时不会抢位。**只有用户输入能解除贴底**：滚到底部的任何 scroll 都会贴底，离开底部的 scroll 只有落在用户最近一次滚动输入（pane 内的 touchmove/wheel/pointerdown/滚动键，500ms 内，连续滚动续期以覆盖触摸惯性）之后才算数；按住的指针手势（滚动条拖拽）在松开前始终算用户输入，不受 500ms 窗口限制——拖拽的 scroll 自身不带任何可续期的输入事件。scroll 事件晚一帧才到，运行中会话回放时这一帧里又插进新行，旧位置会被误读成“用户上滑”，手机上表现为打开会话停在中间。它不做任何位置补偿——补偿是 virtua 的职责，业务层再补一次只会打架。前插旧页的那一次提交带 `shift`，请求发出时置位、请求结束且该次提交渲染后复位（只按行数复位会在空页时卡住，把下一次追加误当历史）。
- **滚动容器不能被内联 `overflow` 锁死**：virtua 在 iOS 上应用行高修正前，会先把滚动容器瞬时写成 `overflow-y: hidden`，下一个宏任务还原。这次写入不幂等——还原前再应用一次修正，`hidden` 就永久留下，浏览器从此拒绝触摸滚动，程序化滚动不受影响。`ChatMessagesPane` 用 MutationObserver 盯着容器的 `style`：内联 `overflow-y` 为 `hidden` 时隔一个宏任务复查，仍在就清掉。`tests/chatMessagesPaneScrollLock.test.tsx` 用真实 virtua 守着这条路径。
- 搜索跳转按 `searchTargetLocator.ts` 在**分组后的行**上解析命中下标（-1 即确定性放弃），再交给 `scrollToIndex` 居中；不再需要渲染窗口，也不再有 DOM 查找和多段定时器。分组会折叠工具行、丢弃隐藏行，所以消息下标与行下标不是一回事，定位必须在行空间做。
- **引用回复复用搜索跳转找源回复**：`SearchTarget` 有 `quote/quotedAt` 变体，定位器在行上按「整引命中 → 时间早于引用回合优先 → 分片覆盖率兜底」匹配，quote 命不中不回退最近时间戳。已加载页上存在**确定源**（整引且早于引用回合）时跳过 `limit:null` 全量拉取；quote 目标的搜索列表额外合并 side questions（store 重推导后合并，不经渲染 memo）。跨会话的引用点击把跳转请求存进 `quoteReply.ts` 的 pending jump（60s TTL、单槽），目标会话的 `selectedSession` 效果打开时消费。引用本身是普通 markdown blockquote，不进草稿存储之外的状态；来源只记录在归属链接的 `/session/<id>` href 里。
- 工具卡片按 toolId upsert，服务端把引擎的流式参数增量累积成稳定快照再发。
- `transcript/Markdown.tsx` 对明确的图片链接使用统一图片查看器；本地图片引用按 `useSignedMedia` 的视口规则先批量申请签名探测存在性，明确不存在或不可读的引用渲染为不可点的普通文字，可点引用点击后才加载图片字节。`MarkdownWorkspaceContext` 携带消息所属项目与会话记录的运行工作树；相对路径按工作树根和项目根两处候选探测，工作树命中优先，工作树路径仍由后端既有工作树白名单校验，绝对路径复用 Markdown 图片的读取规则。Markdown 语法树转换只为正文及独立行内代码中的明确图片地址和文件路径补充链接（路径要求含分隔符或带扩展名，含空格的必须路径锚定，纯文本不猜测），跳过代码块、公式和既有链接，不改消息原文。其他工作区文件路径（Markdown 链接与行内代码）经 `usePathExists` 挂载时调用 file-tree 的批量存在性接口探测：命中时返回类型（`file` / `directory`），目录仅限当前项目根内可浏览（无权限或项目外目录返回 403 退回不可点普通文字），可读文件在编辑器打开、项目内目录无论末尾是否带 `/` 均切到文件树展开；指向服务器本机端口（而页面自身不在那台机器上）的链接改走独立 HTTPS 预览域（拦截新窗口时可点备用链接），机制与安全边界见 [overview.md](./overview.md#认证与安全边界)；其余按普通外链新标签打开。
- 虚拟化与滚动的硬约束见 [frontend.md](./frontend.md) 的性能守则；端到端闸门是 `scripts/perf/chat-scroll-up-stability.mjs`，它断言屏幕上的行走了多远，而不是 `scrollTop` 变了多少。

## 输入框的 token 计数

输入框只显示**上下文占用**：`status/token_budget` 帧（或历史页带回的 `tokenUsage`）里的 `used` 与 `total`，即最近一次请求的 prompt 加输出。`/cost` 详情另外读 `cumulativeUsage`（会话累计），两处口径不能互换，契约在 [providers.md](./providers.md#token-用量口径)。

**读数带会话归属。** `useChatSessionState` 把读数存成 `{ sessionId, budget }`，只有 `sessionId` 等于当前查看会话时才交给渲染。实时帧、历史页的 `tokenUsage`、切换会话时的 `/token-usage` 补拉三条写入路径都走这个归属：用户在慢链路上切走后，上一个会话迟到的响应仍落进它自己的 slot，但不会顶掉新会话的读数，也不会让新会话显示旧数字。空读数（无窗口且无用量）不会保留任何跨会话的旧值。

展示位置：所有断点共用一条用量状态行（`ComposerUsageStatusLine`），常驻于输入框与底部工具行之间：通栏进度条兼作输入框分隔线（渲染该行时 footer 在所有断点去掉 border-t），右对齐数字（如 198K / 1.0M），70% 起变琥珀、90% 起变红。进入 token 明细（/cost）的入口在所有断点统一为工具行里的常驻图标按钮（ActivityIcon）；2026-12-21 起桌面数字 chip（`TokenUsageSummary`）已移除。附件、斜杠命令、压缩上下文（受 `supportsCompaction` 门控）与清空上下文（受 `supportsContextClearing` 门控）在桌面与移动端统一收纳在底栏左侧的「＋」菜单（`ComposerOverflowMenu`）中。

按钮值只在「切换会话」「一轮结束」「页面回到前台」时刷新：手机休眠或标签页后台化期间收不到 `token_budget`，回到前台由 `useChatSessionState` 的 `visibilitychange` 监听补拉一次；WebSocket 重连走既有的历史尾页刷新，历史页同样带回上下文快照。`/cost` 的返回只覆盖上下文三项，不会把累计量写进按钮。输入区右上角另有「清空输入文字」按钮（`.composer-corner-action`），仅清草稿文字，与「＋」菜单中的「清空上下文」互不混淆。

## 扩展检查单

| 要做什么 | 改哪里 |
| --- | --- |
| 新增服务端 → 客户端事件 | `server/shared/types.ts` 的 `ServerEventKind` + 引擎归一化层产出 + store 路由表 `SERVER_EVENT_ROUTES` 加一行（时间线状态；需要应用反应时在 `useChatRealtimeHandlers` 的指令 switch 加副作用）+ 更新本文 |
| 新增客户端 → 服务端帧 | `chat-websocket.service.ts` 的消息类型 switch；需要鉴权/限流语义时看 `resolveSendTarget` 的模式 |
| 新增工具卡片渲染 | `src/modules/chat/tools/configs/toolConfigs.ts` 注册（配置驱动，**禁止散落条件分支**），复杂内容加 ContentRenderer；见 `src/modules/chat/tools/README.md`。工具别名/展示分类/命令提取/各引擎路径与改动字段的读取统一在 `toolTaxonomy.ts`，别再拷贝名单。引擎原生工具名（agy、opencode）只需在别名表登记一行：`getToolConfig` 先找原名配置，找不到就用规范名的配置；只有输入或结果形状确实不同才单独注册。自研受管 MCP（`cloudcli-bot` / `cloudcli-execution` / `cloudcli-scheduled-tasks` / `cloudcli-browser`）的可读标题、来源徽章、用途描述与语义入参摘要统一注册在 `src/modules/chat/tools/configs/managedMcpTools.ts`，同时喂给 `ToolRenderer`、`ToolGroupContainer` 与 `PermissionRequestsBanner`（`PermissionRequestsBanner` 另为非 MCP 工具展示目标操作摘要与跨工作区标识徽章）；Antigravity 的 `call_mcp_tool` 经 `unwrapAntigravityMcpCall` 展开参数、输出与托管标题，并将 `bot_profile_propose` 渲染为提案卡；`bot_profile_propose` 在 `ToolRenderer` 中渲染为内联审批卡 `BotProfileProposalCard`（严格只读提案，仅服务端返回 `status: 'proposed'` 无错误时才允许应用；点击「应用」经单次 `PUT /api/bots/:botId` 原子写库、清理待确认人设阻塞项并自动收起为单行已应用回执，按服务端 `proposalId` 与 `soulPrompt + suggestedGoals + suggestedWakeupNote` 完整指纹持久化已应用态，确保保留原人设仅更新目标的新提案卡不会被误折叠，并接通「继续微调」、Claude 的「立即 `/clear`」与其他引擎的「开启新对话生效」）；Bot 回合结束及服务端推送 `bots_changed` 网关帧（后台空闲整理完成、工作区 Markdown 文件变化或记忆/工作台变更）时自动派发 `BOTS_CHANGED_EVENT` 实时刷新已打开的工作台与记忆账本 |
| 新增权限相关能力 | 引擎 runtime 的 `permissions` 网关 → 矩阵自动推导 `supportsPermissionRequests` → 前端按矩阵渲染 |
| 新增由能力矩阵驱动的 UI 差异 | 静态能力进 `provider-capabilities.catalog.ts`，前端只读矩阵、不写 provider 分支：`supportsCompaction` 决定 `/compact` 是否出现，`supportsNativeScheduling` 决定定时任务表单是否提示"引擎自带会话内调度"。提问卡（`AskUserQuestionPanel`）文案与引擎无关，用 `chat:misc.*` 中性串 |
| 改历史分页 | `src/modules/chat/utils/sessionMessagePagination.ts` + store 的序列化测试（`sessionTimelineSequences.test.ts`）必须跟着改 |

## 重连缓存的容量

时间线重放只按当前历史页内唯一的「引擎 + 行键」合并助手正文。历史页是不可变快照：刷新或分页必须替换数组，不能原地增删，否则行键索引会失效。

例如一个工具返回一张内嵌截图，writer 广播的是图片资源引用，registry 不保留图片正文。registry 同时限制单条事件、单个运行和所有运行的缓存字节数，并保留条数限制。预算常量以 `chat-run-registry.service.ts` 为准；字节数按序列化消息计费，与 Node 实际堆占用不同。

**会话活动有两种忙。** 运行中的回合，和已提交但引擎还没起回合的等待。引擎是唯一知道排队输入有没有被取走的一方，所以服务端把"在等引擎"和"引擎在跑自己的汇报回合"作为标志带在 `running-sessions` 载荷里，页面据此把等待和干活分开显示：等待时标签是"排队中——等引擎空闲"，停止按钮说明它取消的是排队中的消息。

这个状态不只靠轮询。引擎接管回合和开始跑它的时刻，运行时都发一帧活动状态（`status` 帧的 `activityState`），页面立刻改标签；编排派发/续跑启动 Worker 回合时，服务端也会立即广播 `local_exec_<runId>` 用户提示词帧（非空白 prompt）与 `vol_exec_status_<runId>` 活动状态帧（`{ queued: false, reporting: false }`），不依赖前端乐观气泡或新 `chat_subscribed`；`running-sessions` 的 5 秒轮询只负责断线重连后把状态补齐。

**两套受众各管各的。** 运行（round）的受众是这一轮开始时就在看的那些 socket：这一轮结束后才打开会话的标签页不接收这轮的迟到事件，它靠重放补上。会话通道的受众是订阅了这个会话的 socket：引擎在用户那一轮结束后还在发的事件走这条通道，订阅着的标签页都要收到。Codex 常驻引擎的自发汇报回合、OpenCode 后台 agent 的过程和它结束后引擎起的汇报回合都属于这一类。运行在跑、或会话还有后台工作时，socket 同时进两套受众。

单条超预算事件仍发给当前在线客户端，但不进入重放缓存。缓存不足时先裁掉较早会话的旧事件。每个会话记录最大的缺失序号，客户端订阅序号早于缺失位置时收到 `stale: true`，包括从零订阅、缓存已空和中间单条事件被跳过的情况。重放缓存与序号属于**会话**而不是某一次运行：新一轮只换运行记录，不换会话通道，这样引擎在回合结束后自发的汇报回合也有唯一序号、有受众、可重放。运行过期和测试清空释放对应字节账目。运行过期后，客户端序号落后于会话水位时仍标记缺口，避免断线期间完成的结果被漏掉。全局预算只约束 registry 的缓存，不代表整个服务进程的内存上限。


## 本机执行 MCP 的会话

execution 模块复用聊天运行登记和应用会话映射，外部派发的会话可在界面查看并处理审批。
`CLIENT_RESERVED_RUNTIME_OPTIONS` 拦截客户端传入的 `cwd`、`projectPath`、`residentBetweenTurns`、`suppressNotifications`、`sessionMcpServers`、`botSystemPrompt`、`botRunSource`、`botRunToken`、`onBeforeEngineLaunch` 与 `onUserInputPersisted`；普通聊天从会话行取 `worktree_path ?? project_path`。`dispatchRun` 与 `runDetachedChatTurn` 在收尾时结合 `sessions.provider_session_id` 绑定状态与运行时 `onUserInputPersisted` 上报返回 `userInputPersisted: boolean`，并在未落盘中止时通知 `BotSessionTurnPreparation.release` 回滚首轮热快照与当轮记忆去重键。Worker 手动续聊由执行内核返回任务的 `cwd` 和生效权限（客户端传了合法 `permissionMode` 时优先采纳并持久化），强制原生续跑，忽略客户端的工具授权覆盖。原生会话同步保留任务主项目和工作树根。消息级 fork（`Fork from here`）仅保留在助手回合末行（带 `forkingAnchorId` pending 禁用态），用户消息行不渲染该按钮；消息级与侧栏整会话 fork 的成功/失败反馈统一使用 `sonner` toast。
`runDetachedChatTurn` 通过统一的 `sessionMcpServers` 注入服务端动态 MCP（含 IM 渠道工具），并与已有 Bot 工具合并到会话动态 MCP 列表。消息正文不附带文件交付指令。详见 [IM 会话工具](./im-channels.md#im-会话工具mcpim)。
`runDetachedChatTurn` 支持可选 `residentBetweenTurns`（worker 传 `false` 避免挤占交互常驻池）、`suppressNotifications`（屏蔽常规完工/失败推送，但不屏蔽 `permission_request` 推送）、`botRunSource` / `botRunToken`（编排回调与定时任务走 Bot 单飞锁与按次唤醒上下文）与 `onBeforeEngineLaunch`（所有前置异步准备完成后、引擎接管前的同步启动许可消费）；`unattendedApprovalTimeoutMs`（无人值守回合的审批卡超时，超时自动拒绝并释放会话/Bot 锁）。
`setExecutionSessionHook` 由 `server/index.ts` 组合根注入（签名含可选 `requestedPermissionMode`），用户手动进入 Worker 会话续聊时由执行内核接管为 `manual_chat` run 并持按 `taskId` 的互斥锁；`setBotSessionTurnHook` 同样由组合根注入，使绑定 `bot_id` 的会话在入跑前完成单 Bot 互斥占位、权限上限钳制（同步钳制顶层 `skipPermissions` 与 `toolsSettings.skipPermissions`，防止旧偏好绕过默认审批）、交互指引（人设从工作区 `.bot/AGENTS.md` 读取（与项目根 `AGENTS.md` 分离），Claude/Codex/Antigravity/OpenCode 首次将纯静态 L0 冻结至 `sessions.bot_l0_snapshot` 经 `botSystemPrompt` 原生透传，`/clear` 后刷新；新会话及 `/clear` 后首轮为各家引擎按需附带含工作台、`.bot/MEMORY.md`、近三日 `.bot/episodes/` 与首句召回的轻量热快照信封，Claude/Codex/Antigravity/OpenCode 空记忆或真实 CLI `/` 斜杠命令首轮保持零包裹直通并将斜杠命令后的热快照顺延至首个真实提问，路由与文件路径提问正常携带热快照；交互续轮经零成本噪声门过滤短确认词与斜杠命令后，以 1200ms 硬超时按需检索尚未在本会话注入过且 `score >= 0.50` 的高置信度记忆包裹 `mode=recall` 信封，未命中保持零包裹）或唤醒上下文组装与会话级 `cloudcli-bot` MCP 注入，`ChatSessionWriter.send` 在出站时同步剥离实时回显用户行中的 `[CloudCLI Bot Context]` 信封为 `botContextBadge`，并对所有 MCP 工具结果执行与历史回放（`prepareTranscriptMessages`）一致的 `normalizeMcpToolResult` 解包（统一提取 `content` / 嵌套 `isError` / 结构化 `toolUseResult`），使 Codex 双层包装与其余引擎实时/历史契约一致；前端 `ChatInterface` 在 `selectedSession.botId` 非空时于消息区顶部挂载 `BotSessionBar`（身份徽章、权限上限、归档只读提示与一键恢复/删除、配置弹窗）并在右侧并排停靠 `BotMemoryPanel`（三标签：工作台只读议程观察窗与自主复查开关、长期记忆面板（含梦境整理/高危提案审阅、专题与冷归档、候选观察池晋升/忽略、检索与按 `opId` 撤销及重建索引）、动态时间线，详见 [bots.md](./bots.md#前端模块srcmodulesbots)；窄屏切抽屉），`useChatMessages` 与 `MessageComponent` 透传并渲染用户行上的 `botContextBadge`（区分 `interactive`、`wakeup` 与 `recall` 模式；剥离 `[CloudCLI Bot Context]` 信封时保留 `contextBody`，点击徽章可展开查看本轮实际注入的上下文正文，导出模式退回 `<details>`），同时 `ChatMessagesPane` 与 `TranscriptExportDocument` 按回合聚合 Bot 主动调用的只读记忆/知识库工具（`bot_memory_recall`、`bot_memory_read`、`bot_state_get`），经 `BotReplyAvatarHeader` 在 Bot 回复顶部头像/名称旁渲染对称的可点击查阅徽章（保留正文内原 MCP 工具折叠条）；任务状态变化经 `broadcastExecutionTasksChanged` 推送轻量 `execution_tasks_changed` 帧通知前端刷新（`SessionTimelineStore` 作为非时间线信号放行）；Bot 工作台/记忆后台整理与工作区文件变更同样经 `broadcastBotsChanged` 推送轻量 `bots_changed` 帧（`SessionTimelineStore` 路由动作 `none`，由 `useProjectsState` 转发为 `BOTS_CHANGED_EVENT`）；`ChatComposer` 在总控会话输入框上方挂载 `ExecutionTaskStrip`；`session_upserted` 与项目会话列表携带可选 `orchestrationParentSessionId`、`botId`、`imChannelType` 与 `scheduledJobId`，以支持侧栏跨引擎子会话折叠、Bot 归属识别及 IM/定时任务来源角标的零请求增量渲染。
执行模块等待引擎回合结束与后台工作收尾后，才向 `chatRunRegistry` 发送最终 complete；
MCP 客户端连接断开不关闭会话。运行记录与查询游标由 execution 模块保存。聊天工具卡把 `task_ack` 标为写操作，单条确认展示任务 ID。查询和确认的区别见 [任务执行与回调](./execution.md)。

## 聊天图片加载

聊天附件和本地图片的下载传递原始文件来源给工作区下载面板，保留项目与候选回退信息。预览时，聊天附件和本地 Markdown 图片通过共享的 `useSignedMedia` 申请短期签名 URL，由浏览器直接读取图片字节。引用解析保留所属项目；聊天绝对路径允许外部白名单读取被拒后回退到项目边界；旧附件允许全局资产缺失后回退到原项目文件。回退在后端完成，签名绑定实际解析结果。

图片接近视口才申请签名，相邻申请合并，同图复用有效票据，已有有效票据时挂载首帧直接出图；Markdown 图片在内存里记住原始尺寸，行被虚拟列表卸载再挂载时先占住原来的高度，机制见 [frontend.md](./frontend.md#图片直连与缓存)；同秒续签也产生不同地址。图片解码或传输失败最多自动续签一次，仍失败则显示错误并允许手动重试。放大和保存图片会按需续签。签名 URL 不进入消息持久化；上传前本地预览和导出嵌入图片保留原有数据形式。

助手消息也可以带 `images`，用于显示引擎生成的图片。这类消息可以没有文字，图片左对齐，和用户附件一样显示为固定大小的方形缩略图，完整缩放不裁切，点击打开统一查看器；用户附件右对齐并裁切填满。高度固定，所以这类图片不会让滚动位置变化。Markdown 导出写明图片数量，HTML 和 JSON 导出嵌入图片字节；导出文件里没有查看器，生成图片按阅读尺寸显示。

## 清空会话上下文（上游 #1787）

`POST /api/providers/sessions/:id/clear-context`（Claude、Codex 和 Antigravity，`supportsContextClearing` 能力位）把当前引擎会话记入
`superseded_provider_sessions`（`reason='context_cleared'`）并清掉会话行的引擎 id——下一条消息在同一个 app 会话里
开一个全新的引擎会话。旧段不删：`getClearedContextSegments` 读出各段，历史读取把它们拼成带
`contextCleared` 标记的分隔行（前端 MessageComponent 渲染为「上下文已清空」分隔条）。同步器在**项目准入之前**
检查 superseded 并补记转录路径（`recordSupersededTranscriptPath`），所以先清空、后被索引的文件也能回读。
Codex 优先按旧段的 JSONL 路径读取，路径缺失时按线程 ID 查找。Antigravity 按引擎会话 ID 读取。两者的旧消息 ID 都加上该段的引擎 ID，避免不同段的序号冲突。
`/clear` 内建命令与 composer「＋」菜单的清空上下文入口都走同一条客户端链：确认 → 调 API → 清 token 计数 → 重载历史；前端经 `sessionClearableContext` 精确门控 `canClearContext`，在无会话、路由未绑定、消息重编辑中、空会话以及会话末尾已是 `contextCleared` 分隔行时禁用菜单项并跳过冗余确认。

总控任务条通过聊天页已有会话导航打开 Worker 审批。任务条和面板分别按会话和项目重新挂载，防止上一范围内尚未完成的操作刷新当前列表。

手动 Worker 续聊绑定当前聊天轮次，`task_cancel` 只向该轮次发出停止请求。网关保留引擎终帧的退出结果，手动续聊的结算同时检查运行结果和后台活动。
终帧同时携带 `aborted: true` 和零退出码时，网关将该回合记为取消。

## 内置终端链路（`/shell`）

- **三级启动契约**：`shell-websocket.service.ts` 区分 `mode: 'interactive' | 'command' | 'agent'`（未携带 `mode` 的旧调用按 `isPlainShell` / `initialCommand` / `provider` 兼容归一化）。`interactive` 直接 spawn 本机可信交互式 Shell（POSIX 校验 `SHELL` 可执行常规文件后按 `/bin/zsh` → `/bin/bash` → `/bin/sh` 回退传 `['-i']`；Windows 探测 `pwsh.exe` 回退 `powershell.exe` 传 `['-NoLogo']`），以 PTY `cwd` 进入项目目录，不走 `-c`/`-Command` 包装、不拼接 `cd`、也不改写 `OPEN_URL:` 输出；`command` 与 `agent` 保留登录每次新建、`auth_url` 提取、Codex CLI 路径解析及 `--resume` 回退链。
- **服务端派生身份与重连复核**：`websocket-server.service.ts` 将 `AuthenticatedWebSocketRequest` 传入 `handleShellConnection`。无论新建或重连，服务端均先对目录做 `fs.statSync` + `fs.realpathSync` 校验（仅 `command` 模式允许缺失或空 `projectPath` 回退 `process.cwd()`；区分目录缺失 `ENOENT`/`ENOTDIR`/`ELOOP` 与权限异常 `EACCES`/`EPERM` 或临时 I/O 故障——仅在确认底层真实目录也已缺失时回收当前认证主体名下的残留 PTY，若仅历史软链别名被删而真实目录仍存在则仅剔除失效别名；临时文件系统或权限错误保留存活 PTY 并记录日志告警），再按 `principalKey::realCwd::mode`（`command` 附完整命令 SHA-256，`agent` 附 `provider::sessionId`）生成无歧义 PTY 键——同项目切换聊天会话或断网普通重连均复用同一 `interactive` PTY（保持存活子进程 PID 与手动 `cd` 后的内核工作目录，并在重连时按新客户端携带的校验后 `cols/rows` 立即同步 PTY 尺寸），跨用户、跨工作树与跨模式严格隔离。
- **连接所有权与退出帧**：`input` 与 `resize`（行列钳制 `1..500`）仅放行当前持有 `session.ws === ws` 的活跃连接，阻止已被重连顶替的旧 socket 串写；进程退出时除输出提示行外额外下发结构化 `{ type: 'exit', exitCode, signal }` 帧并移出存活表。

前端流式字幕和 ASR worker 的最终结果使用同一个分段拼接器，保持中英文交界处空格和标点一致。
