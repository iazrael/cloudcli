# Provider 架构与接入指南

Bot/IM 的跨端数据类型沿用 shared types 公共入口；完全一致的协议声明由 [shared/protocol](../../shared/protocol/) 唯一维护，Provider 内部会话记录与前端展示模型保持独立。
> 基准：1b556ce92 / 2027-01-01
> **核心文档**：改动 `server/modules/providers/**` 或 `server/shared/{types,interfaces}.ts` 时**必须同步更新本文**。
> 普通 bug 修复不动架构的不需要更新（提交时走 `--no-verify`，见 `AGENTS.md`）。
> 引用一律给"文件路径 + 符号名"，不用行号。

相关文档：[overview.md](./overview.md)（全景）· [chat.md](./chat.md)（运行时事件怎么流向前端）

## 可运行引擎与只读历史

跨 `/clear` 的历史按同一对话倒序分页：清除标记占一行，旧段仍参与总数、按文件状态验证缓存，但仅对本页返回行重写会话 ID 和编辑锚点。不可缓存或已变化的转录仍须读取；不要把热缓存收益当作冷读取收益。
Antigravity 历史按原生步骤顺序一次配对工具结果：普通结果归给最早的待完成普通调用，子代理回执单独处理；不要按工具名或步号合并多个结果。

五个可运行引擎：`claude | codex | opencode | zcode | antigravity`。`shared/protocol/chatEvents.ts` 区分持久化身份 `LLMProvider`（仍包含 `cursor`）与 `ActiveLLMProvider`。注册表 `server/modules/providers/provider.registry.ts` 以 `Record<ActiveLLMProvider, IProvider>` 组装五家实例。模型、能力、设置和启动发现遍历活跃注册表，不由历史记录推断。Bot/IM 的协调引擎约束见 `shared/protocol/capabilities.ts` 的 `BOT_COORDINATOR_PROVIDERS`。

**Cursor Agent 不再是可运行引擎。** 原有会话由应用记录的 provider 和 native ID 决定归属；`resolveHistoryReader('cursor')` 只暴露读取，不注册 runtime、模型、认证、CLI 更新或索引器。HTTP 的旧消息地址和分页不变；原生库缺失或损坏返回 `422 CURSOR_HISTORY_UNAVAILABLE`，不是“成功，零条消息”。旧客户端指定 Cursor 执行或修改引擎配置时，返回 `410 PROVIDER_RETIRED`，不改投其他引擎。去掉的是 Agent 支持，不删除用户的 SQLite/原始文件，不迁移历史、任务或配置。只有真正绑定原生 ID 的会话才读取对应转录；从未启动的草稿重启后仍为空历史。含退役历史的项目可软归档并恢复；不允许永久删除，以免连带删除只读原件。桌面端 Cursor 编辑器入口一并移除，历史列表使用通用归档图标、保留原引擎名称。普通项目 Shell 及 VS Code 入口不变。

每个可运行引擎由 `server/modules/providers/list/<name>/<name>.provider.ts` 组装各切面；Claude 保留 JavaScript runtime 适配器，其他四家使用 TypeScript。

## Codex CLI 来源

Codex 的聊天、认证状态里的版本探测和额度读取共用一个启动配置，由 `server/modules/providers/list/codex/codex-cli-path.ts` 的 `resolveCodexCliLaunchSpec` 解析：默认是仓库依赖锁定的 `@openai/codex`（`package.json` 版本即协议验证基准）；设置 `CODEX_CLI_PATH` 时改用运维指定的 CLI，脚本扩展名（`.js`/`.mjs`/`.cjs`）用 `process.execPath` 启动，其余直接启动。裸命令按 PATH 顺序查找，命中后用绝对路径探测和启动，避免切换工作目录后启动不同版本。覆盖值与内置版本做下限检查：探测失败或版本更旧时回退内置并写警告日志，避免静默降级到没验证过的旧协议；结果按覆盖值缓存在进程内，原地升级需重启服务生效。`provider-cli.service.ts` 在覆盖生效时把更新不可用原因报成 `external`，设置页据此显示"使用服务器上安装的 CLI"。

## Codex 会话驻留：一个应用会话一个 app-server 进程

`codex-session-manager.ts` 按应用会话 id 持有驻留的 `codex app-server` 进程：同一会话的下一轮沿用同一个进程和同一个原生线程，不再每轮重启进程、重新加载历史。进程代次在宿主生命周期内单调递增，删除记录后重开也不会复用旧代次。旧进程的迟到回调只能清理自己那一条。初始化失败走统一销毁入口；初始化中关闭会话后，迟到的连接或线程应答不能重新登记进程。

**提交路径是引擎的线程队列，不是 `turn/start`。** 活跃回合上的第二次 `turn/start` 不会新建回合，而是把输入并进正在跑的那一回合——引擎自发汇报时，用户消息就会被汇报回合吞掉。线程队列没有这个问题：`thread/queue/add` 写入输入，引擎忙时拒绝启动（`thread already has an active or pending turn`），闲时把队列排空，每条输入单独起一个回合。引擎并不总是自己排空：回合被 `turn/interrupt` 打断后，它扣住队列里的每条输入，直到客户端用 `thread/queue/start` 点名启动（codex-cli 0.166.0、0.177.1、0.180.0 实测：打断后入队的输入仍被扣住，`thread/queue/start` 一调就开跑）。所以本轮输入还在队列里、而线程没有在跑的回合时（提交之后，或线程上别的回合结束时），管理模块就调 `thread/queue/start` 启动它；没被扣住的线程在回 `thread/queue/add` 之前就取走了输入，不会发这次调用；被扣住的线程手动启动一轮之后恢复自己排空。线程上有别的回合时引擎拒绝启动，本轮接着排队，等那个回合结束再试。用户在启动请求途中按停止，停止先等启动结果：输入已被取走就等它的回合播报出来再打断，不去撤回一条已不在队列里的输入。本轮设置先经 `thread/settings/update` 写进线程（模型、推理强度、工作目录、沙箱、审批策略），再写队列。这几个队列方法是 experimental 方法，连接必须声明 `experimentalApi` 能力。

**一个原生线程同时只允许一个进程写入。** 引擎对已被占用的线程拒绝 `thread/resume`（`already has an active writer`），`thread/fork` 与 `thread/turns/list` 仍然可用。因此：替换进程（一次性进程接续、线程变化）必须等旧进程真正退出，新进程才能恢复同一个线程；读取线程历史时，遇到被占用的线程直接列举，不再尝试接管它。

**原生工具结果使用一次性进程。** 包内队列只接收用户输入，`turn/start.toolOutput` 仍会吸收进活跃回合。任务接续先检查完整活动状态：有初始化、回合、待判定事件、后台代理、汇报或审批时返回忙，持久投递队列稍后再试。管理模块在替换进程前再次同步检查活动状态；空闲时关闭旧驻留，创建一次性进程恢复同一原生线程。普通运行在准备输入时显式预留所属进程，提交与最终释放都核对进程代次。一次性借用从创建到释放都独占会话，普通聊天不能复用它，资源回收也不能淘汰它。原生工具结果只允许在这种进程提交；回合结束或失败时按进程代次释放。下一条普通消息另开驻留进程恢复同一线程。代价是每次结果接续需要进程启动与线程恢复；接续回复所启动的原生子代理也随一次性进程结束。

**辅助线程借用不进对话。** `borrowCodexAuxiliaryThread` 在同一个驻留进程上再开一条线程借给调用方（会话标题生成用它）。`thread/start` 一律带 `ephemeral: true`：引擎不落盘、不进线程列表，同步器也不会把它捞成会话。借用不改会话级回调；这条线程的事件和引擎请求只交给借用者，不进回合、不算引擎自发回合，页面不会因此显示忙碌；借用者没给请求处理器时，请求按不支持拒绝，不会落成对话里的审批卡。借用句柄返回 `startResult`，供调用方在发起模型请求前核验实际沙箱和权限档；句柄提供 `call`、`release`，不提供 `close()`。`call` 采用允许列表：全局只读配置与模型目录；辅助线程只提交或中断回合、退订和读取；跨线程只允许读取或命名同一驻留进程的正式线程。线程操作必须提供唯一的标准 `threadId`，不接受别名。辅助事件或请求处理器失败时只通知该借用者，后续事件留在辅助线程，借用者仍能中断和退订；正式聊天继续使用原进程。启动请求发出前就登记活动，借用期间进程算有活动，不被空闲回收、容量淘汰或归档；进程关闭时先通知借用者，句柄随之失效；`release` 只做登记注销，中断自己的回合和退订由借用者在释放前完成。管理模块按 `threadSource` 识别自己创建的临时线程，未指定来源时使用 `cloudcli_auxiliary`，标题使用 `thread_title`。启动应答回来前的公告暂存，成功借用登记后移除；全部并发启动请求结束后，未被借用者接管的线程会收到限时 `thread/unsubscribe`。启动 RPC 超时后才到的公告也走同样的收尾路径。退订只停止订阅，不承诺立即从引擎的已加载线程表移除。线程 id 同时从顶层 `threadId` 和 `thread.id` 读，别的线程的 `thread/started` 不会被当成本会话的事件。

**沙箱在协议里有两种形状，不能混用。** 线程取模式字符串（`workspace-write` / `danger-full-access`），回合取按 `type` 标记的策略对象（`workspaceWrite` / `dangerFullAccess` 加 `networkAccess`）。把策略对象发给 `thread/start` 会被引擎静默忽略，用户选的权限模式和实际生效的就不一致了。

**回合归属靠队列消费判定。** 引擎消费排队输入**早于**它报出该输入产生的回合，并以 `thread/queue/changed` 通知。宿主因此在队列项消失时"武装"本轮，此后第一个 `turn/started` 就是本轮的回合；引擎自己起的回合不消费任何队列项，永远算引擎工作，不会结束用户这一轮。归属未定的事件按回合分别暂存，确认后再按序投递；“最后一个”由通知顺序决定，不取异步队列查询的完成顺序。缓冲汇报与实时汇报共用生命周期登记，已缓冲的终态也会释放活动状态——引擎可以在用户输入还在排队时自己起一个汇报回合，两个回合不能共用一个暂存位。引擎按顺序起回合，所以只有最后那个待判定的回合可能是本轮的回合。

队列的读有四种结果：本轮已消耗（武装）、仍在队列（引擎自己起的回合）、读不出来（归属无法判定，本轮按状态不明结束，不无限等待）、本轮已经结束（什么都不做）。读不出来和本轮已结束必须分开，否则用户刚按停止就会收到一条"无法判断是哪个回合回答了这条消息"的错误。

**回收**：归档、空闲回收和容量淘汰使用同一个活动判断，覆盖初始化、运行时准备窗口预留、前台回合、待判定回合、后台代理、汇报、辅助线程借用与未回答的引擎请求。全部会话都在工作时明确报容量不足，不杀活跃会话来接另一条消息。空闲期限与容量默认值以管理模块为准，分别由 `CLOUDCLI_CODEX_RESIDENT_IDLE_MS` 和 `CLOUDCLI_CODEX_RESIDENT_MAX` 覆盖。进程关闭时它带的桥接凭证立即作废（凭证由管理模块持有，复用进程不会把作废的责任换给别人），它跑的 agent 也随进程一起结算为停止。驻留记录绑定可信用户与原生线程：换了用户、编辑重发换了线程，或调用方传 `nativeThreadId: null` 要求开新线程（并发共享同一次 `null` 启动的借用除外），旧进程都不能复用。

**一轮结束后的停止**：用户这一轮已结束、进程里还有 agent 或引擎自发的汇报回合时，`abort` 按归档的方式关闭会话的驻留进程和它名下的辅助进程，agent 随进程结算为停止，下一条消息在新进程里续接线程。上一次停止还在等引擎确认中断时，再按停止返回 false，不把优雅中断升级成关进程。协议里没有单停一个 agent 的请求；agent 卡在引擎的网络重试里、自己那一轮一直不结束时，停止按钮是唯一的出口。既没有 agent 也没有汇报回合时，`abort` 返回 false。

引擎自发回合的审批属于会话而不是某一轮：下一轮结束不能把它撤掉，进程关闭才撤。会话通道和回合通道都把用户决定转换成原生审批响应。请求必须先等对应原生回合的待判定事件处理完成，才能选择审批通道；用户输入仍在排队时，引擎汇报的审批仍归会话。撤销排队输入只在引擎确认删除时成功；无法确认时强制关闭所属进程，运行结果保持状态不明，提示用户核对执行结果和仍可能存活的独立任务。已开始回合的中断被拒绝或终态等待超过管理模块期限时同样处理；同一停止共享操作，真实终态撤掉该回合的强退计时器。归档或删除期间的准入检查在运行时入口，不只挡驻留路径的提交。驻留默认开启，`CLOUDCLI_CODEX_RESIDENT=0` 退回短连接：每轮自己开连接、自己 `turn/start`、结束即关。

**会话活动带"在等引擎"这一档。** 引擎是唯一知道排队输入有没有被取走的一方，所以宿主不猜：管理模块报出本轮是否还在队列里、引擎是否在跑自己的汇报回合，运行时切面经 `getSessionActivity` 交给网关，`running-sessions` 载荷带出这两个标志，页面据此把"正在回复"改成"排队中——等引擎空闲"，停止按钮也说明它取消的是排队中的消息。运行时在提交之后和引擎起回合时各发一帧活动状态，页面不用等下一次轮询。运行中会话轮询按聊天运行或登记的 agent 列出会话，所以最后一个 agent 结束后才开始的汇报回合，由 `listBackgroundWork()` 以空任务列表补上（`listCodexReportingOnlySessions`：引擎回合在跑、用户这一轮不在），否则汇报写进一个页面显示为空闲的会话。这类条目不带 `startedAt`，计时取网关保留的上一轮开始时刻。

**驻留进程满了退回短连接。** 驻留进程有数量上限，超限时管理模块报容量不足；这一轮退回短连接跑完，而不是让发送失败——常驻是优化，不是发送的前提。

**停止要等引擎确认。** 撤销排队输入只有引擎确认删除才算成功；确认不了（引擎可能已经跑了）就强退该会话的进程并保留"状态不明"。停止接口等这个确认回来才回成功，页面不会先显示成功再补一条错误。

**会话生命周期**：运行时切面回答四个问题——会话还有没有工作（`hasSessionWork`）、先关掉准入再确认（`closeSessionAdmission`）、释放会话占着的资源（`releaseSession`；provider 可在此强终止进程——Claude 在 SDK 短宽限后 abort，调用方须先确认会话无工作）、动作做完后重新开准入（`openSessionAdmission`）。归档与删除走同一套：手动操作遇到还有工作的会话直接报冲突（`SESSION_HAS_ACTIVE_WORK`），空闲会话先关准入、确认无活动、释放资源、再落库，最后重新开准入（删掉的会话不再开）；自动归档逐个会话按同样的顺序处理，跳过还有工作的会话而不是失败。宿主退出时统一关掉所有驻留进程。

**引擎自发的回合走会话通道**：引擎为汇报后台结果自己起的回合不属于用户那一轮，它的事件经 `chatRunRegistry` 的会话通道发出（见 chat.md 的会话通道），由装配层注入的发布入口交给网关编号和投递；运行时自己不向浏览器发包。

**Codex 主对话的思考摘要。** 驻留会话在入队前通过 `thread/settings/update` 请求自动摘要，短连接在 `turn/start` 中传入同样的 `summary: "auto"`。模型可能不返回摘要。只有推理条目包含可见文字时，CloudCLI 才显示思考消息。

Codex 历史读取与实时消息共享条目解析器；旧 session 模块仍支持原有的深路径导入，引用提取和统一 diff 重建委托同一份实现，不再维护两套规则。

Codex 没有引擎标题时，会话同步器从滚动日志末尾按 64 KiB 窗口逆向查找最近的有效完成消息。跨窗口的记录按字节边界完整读取；若遇到超长行或文件在读取中发生变化，则退回原有的完整扫描。标题不按路径缓存，原地改写或截断不会复用旧值。单文件监听只查当前会话最后一次引擎改名，采用同样的尾部窗口与完整索引回退；批量扫描仍只构造一次完整索引供所有会话共用。

**回合中途提问与插话。** `request_user_input_async` 让模型在不结束回合的情况下提问：工具立即返回 `{"accepted":true}`，提问作为 `agentMessage`（`delivery: "async"` + `questions[{title, options}]`）下发，正文是引擎自己拼的「标题 + 选项行」。`codex-thread-items.ts` 的两个读取器（rollout 与 app-server 字段名相同）把问题收进 `agent_message.questions`，id 取官方客户端回信信封里的 `questionItemId`（`JSON.stringify(["request_user_input_async", <消息项 id>, <问题下标>])`）；只在正文与引擎拼法完全一致时剥掉选项行，对不上就保留原文（与官方 TUI 一致：元数据与正文分歧就不再修饰）。用户消息是官方应答信封（`<send_user_message_question_reply>` 包 `[{answer, question, questionItemId}]`，单对象或数组都可）时解析成 `answeredQuestions`、正文换成回答本身；信封不完整或前后有别的文字时按普通文字处理。运行时的 `steer` 用 `turn/steer`（`expectedTurnId` 前置条件）把消息写进在途回合，常驻进程经会话管理器在它自己的连接上调用并校验进程代次，短连接用本轮连接；无在途回合、回合已终态或引擎拒绝都返回 false，消息由网关回退成普通发送。发送（`chat.send` 的 `answeredQuestions` 选项）与插话两个方向都由服务端把答案包成官方信封再交引擎，前端只见到友好文本与结构化答案。

**常驻进程的宿主任务凭证走窄桥接**：常驻进程活过发起它的那一轮，进程环境里的每轮能力令牌会一直有效，所以常驻进程带的是一枚窄桥接凭证（绑定用户、应用会话与进程代次）。桥接凭证本身没有任何任务权限：MCP 把引擎自己的调用身份（`tools/call` 元数据里的 `callId`、`threadId` 与 `x-codex-turn-metadata.turn_id`）交给宿主，宿主只接受它确实观测到的那次引擎调用，并用那一轮的能力执行任务。调用快照包含进程代次、原生线程、回合、调用 id、工具名和参数摘要；JSON 对象键序不影响摘要，数组顺序保留。回调必须命中同一快照，登记幂等按原生调用身份决定，HTTP 或 stdio 请求序号不决定任务身份。重复事件不能改写既有快照，原生事件校验失败只关闭所属会话。旧轮次、别的线程、参数被替换、引擎没报过的调用一律拒绝；启用全局 API Key 时常驻进程不接触该 Key，桥接入口挂在通用 API Key 中间件之前并自行鉴权。任务续接开关关着时，每轮没有能力令牌，引擎调用不会登记；桥接入口先查开关，直接返回 `TASK_CONTINUATIONS_DISABLED`（409），不等待观测。MCP 把宿主错误体里 `error.code` 与说明原样带给模型。

## ZCode 空闲会话回收

CloudCLI 通过 `session/subscribe` 持续接收后台事件，ZCode 自带的回收池会跳过这些订阅。Provider 每 5 分钟检查一次，空闲满 30 分钟或归档时尝试 `session/releaseUnderDirectory`。它会释放整个目录树中的运行时，所以同目录或子目录还有未到期会话、未发送首条消息的新会话、运行中的对话、活跃旁问（`hasActiveZCodeSideQuestionForParent`）、后台任务、子代理或待处理交互时都要等。引擎也会检查是否忙碌。释放时创建、恢复和分叉会等待请求结束。只清理引擎确认释放的会话，保留历史和 ID 映射，下次发送走 `session/resume`。当调用方传入 `strictPermissionMode: true`（如 IM 远程钳制回合）时，`configureSessionMode` 跳过缓存直推 `session/setMode`，失败即 Fail-Closed 抛错而不吞错留在原模式。

## Codex 自动标题

例如用户完成“排查重复文字”的一轮聊天后，`codex-runtime.provider.ts` 将应用会话、原生线程、进程代次和模型目录交给 `codexSessionTitleService`，不等待命名完成。任务先读原生名称；已有名称只同步，没有名称才生成。新线程使用本轮首句，旧线程经历史切面按应用会话 id 读取最早的真实用户文字。

服务在进程内串行处理，同目标合并，从入队起计算总截止时间。资格检查覆盖开关、名称锁、归档、分支和线程映射。模型选择保留原生线程的实际提供方；满足账号和目录条件时使用 Luna，否则使用实际聊天模型。认证、模型配置、用户级 MCP、Codex 技能与历史目录统一经 `getCodexHome` 读取引擎的 `CODEX_HOME`，工作区内的配置目录保持工作区规则。

`codex-thread-title.ts` 从管理模块借独立的临时线程，关闭工具、MCP、技能、hooks、项目说明及其他扩展，清空动态能力入口，核对实际只读沙箱。只处理自己线程和回合的最终结构化输出。管理模块保留释放后晚到的启动应答清理责任，只中断标题回合，再退订；正式聊天进程继续使用。短连接成功后，管理模块创建临时工作进程，读写目标的名称但不恢复正式线程；工作进程不携带宿主任务凭证，不占普通驻留容量，完成后关闭。容量回退的正式聊天按短连接提交和清理。

标题生成后先复读原生名称，再经 `thread/name/set` 保存；应答不明时读回确认。`sessionsDb.applyAutomaticSessionName` 用条件更新再次核对资格，只改名称。随后通过 websocket 模块的 barrel 发送 `metadataOnly` 广播，不修改消息、活跃时间和项目归属。原生名称保存与本地写入不是事务，跨客户端读写竞争仍可能发生。失败日志使用 `[CodexTitle]`，只记录会话 id、原生线程 id、阶段和错误码。

```mermaid
flowchart TD
  A[正常用户回合成功] --> B[串行任务与资格检查]
  B --> C{已有原生名?}
  C -->|有| F[条件更新本地名称]
  C -->|无| D[临时只读线程生成标题]
  D --> E[复查资格与原生名称后保存]
  E --> F
  F --> G[metadataOnly 广播]
```

开关接口为 `GET /api/providers/codex/session-titles/settings` 与 `PUT /api/providers/codex/session-titles/settings`（请求体仅含 `{"enabled": boolean}`，默认开启，持久保存于应用数据库；Antigravity 同构开关为 `/api/providers/antigravity/session-titles/settings`）。历史设计背景见 [引擎 · Codex（存档汇总）](../archive/引擎-Codex_2026-12-25.md)。验证使用 providers 模块的标题客户端、任务服务和 runtime 测试，以及 `scripts/probe/codex-title-service.probe.ts` 的隔离引擎探针；探针支持可控模型、真实账号与临时工作进程路径。

## 账户页按需查询

CLI 更新由 `provider-cli.service.ts` 管理。Antigravity 使用与会话相同的可执行路径运行 `update`，不查 npm。更新前等待初次版本探测，结束后清空路径与版本缓存，重新解析并等待探测结果。ZCode 由用户按原安装方式更新。托管模式优先，所有引擎均由平台管理。

`GET /api/providers/:provider/auth/details` 通过 `IProviderAuth.getAccountDetails` 返回可选的 `email`、`plan` 和 `expiresAt`（毫秒时间戳）。HTTP 响应禁止缓存。每个智能体在服务进程内仅保留当前账号的成功详情 24 小时，并合并并发请求。Antigravity 按凭据代次区分，无法确认代次时不缓存。Codex 按凭据路径、邮箱和账号 ID 区分。退出登录或检测到账号变化时丢弃旧结果，查询失败或不支持时返回空对象，不改变登录判断。Antigravity 从 `agy login --status` 的登录确认行提取邮箱，沿用引擎路径和数据目录，超时五秒。Codex 使用 `account/rateLimits/read` 的主额度 `planType`，绕过额度缓存，查询前后的登录方式和邮箱必须一致。

## Antigravity 原生模型和账户

- 以 agy 1.6.4 实测的 ACP 能力为准。主聊天和旁问由 `AntigravityAcpModelConfig` 读取 `configOptions`，依次用 `session/set_config_option` 选择 `model` 和新模型公布的 `thought_level`。回执与广播按到达顺序生效，首条提示词发出前复核。模型或档位未获确认就结束本轮。旧版引擎缺少选择器时不能指定模型。
- `AntigravityProviderModels` 在临时数据目录启动无提示词的 ACP 会话，逐个切换模型查询各自档位，关闭后回收目录。成功结果缓存五分钟并经 `createAppConfigAntigravityCatalogStore` 持久化到 `app_config`（`antigravity_acp_model_catalog_v1`）；服务重启后首次查询立即返回上次成功目录并在后台异步刷新，临时探测失败时保留最近一次健康目录而非塌回默认占位（无历史成功记录时仅提供引擎默认项，`clearCache()` 同时清空内存与持久化记录）。常驻聊天单独读取 `GET /api/providers/:provider/sessions/:sessionId/models`，仅查询现有句柄，合并自定义目录并遵循仅自定义选项。没有句柄返回 `models: null`。
- **Antigravity MCP 与 Skills**：`AntigravityMcpProvider` 主写项目级 `.agents/mcp_config.json`（兼容读取旧 `.gemini/mcp_config.json` / `mcp_config.json` / `.antigravity/mcp_config.json` 及 0 字节空文件），HTTP 服务器读写 `serverUrl`（兼容读 `url`），编辑保存时保留 CLI 自有字段（`disabled`、`cwd`、工具白名单等）；由于 `agy acp` 仅自启用户级 MCP 而不拉起项目级配置（agy 1.6.7 实测确认），正常 ACP 回合（`disableMcp !== true`）经 `listAcpProjectServers` 从工作目录向上溯源至 git root（近层覆盖远层、`disabled: true` 屏蔽上层）合并注入 `session/new` / `session/load` 的 `mcpServers`（运行时动态桥如 `cloudcli-bot` 同名优先）。`AntigravitySkillsProvider` 异步查询 `agy plugin list --json` 发现已启用插件的 `skills/`，沿 git root 上溯 `.agents/.agent/_agents/_agent` 项目技能目录，并汇总 `~/.gemini/config/skills`、`~/.gemini/skills`、`<dataRoot>/skills`、`~/.agents/skills` 四个用户根（全局安装仍落 `~/.gemini/config/skills`）。
- 设置页复用正常会话握手结果，按引擎路径、数据目录和凭据文件代次或 macOS 钥匙串修改时间隔离。匹配时成功状态保留五分钟，失败证据保留十五秒。套餐只读 `_meta.antigravity.tier.name`，从最后一次取得套餐起保留 24 小时（`tierExpiresAt`）。同一账号的临时错误或缺少套餐的握手既不覆盖也不续期，明确要求登录时清除。无法识别凭据代次时只报告本地状态。额度由 `agy usage --json` 返回。

## Antigravity 自动标题

Antigravity 引擎写入 `conversation_summaries.db` 的原生标题多为英文。`antigravity-session-title.ts` 封装独立的 `generateAntigravitySessionTitle`，复用 `runEphemeralAgentPrompt` 的 `antigravity-oneshot` 通道（关闭 MCP、不驻留、不入侧栏、结束后清理临时存储），选择 `gemini-helium` 和独立的 `low` 档位生成简洁中文单行标题。`antigravitySessionTitleService`（`services/antigravity-session-title.service.ts`）对外提供 `generateTitle`、进程内串行 `enqueue` 与持久化开关（`GET/PUT /api/providers/antigravity/session-titles/settings`，默认开启）。

正常用户回合在首条提示词通过模型校验并发出后，只要该会话尚未尝试过本地自动命名（`sessions.auto_title_status IS NULL`），`antigravity-runtime.provider.ts` 即立即异步提交命名任务与主回合并行执行，并在回合成功结束时保留一次去重兜底（首轮因中断或重启漏触发时，下一回合补跑那唯一一次）；`unattended` 与 `suppressNotifications` 回合不入队以避免递归。任务核对开关、模型可用性、状态、名称锁、归档、分支、Bot 归属与原生会话映射后，经统一入口 `sessionsDb.applySessionTitle`（`source='ai'`）原子写入本地名称（同时持久化 `auto_title_status='generated'`）并发送 `metadataOnly` 广播；从入队起 30 秒内未完成（含排队超时）或生成失败时，记录 `[AntigravityTitle]` 日志并持久化 `auto_title_status='failed'`（后续回合不再重试），同时只读查一次 agy `conversation_summaries.db` 以 `source='engine'` 立即回填已有原生标题（不受同步器水位限制）。`AntigravitySessionSynchronizer.deriveSessionName` 直接将引擎 `title` 标为 `source='engine'`，不再依赖 `titleModelAvailable` 或 `auto_title_status` 抑制同步——中文标题落地前原生 `engine` 标题可先展示，落地为 `ai` 后任何同步或异步竞态均被统一优先级（`placeholder < content < engine < ai < engine_user < user`）原子拒绝。

## Codex 异步任务结果续开（Task Continuation）

Codex app-server（0.159.2+）在协议层面支持脱离父回合的工具结果续开。当长耗时后台任务在宿主完成且原聊天处于空闲时，`codex-runtime.provider.ts` 在新连接上执行 `thread/resume`，并在 `turn/start` 中直接传入：
```json
{
  "threadId": "<thread_id>",
  "input": [],
  "toolOutput": {
    "name": "cloudcli_task_result",
    "output": "<JSON 任务完成报告>"
  }
}
```
引擎以工具结果为契机唤醒新回合汇报。`codex-thread-items.ts` 只把名称为 `cloudcli_task_result` 的孤立 `FunctionCallOutput` / `functionCallOutput` 归一化为纯说明性质的 `status_note`，不生成缺失前置调用的残缺工具卡，也不伪造用户提问。其他工具的输出不会被误认成异步任务通知。其他引擎（Claude 等）保持其原生的输入流保持机制，第一版异步任务外部接续由 Codex 首发支持。

**宿主任务的任务条卡片与停止**：`cloudcli_task_run` 的命令跑在宿主起的独立 worker 里，引擎不知道它，所以卡片由宿主出。任务模块的 `task-host-cards.service.ts` 列出卡片：状态为 `running`、没有记录异常、且 worker 心跳新鲜的任务，才画一张 `Bash` 卡。心跳是任务目录里的 `worker.alive`：worker 在启动命令前写好、运行中每 5 秒刷新一次修改时间，超过 60 秒没刷新就当 worker 已死；卡片 id 和停止句柄都是任务 id。装配层通过 `setCodexHostTaskSource` 把列表和停止交给 Codex 运行时：运行时的任务条列表是引擎 agent 在前、宿主任务在后，所有任务条帧（包括进程回收时结算 agent 的那一帧）都由同一个函数组装、带全量，agent 的帧不会抹掉宿主卡；`stopBackgroundTask` 转给宿主。任务开始、结束、worker 异常退出或从磁盘补录结果时，任务模块通知装配层，由它在会话通道上重发整张任务条。

宿主任务不算引擎后台工作，不进 `listBackgroundWork`：续接派发、排队消息和定时消息都不等它，任务 A 的汇报不会被还在跑的任务 B 挡住。只剩宿主任务时，Codex 运行时回答 `queuesInput: false`（可直接发消息）和 `canInterrupt: false`（没有引擎运行可取消，只按卡片逐个停）；还有 agent 或引擎自发汇报时沿用引擎原规则。

停止走任务目录，不走信号：宿主只对显示着卡片的任务受理，在任务目录里建空文件 `stop`；worker 每 500 毫秒查一次，看到后对自己连接上的命令发 `command/exec/terminate`（实测会连同子进程一起结束，`command/exec` 随即以 137 返回）。terminate 失败（比如命令还没在 app-server 登记）时每 500 毫秒重试，20 次仍失败就关闭这条连接，app-server 退出时带走命令。被停下的命令记为 `cancelled`；结果进入任务记录前（实时回调和磁盘恢复两条路径），任务目录里有宿主写的 `stop` 请求的 `cancelled` 结果会先取消续接通知，卡片随结果收掉、不续开汇报轮。别处报来的 `cancelled`（没有 `stop` 请求）照常汇报。worker 按退出码判定：停止后命令以非 0 结束记 `cancelled`（停止前已经自行失败的命令也会这样记），以 0 结束记 `completed` 并照常汇报（包括捕获终止信号后以 0 退出的命令）。terminate 重试用尽、只能关连接时，结果同样记 `cancelled`，但写明停止未确认、命令可能还在运行（关连接只结束 app-server，不保证它起的命令一起退出）。宿主在线时 worker 退出会立刻收卡；宿主离线期间 worker 死掉，重启后最多再显示 60 秒旧卡，这期间点中止会被受理但没人执行。用文件和心跳，是为了宿主重启后照样能停、能判断 worker 死活，不依赖 pid，也就不会被复用了 pid 的别的进程骗过。升级前起的任务没有心跳，不显示卡片。

## Claude SDK 环境

运行时向 SDK 透传宿主环境，默认设置 `CLAUDE_CODE_ARTIFACT=1`，宿主显式值优先。后台等待上限继续由运行时设置；Artifact 工具沿用现有工具权限和引擎配置，环境默认值不替代工具可用性的实际核验。

当用户选择模型 `default` 时，运行时和旁问 fork 经 `claude-configured-model.provider.ts` 读取配置的默认模型（配置文件顺位：`remote-settings.json` > 系统 `managed-settings.json` > 项目 `.claude/settings.local.json` > `.claude/settings.json` > 用户 `settings.json`；字段优先级与 CLI 一致：任意配置中的 `env.ANTHROPIC_MODEL` > 继承环境变量 `ANTHROPIC_MODEL` > 任意配置中的 `model`，且仅在解析值为非 `'default'` 时生效），避免显式 `--model default` 跳过网关自定义模型配置；其他明确选择的模型保持原样。

模型目录与自定义模型列表经 `claude-settings-file.service.ts` 与 `claude-model-restrictions.service.ts` 读取 Claude CLI 的 `availableModels`、`availableModelsMatch` 与 `deniedModels`（仅 `remote-settings.json`、系统 `managed-settings.json` 与用户 `settings.json`；默认只取最高优先级含策略的托管源，`managedSourcesBehavior: "merge"` 时合并；模型名解析同时兼容 Claude 4+ 与 Claude 3.x ID 格式），并经 `IProviderModels.readModelFilter` 同步过滤用户自定义模型（受限模型新增/改名时返回 `403 MODEL_RESTRICTED`，已存记录保留待限制解除后恢复展示）。

工具结果中的内联图片优先由 `compactProviderPayload` 转为 `/api/assets/images/inline-*` 引用；其余编码载荷（如非图片 base64、`source.data`、`file.base64`、含 media type 的块内 `data` 以及任意长 `data:` URL）在 `omitEncodedData` 与 `truncateNestedOutput` 中统一替换为 `[<mediaType|encoded> data omitted: <KB> KB]` 短注释，避免直播流和历史卡片传输 base64 原文。

## Claude 转录记录边界

Claude JSONL 同时保存真实对话和模型请求诊断快照。例如，`api-request-blob` 的 `message.role` 可以是 `user`，正文也可以完整复制原提问。快照不代表用户又发送了一次消息。

`server/shared/utils.ts` 的 `isClaudeConversationRecord` 只认顶层 `type` 与 `message.role` 相符的 `user`、`assistant` 记录。主历史、普通消息归一化、工具结果配对、后台通知、子代理活动和搜索共用这个判定。诊断快照不能生成消息身份、消耗压缩摘要标记，也不能改写工具结果或子代理状态。判定不要求 UUID，合法实时事件仍由各自明确的类型分支处理。

`ClaudeSessionsProvider` 的历史读取器另行保留 `last-prompt`、`progress`、`system`、`attachment` 和 `queue-operation`，分别供恢复分支、压缩边界和后台通知使用。`system/local_command`（如 `/usage`）同样归一化为 `isLocalCommandStdout` 助手文本行并与直播合成行共用 `${baseId}_0` 身份。JSONL 读取（`readJsonlRecords`、`buildLookupMap`、`extractFirstValidJsonlData`、Codex 历史/子代理、Antigravity 转录与会话搜索）统一经 `readNewlineDelimitedLines` 仅按 `\n`/`\r\n`/独立 `\r` 切行，保留 U+2028/U+2029。整个转录不能只筛成普通对话。用户真实发送两次相同正文时，两条记录都保留；输入边界不按正文去重。

### 历史增量读取

历史读取有两层缓存。`sessionHistoryCache` 存整理好的历史页，转录一追加就失效；它下面的 `claude-transcript-cache.ts` 存每份转录已解析的内容，刷新时只解析新追加的行，主转录和子代理转录都走这一层。例如，一个会话的转录合计 650 MB，每次刷新都从头解析要 7 秒、产生数百 MB 垃圾，内存会顶到 PM2 上限，宿主连同在跑的任务一起被杀；增量读取只要约 0.2 秒。

- 缓存的行由所有读取方共用，改写前必须先复制（`copyLaunchRow`）。
- `sessionHistoryCache` 在文件变化后先经 `takeCurrentHistory` 释放旧缓存再加载新副本，避免长会话刷新时两份完整历史同时驻留内存。
- `FetchHistoryOptions.deferSubagentTimelines` 与 `IProviderSessions.attachSubagentTimelines` 将子代理时间线读取推迟到分页之后：`sessionsService` 缓存整份不含子代理时间线的历史，仅对实际返回的当前页（含 `/clear` 旧段中落在本页的卡片）按分段批量挂载子代理步骤，避免打开单页时遍历会话的全部子代理转录或重复查库。
- 缓存只保留压缩后的内容。`compactProviderPayload` 把图片换成文件引用，包括 `toolUseResult.file.base64` 里的第二份；截短的文字经 `detachFromSource` 复制，否则 V8 的切片会让原文一直留在内存里。
- 子代理只保留最近 `MAX_TRANSMITTED_SUBAGENT_ACTIVITIES` 条活动和总数。
- `readJsonlIncrementally` 续读前核对文件标识、大小、修改时间和已读过的字节，任一不符就从头读。文件没变时直接返回上次的状态。已读部分不超过 16 MB 时每次增长都全量比对摘要（只读不解析）；更大的文件持续增长时每 30 秒全量比对一次，其间只比对末尾 256 字节。

## 服务重启中断提示

`session-work-tracker.service.ts` 把正在回复或有后台工作的会话记进 `session_work` 表，工作结束就删掉。轮次开始、结束和后台任务快照经过 `chatRunRegistry` 时同步落库（`setWorkChangeListener`），每 2 秒的轮询只补没有事件的变化。轮次的记录是确定的；后台工作和引擎自发轮次可能在下次轮询前就已结束，记 `certain = 0`，提示改为“可能已中断”。服务启动时仍在表里的，就是上次被重启打断的会话：记下 `interrupted_at`，`sessionsService` 读历史时在那个时间点插入一行 `task_notification`（`taskNotices.serverRestarted`）。自己分页的引擎只多取与提示条数相同的行，不读全量。这对所有引擎生效。用户自己终端里的 Claude CLI 不受宿主重启影响，不登记。

## Claude 后台任务生命周期

`list/claude/claude-background-work.ts` 是后台执行记录和输入框任务卡片的共同归属者。调用刚发出时先记录待确认任务，`task_started` 将引擎任务 id 关联到工具调用 id；CLI 自己转入后台的主线程调用（超过超时的前台 `Bash`）调用里没有后台标记，在 `task_started` 时按任务信息补出卡片，否则订阅确认和任务条帧会报"有等待、无卡片"，页面把后台阶段画成回复进行中；完成通知、终态更新和工具失败都收掉同一条记录，并立即广播当前列表。子代理内部启动的任务保留停止句柄，但不进入父会话的卡片列表。`TaskCreate` 只写待办项，不属于后台执行。

卡片身份使用启动工具调用的 id，独立停止使用引擎任务 id。停止句柄既可以由任务启动事件提供，也可以由工具的结构化返回提供；收到句柄时替换并广播卡片快照，实时流和订阅确认使用同一投影。没有停止句柄的等待项只能通过会话取消结束驻留进程，不能把工具调用 id 传给引擎的停止任务接口。

`ScheduleWakeup` 按工具返回的 `scheduledFor` 等待：成功重排替换旧唤醒，失败保留旧唤醒，停止或循环到期取消待唤醒记录。计时器只移除到期的等待卡片，不关闭 Claude 输入流；唤醒后的回复仍需运行。`CronCreate` 按返回的任务 id 关联，成功 `CronDelete` 只移除对应任务。定时任务和没有返回 `scheduledFor` 的唤醒不会发出完成事件，它们在发起回合之后的下一个回合结束时一并收掉，循环定时任务也不会一直占着会话。

主轮结束时，尚未完成的执行任务、子代理内部任务和待唤醒任务共同决定是否保持输入流打开。后台任务切面的 `isPending` 还包含卡片清理后的汇报回复阶段，供消息排队和重连使用。只有主线程自己发起的任务正常结束才进入汇报回复阶段；子代理内部任务、引擎自启任务和被停止的任务都不会触发回复，也不会让会话进入等待。没有实现 `isPending` 的引擎（如 Codex）不会在订阅确认里报告后台等待，因为它们不广播能解除等待的状态帧。任务完成后的回复轮结束，进程转入空闲常驻（见下文）；后台工作一直不汇报时，进程最多驻留到连续 24 小时没有任何消息（默认值，`CLOUDCLI_CLAUDE_BG_WAIT_CEILING_MS` 可调，0 表示不限），每条消息和每次续轮都会清零计时；取消标记绑定具体引擎实例，等待中止返回后只移除仍由该实例持有的会话。旧运行被新运行接替后，其迟到事件和退出清理都不得修改新运行的任务状态，新运行负责广播当前列表。

取消分两种，判断依据是取消时本轮回复是否已经结束。回复还在进行、且本轮起的后台工作没跑完时，`abortClaudeSDKSession` 只调用 `interrupt()`，不关输入流、不移除会话，和 CLI 里按 Esc 一样只打断这一轮。实测（agent SDK 驱动 claude CLI）：`interrupt()` 后 CLI 立即发出 `subtype: error_during_execution` 的 `result`；此前后台启动的 Bash 继续运行，结束时照常发 `task_notification`，CLI 再自己跑一轮汇报；后台 agent 则由 CLI 当场停掉并发 `task_notification stopped`，卡片随之收掉。CloudCLI 这边额外杀掉后台工作的只有关闭输入流，所以只打断回合时不关。运行循环收到这条被打断的 `result` 时清掉取消标记、视为本轮已结束，之后进入普通的驻留流程。回复已结束、只剩后台工作或汇报回复时取消，仍然中断并关闭输入流，并放弃进程：interrupt 最多等 3 秒（`FULL_STOP_INTERRUPT_WAIT_MS`），随后 abort 本轮的查询控制器，SDK 在自己的短宽限后强杀 CLI，不再等它花数分钟自行收尾后台工作。`killed` 与 `stopped` 一样没有回复回合，是最后一批挂起任务时由停止路径直接收掉。

后台工作挂着进程时，会话的下一轮不起新进程，而是写进同一个输入流（`continueOnHeldProcess` → 驻留运行的 `continueTurn`）。实测：同一个 CLI 进程能接着收消息，每条成为一轮，各有自己的 `init` 和 `result`；后台 Bash 活过这些轮次；回合中写入的消息会并进当前这一轮。拥有进程的那次 `queryClaudeSDK` 继续跑消息循环，把按轮次计的状态（writer、`turnCompleteSent`、空闲重发判定、会话名）换绑到新一轮，新一轮的 `result` 到达时只给它发 `complete`，续轮那次调用的 promise 随之兑现；进程结束时兑现所有还在等的续轮。CLI 正在自己跑汇报轮时到达的一轮，等那一轮的 `result` 之后再写入，不并进汇报轮。模型、权限模式、效果档位变了，先调 `setModel` / `setPermissionMode` / `applyFlagSettings({ effortLevel })` 再写入；三者都实测下一轮即生效（档位是在 API 前放日志代理看请求体的 `output_config.effort` 核实的，中途下发能盖过启动参数 `--effort`；换到不分档位的 haiku 后 CLI 自己不再发档位）。进出 plan 模式只切权限模式，`canUseTool` 读的 `allowedTools` 随之增减 plan 模式放行的工具。切换超过 10 秒或被拒时，仍有后台执行或汇报回复就返回 `PROVIDER_INPUT_DEFERRED`，保留原进程和排队消息；没有后台工作才允许新开进程。仍要起新进程的情况：启动时定死的选项（`heldProcessCompatibilityKey`：工作目录、用户的工具许可、MCP、ultracode 设置等）变了；编辑重发、从头重来；离开进程启动时所在的 plan 模式（启动参数已放行那批工具，中途收不回）；打开跳过权限（实测 CLI 拒绝把未带 `--dangerously-skip-permissions` 启动的进程切到 `bypassPermissions`）；**从跳过权限降级**（已带 `bypassPermissions` 启动的驻留进程在后续回合要求 `default`/`acceptEdits` 等非 bypass 模式时拒绝复用并新开进程，保证 IM 等降权回合 Fail-Closed）；进程带 `--effort` 启动而这一轮回到默认档位（`effortLevel: null` 只会回落到启动参数）。这些情况遇到尚未完成的后台工作时同样等待，不能为了发消息自动停止后台任务；后台执行和汇报回复结束后才允许按接替逻辑新开进程。用户停掉回复后、被打断的一轮还没出 `result` 时发来的一轮，也等那条 `result` 之后写入；一轮已交给驻留进程但还没写入时用户点停止，只撤回这一轮，进程、汇报轮和后台工作都不动。驻留进程的 `result.modelUsage` 是整个进程累计的数，令牌预算只在没有逐条助手用量时才读它。Claude 的任务条帧和订阅确认带 `backgroundWorkQueuesInput: true`，页面先保留排队卡。运行时通过 `supportsInputAcceptance` 声明可安全尝试续轮：设置切换结束后调用可信的 `onBeforeInputAccepted` 原子领取仍未修改的排队消息；消息被修改或删除时放弃旧快照，不提交输入。SDK 从输入流消费完本轮消息后调用 `onInputAccepted`，网关才广播已发送。这个确认表示 SDK 已消费输入，不保证远端模型已经开始回复。

**空闲常驻**：没有后台工作的一轮结束后，进程同样留下来接下一轮，走上面同一条续轮通道。例子：用户在一个 18MB 的会话里连发三条，第一轮新开进程续接整份记录；第二、三轮直接写进这个进程，不再新开进程、不再续接（实测经 runtime 走真实 CLI，第二、三轮到首条回复 3.4 秒和 2.5 秒，关掉常驻时是 44.9 秒和 57.1 秒，接口本身波动很大，量级可信、秒数不准）。`result` 时没有后台工作、没有待写入的下一轮，运行时进入空闲常驻：输入流不关，起空闲计时，登记进空闲进程表，并让拥有进程的那次 `queryClaudeSDK` 立即返回——调用方无事可等，`touchSession` 也不会拖到进程退出才执行。空闲常驻不发后台任务条、不算会话在忙；`getClaudeSDKSessionStartTime` 此时返回 null，历史读取把没汇报的后台 agent 读作已停止（空闲即没有后台工作，不可能还有 agent 在跑）；进程离开空闲接下一轮时，起始时间改为这一刻，之前各轮发起的 agent 照旧读作已停止。空闲进程自己退出（被杀、内存不足）不算任何一轮失败：只记日志，不给上一轮发错误、不推送运行失败。离开空闲常驻的路有五条：下一轮写入（或 CLI 自己起一轮，以 `system/init` 为准）；空闲计时到期；空闲进程数超过上限，最久没用的被关；下一轮不能续用，新进程按接替逻辑结束它；会话归档、删除或宿主关机。空闲时长与上限默认 10 分钟、4 个，由 `CLOUDCLI_CLAUDE_RESIDENT_IDLE_MS`、`CLOUDCLI_CLAUDE_RESIDENT_MAX` 覆盖，前者设为 0 即回到每轮退出；一个常驻进程连同它拉起的 MCP 子进程约 700MB；只有带 `residentBetweenTurns` 的调用方（聊天网关）会常驻，一次性调用方照旧每轮退出；只有空闲进程计入上限，为后台工作留着的进程不计入、不被淘汰。空闲重发（`pendingIdleResend`）的那一轮不常驻，进程照旧退出后在新进程上重发。

常驻拉长了进程寿命，续用判断多了两条。第一条是配置：续用前比较 `readClaudeConfigFingerprint` 读到的修改时间（用户级与项目级的 settings、CLAUDE.md、`.mcp.json`、已装插件清单，工作目录往上每一级的 CLAUDE.md 与 CLAUDE.local.md，skills / commands / agents / rules 目录往下一层，含每个技能的 `SKILL.md`），任何一个变了，下一轮新开进程——实测空闲期间写入的 CLAUDE.md 常驻进程看不到，新进程能看到。只约束空闲常驻的进程：为后台工作留着的进程不看指纹，不会因为改了 CLAUDE.md 杀掉后台工作。更深一层的文件和 `@path` 引入的文件看不出来，要等空闲到期。第二条是别的进程接着聊了同一会话：进入空闲时记下记录文件（`context.resolveTranscriptPath`，即会话行的 `jsonl_path`）的字节长度，续用前读之后新增的行，出现本进程没在流上报过 uuid 的 `user` / `assistant` 行，或出现 `continued-in`（终端把会话转去了后台任务），就放弃续用、关掉旧进程、新开进程续接。依据：实测空闲进程不往记录里写任何东西；终端 `claude -p --resume` 把整轮追加在同一个文件末尾，`entrypoint` 同样是 `sdk-ts`，不能按写入方区分；本进程写的助手行 uuid 都在流上出现过，自己的提示词行在回合开始时就已写入、早于记下的长度。实测脚本是 `scripts/probe/claude-resident.probe.mjs`（引擎行为）与 `scripts/probe/claude-resident-runtime.probe.ts`（经 runtime 的耗时对比）。

生命周期切面与 Codex 一致：`hasSessionWork` 在回复进行中、有后台工作或汇报回复、有已交接未写入的一轮时为真，空闲常驻为假；`closeSessionAdmission` 之后 `queryClaudeSDK` 直接回错误和 `complete`，不起进程；`releaseSession` 关掉会话的进程；宿主关机时 `closeClaudeResidentSessions` 关掉全部 Claude 进程。

```mermaid
flowchart LR
  A[工具调用] --> B[记录待确认任务]
  B --> C[关联引擎任务或唤醒时间]
  C --> D[完成、失败、中止或唤醒到期]
  D --> E[移除对应记录并广播卡片列表]
  E --> F[后续回复轮结束]
  F --> G{仍有待执行任务？}
  G -->|有| H[保持输入流]
  G -->|没有| I[释放输入流]
```

## 子 agent 卡片：可运行引擎的共同约定

一条 `tool_use` 只有工具名等于 `Agent` 时才是子 agent 卡片，前端只认这一个名字（常量 `SUBAGENT_TOOL_NAME`，定义在 `shared/protocol/subagent.ts`，前后端 import 同一份）。`Task` 只指任务清单类工具（`TaskCreate`、`TaskUpdate`、`manage_task`）。各家引擎派 agent 的原生形态不同，适配器在边界把它翻成两样东西，前端零引擎分支：

1. 一条工具名为 `Agent` 的 `tool_use` 行。历史读取和实时流用同一个构造函数生成，所以刷新后重建出的就是直播画过的那张卡。
2. 状态：历史行上挂 `subagent`（`SubagentInfo`），实时流用 `task_status` 事件按 `toolUseId` 折回这张卡。

每张卡必须有结算的那一刻。引擎给得出结束信号就用它；给不出，适配器在能确定"不会再有消息"的时刻（轮次结束、进程退出、会话丢失）把它结算成 `stopped`，前端显示为 "no result"。

| 引擎 | 原生形态 | 适配层做什么 | 结算点 |
| --- | --- | --- | --- |
| Claude | `Agent` 工具；老记录里叫 `Task` | 历史与实时共用 `canonicalClaudeSubagentToolName`，把老名字 `Task` 翻成 `Agent`；`claude-background-work.ts` 认两个名字；历史按调用结果里的 `agentId` 挂 `subagent` 和子时间线 | 同步 agent 用调用结果；后台 agent 用 SDK 的任务通知；进程没了、或进程空闲常驻时读作 `stopped` |
| ZCode | `Agent` 工具，名字原样透传 | 引擎在父会话上发 `subagent_spawned` / `subagent_stopped`，翻成 `task_status`；历史读 agent 旁车 `cli/agents/<父会话>/<agentId>/metadata.json`，`Agent` 行按自己结果里的 `agentId:` 一行（引擎重建历史用的同一条正则）认领旁车，结果里没有时才按旁车的 `parentToolUseId` 回落，因为引擎复活 agent 会把这个字段改写成 SendMessage 的调用 id；再按旁车里的 `childSessionId` 读子会话的消息行（与父会话同一个归一化器）作子时间线，条数上限 `MAX_TRANSMITTED_SUBAGENT_ACTIVITIES`，`activityCount` 报总数 | `subagent_stopped`（`completed` / `failed` / `stopped`）；引擎进程死掉（`SESSION_LOST_METHOD`）时对登记簿里每个 agent 补发 `stopped`；旁车里仍写 `running` 的，只有登记簿里还有该 agent 才算运行中，否则读作 `stopped` |
| Codex | `SubAgentActivity` 或 `CollabAgentToolCall` 派发回执 | 活动记录生成 `Agent` 行；派发回执按接收者线程关联原卡片；同一 agent 的开始与结束靠线程 id 配对 | agent 自己线程的 `turn/completed` 按回合状态结算（`completed` / `failed` 带错误原因 / `interrupted` 读作 `stopped`），父线程的 `completed` / `interrupted` 活动也结算；被父线程再次叫醒的 agent 由它线程的 `turn/started` 回到原卡片继续 `running`；短连接的 app-server 随每一轮结束被杀，轮次结束时仍登记的 agent 一律结算为 `stopped`；历史与实时同口径：`completed` 活动在案就读作 `completed`（它的 FINAL_ANSWER 可能缺失或是读不出的加密消息），否则 `interrupted` 活动和 `turn_aborted` 都读作 `stopped`，父线程没有结束记录的 agent 只有登记簿里还有它才算 `running`，否则按它自己 rollout 末轮的结局读（`task_complete` 带 `error` 为 `failed`、不带为 `completed`，`turn_aborted` 为 `stopped`），末轮没有结局读作 `stopped` |
| OpenCode | `subagent` 工具，输入 `{agent, description, prompt, sessionID?}`，结果 metadata 带子会话 id | 实时翻译器和历史读取共用 `opencode-subagent.ts`：名字翻成 `Agent`，`agent` 翻成 `subagent_type`；历史有子会话 id 时读子会话的 `session_message` 作子时间线 | 前台调用看工具自身的状态（`completed` / `error`）；运行结束时翻译器对没等到结果的调用补 `stopped`；历史里停在 `pending` / `running` 的调用，只有所属会话还没进入 idle 才算运行中，否则读作 `stopped`。`background: true` 的调用立即以 `completed` 返回、metadata 仍是 `running`，这只表示已启动：结果看引擎在 agent 结束时写进父会话的合成通知（`completed` / `cancelled`→`stopped` / 其余→`failed`），还没有通知时运行时登记簿里有它就是 `running`，否则是 `stopped`（见下文 OpenCode 的后台工作） |
| Antigravity | `invoke_subagent`，一次调用派 N 个 agent | 一次调用拆成 N 条 `Agent` 行，`toolId` 为 `<调用 id>:<conversation_id>`，每个 agent 一张卡，卡头的描述取提示词首行（不是角色名，否则会显示 "角色 / 角色"）；实时取 `step_type: "subagent"` 的 DONE 步骤，历史取规划条目里的角色与提示词、再从下一步的回执文本取 `conversationId`；子时间线读 agent 自己的 transcript | agy 在所有 agent 汇报完之后才给出 `result`。实时在 `result` 到达时、历史在读取时，用同一个判定 `judgeAntigravityAgent`：父会话里有该 agent 的汇报（`sender=<conversationId>`）即 `completed`；否则读 agent 自己的 transcript 的最后一条有效行：`ERROR_MESSAGE` 为 `failed`，不再请求工具的规划回复为 `completed`，其余（工具未返回、没有 transcript）为 `stopped`。进程退出或中止时一律 `stopped`。回执步骤还没写入时，历史采用运行时登记簿里同一次调用的 conversationId 和 `running` 状态，刷新前后是同一批卡 |

`agent` part 在 OpenCode 里是用户在提示框里 @ 某个 agent 的标记（提示文本已含这段 @ 文字），不是派发，所以不画成卡片。

Codex、ZCode、Antigravity、OpenCode 共用 `shared/background-work/background-work-registry.ts`（`BackgroundWorkRegistry`）：按应用会话 id 登记仍在跑的后台工作（agent；ZCode 和 OpenCode 还有放到后台的命令）。运行时切面的 `listBackgroundWork()`（返回 `SessionBackgroundWork[]`）直接读它，供运行中会话轮询给活动指示和侧栏使用；历史读取用 `has` 区分"进程还活着的 agent"和"进程已死、永远等不到结束记录的 agent"。输入框上方的后台任务条也从它来：各家的 `backgroundTasks.list` 都返回 `listStripTasks(会话)`，供订阅确认恢复；登记簿每次增减后，运行时用 `createBackgroundTasksStatusMessage` 广播完整列表（清空时发空列表，否则任务条不会消失）。`taskType` 为 `local_bash` 的登记项在任务条上叫 `Bash`（命令），其余叫 `Agent`。只有调用方给 `listStripTasks` 传了停止句柄的登记项才带 `taskId`，任务条只给带 `taskId` 的项逐个中止：Codex、ZCode、Antigravity 没有单独停一个 agent 的接口，不传；OpenCode 的 agent 能单独停（中断它的子会话），传子会话 id，命令不能停，不带。`clearSession` 返回被清掉的登记项，调用方据此给每张卡补发结算。每家各有一个模块级实例（`codex-background-work.ts`、`zcode-background-work.ts`、`antigravity-subagent.ts`、`opencode-background-work.ts`），因为同一进程里只有它们自己的引擎子进程能产生这些工作，登记簿里没有的工作不可能还在跑。`shared/background-work/task-status.ts` 的 `createTaskStatusMessage` 是 `task_status` 事件的唯一构造函数，`TaskUsage` 的三个字段都可缺省：引擎没上报的数字留空，不填 0。

**Codex 短连接**的进程模型决定了它的结算点（短连接的任务条只在轮次进行中出现，`settleOutstandingAgents` 清空登记簿时同时广播空列表，发在 `complete` 之前）：`queryCodex` 在轮次结束时 `connection.close()` 会杀掉 app-server，它派出的 agent 随之消失，完成事件永远到不了。所以 agent 只在轮次进行中被登记：活动记录在 `started` 时发卡、发 `task_status started`、按线程 id 登记；派发调用在完成回执确认接收者后发卡并登记，多接收者各用独立卡片；`completed` / `interrupted` 通过线程 id 找回登记项，发 `task_status`（完成 / 停止）并注销；找不到登记项（服务重启期间开始的 agent）就不发，因为没有卡片可收。短连接结束时对还登记着的 agent 逐个补发 `stopped` 并清空，且发在终态 `complete` 之前，页面不会看到轮次已结束而卡片还在转。`interacted` 是 agent 之间的往来，不画。

**ZCode** 的引擎进程比一轮对话活得久，后台 agent 在 `complete` 之后还在跑。一轮结束时运行时摘掉自己的监听器，若该会话还有登记在册的工作，就留下一个只认 subagent 生命周期事件的窄监听器（`subagentWatchers`），agent 迟到的 stop 由它转发并注销登记。后台命令（`Bash` 带 `run_in_background`，引擎在应答里报 `exec_*` 句柄）：结算时引擎注入 `<task-notification>` user 消息，但引擎把这类消息标为 providerContextOnly——只进模型上下文与会话存储，不发布任何会话事件（归一化器认领 `message.upserted` 的分支保留，作引擎将来改行为的兼容路径）。收卡靠对账：登记成功时按 app 会话武装结算对账器（15s 一拍，`ZCODE_BASH_RECONCILE_INTERVAL_MS` 可覆盖），对账器只读引擎 SQLite 存储（`zcode-bash-settle-reader.ts`，按标记文本预滤后用与归一化器同一解析函数严格解析），命中未收任务即按存储行 id 发 `task_notification` 帧（时间线即时出现通知行，刷新后由历史行接手、同一行 id 折成一行）、按句柄或调用 id 收卡、广播任务条；无未收卡即自停并同步调用 `bashWatchdog.clearSession` 清理该会话的看门狗状态。同一拍也驱动后台命令看门狗（`zcode-background-bash-watchdog.ts`）：命令总运行超过 `CLOUDCLI_ZCODE_BASH_MAX_RUNTIME_MS`（默认 1 小时）或输出（经 `v4/conversation/backgroundBashOutput` 读 8KB 输出尾）连续 `CLOUDCLI_ZCODE_BASH_STALL_MS`（默认 10 分钟）无变化，就发 `v4/command` 的 `cancelBackgroundWork`（`{workId}`，引擎对本地命令做进程组 SIGTERM→SIGKILL）硬取消，并本地按 taskId 先发合成 `task_notification`（`stopped`，summary 按 max-runtime/stall 分文案）帧再收卡——看门狗取消没有引擎结算消息可对账，收卡与时间线通知行都由适配器完成；发取消前和收卡前都核对该命令仍登记在册（同拍可能刚正常结算）；取消两分钟后重试一次，仍不退就告警放弃；两个预算设 0 分别关闭对应规则。命令没有宿主侧停止接口所以卡片不带停止句柄；对账广播的 `canInterrupt` 为 false（对齐窄监听器语义）。窄监听器和运行中监听器走同一个出口 `context.normalizeMessage`，子代理载荷里不带 `parentToolCallId` 的事件丢弃，因为没有卡片可落。下一轮开始时，`run()` 在第一个 await 之前就撤掉窄监听器、挂上本轮监听器，所以订阅、设模式、解析模型这三次异步等待期间到达的事件只进本轮的 writer；本轮在发出提示词之前不接受 `complete` / `error`，因为那时到达的终态只可能属于上一轮；发出之后也只认自己那一轮的终态，规则见下文「zcode 发送链路」。被新一轮取代的旧监听器在旧轮次的 100ms 轮询发现自己被取代之前，除引擎死亡通知外一律不转发。引擎死亡时，运行中监听器和窄监听器都调用 `settleAgentsOfLostEngine`，对登记簿里每项工作按各自 `taskType` 发 `stopped` 再清空。一轮结束后 `abort` 已经找不到运行可停（停止命令针对的是运行；引擎协议另有单停后台命令的 `cancelBackgroundWork`，适配器只把它用于看门狗取消，任务条仍不带停止句柄），所以窄监听器接手时会重发一次任务条并带 `canInterrupt: false`，`backgroundTasks.canInterrupt` 在订阅确认里给出同样的答案，页面不显示一个只会报 `ABORT_FAILED` 的停止按钮。引擎的失败 stop 不带 token 和工具调用总数，这两个字段在 `task_status.usage` 里直接缺省。引擎的协议流只放行正文/推理的 delta 和工具输入事件，`text_start`/`text_end` 这类段边界事件在交付前就被滤掉（引擎记 `zcode_protocol.session_event.filtered`），所以一段正文（一条助手消息）的边界只能靠行身份变化判定：引擎给每条助手消息不同的 `assistantMessageId`，归一化后就是该行的 `providerRowKey`。

ZCode 的 `SendMessage` 能把已结束的 agent 复活到后台。引擎把这次运行的生命周期事件、镜像工具事件和批准请求都挂在 SendMessage 的调用 id 上，而它自己的界面复用原来那张 agent 卡。CloudCLI 照此处理：`SendMessage` 行保持普通工具行；归一化器收到带 `resumed: true` 的 `subagent_spawned` 时，按 agentId 查引擎库里结果写着这个 agentId 的 `Agent` 调用（复活常在很多轮之后，中间可能重启过，所以查库不靠内存），记下“SendMessage 调用 → `Agent` 调用”，之后该会话里指向这个 SendMessage 的生命周期事件和镜像工具行都改写到原 `Agent` 调用，直到这次运行的 stop。这条映射不随回合结束清空。复活的 `started` 带 `resumed: true` 发给前端，前端据此让卡片重新运行（见 chat.md「子 agent 卡片只认 `Agent`」）。查不到 `Agent` 调用时不改写。

**ZCode 引擎自发回合**：引擎会在 CloudCLI 那一轮结束后自己继续干活——后台任务的通知会作为会话输入排进队列，上一轮一结束引擎就开新一轮；CloudCLI 那轮失败（例如撞上 `[1302]` 限流，`turn.failed` 收尾本轮）之后，引擎也会被后续通知叫醒接着干。这些回合不经过 `chatRunRegistry`，也不在后台工作登记簿里（子 agent 都结算完就没有登记项），所以页面看起来空闲、活动指示和侧栏都不亮，而时间线仍在长（sqlite 同步器照常把新消息同步进来）。为此运行时维护一份引擎回合登记表（`zcode-engine-turns.ts`）：协议路由新增一个全局会话事件观察者（`setSessionEventObserver`），它在会话监听器之前、且不受「本轮监听器已摘掉」影响，收到 `turn.started` 就登记（同一 `turnId` 重复公告保留最早时间），`turn.completed` / `turn.failed` 注销——信封 `turnId` 与登记不一致的是被抢占回合的迟到终态，不动；会话丢失、`session.closed` 注销该会话，引擎对该会话两小时没有任何事件也按结束处理（每条会话事件都续期，所以只看静默、不看回合跑了多久；漏掉终态时不会把发送永久卡住），引擎整体崩溃时路由再发一条不带会话 id 的丢失通知、整表清空（没有监听器的会话也在表里）。运行时的 `listEngineTurns()` 读这份登记表，`sessions.service.listRunningSessions()` 把引擎会话 id 经 `provider_session_id` 映射回应用会话后补一条 `canInterrupt: false` 的条目（停止命令针对运行，这里没有运行可停），已有的 run / 后台工作 / Claude CLI 条目优先。前端不改：条目进处理中映射后，活动条照常显示并按事件时间算已用时长，输入框排队。局限：事件只在引擎订阅存在时到达，服务重启后要等该会话下一轮开始（或用户发一条消息）才会重新出现。

**OpenCode** 的服务进程比一轮对话活得久，`subagent` 和 `shell` 都能带 `background: true` 调用，工作在回合结束后接着跑。以一次后台评审为例（v2.0.31 实测）：模型调用 `subagent`（`background: true`），引擎为它建子会话，调用立即返回 `tool.success`，metadata 是 `{ sessionID: 子会话, status: "running" }`；翻译器认出这是后台启动（`opencode-background-work.ts` 的 `readBackgroundLaunch`：metadata 仍是 `running`，agent 带子会话 id、命令带 `shellID`），不把卡片结算成完成，而是发 `task_status started`（状态 `running`），工具结果带 `toolUseResult.isAsync`；登记表按子会话 id 登记这项工作并广播任务条。父会话随后进入 idle，这一轮照常发 `complete`，但会话还在 `listBackgroundWork()` 里，侧栏和活动药丸显示后台工作，`hasSessionWork` 挡住归档和删除。子会话接着干活，它的行仍带 `parentToolUseId` 折进那张卡。agent 结束时，引擎往父会话的收件箱放一条合成通知（`session.inbox.enqueued`，`item.type: "synthetic"`，`payload.metadata` 为 `{ source: "subagent", childID, state }`；命令为 `{ source: "shell", shellID, state }`），同一条通知也作为 `synthetic` 消息写进 `session_message`。翻译器把它读成结算，登记表发 `task_status`（`completed` / `cancelled`→`stopped` / 其余→`failed`）、注销登记、重发任务条。紧接着引擎为汇报自己起一轮（`session.execution.started`），这时没有 cloudcli 发起的运行，登记表把它记作引擎回合：`getSessionActivity` 报 `reporting: true`，会话以空任务列表出现在 `listBackgroundWork()` 里，汇报的行照常发出，直到这一轮的终态。工作在父回合结束前就完成时，通知并进正在跑的那一轮，不另起一轮。

为此 `opencode-run-registry.ts` 按会话而不是按运行管理：会话在运行进行中、后台工作未完、引擎回合未完这三种情况下存活，三者都没了才遗忘（连同子会话归属表）。运行在跑时帧发给运行的 writer；运行结束后会话改用会话通道（`context.publishSessionEvent`，见 chat.md 的会话通道），交互桥随之改挂到会话通道上，后台 agent 的批准卡片在运行结束时不撤回、改绑到会话通道，回复仍发给子会话。用户在汇报回合中发消息时，引擎把消息并进正在跑的那一轮，新运行接管这个会话，在这一轮的终态结束。没有运行时，`abort` 中断汇报回合和每个后台 agent 的子会话；`stopBackgroundTask` 中断一个 agent 的子会话（引擎随后发 `cancelled` 通知并起一轮汇报）。放到后台的命令没有停止接口：`DELETE /api/shell/:id` 实测返回 204 但管的是另一套 shell，后台命令照跑。因此只剩命令时 `backgroundTasks.canInterrupt` 为 false，运行中会话条目的 `canInterrupt` 取这个值。服务进程退出时，每项后台工作都结算为 `stopped`。事件流断线期间错过的通知，在重连时从 `opencode.db` 的 `synthetic` 消息里补读（`readOpenCodeSyntheticNoticeMetadata`）；断线期间结束的引擎回合按会话快照的 `time.idle` 对账。新消息不打断后台工作，所以 `backgroundTasks.queuesInput` 为 false，实时任务条帧也带 `backgroundWorkQueuesInput: false`（`createBackgroundTasksStatusMessage` 的第四个参数）：订阅确认和实时帧必须说同一句话，否则没刷新过的页面会把新消息排队到汇报结束。汇报回合的条目带自己的 `startedAt`（回合开始时刻），页面的计时不从早已结束的那一轮算起。这一轮结束、会话里什么都不剩时，运行时发 `notifyBackgroundWorkCompleted`（与 Claude 同一事件 `run.background_completed`），父回合结束时那条 `run.stopped` 照常发。OpenCode 不实现 `isPending`：汇报回合的结束没有能清掉页面等待状态的帧，活动以运行中会话轮询为准。

### 子 agent 的请求和过程归谁

子 agent 发出的批准卡片、提问和每一步过程，必须送到派它的那个根会话上。五家引擎的情况不同，下面是逐家核实的结论。

- **OpenCode**：引擎为每个子 agent 新建一个子会话，它的事件和 `permission.asked` 都带子会话 id。`opencode-run-registry.ts` 从 `session.created.parentID` 和父会话上 `session.tool.progress` 的 `metadata.sessionID` 建立"子会话 → 根会话"的归属表。每个子会话记着派它的调用（`spawnCallId`，同一子会话被后一次调用再派时跟随最新的调用）；它的行属于哪张卡，是在分发时顺着祖先链走到根会话下最上面那个子会话、取它的派发调用得出的，孙会话因此总是落到用户看得见的那张外层卡，即使孙会话比它的祖先更早被登记。卡片还不明时的帧先存着（每个子会话上限 500 条，超出时记一条警告日志）。批准和提问卡片按根会话显示，回复仍发给子会话（`opencode-interaction-bridge.ts` 通过 `resolveChild` 找到根会话），卡片的 `context.subagent` 带上这张 `Agent` 卡（`toolUseId` 和派发调用的 `description`）。子会话的事件由它自己的翻译器翻成行，带上 `parentToolUseId`（派它的那次 `Agent` 调用）发给根会话当前的 writer（运行在跑时是运行的 writer，否则是会话通道）；派发调用还没被报告出来之前的行先存着，调用报告出来后补发；流式增量不发，只发定稿行。子会话的结束事件不结算父会话这一轮。根运行结束时，前台子会话里没等到结果的嵌套 agent 调用补发 `stopped`，后台 agent 的子会话还在干活，不补；归属表随会话一起遗忘。
- **Claude**：子 agent 与主线程共用同一个 `canUseTool` 回调（SDK 的回调参数带 `toolUseID` 和 `agentID`），请求自然到达页面，请求 id 就是回复键。回调只给出发起调用的 id，不给卡片：`claude-subagent-origin.ts` 的追踪器在流上记下每个工具调用的 `parent_tool_use_id`（嵌套 agent 解析到最外层那张卡）和各 `Agent` 调用的任务行，请求据此带上 `context.subagent`；等待中的卡片（重连回放用）保存同一份上下文。请求和流是两条路，实测流领先请求约 1ms，但顺序没有保证，所以请求先到时 `whenObserved` 最多等 1.5 秒让流把这次调用交代出来，再取来源。一轮的进程结束时，`cancelRunApprovals` 撤回这一轮还没回答的卡片（交互类工具如 `AskUserQuestion` 不设超时，子 agent 的请求也活得比派它的那一轮久），不依赖 SDK 是否在进程退出时中止信号。直播里子 agent 的行带 `parent_tool_use_id`，进入下面的"过程折进卡片"机制。MCP elicitation（MCP 服务器在调用中途向用户要输入，form/URL 两型）也走同一审批通道：交互式 run 才设置 `onElicitation`，请求翻成 `permission_request` 帧（工具名 `MCP_ELICITATION_TOOL_NAME`），到达每个已连接标签页、刷新不丢并触发通知；无超时，服务器自带超时、中止走信号。无人值守 run（agent API 默认 `unattended`）不设回调，SDK 立即 decline 而不是等一个等不到的答案；agent API 调用方传 `unattended: false` 改为 attended 接表单。
- **Codex**：子 agent 跑在同一个 app-server 连接的另一条线程上。审批是连接级的服务端请求（`onRequest`），不看线程 id，所以子 agent 的批准能到页面。子线程的 `item/completed` 通知此前被丢弃，现在按线程 id 在登记簿里找到那张卡，用与历史相同的行渲染器（跳过 agent 自己的提示词和生命周期条目）发出，带 `parentToolUseId`；不是本次运行派出的线程忽略。

  agent 是否在跑，以它自己线程的回合为准，不以父线程的活动记录为准。引擎只在父线程等待 agent 时写 `subAgentActivity completed`；父回合先失败（例如撞上额度上限）就没人写，agent 会一直显示在跑。实测本机全部子 agent 记录：同一 agent 一轮结束后又被父线程叫醒跑下一轮很常见，额度失败后再被叫醒也出现过，所以一轮结束只表示 agent 空闲，不表示它没了。运行时因此在子线程 `turn/completed` 时注销登记、按回合状态结算卡片，并记住这张卡；同一线程再出 `turn/started` 时按原卡片重新登记。父线程的 `started` 活动常常晚于 agent 自己这一轮的结束：驻留会话要等确认父线程事件属于哪一轮才处理它们，子线程事件则立即处理。所以运行时记住每个 agent 末轮的结局，下一轮开始时清掉；`started` 活动登记时若末轮已有结局，立即结算。父线程在 agent 新一轮开始前就记下叫醒时，卡片先结算一次，到 agent 那一轮开始再转回 `running`。停止或关进程结算掉的 agent 同样记住卡片，新进程叫醒它时回到原卡片。审批请求的 `threadId` 是子线程时，卡片的 `context.subagent` 取自同一条登记项。`collab_spawn` 的 `completed` 只表示派发调用完成；回执以异步结果表示，接收者线程继续登记，直到自己的回合结束。
- **ZCode**：引擎的 `createSubagentInteractionBroker` 会把子 agent 的权限请求改写到父会话 id，并带上 `origin`（`kind: "subagent"`、`agentId`、`agentType`、`description`、`parentToolCallId`、`childSessionId`），所以只要父会话有一轮在跑，请求就按父会话找到对应运行；卡片的 `context.subagent` 取自 `origin.parentToolCallId`、`origin.agentId` 和 `origin.description`。父会话这一轮结束后，后台 agent 仍可能请求批准，且后台任务完成后引擎自发启动的汇报回合里主线程也可能发起 `AskUserQuestion` / `ExitPlanMode` / 工具审批，此时已无活跃运行（且最后一个子 agent 结束后窄监听器也会撤下）。为此 `ZCodeRuntimeProvider.run()` 在非一次性会话（`residentBetweenTurns !== false`）且具备 `context.publishSessionEvent` 时，将应用会话的会话事件通道包装为持久化目标登记进 `ZCodeRunLifecycle.registerSessionTarget`（LRU 有界 500 条）；目标查找顺序为「活跃运行 → 会话通道目标 → 窄监听器 `adoptIdleTarget` 回落」，使回合外与引擎自发回合里的批准/提问卡片和撤回帧都直达当前订阅该会话的所有连接并进入重放缓冲。全局会话事件观察者（`setSessionEventObserver`）同步承担回合外卡片撤回：引擎 `AskUserQuestion` 自带超时或工具调用自行结算时，观察者见到匹配 `toolCallId` 的工具结果/错误即撤掉挂起卡并广播 `permission_cancelled`；`subagent_stopped` 按 `agentId` 撤回该 agent 的卡片（复活 agent 的请求挂在 SendMessage 调用上，stop 已改写到 `Agent` 调用）；`session.closed` 或引擎死亡（`SESSION_LOST_METHOD`）先撤回并拒绝对应会话（或全部会话）的挂起卡片，再释放会话通道目标；TTL 到期清理走同一条广播。直播过程不需要订阅子会话：真实引擎把 agent 的工具调用镜像在父会话的流里（`tool.updated`，载荷带 `source: "subagent"`、`parentToolCallId`、`agentId`、`childSessionId`、`childToolCallId`），归一化器给这些 `tool_use` 行加上 `parentToolUseId`；agent 的文字不在父会话流里，刷新后由历史（子会话）补上。
- **Antigravity**：统一以常驻 `agy acp` 会话运行（print 模式运行时与 `CLOUDCLI_ANTIGRAVITY_ACP` 开关已移除，历史说明见 [引擎 · Antigravity（存档汇总）](../archive/引擎-Antigravity_2026-12-25.md)），与终端共用用户自有数据目录 `~/.gemini/antigravity-cli`（终端可续聊 ACP 会话）；spawn 前钉 settings 的 `toolPermission: request-review`（`always-proceed` 会吞掉全部权限请求，其余取值含缺省不干预），每回合按 `permissionMode` 显式下发 `session/set_mode`（`default` / `auto` / `accept-edits` / `plan`，`bypassPermissions` 走启动参数 `--dangerously-skip-permissions`；当 CLI 的 `availableModes` 不含 `auto` 且含 `default` 时自动回落 `default`，并在非无人值守会话里以 `task_notification` + `summaryKey: 'taskNotices.antigravityAutoUnavailable'` 提示一次），`session/request_permission` 与挂起的 `ask_question`（引擎以 pending 工具卡+回合结束挂起，下一条 prompt 即答案；agy 1.6.0 起多问可合并为一条已是 pending 态的 `tool_call` 帧，翻译器对非终态 `ask_question` 调用直接从该帧立起 pending 卡，不再等后续 `tool_call_update`）都桥上 pending 卡通道，经 `permissions.resolve` 应答；会话跨进程恢复前确认数据根里有原生会话文件，再走 `session/load`。恢复失败时本轮结束并保留原会话映射。`session/load` 会把整段历史当直播 `session/update` 帧重放，所以续接回合带**游标回放守卫**：文本先缓冲到转录尾部已知，再由 `classifyBufferedReplay` / `consumeReplayChunk`（`antigravity-runtime.provider.ts`）沿尾部游标消费——重放止于尾部末尾，游标之后的文本才是模型的新输出；全局子串匹配会误吞恰好出现在历史里的首块真输出，占位行对不上落盘行，回复就画两遍（见 [引擎 · Antigravity（存档汇总）](../archive/引擎-Antigravity_2026-12-25.md)）。启动权限改变后，先等原进程退出再恢复会话。后台命令仍在运行时保留进程并拒绝这次切换。控制请求和卡片各自超时，回合取消走 `session/cancel`，启动中或取消无响应时结束引擎进程。agy 在无 run 持有时仍会推帧（后台 `IsDaemon` 命令的完成通知），会话级路由把帧翻译后经 `publishSessionEvent` 发到会话频道。ACP 的 `invoke_subagent` 帧不带 conversationId（调用在开始后几毫秒就以 completed 结束、无 content），卡片、登记簿与 transcript tail 从父 transcript 的 spawn 回执绑定（与历史同源，见 [引擎 · Antigravity（存档汇总）](../archive/引擎-Antigravity_2026-12-25.md)）：回执写在普通步骤行里、每行一个 agent，按转录顺序依次分给本轮按宣告顺序排列的调用；调用在绑定前一直保留，引擎最后一次报告它之后 3 个轮询周期内仍无回执就不再计入未完成；发出本轮 prompt 前已有的回执全部记为已绑定，只有本轮的派发会被绑上；`session/load` 重放出来的、到达即已完成的派发帧不登记。引擎返回 `end_turn` 之后，在册子 agent 的 transcript 静默 60 秒（`CLOUDCLI_ANTIGRAVITY_AGENT_QUIET_TIMEOUT` 可覆盖）且末行不是等待结果的工具调用或 `RUNNING` 行时，按 transcript 结算：被引擎放弃的子 agent 不会把回合无限期挂住，长命令也不会被当成放弃；停在步骤里不再写的子 agent 则和卡住的工具调用一样等到用户停止（排空期间看门狗持续续期）。运行时的 `listBackgroundWork()` 就是登记簿，`running-sessions` 轮询把任务挂到在途回合上，状态条据此列出正在运行的 agent。子 agent 的过程不在 `agy` 的流里，只写在它自己的 transcript（brain 目录，按 conversationId）；agent 登记期间，`antigravity-agent-tail.ts` 用 `fs.watch` 加定时轮询重读该 transcript（与历史同一个读取器，行和 id 一致），把新增或变化的步骤（工具调用、文字、思考）带上 `parentToolUseId` 发出。轮次结果到达、进程退出或出错时，先等每个 agent 最后一次读取发完，再发结算帧和 `complete`，所以最后的步骤不会落在结算之后；`conversationId` 不合法的 agent 只警告一次、不再轮询。实时流里 `invoke_subagent` 的原始 `tool_use` / `tool_result` 不再发出（agent 卡片已代表这次调用），与历史一致。ACP 翻译器同时将 `usage_update` 纳入文本段落闭合边界（在 `status(token_budget)` 之前发出 `stream_end`），避免无工具步骤的相邻回复段拼成一条。

**过程折进卡片（前端）**：前端把 `parentToolUseId` 指向某张 `Agent` 卡的行，不再当作主线程的行，而是折成这张卡的时间线（`normalizedToChatMessages`）。历史行自带 `subagentTools` 时以它为准，否则用直播送来的行。这样历史和直播是同一种形状，Claude 也走这条路（此前直播的子 agent 行会混在主线程里，刷新后才收进卡片）。嵌套的 agent 和它名下的行都折进最外层那张卡；父卡尚未到达的行先不进主线程。五家引擎里，Claude、OpenCode、Codex、ZCode、Antigravity 都按这个机制送直播行，各家的来源见上面各条。

**批准卡片的通知**：任何引擎的 `permission_request` 帧都经过 `ChatSessionWriter.send`，推送通知（`permission.required`）在这里统一发出，用应用会话 id 和 `requestId` 去重；引擎适配器自己不再各发一份。

**审批附言**（目前只有 Antigravity ACP 实现）：`ProviderRuntimePermissionGateway` 在 `resolve` 之外可选实现 `resolveWithReceipt`，`providerRuntimeService.resolveToolApprovalWithReceipt` 拿 `requestId` 逐引擎询问。没实现的引擎不被询问，端点直接回 `not_found` 且不处理决定——**不会回落到 `resolve`**，所以带附言的提交只对实现了它的引擎有意义。`antigravity-acp-bridge.ts` 用同步占位（`inFlightClaims`）加 5 分钟的已结算记录（`recentlySettled`）保证同一张卡在双标签页并发、连点、HTTP 与原生 WS 混合提交下只处理一次、附言只发一次；附言上限 16000 字符，`requireNote` 时空白附言按校验失败处理。回执最多等 5 秒：到点仍在排队的附言（等回合结束或等兄弟卡）按 `queued_after_cards` 结算，后续进度走状态帧；已交给引擎却迟迟未被接管的才报 `failed`（`NOTE_ACCEPTANCE_TIMEOUT`）。运行时按 agy 1.5.27 的实测时序投递，同一时刻只有一条附言在途：**同意并说明**先答 `selected_once`，等该工具 `in_progress`（或 300ms 兜底）后把附言作为交接 `session/prompt` 发出；**拒绝并说明**答 `cancel`，等本回合 `end_turn` 后发；兄弟审批卡还挂着、或引擎回 `-32603` 时先排队（`queued_after_cards`），其余卡处理完再发。`recorded_in_session` 只在 `transcript.jsonl` 里出现卡片到达之后、清洗后与附言等值的 `USER_INPUT` 行时才发，每行只确认一条附言：内容相同的附言按派发顺序认领，前面的还没确认时后面的不抢它的行；`read_by_model` 以 `recorded_in_session` 为前提，是运行时的推断，不是引擎回执。附言状态存运行时内存（每会话 10 条、最多 200 个会话），经 `listApprovalNoteStatuses` 供订阅水合与 `GET /api/providers/sessions/:sessionId/approval-notes` 读取（宿主前端目前不调后者）。

## IProvider 七切面

Bot 的外部知识库使用 `server/shared/types.ts` 中的 `BotExternalMemoryProvider` 契约，URI 归属规则和接入方式见 [外部知识库](./bots.md#外部知识库)。

契约在 `server/shared/interfaces.ts`，基类在 `server/modules/providers/shared/base/abstract.provider.ts`：

| 切面 | 职责 | 关键成员 / 消费服务 |
| --- | --- | --- |
| `runtime` | 拉起/中止引擎执行 | `run(command, options, writer, context)`、`abort(sessionId)`；可选 `permissions`（权限批准网关）、`backgroundTasks`（输入框任务条列表；`isPending` 含汇报回复阶段；`canInterrupt` 为 false 表示这批工作 `abort` 已停不了，运行中会话轮询里只剩后台工作的条目也取它）→ `providerRuntimeService` |
| `models` | 模型目录 | `getSupportedModels()`（引擎目录或预置目录）、`getCurrentActiveModel()`（只读兜底）→ `providerModelsService`。需要启动 CLI 的目录（antigravity、opencode、codex）用 `createStaleWhileRefreshValue`（`server/shared/utils.ts`）：只有首次读取等查询，过期后先用旧目录、后台刷新；Claude 自带同样的处理 |
| `auth` | 安装/登录状态 | `getStatus()`（"未安装/未登录"是数据不是异常）；可选 `getQuota()`（配额）→ `providerAuthService` |
| `mcp` | 引擎原生 MCP 配置读写 | `McpProvider` 基类（scope/transport 校验）→ `providerMcpService` |
| `skills` | 技能发现/写入 | `SkillsProvider` 基类（SKILL.md 扫描）→ `providerSkillsService` |
| `sessions` | 事件归一化 + 历史 | `normalizeMessage`、`fetchHistory`；可选 `getTokenUsage` / `resolveEditAnchor`（编辑锚点）/ `rewindSession`（codex 分支式回退）/ `cleanupSession` → `sessionsService` |
| `sessionSynchronizer` | 落盘索引 | `getSessionWatchTarget()`（声明 watch 根与可选 `depth`，缺省 6）、`synchronize()`、`synchronizeFile()` → `sessionSynchronizerService` + `sessions-watcher.service.ts` |
| `fork?`（可选） | 会话分支复制 | `forkSession()`；**缺省即"该引擎无 fork 能力"** |

**可选成员就是能力开关**，这是整个框架的核心设计。

## 能力矩阵：推导而非手写

`server/modules/providers/services/provider-capabilities.service.ts`：

- `deriveCapabilities` 从注册表里的切面**推导**能力——`runtime.permissions` 存在 ⇒ `supportsPermissionRequests`；`sessions.resolveEditAnchor` 存在 ⇒ `supportsMessageEditing`；`fork` 存在 ⇒ `supportsSessionForking`；`sessions.getTokenUsage` 存在 ⇒ `supportsTokenUsage`；`runtime.steer` 存在 ⇒ `supportsSteering`（`chat.steer` 把消息送进在途回合）；`runtime.askSideQuestion` 存在 ⇒ `supportsSideQuestions`；`supportsContextClearing` 对 Claude、Codex 和 Antigravity 为真（清空上下文 #1787：同一条 app 会话换一个全新引擎会话，旧段留作可读历史）。Codex 清除时释放常驻 app-server，下一轮通过 `thread/start` 新建线程。索引器在写入前复查旧线程是否已被替换。Antigravity 清除时同步释放空闲 ACP 句柄。SQLite 同步器跳过已清除的引擎会话，等待运行时为清除后的会话分配新 ID。
- 静态部分（权限模式列表、图片/文件/中止/effort/压缩、引擎是否自带会话内调度 `supportsNativeScheduling`、引擎原生斜杠命令 `nativeSlashCommands`）来自 `provider-capabilities.catalog.ts` 的 `PROVIDER_CATALOG`；`providerCapabilitiesService.getProviderNativeSlashCommands(provider)` 将其与能力推导的 `/compact`、`/btw` 合并供语音提交校验复用。
- `provider-capabilities.test.ts` 把推导结果钉在显式基线上：切面增删会以"评审过的测试差异"呈现，而不是静默改能力。
- **`supportsNativeScheduling` 只是提示位，不参与启停**：CloudCLI 的循环定时任务（`scheduled-jobs`）对所有引擎可用；该位为 true（目前仅 claude 的 CronCreate/ScheduleWakeup）时，任务表单与 composer 重复入口提示"引擎自身也有会话内定时、冲突回合会被跳过"，行为不变。
- **前端零 provider 分支**：composer/设置页完全按 `GET /api/providers/capabilities` 渲染。首屏与请求失败时的回退镜像在 `src/shared/providerCatalogFallback.ts`（`PROVIDER_FALLBACK_CATALOG`），由跨树 parity 测试（`server/modules/providers/tests/provider-catalog-parity.test.ts`）钉住与后端目录一致；**其 key 顺序就是全应用的引擎规范顺序**。

## 共享基础设施（写新引擎前先看）

都在 `server/modules/providers/shared/`：

- `engine-path/cli-engine-path.ts`：引擎二进制定位工厂——env 覆盖 → PATH → 平台安装路径，带 TTL 正/负缓存。配套 `installation/cli-installation-probe.ts` 探测原语。zcode / antigravity 有各自薄封装（`list/zcode/zcode-engine-path.ts` 等；ZCode 支持桌面 App 与 `~/.zcode/runtime/current/agent/zcode.cjs` 独立 CLI，`isNodeExecutableFile` 拒绝非 node shebang 的 shell wrapper，协议基线 `EXPECTED_ZCODE_VERSION = '0.18.4'`）。
- `sessions/sqlite-session-synchronizer.provider.ts`：`SqliteSessionSynchronizer<Row>` 模板方法基类——watch 过滤、高水位增量、只读短连接、pending-app-session 绑定、工作树认亲。zcode / antigravity / opencode 共用；claude / codex 解析 JSONL，各自实现。
- `sessions/workspace-admission.ts`：会话入库前的工作区准入闸门，见下节。
- `sessions/session-worktree-placement.ts`：会话目录的工作树认亲改判，见下节。
- `sessions/session-project-path-canonicalization.ts`：引擎记录的目录与注册项目为同一目录的两种写法（软链还原）时，会话归并到已注册项目的存储写法，见下节。
- `mcp/mcp.provider.ts`、`skills/skills.provider.ts`：MCP 与技能的校验/扫描基类。技能扫描按各引擎的发现顺序遍历声明根，同一 `SKILL.md` 经 realpath 还原后只保留首个条目——各家引擎（agy/claude/codex/zcode/opencode）通过软链共享 `~/.agents/skills` 等技能库时，多根重叠不产生重复技能项，与引擎自身按真实路径去重的加载行为一致；列表去重发生在 `SkillsProvider` 一处，斜杠命令菜单与设置页技能列表共用同一接口结果。
- `background-work/background-work-registry.ts`：`BackgroundWorkRegistry`——按应用会话登记引擎里仍在跑的后台工作（codex / zcode / antigravity / opencode 的子 agent，以及 opencode 放到后台的命令），运行时切面的 `listBackgroundWork()` 从它作答，见上文「子 agent 卡片」。
Codex 的模型目录由 `codex-models.provider.ts` 通过 `codex-app-server.client.ts` 的连接读取。例如 CLI 的 `model/list` 只返回当前可见模型时，选择器只显示这些模型，不会补回写死的旧型号。查询使用对话运行时同一份内置 `@openai/codex`，不使用终端 PATH 上的另一份 CLI。适配器读取所有分页，过滤隐藏模型，按模型 ID 去重，并使用引擎返回的名称、说明、推理强度和默认模型；没有默认标记时使用首个可见模型。自定义模型由 `provider-models.service.ts` 合并。同 ID 的自定义记录与引擎目录只显示一项，保留用户名称和可编辑记录，并继承引擎的推理强度。引擎收录已有自定义 ID 后，用户仍可修改名称；创建或修改为其他已存在 ID 仍会被拒绝。删除已被引擎收录的自定义记录只移除用户名称，型号继续显示，已有会话的型号与强度保持不变；删除仅存在于自定义记录中的型号才切换到默认型号并清空强度。

成功目录缓存五分钟，并发查询共用一次加载。缓存过期后，下次查询触发刷新；失败会记录错误，保留最近成功目录，十秒后允许重试。首次加载失败、空目录、格式异常或分页游标循环会报错，前端沿用模型加载失败的重试入口，不补入静态模型列表。每次查询结束都关闭 app-server 子进程。缓存只在当前服务进程内保存；页面已经加载的目录不会由服务端主动推送更新。能力表里的默认型号只供目录加载前显示，没有用户选择记录时采用动态默认；已保存且仍在目录里的选择继续保留。前端按引擎分别重试目录加载失败，其他引擎成功不会掩盖 Codex 的错误。已有会话保存的型号独立于可见目录，不因目录隐藏而自动替换。

Claude 的模型目录由 `claude-models.provider.ts` 向对话所用的同一个 Claude Code 二进制（`resolveClaudeCodeExecutablePath`）查询：调 SDK 的 `query().supportedModels()`，传入一个永不产出消息的输入流，初始化握手应答后立即关闭进程。因为没有开始任何一轮，CLI 不写会话 JSONL。查询加载用户、项目、本地三级设置，否则 CLI 返回全部历史型号而不是 `/model` 选择器里的那几项；同时带 `disableAllHooks` 和 `strictMcpConfig`，因为实测不带时用户的 SessionStart hook 会执行、所有已配置和插件自带的 MCP 服务会被拉起。CLI 2.1.303 会在选择器条目后追加钉死版本号的型号（如 `claude-opus-4-8`），这类条目的 `value` 与 `resolvedModel` 相同；适配器把它们滤掉，只留别名或带后缀的条目（`opus`，以及 CLI 曾返回过的 `claude-fable-5-1[1m]`）。钉死版本号可以加成自定义模型，但自定义条目不带强度档位，选了它不会下发 `--effort`。代价：Bedrock/Vertex 这类只暴露具体 ID 的部署，若 CLI 返回的全是钉死条目则全部保留，只有一部分是钉死条目时这部分会被滤掉。名称、说明、推理强度都用 CLI 返回的值，重复 `value` 只保留第一项；强度含 `xhigh` 的型号额外提供 `ultracode`。目录缓存五分钟，单次查询 20 秒超时；过期后先返回旧目录、在后台刷新，所以每次发送做的强度校验不会等 CLI 冷启动。刷新失败保留旧目录；首次加载失败报错，前端走重试入口，不补静态列表（静态列表缺少用户存过的型号时，页面会把本地保存的选择重置成默认）。两种失败之后 30 秒内都不再起 CLI 进程。`CLAUDE_PREDEFINED_MODELS`（默认、Opus、Fable、Sonnet、Haiku，与 CLI 选择器一致，不含 1M 变体）只在运行时拿不到目录时用于强度校验。老会话和浏览器里存的 `opus[1m]`、`sonnet[1m]` 按基础条目对待：实测 2.1.303 的 `opus`、`sonnet`、`default` 本身就是 1M 上下文（`modelUsage.contextWindow` 为 1000000），所以前端 `findCatalogModelOption` 把保存的选择改写成 `opus` / `sonnet`、菜单勾选对应条目，运行时 `resolveClaudeEffort` 按基础条目校验强度（`ultracode` 也保留）；会话里记录的型号本身不改，CLI 照常接受 `opus[1m]`。完全不在目录里的型号（`opusplan`）放行 CLI 认得的五档强度，实测 CLI 对没有档位的型号传 `--effort` 照常运行。

- 引擎专属协议设施（在各自目录内）：zcode 的协议客户端三件套 `zcode-protocol.client.ts`（单例 facade）= `zcode-codec.ts`（编解码）+ `zcode-engine-supervisor.ts`（子进程守护/崩溃熔断）+ `zcode-request-router.ts`（请求关联）；codex 的 `codex-app-server.client.ts`（JSON-RPC，**codex 的唯一对话传输**：`thread/start` / `thread/resume` / `turn/start` / `turn/interrupt` / `thread/fork`，这些请求产生的 item 通知流，以及反向的审批请求）。Codex 运行时开启 `features.defer_mailbox_preemption = true` 延缓 mailbox 抢占，避免子代理并发消息打断父会话推理；并在 `onNotification` 强制过滤非主会话 `threadId`，防止子代理事件流串线。
- zcode 工具结果：实时事件的 `tool.updated`（旧名 `tool_call_scheduled`）在 `kind=result` 时直接携带 `result.content` 与 `result.success`，`kind=error` 携带 `error`。`ZCodeLiveEventNormalizer` 将它们与 `model_streaming` 的 `tool_result/tool_error` 共用一条转换路径，按原生 `toolCallId` 把输出或错误送回已有工具卡；空字符串是有效的成功输出。实时显示不依赖历史拉取或 SQLite 落库时序。没有内容的异常结果事件记录警告；失败事件即使没有错误正文也发送失败标记，只有索引的成功事件不生成结果正文。独立 `tool_result` 同时携带顶层和嵌套的错误标记，供前端配对与历史卡片使用；历史结果仍由持久化工具记录的 `state.output/state.error` 恢复。历史读取跑与 Claude/Codex 同一条 `prepareTranscriptMessages` 统一层：引擎把用户对 `AskUserQuestion` 的选择只写在结果的确认句里（`User has answered your questions: "问题"="回答".`），统一层按问题文本把回答折进调用的 `input.answers`，提问卡才能显示用户的选择；引擎写"用户未回答"的结果句子不含确认措辞，折出空表，卡片照常显示 Skipped。直播回合内卡片读不到折入的答案时，前端 ToolRenderer 渲染提问卡按同一形状兜底折叠（机制见 [chat.md](./chat.md)），回合内即显示用户的选择。
- zcode 附件通道：上传描述符在 runtime 内映射为 `sendText` 命令的 `attachments` 项（`{ref, fileName, mime, bytes}`，ref 是绝对路径，引擎按 `mime` 把它读成本地图片、PDF 或文件；相对路径丢弃，缺 MIME 或大小时按未知大小的普通文件发），不走其余五家的 `<files_input>`/`<images_input>` 文本标签。
- zcode 打断与发送走 `v4/command`（ZCode App 自己用的命令通道），不用旧的 `session/send` / `session/stop`。引擎 0.17 会把后台任务完成通知排进会话自己的输入队列，上一轮一结束就用它自动开新一轮；旧接口只认 `session/send` 开的轮次，旧 stop 停不了这种轮次，旧 send 的提示词会被它吞掉。打断发 `stop`，回执 `accepted` 或 `noop` 才记为已打断；引擎同步停轮，本轮 `resultType: cancelled` 的完成事件会先于回执到达，停止已发出时它记为打断而不是完成（停止失败则撤销）；消息还在被引擎受理时点停止，先等受理回执再停（最多 10 秒），否则停到的是被抢占的轮次；消息发出前就点了停止，消息不再发出。发送发 `sendText`，带 `requestedDelivery: 'startNow'`（抢占引擎自己开的轮次，网关保证同一会话不会有两个 cloudcli 运行，所以被抢占的只会是这种轮次）和 `heldQueueDisposition: 'keepQueueAndSend'`（队列里的通知留着之后送达），回执不是 `accepted` 就报错。例外是 cloudcli 建的会话在首条消息成功发出之前（`sessionsAwaitingFirstPrompt`，按引擎会话记录）：引擎只在旧 `session/send` 收到首条输入时才把新会话写库，之前发 `sendText` 会因外键约束失败，所以这一条仍走旧接口并带 `inputId`（全新会话没有后台任务，没有会抢消息的引擎轮次）。命令 ID（旧接口则是 `inputId`）就是这一轮的 `inputId`：运行从 `turn.started` 载荷的 `inputId` 认出自己的 `turnId`（`turn.completed` 也带 `inputId`），带 `turnId` 但不属于本轮的 `complete` / `error` 不结束运行也不转发；还没认领且不带 `inputId` 的终态推迟到本批输出处理完再判，那时回执已到仍未认领就算本轮提前失败，否则算被抢占的轮次；不带 `turnId` 的事件按"发出提示词后的第一个终态"处理。打断之后引擎仍可能马上用队列里的通知开新一轮，这是引擎行为，桌面端相同，下一条用户消息会抢占它。
- zcode 发送链路：每 turn 的模型选择随 `sendText` 下发（`modelSelection` + `modelExecution`，均 optional——本地 `cli/config.json` 与 App native provider 配置都组不成完整选择时降级省略，由引擎默认模型执行，不阻断发送）；引擎所需的 personal provider registry 由服务端从 `cli/config.json` 物化为 `~/.zcode/cli/cloudcli-provider-config.json` 并随 spawn env 注入，环境继承的 `ZCODE_*_PROVIDER_CONFIG_FILE`（ZCode App 会话残留）一律剥离，注入以 cloudcli 的解析为权威。引擎进程**不再注入 `ZCODE_APP_VERSION`**（曾经从 App 安装包 `Info.plist` 读取注入，伪装桌面版号不可维护，已拆除）：引擎以自身版本号生成模型请求的 `User-Agent` 和 `X-ZCode-App-Version`。体验套餐（start plan）整条模型链路已从 cloudcli 拆除——其网关要求桌面版号，伪装不可维护。旧会话的体验引用走现有降级路径：多数路径下同名模型解析回个人套餐凭证，残留 scoped ref 直接进解析的边缘路径则不带模型选择、由引擎默认模型执行——均不阻断发送。付费套餐网关校验宽松，不受影响。
- zcode 模型目录三来源：账号套餐条目由 builtin 配置的套餐目录直接生成（见下条），自定义 provider 取 `cli/config.json` 的 `provider.*` 表，再合并 ZCode App 设置页配置的 personal provider（`v2/provider_config.json`：模型顺序取 `modelOrder`∪`personalModelIds`∪手动条目；每模型启用 = 用户 `providerModelRules` 覆盖 → 引擎 builtin 配置 `templateModelRules` 的模板默认值（`readZCodeTemplateModelDefaults`，按文件 mtime+size 缓存），模板默认值不可得时宽松启用——菜单与 App 模型页一致，只列启用的子集；禁用 provider 与 `builtin:`/`account:`/`bigmodel-coding-plan` 保留行不列）。native 选项以 `providerName` 分组；推理档位与上下文窗口也来自 builtin 配置的 `modelRules` 行（`modelMatch` 按引擎同款 `^(?:正则)$` 锚定 + 忽略大小写匹配 modelId、后匹配覆盖前匹配，`.*` 兜底排最前）的 `optionSpecs.reasoningLevel.values` 与 `properties.contextWindow`：档位型进菜单（默认取最高档，实测 qwen3.8 为 low/medium/xhigh、App 的"极高"即 xhigh），纯 disabled/enabled 开关不进菜单；上下文窗口作 `readZCodeModelContextLimit` 的兜底（cli/config.json 记录仍优先）；引擎对登记了 reasoningSpec 的模型强制要求 `options.reasoningLevel`（缺了报 `Reasoning level is required for <provider>/<model>`），所以发送缺省补档——用户选过则照选。裸模型 key 重名时先登记的行拥有该 key（自定义 provider 与套餐行的先后按 cli/config.json 行序），`resolveZCodeModelRef` 按同一顺序路由。native provider 发送只带 `modelSelection` + execution 范围标记，api-key 凭据留在交给引擎的 personal 配置文件里自取、不进发送参数；无 api-key 凭据的 native 条目降级为引擎默认。目录在 server 进程内只读一次且无失效入口，配置变更须重启服务端生效。
- zcode 账号套餐：builtin 配置单点解析优先取 ZCode 客户端远端同步的运行时缓存（`v2/runtime/provider/<平台>/<版本>/endpoint-*/zcode-builtin.json` 中 revision 最高的那份，Bad JSON 或低 revision 让位静态文件），引擎 spawn 的 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`、模板默认、推理档位、账号同步 revision 与套餐目录都取自这一份。个人套餐条目直接以该配置里 `account:bigmodel-individual-coding-plan` 的 `builtinModelIds` 为成员生成（读不到时回退固定 `GLM-5.3`、`GLM-5.3-Flash`），`cli/config.json` 不再决定套餐成员、只按同 id 增强描述/上下文/档位；选项用裸模型 id、无分组头，与 claude/antigravity 的扁平菜单一致，默认模型仍锚定 `GLM-5.3-Flash`（ZCode App 个人套餐的默认项）不随目录顺序漂移。有当前账号匹配的个人项目登录材料或唯一且可解密的旧版个人套餐 API Key 时，裸 id 与旧会话保存的 `bigmodel-coding-plan`、`builtin:bigmodel-coding-plan` 引用在发送时都解析到 ZCode 原生 `account:bigmodel-individual-coding-plan` 并使用个人套餐凭证；同名自定义 provider 保持自身路由；没有账号登录材料时保留本地 provider 路径。新版登录材料存在但不完整或账号不匹配时拒绝发送，不回退本地旧 Key。`buildZCodeSendModelParams` 和 `interaction/requestProviderRuntimeHeaders` 为个人套餐使用对应凭证：旧版个人套餐用唯一 API Key（有旧 BigModel OAuth 时须匹配当前账号 ID；只有旧 OAuth 字段不能判定为新版，结合新版存储标记和 App 版本识别）；ZCode 3.18.2 的个人套餐由 runtime headers 桥接从当前 OAuth 账号匹配已保存的非团队 `project-key-location:v1` 项目，以业务登录凭证向固定 `https://bigmodel.cn` 的项目 `access_tokens` 接口换取短期模型令牌（`zcode-account-auth.ts`），不能将 OAuth 业务凭证直接当作模型 Key。发送参数只携带套餐选择，令牌在引擎请求时提供；只在内存按登录、项目和有效期缓存，提前刷新，并响应引擎拒绝的令牌指纹。换取前后核对账号，账号不符、项目缺失/不唯一、令牌禁用或接口拒绝均失败，不修改凭证文件、不自动创建项目或降级套餐；账号套餐缺少凭证时发送失败，不降级到引擎默认模型。回复底部的模型标签剥离 `account:`/`builtin:` 范围前缀。体验套餐（`account:bigmodel-start-plan`）的模型选择、发送凭证、（体验）标签、回读拼接与 entitlement 同步均已拆除，凭证里的 `zcodejwttoken` 仅供额度页的 MCP 用量组读取。引擎启动时账号类 provider 默认未授权；`ZCodeProtocolClient` 根据凭证同步可用套餐的 entitlement。同步 payload 不附带模型清单（个人套餐目录与引擎静态 builtin 表一致，access-only 即可），引擎注册表按静态 builtin 表取账号 provider 的模型清单。进程重启后重新同步。恢复会话时，本次选择与引擎保存的选择不一致就同步会话模型，供子代理继承。多份个人套餐 Key 无法确定账号时，不自动选择其中一份。
- 运行期统一分发：`services/provider-runtime.service.ts`（`providerRuntimeService`：`run` / `abort` / `getRunner` / `resolveToolApproval` / `resolveToolApprovalWithReceipt` / `getPendingApprovalsForSession` / `getApprovalNoteStatusesForSession`）。`run` 是全部轮次（聊天/编辑/排程/agent API/commit）的唯一汇聚点，每次执行在 `dependencies.holdKeepAwake()` 的 try/finally 里持一次防休眠（opt-in，`system/keep-awake.service.ts` 计数持有、12h 上限兜底；设置走 `GET/PUT /api/system/keep-awake`，hosted `IS_PLATFORM` 不出卡片）。

## OpenCode 服务客户端（v2）

opencode 的对话不走一次性子进程，而是连一个 cloudcli 自养的常驻服务（官方 `run --standalone` 同款配方，针对 v2.0.31 实测钉契约）。各构件在 `list/opencode/` 下：

- `opencode-service.ts`：监管器，懒启动 `opencode serve --stdio --port 0`，随机密码经 `OPENCODE_PASSWORD` 传入、Basic 认证（账号固定 `opencode`）；就绪行是 stdout 上的 `{"url":…}`；**stdin 就是所有权租约**——cloudcli 退出服务随之退场，崩溃退避重启。v1 引擎在聊天时报错（历史读取的双格式兼容不受影响）。
- `opencode-api.client.ts`：会话创建（`location.directory` 锚定项目目录）、模型/角色/权限规则切换、prompt、interrupt、权限与表单答复。模型引用是对象 `{providerID, id, variant}`（variant 即推理力度，`provider/model#effort` 解析）。
- `opencode-event-stream.ts`：一条全局 `GET /api/event` SSE，按 `data.sessionID` 分发；每次（重）连都重新解析端点，跟随重启换端口的服务；断线退避重连并广播重连事件。
- `opencode-event-translator.ts`：会话事件 → 时间线帧（text.delta→stream_delta、text.ended→正式 `text` 行+stream_end、reasoning.delta→同 id thinking、tool.*→tool_use/tool_result、execution.*→运行终态与回合开始；后台启动和合成通知另行报给登记表）。事件词表钉在测试夹具里，未知事件类型忽略，防版本漂移。
- `opencode-interaction-bridge.ts`：`permission.asked` → 权限卡（Allow/记住/拒绝 → `once`/`always`/`reject`）；`form.created`（question 表单）→ `AskUserQuestion` 卡（服务的 `multiselect` 翻译成面板的 `multiSelect`；答复按问题文本映射回 `q0/q1` 字段键，多选按 `", "` 拆分——选项文案含该序列是已知边界）。跳过/拒绝=取消表单并附留言，模型继续而非整步作废。对话里的 `question` 工具调用由 `opencode-question.ts` 翻成同一张 `AskUserQuestion` 卡：`multiple` 翻成 `multiSelect`；历史读取再把 `state.metadata.answers`（按问题顺序的标签数组）按问题文本折进 `answers`。实时翻译器在调用开始时就发卡，那时还没有答案，所以只翻名字和字段。
- `opencode-session-settings.ts`：权限模式映射——`plan`→只读 plan 角色+全部变更类 ask 规则；`acceptEdits`→仅 shell ask；`bypassPermissions`→无规则（引擎默认全放行）；`default`→全部变更类 ask。**引擎默认角色本身全放行，权限卡完全靠这些 ask 规则出现**；已应用的切换按会话缓存，避免每次发消息重复下发（切 plan 会附带一条系统提醒）。
- `opencode-session-mcp.ts`：会话级 MCP。服务按项目目录而不是按会话登记 MCP，所以隔离靠两件事配合：每个服务以 `ccs-<应用会话 id 哈希>-<名字>` 登记并带该会话自己的凭据；**每个**会话（普通聊天、旁问副本也算）的权限规则都先 deny `ccs-*` 和用户配置里的共享编排桥 `cloudcli-execution_*`（它不带会话身份，会被当成外部编排器），再只 allow 自己的前缀（引擎取最后一条命中的规则）；会话自己的编排桥登记失败时就没有编排工具，不回落到共享桥。被 deny 的工具从模型工具集、引擎的 `execute` 工具和子 agent 会话里一起消失。首条提示发出前限时等连接就绪：Bot 的工具是必需的，登记失败或 30 秒内没连上，这一轮在发送前报错，下一轮重试；编排桥是可选的，连不上记日志并继续；配置不变就复用，服务丢了或失败才重建；会话空闲 10 分钟（后台工作未完则顺延）或独立 Worker 结束即删除。不写用户配置。工具名在 `toClientToolName` 还原成 `mcp__<名字>__<工具>`。所用接口带 `experimental` 前缀：引擎没有时 Bot 回合直接报错并提示 `opencode upgrade`，普通聊天照常。
- `opencode-run-registry.ts`：会话登记（运行、后台工作、引擎汇报回合任一未完就存活）、事件分发、首结算生效；断线重连后按 `GET /api/session/:id` 的 `outcome`/`time.idle` 对账，补上错过的终态，避免会话卡在"处理中"。token 预算取自同一接口的 `tokens`，不再读 `opencode.db`。
- 附件：data-URI 文件块随 prompt 下发（模型真正看到内容），同时保留 `<images_input>`/`<files_input>` 路径标签供历史回读还原。
- 历史、会话索引、模型目录、登录检测不变：仍读 `opencode.db`（双格式）与 CLI 探测（推理档位取自 `kv` 表缓存的 models.dev 目录：键名按 `models-dev:vN:catalog` 版本号取最新（兼容旧 `models-dev:v2:catalog` / `models-dev:catalog`）；v7 的 gzip+base64 数组布局档位在模型的 `variants[].id`，v2.2 的 `body` 对象布局在 `capabilities.reasoning.effort`，旧键的 `reasoning_options` 作回退；预置锚点模型在动态目录存在时也合并目录档位）。v2 历史行的 assistant 块 v2.0–v2.2 内联在 `session_message.data.content`，v2.3 起在 `session_part` 行（按 `ordinal` 序，无独立 id 列）；part 行优先，一行两态并存时按引擎 `withParts` 的顺序 parts 在前、inline 在后拼接；user 文本仍在 `data.text`。用户 OpenCode 配置（全局 / `OPENCODE_CONFIG_DIR` / `OPENCODE_CONFIG` / `OPENCODE_CONFIG_CONTENT`，`provider`/`providers` 两节）里 `models.<modelID>` 的 `name`、`variants`、`limit.context` 与 `capabilities.reasoning`（v2.2+ 格式：`effort` 数组声明档位清单，`supported: false` 显式声明不支持推理）按引擎同样的优先级逐字段覆盖 models.dev（`readOpenCodeConfiguredModels`）：`variants` 对象形式取 key、数组形式取 `id`，`disabled: true` 剔除该档，在配置声明的档位之上增删；配置未声明 `capabilities.reasoning.effort` 时沿用 models.dev 目录档位。本地 openai-compatible 等不在 models.dev 的自定义模型只有这一个来源，档位也只来自配置。CLI 目录的默认模型（`DEFAULT`）按以下优先级选取，且仅采纳出现在 CLI 返回列表中的模型：用户 OpenCode 配置的 `model`（支持 `{env:NAME}` 环境变量展开并剥离 `#effort` 后缀；变量未设置或为空时忽略）→ 最近会话用过的模型 → 预置精选锚点 → CLI 列表首项。


## 会话索引准入：哪些工作区能变成项目

引擎各自记录会话的工作目录，同步器据此建项目行。判定统一走 `shared/sessions/workspace-admission.ts` 的 `admitsWorkspacePath`——五家在役引擎的同步器（SQLite 骨架一处 + claude / codex 各一处）都必须调用它，**新引擎接入时这是第 2 步的一部分**。三条拒绝规则：

1. **包管理器与运行时内部**：路径含 `node_modules` 或 pnpm 的 `.pnpm` 段（`server/shared/utils.ts` 的 `isInfrastructureWorkspacePath`）。
2. **已消失且从未登记过的目录**：引擎在事后被系统回收的目录里跑过一次，就会长期把该目录记为工作区，这类行每次重扫都会复活成同一批空项目。
3. **系统临时目录之内（含根本身）**：`$TMPDIR`、`/tmp` 这类是运行期暂存区，引擎驱动的沙箱跑批（任务评审、测试夹具）会把工作目录记在这里，收进侧边栏只会是噪音（`server/shared/utils.ts` 的 `isSystemTemporaryWorkspacePath`；macOS 上每个根同时按 `/var/folders/...` 与 `/private/var/folders/...` 两种写法比对，因为引擎记录的是符号链接还原后的写法）。被挡的只是 CloudCLI 自己的项目行，会话本体与引擎侧记录不受影响；聊天里打开临时目录下的文件走 `file:` 链接白名单，与本项目准入无关。

"已登记过"这一半对第 2 条同样不能省：外置盘或网络卷没挂载时目录暂时不存在，但项目行已在，会话照常更新。准入失败只阻止**新建**项目，永不删除既有数据；已经入库的临时目录项目行由项目列表的同一判断过滤隐藏（`projects-with-sessions-fetch.service.ts`），数据保留在库中。

引擎解析不出工作区时同步器返回 `null` 跳过该行，不拿服务端自己的 cwd 顶替——那只会把会话记到服务恰好启动的目录名下。

## 会话工作树认亲：改绑进工作树的会话挂回主仓项目

项目以目录路径为键，git 仓库归属对它不可见。引擎会把进行中的会话改绑到自己建的工作树（opencode v2 的工作树功能：引擎中途把会话记录里的目录改写为工作树路径；zcode 走同一通道，引擎侧尚无此功能），纯目录键控的索引随之把会话记成一个以工作树目录命名的新项目——对用户表现为会话"跳槽"成了独立项目。

`shared/sessions/session-worktree-placement.ts` 的 `applySessionWorktreePlacement` 在在役引擎的同步器入库前统一改判（与 `admitsWorkspacePath` 同一套约定，新引擎接入同样必接）：目录是某个**已注册且在役**项目主仓的关联工作树时，会话挂回主仓项目，工作树路径与分支记入 `sessions.worktree_path`/`worktree_branch`，工作区头部副标题以「项目 · 分支」标注。两条例外保持现状：工作树目录已有正式命名的项目行（工作树面板「打开为项目」写入「仓 · 分支」格式）时会话留在该独立项目；主仓未注册或已归档时不动。git 归属查询在 worktrees 模块（`resolveWorktreeHome`，`git worktree list --porcelain`，按目录 30 秒正负缓存；软链路径与 git 还原路径不一致时不认亲，安全降级为现状）。解析器经 `server/index.ts` 组装根注入 placement——placement 静态引 worktrees barrel 会经 projects→providers 的既有依赖闭合模块初始化环。

会话搬离后空掉的项目行由落库层收尾：`sessions.db.ts` 的孤儿归档只处理「自定义名等于目录名（即自动注册的默认名）且零活跃会话」的行，正式命名的项目永不自动归档，归档可逆。

## 会话目录等价归并：同一目录的另一种写法不裂新项目

项目以路径字符串为键，而引擎可能把同一目录记成另一种写法：claude CLI ≥ 2.1.327 启动时解析软链，把用户经 `/Users/azrael/workspaces/X` 打开的项目录成物理路径 `/Volumes/.../X`，纯字符串键控随之出现同名双项目（实证 2026-11-18 DuskBastion：41+2 会话 vs 2 会话），且之后每个项目都会随新版 CLI 裂一份。

`shared/sessions/session-project-path-canonicalization.ts` 的 `canonicalizeSessionProjectPath` 在在役引擎的同步器解析出会话目录后、准入判断前统一改判（与前两条同一套约定，新引擎接入同样必接）：目录的 realpath 等于某个**非归档**注册项目的 realpath 时，会话按该项目的存储写法入库；等价者不止一个（双胞胎状态）时会话数多的胜出，重扫因此向重的一侧排空，清空后的影子行走既有孤儿归档。归并只做**精确等价**（realpath 相同），不做前缀包含——子目录会话与工作树会话各归各的策略管，这里不改变任何合法的"不同目录各建项目"行为。全新目录、解析不出 realpath 的路径、无等价注册项目：一律按引擎上报写法原样入库，项目形成行为与从前一致。realpath 失败与常规路径（realpath 等于自身且无歧义时也要查注册表——项目可能注册在任一写法下）都走注册表扫描，项目表很小，单次代价是一个 SELECT 加每行一次 realpath。

## 会话标题：跟随引擎命名与改名锁

API 和推送都通过 `summary` 传递会话名。同步器负责识别候选标题的来源，写入时由 `sessionsDb.applySessionTitle` 按[会话标题写入规则](overview.md#会话标题写入)重新判断。应用内手动改名及手填的 fork 标题保留 `name_locked=1`。首句和自动拼出的 fork 标题不会因此锁定。不能只按 `name_locked` 判断能否覆盖本地 AI 标题。Bot 首轮信封在提取标题前剥离，`isBotContextPollutedTitle` 过滤误用信封元数据的候选标题。

codex 每次给会话改名都向 `session_index.jsonl` 追加一条新记录，读取必须取「每个 id 的最后一条」；zcode 的标题列初始存的是用户原话（`title_source='first_input'`），只有 `generated` 与引擎侧改名 `custom` 才算引擎命名，老库没有该列时一律按内容派生处理；其生成标题会更新 `time_title_updated`，行时间戳要并入该列，否则增量游标会漏掉「只改了标题、消息活动没动」的行（并入后仅改标题也会把会话顶上最近列表，属预期）。zcode 引擎的标题调用在 turn 0 拿会话级模型选择发起，而 `session/create` 若不带模型，会话级选择会落到引擎默认（`cloudcli-provider-config.json` 物化的旧 cli-config provider）——主回合带 per-turn 选择不受影响，标题调用却会对一个认证已失效的 provider 失败或被 runtime headers 延迟门无限推迟，标题永远停在原话。`zcode-runtime.provider.ts` 因此新建（含替代重建）会话时把本次解析出的 `modelSelection` 作为 `model` 随 create 下发（引擎建会话即 setModel），解析不出时省略该字段、不阻塞建会话；resume 侧的既有修复与之收敛到同一会话级选择。

claude 的 `ai-title` 由引擎在 SDK 模式下自己生成，但每个进程只试一次：只看本进程收到的第一条消息，斜杠命令跳过；进程是续接（`resume`）起来的、读进的记录里已有对话，就直接不试。CloudCLI 每轮基本都是续接新进程，所以首条消息是 `/archify ...` 这类命令、或首轮那一次生成失败的会话，以后永远拿不到标题，侧边栏只能停在 `last-prompt`。`claude-runtime.provider.ts` 因此在每轮的 `system/init` 上调 SDK 的 `generateSessionTitle(本轮提示词, { persist: true })`：引擎已有标题（`custom-title` 或 `ai-title`）就原样返回、不调模型；否则生成并写进 transcript，由同步器按上面的规则落库。引擎拒绝拿斜杠命令起名，所以本轮是 `/archify 生成一下 core 的整体架构图` 这种带参数的命令时，只把参数部分交给引擎；不带参数的命令（`/compact`）不请求。判断是不是命令照引擎自己的规则：去掉开头空白后以 `/` 开头，且后面的名字出现在本进程 `system/init` 的 `slash_commands` 清单里；`/tmp 里面的日志`、绝对路径这类不在清单里的原样交给引擎。进程没报清单时一律原样交，由引擎判断。首轮新会话里引擎自己的那次生成和这次调用共用同一个请求，不会生成两次。同一进程同时只挂一个请求，拿到标题后不再请求；进程在标题回来前退出会把请求断掉，下一轮再试。代价：续接时引擎拿本轮这一句起名，如果这一句只是「继续」这类短话，标题就会很空泛，且之后不再改。

opencode 的自动命名由引擎自己做，CloudCLI 只负责不挡路。引擎只在会话还带默认占位名时才生成标题，所以建会话时**不能传标题**（`opencode-runtime.provider.ts` 省略 `title`）——传了就把占位占满，标题永远停在首句。引擎起好名后从事件流发 `session.renamed`（事件时间就是它写进 `session_v2.time_updated` 的值）；runtime 收到后提交引擎来源的候选标题，只有实际改名才以「仅元数据」推送下发，让前端只改名字。写名字不动行的活跃时间：改名不是用户在对话里做的事，不该把会话挪到按活跃排序的列表前面。引擎自己那次写库随后会被扫描看到，所以 runtime 把已应用的状态记在 `opencode-engine-renames.ts`（引擎会话 id 对引擎时间戳），扫描据此跳过这行，不把同一次改名再当内容变化播一遍——否则客户端会重读消息、给后台会话打待看标记。只有「应用没落后」时才记：引擎把每个会话级事件都记进行时间戳，应用若还有没同步的事件，扫描就仍有东西要播（那一次改名跟着一起播，消息不会漏），所以 runtime 同时记住引擎最近一次会话事件的时间，和应用上次同步的时间相比。引擎还没起名时 `session_v2.title` 是 NULL，扫描退回首条用户消息作占位；引擎的兜底名 `New session - <建会话时间>` 精确命中时同样按占位处理，只认这一个格式，同前缀的真实标题照常算引擎命名。

## 引擎自有数据根

| 引擎 | 数据根 | 会话产物 |
| --- | --- | --- |
| claude | `~/.claude` | `projects/**/*.jsonl`；`projects/` 作为聊天引用文件的只读根暴露给 file-tree，凭据与设置所在的上层目录不暴露 |
| codex | `~/.codex` | `sessions/**/*.jsonl` |
| cursor | `~/.cursor`（`CLOUDCLI_CURSOR_DATA_DIR` 可覆盖） | 仅限已索引的历史，不再自动发现或同步。正文只读打开 `chats/<项目路径 MD5>/<provider_session_id>/store.db`。HTTP 接口里的会话 ID、返回消息的归属仍是应用 `session_id`，不能用它代替原生目录名 |
| opencode | `~/.local/share/opencode` | `opencode.db`（共享 SQLite，`jsonl_path` 存 null） |
| zcode | `~/.zcode`（`zcode-data-root.ts`） | 引擎自有会话存储 |
| antigravity | `~/.gemini/antigravity-cli`（`antigravity-data-root.ts`） | `~/.gemini/cloudcli-acp` 为已停用的托管目录（2026-11-22 前的 ACP 会话，只读保留；设 `CLOUDCLI_ANTIGRAVITY_DATA_DIR` 时随覆盖根移到 `<覆盖根>/cloudcli-acp`，与模块其余位置一致）；其与旧版 `~/.gemini/antigravity/brain` 的 brain 目录均供文件树只读访问；用户级技能目录 `~/.gemini/config/skills`（`getAntigravitySkillsRoot`，不随覆盖根移动）同样只读放行，其条目多为链入 `~/.agents/skills` 的软链，目标根须一并列入放行清单 |

**fork 的存储形态决定读法**（`fork` 切面在即能力在，缺省即无 fork 入口）。codex 与 opencode 的 fork 是真复制：新会话名下就有全部行，读法与普通会话无异；opencode 的切点参数 `before` 是排除语义，facet 负责换算成"锚点后一条消息"。zcode 的 fork 是引用：`session/fork` 的新会话在 `session` 表以 `parent_id` 链回父会话，自身只存 fork 之后的行和一条 fork 通知（截断边界记在通知的 `forkContext.targetMessageId`），引擎自己的 `session/messages` RPC 同样不解析链——所以 `fetchHistory` 必须沿 `parent_id` 递归拼接祖先行、按边界（含边界消息）截断再接上自己的行（`selectResolvedHistoryRows`）。fork 前会话须先 `session/resume` 激活；运行中的回合被引擎拒绝。两家历史读取都为真实 user 提示发射 `transcriptAnchorId`（= 该回合最后一条消息的引擎 id），fork 入口据此保住提示与其回答。

Antigravity 通过独立的轻量 `agy acp --include-default-customizations=false` 进程执行 `session/fork`，启动前先用 `checkResumeSource` 确认源会话在主数据根中。侧栏复制整个会话，消息分叉保留所选轮次的回答（agy ≥ 1.5.28，用户行原生 `step_index` 映射为嵌套字段 `_meta.jetbrains.air.fork.messageId` 的 `step-N`）。引擎复制原生步骤，JSONL 只记录后续对话。CloudCLI 先经 `session/close` + 关闭 `stdin`（`AntigravityAcpClient.shutdown`）等进程正常退出落盘，再按分支 SQLite 的最后一步截取源转录，在分支日志目录保存 `cloudcli-fork.jsonl`，回读按步骤合并，原生日志优先；分叉收尾若在落盘阶段失败会自动回滚清理新创建的原生分支，避免残留孤儿会话。外部工具创建的旧分支若缺少继承转录，无法回显缺失部分。消息编辑（`AntigravitySessionsProvider.resolveEditAnchor` / `rewindSession`）直接复用该原生分叉机制（`supportsMessageEditing: true`）：按与历史读取一致的可见用户提示解析上一轮 `step-N`（编辑首条时为 `null`）；回退前经 `releaseActiveAntigravityResidentSession` 校验无活跃回合、后台命令或未决卡片（有则 409 `SESSION_BUSY` 拒绝）并等待空闲常驻 ACP 进程彻底退出（同时 `acquire` 校验目标 `resumeProviderSessionId` 一致防止复用旧对话），首条编辑直接标记旧原生会话 `superseded` 并解绑，非首条编辑分叉至上一轮后重指会话并标记旧会话 `superseded`（若分叉期间应用会话已被删除或改绑，自动回收孤儿分支）；永久删除会话时按 `getSupersededProviderSessions` 逐一调用引擎 `cleanupSession` 清理全部已淘汰原生存储后再清 `superseded_provider_sessions`，防止同步器复活编辑前对话。

旁问（`askSideQuestion`）建立在同一 fork 机制上：claude 优先把旁问写进驻留进程的原生 stdin（不落盘、不打断在跑回合），引擎不接时回落 SDK 只读 fork 副本；codex 用一次性 off-disk fork，opencode 在 fork 副本上 deny 全部变更动作与会话级 MCP（denied 动作的工具直接从工具集消失）后提问，走私有 `/api/event` SSE 流收答，答完删除副本。Antigravity 的 `/btw` 使用独立 ACP 进程（`--cli_dir_name cloudcli-side-question --sandbox --include-default-customizations=false`）和临时分叉：`ensureSideQuestionSettingsPinned` 在 `<dataRoot>/cloudcli-side-question/settings.json` 锁定 `toolPermission: 'strict'` 与引擎层 `permissions.deny`（禁止 `write_file(*)`、`command(*)`、`unsandboxed(*)`、`mcp(*)`、`read_url(*)`、`execute_url(*)`，不改用户主 `settings.json`，也不引入对 CLI 工具注册表版本敏感的 `--agent` 清单），保持 `default` 模式（不切 `plan`），通过 `session/fork` 的 `_meta.antigravity.systemPrompt.append` 注入旁路边界，并按 `request.model` 经 `session/set_config_option` 同步模型；`session/request_permission` 仅放行只读工具白名单（`read_file` / `view_file*` / `find_by_name` / `grep_search` / `list_dir` / `code_search`），其余一律 `reject_once`（兜底 `cancel`）前置拦截而不杀进程。取消走 `session/cancel`，结束走 `session/close` + 关闭 `stdin` 优雅退出，随后回收临时存储并在清理影子行时广播 `broadcastSessionRemoved`。ZCode 的 `/btw`（`zcode-side-question.ts`）复用共享 `app-server`：先 `session/resume` 激活父会话并用活跃引用计数挡住同目录空闲回收，通过 `v4/command` `createSelectionSideSession`（空 payload）在父会话运行中也可安全创建 `selection_side_chat` 临时分支（`parent_id` 非空，同步器天然忽略，同时加 `markEphemeralNativeSession` 双保险）；随后 `session/close` 卸载自动激活的副本，再以 `session/resume` 传入 `toolAllowlist: ['Read', 'Glob', 'Grep']`、`mcpServers: []`、`dynamicWorkflowEnabled: false`、`offPeakToolEnabled: false` 从工具注册表裁剪掉全部变更/子代理/MCP 工具，并 `session/setMode('build')`（未登记进 `runLifecycle`，任何意外权限回调默认 `deny`）；`session/subscribe` 后走 `v4/command` `sendText` 流式收答，取消时仅对临时分支发 `v4/command` `stop`；结束时 `session/close`、`forgetZCodeEngineTurn` 并优先经 `v4/storage/sessionData/purge` 清理（未命中或失败时回退 `ZCodeSessionsProvider.cleanupEphemeralSession`），仅在清理成功后解除 ephemeral 标记。

**fork 出来的会话继承源会话报过的上下文窗口。** Claude 的 fork 由 SDK 复制转录并另起一个原生会话 id，而上下文窗口是按原生 id 记的（见下文「Token 用量口径」）；fork 出的新 id 查不到源会话报过的窗口，只能回落 `CONTEXT_WINDOW` 或默认 200K——一个 1M 窗口的会话在 fork 的第一轮里会按 200K 算占用，画出五倍的占用率。所以 fork 建好时把源会话报过的窗口复制到新原生 id 上，fork 的首次读数就和源会话一致。别的引擎不报这个窗口（口径见「Token 用量口径」），不涉及继承。


## 会话存储清理

SQLite 同步器在查询工作树归属前和异步查询返回后都检查临时会话标记。扫描开始后刚撤销标记的会话也跳过，避免临时任务清理时被重新写入会话列表。Antigravity 原生库中已移除的会话也参与孤儿检查。开发实例与正式实例使用各自的引擎目录，配置见[系统全景](overview.md)。

`sessions-storage-cleanup.service.ts` 定期清理已归档、未置顶、长期不活动的会话，默认关闭。有运行中任务、排队消息或定时消息的会话不进候选，`updated_at` 无法解析的也不进。手动清理在后台执行：`POST .../run` 校验后立即返回 202，界面轮询 `GET .../settings` 的 `running` 直到结束，避免长任务撞上反向代理超时。引擎通过 `sessions` 切面的四个可选方法接入：

- `cleanupSessionArtifacts`：删除能重建的数据。历史和继续对话必须不受影响。目前只有 ZCode 实现，范围是 `image-cache` 和 `exec`。ZCode 的 `artifacts` 不能动：引擎恢复历史时要读，rewind 快照和附件也存在同样的文件名下。
- `purgeSessions`：由引擎负责永久删除，只有回报 `deleted` 的会话才删除应用行。ZCode 用 `v4/storage/sessionData/purge`，它处理子会话树，跳过运行中和被其他会话引用产物的会话。它的引用检查会同步扫描 `part` 表，所以一轮只调用一次，一批最多 200 个。没有实现的引擎走现有的强制删除路径。
- `measureSessionStorage`：预览时统计永久删除能释放的空间。
- `listStorageRoots`：引擎保存会话数据的路径。上传文件只有在所有引擎的路径和 `auth.db` 里都没出现时才删除，所以新增引擎必须实现，缺了会跳过上传清理。
- `listSessionArtifactDirs`：可选。返回单个原生会话在工作区外保存产物的目录列表，由 `sessionsService.{supportsSessionArtifactDirs,listSessionArtifactDirs}` 统一暴露给下游（如 IM 附件投递工具声明与文件读取），避免消费方硬编码具体引擎目录。

## 新增一个引擎：六步清单

1. **类型**：`shared/protocol/chatEvents.ts` 扩展 `LLMProvider` 联合类型（全仓类型联动会指出所有必改点）。**只需改这一处**——前后端都从这里 re-export。
2. **目录**：新建 `server/modules/providers/list/<name>/`，尽量复用基类（`AbstractProvider` / `McpProvider` / `SkillsProvider` / `SqliteSessionSynchronizer` / `cli-engine-path`），写 `<name>.provider.ts` 组装七切面。
3. **注册**：`provider.registry.ts` 的 `providers` 记录加一行（漏了编译报错）。同步器声明 `getSessionWatchTarget()` 后，`sessions-watcher.service.ts` 自动纳管，**不需要改 watcher**。watcher 用 chokidar 轮询（6s 一轮，每轮 stat 根下纳管的每个条目），代价与根下的文件数成正比：产物直接放在根里的引擎必须声明 `depth: 0`——`SqliteSessionSynchronizer` 已默认如此，因为 OpenCode 的数据目录里 `opencode.db` 旁边还有数万个快照/存储文件，递归轮询曾让空闲服务常驻占满 libuv 线程池。每次文件事件的同步日志走 `debugLog`（`CLOUDCLI_DEBUG=1` 才输出）。
4. **能力**：`services/provider-capabilities.catalog.ts` 的 `PROVIDER_CATALOG` 补静态目录（权限模式、默认模型、images/files/abort/effort/compaction）；可选能力靠切面自动推导（要报账号配额就给 auth 切面加 `getQuota`，并在载荷里声明 `partitioning`）。同步更新前端镜像 `src/shared/providerCatalogFallback.ts`（parity 测试会强制）。
5. **接线**：需要被 agent/git 等模块直接拿 runner 时，在 `server/index.ts` 用 `providerRuntimeService.getRunner(...)` 注入；需要登录流则更新 `src/modules/provider-auth/ProviderLoginModal.tsx`。
6. **前端外观**：`src/shared/ui/LLMProviderLogo.tsx` 加 Logo、`src/shared/providerDisplay.ts` 加显示名。composer 无需改动——它按能力矩阵渲染。

改完跑：`npm run typecheck && npm run lint && npm test`（provider 相关测试在 `server/modules/providers/tests/`）。

## Token 用量口径

`ProviderTokenUsageResult` 有两个互不替代的口径，前端各用一处：

- **上下文占用**（`used` / `inputTokens` / `outputTokens` / `breakdown`）：最近一次请求的 prompt 加输出，也就是上下文窗口现在装着多少。输入框按钮只显示这个数，`total` 是它对照的窗口。
- **会话累计**（`cumulative`）：整段会话的真实消耗，输入含缓存命中。`/cost` 详情的「累计总用量 / 累计输入 / 累计输出」只读它，不会拿上下文数冒充总量。

各家的来源都是原生记录，不做估算：Claude 从转录里取最新一条主线程 assistant 作为上下文、全部 assistant 行（含子代理）求和作为累计；Codex 的 `last_token_usage` / `total_token_usage` 由 `services/codex-usage.ts` 的 `buildCodexUsageSnapshot` 统一解析，实时通知与 roll-out 读取走同一函数，所以刷新前后同值；OpenCode 的上下文是最后一条 assistant 消息的 `tokens`，累计是 `session_v2` 的 token 列（旧库退回逐条求和）；ZCode 同理取最后一条带 `tokens` 的消息与全部消息之和；Antigravity 的上下文是最后一个 step 的 usage，累计取 `result.usage`（引擎自己的运行累计）。Cursor 不支持。

窗口 `total` 只有引擎自己报了才有：Claude 优先取 SDK `getContextUsage({ detail: 'summary' })` 返回的实际生效窗口（`rawMaxTokens || maxTokens`，即自动压缩策略窗口，例如 1M 模型在默认 400K 策略下为 `400,000`，随 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 等配置变化，驻留进程切模型时重置重测），不可用或失败时才退回 `result.modelUsage[...].contextWindow`；SDK 仍不报时（例如 Claude Code 走 Anthropic 兼容网关）按会话模型查本机模型元数据——`MODEL_CONTEXT_WINDOWS=model=window,...` 显式配置与接入方式无关、始终生效；OpenCode CLI 缓存在 `opencode.db` 里的 models.dev 目录只在 **Claude 当前接入确为 OpenCode 网关**时参与（`claude-gateway.ts`：`ANTHROPIC_BASE_URL` 取自 server 进程 env，其次 `~/.claude/settings.json` 的 env，host 须为 `opencode.ai` 或其子域，判定缓存 30 秒），且只认 `opencode-go`/`opencode` 家族，不借用其他家族的模型数据；换回官方或其他网关后目录自动退出。仍查不到才回落 `CONTEXT_WINDOW`（默认 160K）。历史回读用转录里最新一条主线程 assistant 的 model 走同一套解析，实时帧与历史页的窗口因此一致。Codex 用 `model_context_window`；Antigravity 从原生会话库 `conversations/<id>.db` 的最新 `gen_metadata` 行解析实际生效的 `ContextWindowMetadata.max_context_tokens`（protobuf 路径 `1.9.10.4`，如 Gemini 4 为 `512,000`、Gemini 3.7/3.8 Flash 为 `256,000`、Claude 5.5 为 `840,000`），实时流、持久化快照、历史回读与 `/cost` 统一按该值覆盖（ACP 首轮新行尚未落盘或切模型后新行尚未落盘前暂用 `usage_update.size`，不再硬编码 `1048576`；见 [引擎 · Antigravity（存档汇总）](../archive/引擎-Antigravity_2026-12-25.md)）；OpenCode / ZCode 的转录不提供窗口（运行时和回读按各自模型配置/目录解析），查不到时详情显示占位而不是猜一个。

`/cost` 路由在实时载荷缺 `cumulative` 时读一次 provider 的持久化快照补齐，已有累计量就不再扫转录。前端把 `tokenUsage` 写进输入框按钮、把 `cumulativeUsage` 写进详情；页面回到前台（`visibilitychange`）会补拉一次用量，避免手机休眠后按钮停在旧快照。

**读转录不重扫全文件。** token 用量刷新（切会话、一轮结束、`/cost`）走 `shared/utils.ts` 的 `readJsonlIncrementally`：每个转录按路径记一个游标（已读字节偏移 + 未换行的残行 + 各自累加器），只解析新追加的尾部；`dev`/`ino` 变了或文件变短就从头重来，同一路径的并发调用串行化，避免同一段增量被算两次。没有换行结尾的最后一行，只要整行能解析成对象就消费掉（防半行误读，也兼容没写结尾换行的转录）。Codex 的累加器只留最新快照（`readCodexRolloutTokenUsage`），Claude 留上下文与累计两套数（`readClaudeTranscriptTokenUsage`），两者都只保留最近读过的 200 个会话。实测 47MB Codex roll-out 冷读约 0.2s，之后每次刷新约 1ms；54MB Claude 转录冷读约 0.1s，之后约 1ms —— 开销不再随转录增长。Antigravity 的转录较小，仍是整份读取。

## 能力矩阵：声明优于分支

`provider-capabilities.catalog.ts` 放**推导不出来的静态事实**（权限模式、默认模型、附件/中止/effort）；
`provider-capabilities.service.ts` 从**已注册切面推导**其余能力——切面在即能力在，加减切面自动翻转，不必改表。
推理档位清单（`effortLevels`）也在静态目录里：它是运行时可传的档位全集、 weakest first，
自定义模型库只能从这份清单里挑选声明（`supportsEffort` 为假时必为空）；
目录里某个精选模型声明了清单之外的档位会被 `provider-capabilities.service.test.ts` 拦下。
`supportsQuota` 就是这样推导的：`auth.getQuota` 存在即为真，而 `provider-token-usage.service.ts`
本来就按这个方法分发配额请求；`supportsQuotaReset`（能否花掉重置卡）同理，看 `auth.consumeQuotaReset`。

前端**不得**用引擎名判断某家能不能做某事，一律读矩阵。这不是洁癖：
配额分组判定曾把 `getProviderLabel()` 的显示名（`'Codex'`）拿去和引擎 id（`'codex'`）比较，
永远为假，于是 reserve 桶的甄别逻辑在线上从未生效，而单测因为直接传 id 一直是绿的。

同理，**配额载荷自述分组形态**（`partitioning: 'model-family' | 'bucket'`），
由各家配额适配器声明，前端不再记忆哪家是哪样。新增一家配额引擎只需给它的 auth 切面加 `getQuota`
并声明 `partitioning`，前端一行都不用改。

周窗口按模型族细分时，适配器在桶上标可选 `modelScope`（Claude 的 Opus / Sonnet / Fable），
全模型窗口不带。前端据此显示“周配额（Fable）”；同一组里存在单模型窗口时，全模型窗口显示
“周配额（所有模型）”，与 Claude 官方 `/usage` 的 `Current week (all models)` / `Current week (Fable)` 对齐。

**配额的数据源各家不同，但都收在 auth 切面背后**：codex 起一次 `app-server` 走
`account/rateLimits/read`，zcode 直接打 BigModel / Z.AI 的 HTTP 端点，鉴权优先取当前
活跃 OAuth 会话的平台凭据（`zai_cn` 登录关联的 `oauth:linked_bigmodel` 令牌，或
`oauth:bigmodel:access_token` / `oauth:zai:access_token`），无会话令牌时回退唯一一条
编码套餐 `api-key`；凭据放入 `authorization` 头（无 Bearer 前缀），再按 `customerId`
配对 `project-key-location` 凭据项附上可选的 `bigmodel-organization` /
`bigmodel-project` 作用域头（带错作用域头会掏空返回，缺失就整头不发）；监控端点对鉴权失败回 HTTP 200 + body 非
成功码，zcode 适配器先验信封再解析，任何一层拒绝一律降级为"无配额"。ZCode MCP 调用次数单独走
zcode 网关 `zcode.z.ai/api/v1/mcp/usage`（信封 `code: 0`），鉴权是双头——`Authorization: Bearer
<zcodejwttoken>` + `X-Bigmodel-Authorization: Bearer <编码套餐凭据>`；monitor 的 TIME_LIMIT 桶是
工具调用次数（老套餐无周限额，不显示周行）。体验套餐余额组（原
`zcode.z.ai/api/v1/zcode-plan/billing/balance` 读数）已随试用套餐支持拆除，不再显示。
claude 直连 `/api/oauth/usage?cedar_ember=1`（本地 OAuth token + CLI User-Agent + 代理），
一次取回窗口和 reset 卡；直连失败时退回 Agent SDK 的 control request，由它刷新 token
并照常返回窗口。
opencode 打 Go 套餐的内部端点 `/zen/go/v1/usage`（官方文档未列，随 CLI 版本可能变动），
凭证先取 CLI 共享库 `credential` 表的 `opencode-go` API key（v1 `auth.json` 仅作回退），
再回退 `opencode` 控制台 OAuth 行（必须有工作区 id）；key 已绑定工作区，只有 OAuth 才附带 org 头。
令牌续期归 CLI 管，403/401/超时一律降级为"无配额"。
各家都要拉起进程或走网络，因此统一用 `createProviderQuotaCache`（TTL 两分钟）挡在前面，
`?refresh=true` 才穿透。claude 那条路额外有一点要守住：喂给 SDK 的输入流一条消息都不产出，
CLI 只是挂着等输入，既不会落 transcript，也不会消耗它正在汇报的额度。

**zcode 凭据解密**：`~/.zcode/v2/credentials.json` 的值有 `enc:v1`（key 可由主机环境或
`ZCODE_CREDENTIAL_SECRET` 推导）与 `enc:v2` 两代——`enc:v2:<来源>:<sha256指纹24位>:<载荷>`，
随机 32 字节 key 存 macOS 钥匙串（服务名 `ZCode Credential Encryption`），指纹用于验钥。
无 GUI 的服务端读不到钥匙串，改读凭据旁的 `credential-secret` 落钥文件：在 GUI 会话跑
`scripts/zcode-stage-credential-key.mjs` 生成（读 `credentials.json` 的 `realpath` SHA-256 作为 `-a <account>` 精确匹配钥匙串项，超时 120s），桌面端重新登录后 key 可能轮换，需重跑。
`oauth:linked_bigmodel` 与当前 `user_info` 的用户 id 不一致时拒绝使用；回退编码套餐
`api-key` 时，多份账号并存也不自动挑选（读错账号比没有配额更糟）。项目定位键同时兼容
`project-key-location:v2:*`（ZCode 4.2+）与 `project-key-location:v1:*`，同 selector
共存时 `v2` 优先。

**重置卡（banked reset）随配额载荷搭车**：`ProviderQuotaData.resetCredits` 由各配额适配器
在读取时顺带解析（`POST /providers/quota/reset` 花卡）。调用方传的只是 `resetType`，
花卡前各家都重读一次卡列表（缓存可能是旧的），成功后作废配额缓存让下次读反映新窗口。
codex/zcode 的挑卡规则收在共享的 `pickAvailableResetCredit`——`all` 卡覆盖一切请求，
窄卡只精确匹配，多张可用时花最早到期的；codex 走 `account/rateLimitResetCredit/consume`
（与 read 同一条 app-server 连接，`creditId` + `idempotencyKey`）；zcode 打 BigModel
`/biz/customer-package-reset/list|use`（第一版只接个人号，团队号要组织/项目 ID）。

claude 的窗口与 reset 列表由 `/api/oauth/usage?cedar_ember=1` 直连一次取回
（本地 OAuth token + CLI User-Agent + `HTTPS_PROXY`），SDK `get_usage` 只在直连失败时
兜底并刷新 token；`cedar_ember.grants` 归一化为 `resetCredits`（含 `fable` / `all` /
`5h` / `weekly` 与 `remaining`）。花卡只在用户确认后 POST
`/api/organizations/{org}/reset_rate_limits`，body 为
`{ program: 'cedar_ember', grant_id, request_id }`；按 `resetType` 精确匹配最早到期的
可用 grant（点 Fable 不会花掉完整重置），成功才作废配额缓存。读取配额本身从不花卡。

**MCP 配置格式的能力同样由切面声明**：`IProviderMcp.capabilities` 给出可用 scope、transport、
是否支持工作目录、是否支持环境变量间接（`env_vars` / `bearer_token_env_var` / `env_http_headers`，
目前只有 codex 有；普通 `env` 与 HTTP `headers` 五家都写，不需要开关）。
矩阵原样透出，服务器表单据此渲染。

前端为首屏与请求失败保留一份镜像 `src/shared/mcpCapabilitiesFallback.ts`，
由 `provider-catalog-parity.test.ts` 跨树钉住——这正是它此前缺的：
旧的三张散表没有守卫，Cursor 明明会写 `cwd`，表里却写着不支持，工作目录字段因此对 Cursor 用户一直不可见。

**受管 MCP（CloudCLI 自带的桥）**：`providerMcpService.addMcpServerToAllProviders` 遍历 live registry 向五家在役引擎写入同一条 stdio/HTTP 条目，逐 provider 收集结果、单家失败不阻塞；`envFor(provider)` 可按引擎追加 env。四个受管 MCP：`cloudcli-browser`（浏览器自动化，见 browser-use 模块）、`cloudcli-scheduled-tasks`（定时任务，`envFor` 注入 `CLOUDCLI_SCHEDULED_JOBS_PROVIDER`，让桥知道自己来自哪个引擎）、`cloudcli-execution`（编排，见下文「本机执行 MCP」）和会话级动态注入的 `cloudcli-bot`（Bot 记忆与提案）。前三个由 Settings 全局开关驱动注册/注销并在启动时幂等对账；权限回调中，`server/shared/utils.ts` 的 `isAutoApprovedManagedMcpTool` 在 Claude / ZCode / Antigravity 自动放行 `cloudcli-bot`、`cloudcli-execution`、`cloudcli-scheduled-tasks`，不含 `cloudcli-browser`。ZCode 对每次询问还会广播一条 `permission.requested` 会话事件：`zcode-live-event-normalizer.ts` 的 `ZCodeLiveEventNormalizer` 用同一判断命中的事件直接丢弃，因为请求侧放行后不发卡，CloudCLI 也不映射引擎配对的 `permission.resolved` 事件，事件若转成卡就永远收不掉。启动对账只在打包安装（`installMode === 'npm'`）时执行；从 git 源码目录启动的开发服默认跳过，免得覆盖与生产实例共用的全局引擎配置（`CLOUDCLI_SYNC_MANAGED_MCP=true|1` 强制执行，`false|0` 强制跳过）。桥的 stdio 侧入口是 `scheduled-jobs-mcp.ts`，与浏览器桥共用 `server/shared/mcp-stdio.ts`。三座桥 spawn 命令里的 node 可执行路径统一经 `server/shared/utils.ts` 的 `resolveStableNodeExecPath` 解析：Homebrew Cellar / Volta 这类随版本变化的 node 路径改写为稳定入口路径（如 `/opt/homebrew/bin/node`），node 升级删掉旧版本目录后桥仍能拉起（见 [引擎 · OpenCode 与通用能力（存档汇总）](../archive/引擎-OpenCode与通用能力_2026-12-25.md)）。

**会话压缩（`/compact`）是静态能力 `supportsCompaction`**：前端只在为真时往斜杠菜单里加 `/compact`，
它和技能一样作为消息文本发给引擎，不走 cloudcli 内置命令。各家怎么压缩的差异收在运行时里：
claude、zcode、antigravity 的引擎自己从提示词里认出 `/compact`，原样透传；
codex 和 opencode 的引擎只认专门的调用，运行时用 `readCompactCommand` 认出命令后改调
`thread/compact/start`（codex，应答不带回合 id，常驻会话先把这一轮标成已领取，下一个宣布的回合就是压缩）
和 `POST /api/session/:id/compact`（opencode，压缩失败时执行照样报成功，失败只能从 `session.compaction.failed` 显示）。
这两家不接受附加说明，`/compact <说明>` 直接报错，不把说明丢掉。
zcode 不需要另发 `session/compact`：引擎的这个方法内部也是 `submitPrompt("/compact")`，落盘结果与 ZCode app 手动压缩一致。
antigravity 已移除 `-p` print 运行时，统一经常驻 `agy acp` 会话透传 `/compact`。

**压缩在时间线上只有一种行**：五家都用 `createCompactionMessage`（`server/shared/utils.ts`）生成 assistant `text` 行，
`content` 是一句话（`Compacted · manual · 334k → 19k tokens · 2m 20s` / `Compacting conversation…` / `Compaction failed: …`），
`compact` 字段带阶段、触发方式与数字；引擎留下的摘要另成一行 `isCompactSummary`，由前端折进压缩行。
进行中与结束用同一个 id（claude 除外：两条记录 uuid 不同，由前端按时间丢弃过期的进行中行），实时与历史由同一条引擎记录推导 id：

| 引擎 | 压缩行来源（实时 / 历史） | id | 摘要 |
| --- | --- | --- | --- |
| claude | `status: compacting`、`compact_boundary` | `${行}_compact` | `isCompactSummary` 记录 |
| codex | `contextCompaction` 项开始 / 完成（实时经 `started -> tokenUsage/updated -> completed` 追踪，历史合并 `compacted`、`token_count` 与 `started_at_ms`/`completed_at_ms`，附带 `preTokens`、`postTokens`、`durationMs`） | 项 id | 无 |
| opencode | `session.compaction.started/ended/failed` / `compaction` 消息 | `${压缩输入 id}_compaction` | 历史读消息的 `summary` |
| zcode | `session.updated` 里 `operationId: cmp_…` 的进度（引擎把内部事件统一转成 `session.updated`，只能按载荷认）/ 时间线消息的 `compaction` part | `${part id}_compact` | 实时取 `querySource: compact` 的正文、历史取被引擎标成 hidden 的 `compact_summary` 消息，id `${摘要消息 id}_summary` |
| antigravity | `step_update` 的 `checkpoint` / `CHECKPOINT` 步骤 | `msg_${会话}_${步}_compact` | 历史读步骤正文 |

## 差异吃在适配器里，不漏给前端

引擎的私有包装与字段命名**必须在各自适配器里归一化掉**，共用的渲染与展示代码不得认识任何一家。
两个已收回的例子，都曾以「前端按引擎名分支」的形式存在并腐坏：

- **会话标题**：各家同步器把自己推导出的名字写进 `custom_name`，会话行一律以 `summary` 下发。
  前端一度为 Cursor 单独读一个 `name` 字段——后端从未下发过它，于是 Cursor 会话长期显示占位名。
- **Codex 的 `<proposed_plan>` 信封与 `plan` 计划项**：由 `readCodexProposedPlan`（以及 `readCodexAppServerItem` 的 `case 'plan'`）拆成与 Claude 相同的
  `ExitPlanMode` 计划卡。实时、会话读取、持久化三条归一化路径**都要做**；
  此前持久化那条漏了，共用的消息渲染组件便长出一段只给 codex 用的剥标签逻辑。
- **Codex 计划模式（`permissionMode === 'plan'`）**：`resolveCodexExecutionPolicy('plan')` 将沙箱与审批策略收窄为 `read-only` / `on-request`（`sandboxPolicy: { type: 'readOnly', networkAccess: false }`）；`codex-session-manager.ts` 在 `thread/settings/update`（非驻留路径在 `turn/start`）下发 `collaborationMode: { mode: 'plan', settings: { model, reasoning_effort, developer_instructions: null } }` 进入计划模式，切回其他模式时显式下发 `mode: 'default'` 退出计划模式并恢复会话级 `developerInstructions`。实时流同时处理 `item/plan/delta` 与 `item/tool/requestUserInput`（桥接至共用 `AskUserQuestion` 交互卡片并按 `question.id` 回写 `ToolRequestUserInputResponse`）。

- **正文里的记忆标记**：引擎会给「用到了存储记忆」的回复打上机器可读标记——codex 在末尾追加
  `<oai-mem-citation>` 块，claude 用 `<cc-memory filenames="…">` 把引用到的那句话包起来。
  形态不同但性质一样：它们是溯源标记不是正文，留在里面就是一堆裸标签。
  `providers/shared/memory-citations.ts` 是唯一的剥离点，`liftMemoryCitations(provider, text)`
  归一化成 `memoryCitations`，前端统一渲染成回复下方的折叠脚注。新引擎在这个模块里加一条模式，
  不要在自己的适配器里另写一份。注意两种形态的处理方式相反：codex 是整块切掉，claude 是脱壳保留内容。

- **人设确认回显**：会话历史分页后，按当前 Bot、会话和提案 ID 关联确认记录，将确认时间附到对应消息的 `toolResult.toolUseResult.appliedAt`。引擎原始记录和历史缓存保持不变。带 ID 但未登记的旧提案随消息返回来源会话，用户再次应用时由服务端核对历史并登记。
- **Bot 上下文信封与会话级动态 MCP**：交互首轮的固定指引包含 Bot 身份和行为规则。已设置人设时内联注入 `.bot/AGENTS.md`（与项目根 `AGENTS.md` 分离），人设为空时提供初始化引导。引擎通过会话级 `cloudcli-bot` MCP 获取工具说明和参数，固定指引不再列出工具清单。交互首轮、定时任务、自主复查和执行回调共用[会话上下文规则](./bots.md#会话上下文)，工作台、核心记忆、近期交接和检索结果分别限长。后三者每次运行刷新快照。交互指引按引擎能力分两条路径——**Claude**（`sdkOptions.systemPrompt = { type: 'preset', preset: 'claude_code', append }`）、**Codex**（`thread/start` / `thread/resume` `developerInstructions`）、**Antigravity**（ACP `session/new` / `session/load` `_meta.antigravity.systemPrompt.append`，并按 `botSystemPromptFingerprint` 参与常驻复用判定）与 **OpenCode**（会话指令条目 `cloudcli-bot`，不进消息历史，压缩后仍在）经服务端保留字段 `options.botSystemPrompt` 透传会话级冻结的指引快照（首轮写入 `sessions.bot_l0_snapshot`，同会话后续轮次与重启后均复用该快照而不漂移、不击穿常驻复用；仅在 `/clear` 拆离或新开会话后重新捕获最新指引，绝不固化易变的工作台、交接与记忆快照）；**ZCode** 交互首轮、各引擎交互续轮高置信度按需记忆联想（`mode=recall`）及各引擎定时/回调唤醒（`mode=wakeup`）在提示词前附带 `[CloudCLI Bot Context]` 信封，`server/shared/bot-context-envelope.ts` 提供统一构造与剥离（Antigravity 历史读取、其他引擎历史归一化 `prepareTranscriptMessages`、实时 `ChatSessionWriter.send` 与标题提取 `sessions.service.ts` / `ZCodeSessionSynchronizer` / `AntigravitySessionSynchronizer` 均在边界剥离为 `NormalizedMessage.botContextBadge`（含可选 `contextBody` 供前端展开查看本轮注入上下文）并保留纯净用户输入，前端零引擎分支；全部引擎同步器经公共 `resolveSessionTitle` 对已具备非占位标题的 Bot 会话保留 CloudCLI 标题（且 Claude/Codex 运行时对 Bot 会话跳过引擎自带标题生成，统一交由 `BotTitleGenerator` 负责））。Claude 适配层 `mapCliOptionsToSDK` 严格以显式 `permissionMode` 为准（旧版 `toolsSettings.skipPermissions` 仅在未传 `permissionMode` 且未显式置 `skipPermissions: false` 时回退，不得覆写服务端判定的 `'default'`/`'acceptEdits'` 审批档）。会话级动态 MCP 通过 `SessionDynamicMcpServer`（`server/shared/types.ts`，支持 `isolation` 与 `alwaysLoad`）经 `options.sessionMcpServers` 透传至 5 家 Coordinator 引擎（均不写全局用户配置）：**ZCode** 由 `buildZCodeSessionMcpPayload` 以 `scope: 'user'` 下发（避免被划入 `untrustedProjectMcpServers`）；**Claude** 由 `mergeClaudeSessionMcpServers` 合并进 `sdkOptions.mcpServers` 副本并参与 `heldProcessCompatibilityKey`；**Codex** 由 `buildCodexSessionMcpOptions` 注入连接级 `config['mcp_servers.<name>']` + 子进程 `env`（凭据键并入 `shell_environment_policy.exclude`）并在 `codex-session-manager.ts` 按 `dynamicMcpFingerprint` 判定常驻复用；**Antigravity** 由 `buildAntigravitySessionMcpPayload` 随 ACP `session/new` / `session/load` 下发并在 `AntigravityAcpSessionManager.acquire` 按 `dynamicMcpFingerprint` 判定复用；**OpenCode** 由 `OpenCodeSessionMcpManager` 注册进运行中的服务。可选作 Bot 的引擎清单只有一份：`shared/protocol/capabilities.ts` 的 `BOT_COORDINATOR_PROVIDERS`，前端选择器与服务端校验共用。`sessions.service.ts` 暴露组合根钩子 `setSessionInvalidationHook`，在 `/clear`、归档或删除时通知消费模块即时吊销会话级凭据并清除冻结 L0 快照，并在最近会话（`GET /api/providers/sessions/recent`，纯按活跃时间倒序分页）、全量置顶会话（`GET /api/providers/sessions/pinned`，跨未归档项目返回含 `forkedFromSessionId` / `forkAncestors` 的置顶列表）、归档会话与会话详情接口中透传 `botId`；`PUT /api/providers/sessions/:sessionId/pin` 状态实际变化时广播 `metadataOnly` 的 `session_upserted` 增量。

判断标准很简单：如果一段共用代码需要知道「这是哪家引擎」才能正确工作，那它就放错了地方。

## 线上契约：一份定义

服务端↔客户端的消息形状定义在仓库根的 **`shared/protocol/chatEvents.ts`**，两端各自 re-export，谁都不再另写一份：
`LLMProvider`、`MessageKind`、`GatewayEventKind`、`ServerEventKind`、`NormalizedMessage`、
`SubagentActivity`、`SubagentInfo`、`MemoryCitation`、`SessionUpserted*` / `SessionRemovedEvent`。

两个 tsconfig 都已把根 `shared/` 纳入编译范围；前端另有 `@shared/*` 别名。该文件不引 `node:*` 也不引 DOM/React，
所以两边都能编译它。

**`NormalizedMessage` 没有索引签名**，`createNormalizedMessage` 的入参也没有。
引擎适配器写入一个未在协议里声明的字段会直接编译失败——需要新字段就先在协议里声明，并说明哪个 kind 会带它。

类型只管得到编译器看得见的地方，而 claude 的 runtime 是 `checkJs: false` 的 `.js`。
因此出站还有一道**运行时闸门** `server/shared/normalized-message-contract.ts`，
由 `ChatSessionWriter.send` 调用：

- 信封坏了（不是对象、缺 `kind` 或 `provider`）→ 整条丢弃并记录原因
- 带了协议未声明的字段 → **剥掉该字段后放行**，并在日志里点名

剥离而非抛异常，是为了让违规既无法抵达前端、又不会因为一个字段杀掉用户正在跑的 run。
闸门的字段清单由类型层的完整性断言钉住：往协议加字段却忘了登记会**编译失败并报出字段名**，
所以它不会变成又一面陈旧的镜子。

### 字段按 kind 归属

哪个 kind 能带哪些字段，定义在 `shared/protocol/messageKinds.ts` 的 `MessageFieldsByKind`，
并由 `createNormalizedMessage` 按 kind 泛型强制执行：拿 `toolName` 去构造一条 `text`、
拿 `newSessionId` 去构造一条 `tool_use`，**构造那一行直接编译失败**。
每个 `MessageKind` 都必须有条目，漏了同样编译失败并报出 kind 名。

**读取侧仍是扁平的**——`NormalizedMessage` 有四百多处消费点，把它硬改成联合等于一次性重写全部。
纪律装在构造处，因为漂移正是从那里产生的。消费点按需用
`shared/protocol/messageNarrowing.ts` 的收窄谓词逐个迁移：`isToolUseMessage(m)` 之后，
编译器知道 `toolName` 可用，也知道 `newSessionId` 不可用。
谓词逐个 kind 写死而非泛型生成——泛型 `K` 会让 TypeScript 无法证明可赋值，
收窄会静默退化成什么都不保证。

各端在协议之上的本地扩展必须显式写出、不得混入协议本身。今天只有前端有：
`kind` 放宽为 `TimelineMessageKind`（多一个前端自造、引擎永不产出的 `interactive_prompt`），
外加乐观回显的簿记字段 `replacesAnchorId`。

**工具卡同样要两路描述一致。** 描述一致的正解是两路读同一份记录，而不是把两份不同的记录
对齐到同一个指纹上——codex 现在两路都读 ThreadItem，`toolId` 与入参因此天然相同
（命令文本仍统一成 shell 包装里的那条命令，因为两种序列化一个给数组、一个给字符串）。

**一条 item 在实时流里只发一次，除非它真的在推进。** 引擎宣布一条 item 的开始和完成时，只有"用户在等"的那几类（命令执行、补丁、MCP 调用、协作 spawn）值得把开始态也发出去——客户端按工具 id 合并两帧。正文和推理开始时是空的，内容靠 delta 到达；正文 delta 走 `stream_delta` 帧，推理只在完成时发一条（客户端的 thinking 合并是**追加**语义，重发累积文本会把内容叠成前缀串）。

**历史只能包含转录行。** `complete`、`stream_delta`、`stream_end`、`session_created`
描述的是"一次运行正在进行"，历史里没有运行，也就不该出现这些 kind。
zcode 曾为每个持久化 step 产出一条 `complete`——真实会话里占全部行数的 35%，
一行都渲染不出来，却照样计入分页、计入每一次遍历转录的扫描、计入客户端发送时记录的行数。
`history-kind-standard.test.ts` 对四家逐一把关。

**子代理的线程 id 也是适配器的责任。** Codex 用 `agent_thread_id` 指向子代理自己的同级 rollout，
该 id 来自 `SubAgentActivity` 项；spawn 本身也只以这个项出现在 item 流里，
所以 `Agent` 行就以它的 item id 命名，`completed` / `interrupted` 再用同一个 id 收尾。
子代理自己的 rollout 用与主线程完全相同的读法（item 流 + 同一个行渲染器）铺进折叠面板。

**跨路行身份是适配器的责任，不是前端的猜测活。** 一条持久化的行存在两份——
运行中的实时帧，和之后历史读回的那一行。前端把两份显示成一行的唯一诚实依据是**同一个 `id`**；
对认不上时它只能退回按文本相似度和数组下标猜，重复消息就是这么来的。

因此协议规定：**`kind` 属于转录行的消息（`text` / `thinking` / `tool_use` / `tool_result` /
`task_notification`），其 `id` 必须由引擎自己的记录推导——同一条记录，无论走哪一路、读多少遍，
id 必须字节相同。** 这条有两道闸门守着：

- 编译期：`shared/protocol/messageKinds.ts` 里 `generateMessageId()` 返回带品牌的
  `VolatileMessageId`，无法赋给转录行的 `id`（类型为 `DeterministicRowId`），写错的那一行直接编译不过。
- 运行期：JavaScript 运行时和若干从 `any` 读出的历史路径编译器看不到，由
  `enforceNormalizedMessageContract` 兜底——转录行带 `vol_` 前缀的 id 会被点名记录（消息照发，
  丢一条真回复比重复一条更糟）。

各引擎的推导依据：

| 引擎 | 行身份 | 依据 |
| --- | --- | --- |
| claude | 落盘 `uuid` | 实时 SDK 消息与落盘行的 `uuid` 同值，两路归一化出的 id 逐行相同 |
| codex | ThreadItem 的 `id`（`msg_…`/`rs_…`/`exec-<uuid>`/`call_…`），一项多行时后缀 `_<n>` / `_result`；引擎记了原因的失败回合，错误行取 `turn_id` 加后缀 `_error` | 两路读的是同一个 ThreadItem：app-server 实时推 `item/started`+`item/completed`，rollout 把同一项写进 `event_msg`→`item_completed`，id 逐字相同。失败回合的原因两路各报一次（实时 `error` 通知与 `turn/completed`，落盘 `task_complete`），报的是同一个回合，回合 id 同值，所以错误行两路同名 |
| antigravity | `msg_<sessionId>_<toolId>`（工具行）、`msg_<sessionId>_<step_index>`（正文行） | 工具调用在两路的 step 号相差一步，由 `buildAntigravityToolId` 归一后再派生行 id |
| zcode | `(message_id, part_id)`；推理段取开启该段事件的 `${id}_reasoning` | 引擎事件自带 id，段内后续 delta 沿用开段 id。实时流不发正文行 id（只有 delta），故 assistant 正文改由 `providerRowKey: zcode-message:<message_id>` 对账，两路同源 |
| cursor（只读） | 无实时行 | 仅展示原生旧会话，没有实时写入或重连执行 |
| opencode | `${消息id}_text_${n}` / `${消息id}_reasoning_${n}`（每类型在消息内从 0 计数）、工具调用 id | SSE 事件的 `ordinal` 与落盘 `content` 块按同一规则编号（v2.0.31 的计数器每条消息每类型归零，从引擎二进制源码核实），历史读侧按同规则重编号；`session.text.ended` 带全文，翻译器据此发正式正文行，流式占位行被就地顶替。工具行 id 两路仍不同，靠原生 call id（`toolId`）配对 |

**失败回合的原因只写在关回合的那条记录上。** codex 为一次失败的回合写
`task_complete`（带 `error`），不为它写任何 item——只读 item 流的读取器会留下
"一句提问、没有回答、也没有原因"。旧版 CLI 在它之前另写 `error` 事件（文本可能是 API JSON 错误体）；`readCodexFailureMessage` 会解包 `{ error: { message } }` / `{ message }` JSON 字符串，非 JSON 原样保留，历史读取同时消费 `error` 与 `task_complete` 并按 `turn_id` 去重（缺失 `turn_id` 时仅在当前活跃回合内退回 Tracker 回合 ID）。实时流报的是同一件事（`error` 通知加
`turn/completed` 的 `failed`），两路的回合 id 同值，于是错误行的 id 取 `turn_id`
加后缀 `_error`（规则在 `codex-turn-error.ts`）：刷新时持久化的那一份顶替实时的那一份，
而不是变成两条。引擎没记原因的回合没有这一行：被中断的回合落盘是 `turn_aborted`
（历史侧读成一行 "Turn interrupted" 提示），实时侧那行是本次运行自己的，不冒充回合身份——
两路之间没有可对认的行，就不假装有。

新建应用会话的初始标题（`buildCloudCliSessionName`）保留首句截取，并按等宽终端列数截断（上限 40 列，宽字符/表情按 2 列，基于 `Intl.Segmenter` 字形切分，超出时附加 `…` 且只扫描前 2,000 个代码单元以防超长粘贴阻塞创建）。

**引擎同时提供「原始记录」和「组装好的记录」时，两路都读组装的那一份。** codex 的 rollout 里
既有 Responses API 的原始条目（`response_item`：`custom_tool_call` 及其输出、`function_call`、
`message`），也有引擎自己组装好的 ThreadItem（`event_msg` → `item_completed`）；app-server
实时推送的正是后者。读原始条目意味着自己重建一遍引擎已经做过的事——把 exec 脚本反解成命令、
把补丁反解成逐文件 diff、把输出回填到调用上——而重建出来的东西带的是原始条目的 id，
和实时那份对不上，于是每条回复渲染两遍。读组装记录则两路同源：一个词汇表
（`codex-thread-items.ts`）、一个行渲染器、一套 id。

同源不等于逐字段同形：rollout 和 app-server 会把同一个字段拼成两个名字
（如用户消息的图片地址，rollout 写 `image_url`，app-server 写 `url`）。
词汇表读字段时两种拼法都要认，只按一边的拼写建测试会漏掉另一边。

引擎确实什么都没给时**不要伪造**：随机值会让对账从"知道自己不知道"变成"自信地答错"。
正确做法是让推导落在引擎记录的确定性属性上（文件内序号、step 号、数据库主键都算），
或者接受这一行无法跨路对认并在上表里写明。

跨引擎一致性由 `server/modules/providers/tests/row-identity-conformance.test.ts` 守：
同一条记录读两遍 id 必须相同，且任何转录行都不得带 `vol_` id。

`providerRowKey` 只在行 id 本身无法跨路相等、但 provider 能从两路原生数据复建出同一身份时使用；
它不承担展示 id、WebSocket `seq`、排序 `sequence` 或编辑锚点的职责。

**`providerRowKey` 的边界**：前端只在 `(provider, sessionId, providerRowKey)` 唯一对应时认定两路属于同一行，再按 provider 明确给出的正文完整度选择展示来源；正文不参与身份猜测。同 key 多候选时保留双方。Antigravity 只为实时 `agent_response` 与历史纯正文 `PLANNER_RESPONSE` 设置 `assistant-step:<step_index>`，不推广到用户、工具或 `GENERIC` 行。

**工具 id 同源要求**：live 与历史两路对同一工具调用必须产出**同一个 toolId**（理想：都读引擎原生 call id，如 zcode 的 `callID` 恰等于 live `toolCallId`）。做不到的引擎（antigravity 现状——锚点不同），影子卡去重只能靠前端指纹层 `src/modules/chat/utils/toolIdentity.ts` 兜底，新引擎接入时先回答这个问题。

**Antigravity 转录读取**：`antigravity-transcript.provider.ts` 是 compact `transcript.jsonl` 与 `transcript_full.jsonl` 的唯一读取入口。它按原生 `step_index` 以 full 覆盖同一步、保留 compact 尚未被 full 追上的尾部，并跳过损坏 JSONL 尾行；历史正文同时带明确的完整度事实。历史专属 thinking 不进入可见时间线，因为它没有可与实时流对应的稳定身份。

**会话层级要求**：会话列表只索引顶层、可由用户继续对话的 provider 会话。Antigravity 使用其摘要库的 `parent_conversation_id` 与 `nesting_depth` 识别子 agent；子 agent 不写入活动列表，已被旧版本索引的行会软归档，原始 transcript 与本地元数据保留。缺少这两个字段的旧版 Antigravity 摘要库按顶层兼容读取。

**孤儿会话回收与临时会话同步隔离**：`session-synchronizer.service.ts` 的 `pruneOrphanedSessions` 对按会话独占子目录的 Antigravity 会话检查其所属 `brain` 根目录（而非随会话一起删除的 `.system_generated/logs` 父目录），仅当 `brain` 根目录仍在且 `transcript.jsonl` 与 `conversations/<id>.db` 均已不存在时删除孤儿行。`SqliteSessionSynchronizer.upsertSession` 在 `await applySessionWorktreePlacement` 之后复查 `isEphemeralNativeSession` 与 `wasEphemeralNativeSessionUnmarkedSince`，防止运行期刚登记或刚清理注销的临时会话被迟到的扫描快照写回侧栏。Antigravity 在显式配置 `CLOUDCLI_ANTIGRAVITY_DATA_DIR` 时通过 `getAntigravityCliDataDirArgs()` 向 `agy acp` 透传 `--gemini-dir` / `--app-data-dir`，并同步约束 `getAntigravityBrainRoots` 与 `getAntigravityTranscriptCandidates` 不回退宿主 `~/.gemini/antigravity`。

### ⚠ 已知坑

- **ACP 长后台命令的静默看门狗**：`agy acp` 下被 `WaitMsBeforeAsync` 转入后台的 `run_command` 会让 `session/prompt` 一直不返回、流上全程无帧，直到命令结束（探针实测）。因此 `antigravity-runtime.provider.ts` 的看门狗（`idleTimeout` / `CLOUDCLI_ANTIGRAVITY_IDLE_TIMEOUT`，默认 30 分钟）只在本轮没有未结束的工具调用、且无挂起审批/提问卡时才把静默判为卡死；有调用在跑就续期等待，否则数小时的训练/构建会在 30 分钟时连同 agy 一起被杀。真卡住的工具仍显示为运行中的卡片，由用户停止。历史中的 `invoke_subagent` 同时支持单 Agent 的平铺参数和批量 `Subagents` 数组；启动回执支持单数 `Created the following subagent:` 与复数形式，按 planner 步号和工具位置绑定回执并还原与实时一致的 Agent 卡片身份。

  接新的 CLI 引擎时先问两句：它的非交互模式在主循环 idle 之后如何处置未完成的后台任务；以及谁为「进程永远不退」兜底。

- **会话内的权限模式归引擎所有**：app-server 形态的引擎把权限模式持久化在会话上（zcode 写 `session.permission`），而模型会在一轮里自行切进计划模式。因此设置里的权限模式是**变更时下发**，不是每轮重申：`zcode-runtime.provider.ts` 记住每个引擎会话最后下发的模式，值没变就不发 `session/setMode`。每轮重申会在两轮之间把计划模式抹掉，模型下一次调 `ExitPlanMode` 直接拿到「can only be used while plan mode is active」，审批卡片根本不会出现，而模型可以把这句报错读成「已获批准」继续动手。进程内缓存意味着服务重启后的第一条消息仍会下发一次——这是为了让重启期间改过的设置必定生效而留的取舍。

- **常驻引擎的 stderr**：app-server 形态的引擎（zcode/codex）stderr 常驻嘈杂，别逐行转发日志——supervisor/客户端保留尾部环形缓冲（zcode 4000 字符），崩溃/crash-loop/session-lost 的错误全部附带尾部；engine 崩溃的真实死因只在 stderr 里。

- **Codex 多代理下的事件流隔离与 mailbox 抢占**：
  app-server 单连接在派生子代理时，子代理通知（含 `turn/completed`、`item/completed`）会混入父会话所在的同一事件流，但带自己的 `threadId`。若 `codex-runtime.provider.ts` 的 `onNotification` 未校验通知 `threadId`，子代理的 `turn/completed` 会提前触发主 turn 的 `settle()`，导致会话被误关中断。此外，子代理投递 mailbox 邮件时，引擎默认机制（`preempt_for_mailbox_mail`）会在 reasoning/commentary 边界抢占 sampling 导致中断。CloudCLI 在 `threadSettings.config` 中显式开启 `features.defer_mailbox_preemption = true` 将抢占推迟到安全边界，并在 runtime 强制丢弃非当前会话的通知，彻底实现多代理会话解耦。驻留路径的隔离多一层：引擎自己起的汇报回合与用户这一轮分属两条通道，汇报回合的 `turn/completed` 不会兑现用户回合的等待。

- **全仓散落的引擎清单**：除上述契约点外，历史上有过 6 处硬编码 6 家列表/能力表的地方（MCP scopes、公开 API 文档 `public/api-docs.html` 的 `PROVIDER_ORDER` 等）。新增引擎后 `grep -rn "antigravity" src server public --include='*.ts' --include='*.tsx' --include='*.html' -l` 扫一遍清单类常量，防止新引擎被隐藏。
- `sessions`（运行时事件归一化/历史分页）与 `sessionSynchronizer`（落盘索引）是两个关注点，别混在一个类里。
- 归一化消息 id 必须唯一：一个原生事件拆多个 part 时要加判别后缀；分页契约 `limit: null` = 全量、`limit: 0` = 空页。

## 大结果的展示边界

一次 `read` 工具返回截图时，引擎仍保留原始图片供模型使用。CloudCLI 在保存展示副本前，通过 `server/shared/utils.ts` 的 `compactProviderPayload` 把内嵌图片写入全局资源目录，再用稳定的资源地址替换图片正文。相同图片在实时事件和历史记录中得到同一引用。工作区下载这些资源时，用稳定引用向媒体模块换取用途限定的附件链接。短期下载票据不写入引擎事件或历史。超过展示阈值的结果文本保留预览，全文通过文件资源提供，阈值以该函数为准。用户提示词保留完整原文，供编辑重发和复制；联表记录在处理 part 时携带父消息的用户角色。

Codex 的图片生成项不带媒体类型，`result` 是裸 base64。`compactProviderPayload` 识别实时的 `imageGeneration` 和历史的 `Extension`（`kind: image_gen.generation`），按文件头判断格式后存成图片资源，`result` 换成资源地址，因此不走大文本预览。`codex-thread-items.ts` 把两边读成同一个 `image_generation` 项：成功时是一条带 `images` 的助手行，失败时是一条错误行，没有图片字节但有 `savedPath` 时用文字说明保存位置。`ImageView` 项读成 `Read` 行，只记录路径，不复制文件。子代理时间线只显示文字和工具，不显示生成的图片。

```mermaid
flowchart LR
  A[引擎原始结果] --> B[展示副本]
  B --> C[媒体与大文本写入资源文件]
  C --> D[带引用的归一化消息]
  D --> E[实时广播与重连缓存]
  D --> F[历史页与历史缓存]
```

各适配器在重新序列化和批量保留记录前执行压缩，`createNormalizedMessage` 与 websocket writer 再检查输出边界。资源写入失败通过 `ProviderDisplayAssetError` 上报；JSONL 的未写完尾行可以跳过，资源错误不能按坏 JSON 忽略。资源文件先写临时文件，完整写入后原子发布。写入失败清理临时文件，已有短文件重新生成。资源文件沿用 assets 模块的鉴权、文件名校验和 SVG 下载策略。

OpenCode 逐条读取数据库并用有限窗口收集请求页，同时扫描计数以维持精确总数。ZCode 逐条读取联表记录；Claude、Codex、Antigravity 逐行读取文件，在分支、工具配对和顺序索引中保留压缩后的展示副本。Cursor 保留 blob 身份和引用关系，原始二进制 blob 逐条检查后释放。后几种格式仍需扫描和索引会话记录，不保证历史读取时间与页大小成正比。token 统计、Codex 标题提取，以及 Claude 的标题/最近活动时间/当前模型回读同样逐行读取（同步器的标题/活动时间扫描按路径缓存 `readJsonlIncrementally` 游标，只解析新追加的行），不建立整份文件字符串——会话转录可达数百 MB，而 Claude 的 watcher 每轮追加都会触发这些回读，整份读入会把 RSS 推到 PM2 内存上限。

Claude、Codex 的全历史缓存按归一化结果的序列化大小、字符串与行对象开销估算容量，不用源文件大小代替。单个超预算结果只供当前请求使用，不驻留缓存。容量常量以 `session-history-cache.service.ts` 为准（默认总预算同时是单条上限，需容纳一个大会话的归一化历史，当前 64 MiB；否则超大会话每次刷新都全量重解析）；计费是保守估计，不是精确堆测量。


## 本机执行 MCP

> 统一任务执行、五表模型、`/mcp/execution` 鉴权、工作树合并清理、回调发件箱与前端监管详见 [execution.md](./execution.md)；Worker 会话在聊天界面的接线见 [chat.md](./chat.md)「本机执行 MCP 的会话」。本节仅保留五家引擎的接入差异。

- 五家核心引擎（`claude`、`codex`、`zcode`、`opencode`、`antigravity`）均声明 `supportsTaskExecution = true` 与 `supportsCoordinator = true`；引擎常驻容量由 `IProviderRuntime.getExecutionMaxConcurrency` 实时读取（`AntigravityAcpSessionManager` 上限由 `CLOUDCLI_ANTIGRAVITY_ACP_MAX_RESIDENT` 控制，默认 4）。
- 常用引擎环境变量：`CLAUDE_CLI_PATH`（覆盖 Claude CLI 可执行路径，未命中回退 SDK 内置）、`CLAUDE_TOOL_APPROVAL_TIMEOUT_MS`（Claude 工具审批等待超时，默认 `55000` ms）、`CLOUDCLI_OPENCODE_CLI`（覆盖 OpenCode CLI 可执行路径，优先于 `which opencode`）、`CLOUDCLI_ZCODE_SILENCE_TIMEOUT_MS`（ZCode 单轮静默超时毫秒数，默认 `3600000` / 1 小时）、`CLOUDCLI_ANTIGRAVITY_ACP_IDLE_MINUTES`（Antigravity ACP 常驻进程空闲回收分钟数，默认 `10`，≤0 关闭）、`CODEX_CLI_PATH` / `CLOUDCLI_CODEX_RESIDENT*`（见上文 Codex 章节）。
- 会话身份通道（`CLOUDCLI_EXECUTION_SESSION` → `x-cloudcli-execution-session`）：Claude 走 `sdkOptions.env`；Codex 走每连接 env 并声明 `envVars: ['CLOUDCLI_EXECUTION_SESSION']`（且在 shell 命令环境中排除受管变量 `MANAGED_SESSION_SHELL_ENV_EXCLUDES`）；Antigravity 走每会话 ACP 进程 env；ZCode 经每会话 `mcpServers` 条目 env（`isolation: 'session'`）；OpenCode 为每会话另起一份带会话 ID 的桥并隐藏用户配置里的共享桥。
- 各引擎总控通过同一执行桥调用 `task_ack`。共享类型 `ExecutionCallbackStatus` 的 `acknowledged` 只表示总控已处理结果。Worker 的停机确认仍由引擎提供，不能据此设置 `stopConfirmed`。
- 停机确认与输入落盘上报差异：OpenCode 独立 Worker 取消仅凭引擎终态事件确认，在 `eventStream.connected()` 期间已中止的回合跳过 `prompt` 提交，仅 `promptAccepted` 后上报 `onUserInputPersisted(true)`；ZCode 已取消终帧带 `aborted: true`，停止受理时拒绝并撤回遗留权限/提问卡，`turn_cancelled`/`turn.cancelled` 计为终止，仅 `sendUserMessage` 获引擎确认（`promptAcknowledged`）后上报 `onUserInputPersisted(true)`；Codex 在建连/恢复期间已中止时不再入队提交，仅当 `turn/started` 绑定真实 `turnId`（非 `thread/queue/delete` 队列撤回）且非 `acceptanceUnknown` 时上报 `onUserInputPersisted(true)`；Claude 在收尾时比对会话 `.jsonl` 跑前字节偏移后是否新增非 `isMeta` 的 `user` 记录（无磁盘脚本流回退 stdin 回显/响应观察）；Antigravity 在 `session/prompt` 发出后中止时通过 `AntigravitySessionsProvider.fetchHistory` 比对跑前/跑后持久化用户消息数确认落盘；Claude 错误结果以 `exitCode 1` 收尾且不触发空闲重发。
- `/api/agent` 与执行 MCP 共用调度层，起跑前将 `model`/`effort` 写进会话行，续跑未显式传 `effort` 时沿用会话已记录值。

## 无工具临时结构化提炼（`runEphemeralAgentPrompt`）

`server/modules/providers/services/ephemeral-structured-prompt.service.ts` 通过 `providers` 模块导出 `runEphemeralAgentPrompt`，供后台维护链路（如 `BotAutoConsolidator`）直接调用本地 Coordinator 引擎（默认跟随 Bot 自身配置，也可在「设置 → Bots → 后台模型」通过 `/api/bots/settings/consolidation` 固定指定全局默认后台引擎/模型/思考档位及按动作 `overrides`（`consolidation` / `dream` / `agenda_check` / `title_generation`））完成结构化 JSON 提炼，无需额外云端 API Key 且绝不污染侧栏会话列表：

- **Codex**：原会话已有常驻进程时经 `borrowCodexAuxiliaryThread` 借出 `ephemeral: true`、`sandbox: 'read-only'`、`approvalPolicy: 'never'`、`dynamicTools: []` 临时线程，无常驻进程时起一次性 `createCodexTitleWorker` 并在 `finally` 销毁；原生下发 `outputSchema` 约束 JSON 形状，抢占取消时立即 `turn/interrupt` + `thread/unsubscribe` + `release()`。
- **Claude**：直接走 `@anthropic-ai/claude-agent-sdk` 的 `query`，固定 `persistSession: false`、`tools: []`、`allowedTools: []`、`permissionMode: 'dontAsk'`、`settingSources: []`、`strictMcpConfig: true`、`maxTurns: 1`，绑定 `AbortController` 实时中断。
- **OpenCode**：建一个 deny 全部工具的空会话，经 `POST /api/session/:id/generate` 取一次不落历史的回答后删除（`opencode-ephemeral-prompt.ts`），会话 id 同样登记进忽略集。不用免会话的 `generate/text`：它认不出用户配置里的 provider（2.6.7 实测）。
- **ZCode / Antigravity**：使用未入库的合成会话 id 调用 `providerRuntimeService.run`（`forceNewSession: true` 跳过合成 id 的 resume 查找、`residentBetweenTurns: false`、`suppressNotifications: true`、`unattended: true`；ZCode / Antigravity 均传 `disableMcp: true`（ZCode 使 `session/create` 发送 `mcpServers: []`、`toolAllowlist: []`、`dynamicWorkflowEnabled: false`、`offPeakToolEnabled: false`，Antigravity 启动 ACP 时附加 `--include-default-customizations=false`、发 `mcpServers: []` 且不注入 `CLOUDCLI_EXECUTION_SESSION`），避免加载用户 MCP 或拿合成 id 触发 `ExecutionMCP` 401；ZCode 回合结束时将 `idleSessions` 条目标记归档以免阻塞工作区释放；两者均使用 `permissionMode: 'default'` 避免引擎注入 `/plan` 规划指令，并由各自运行时的 `unattended: true` 兜底拦截审批（Antigravity 在 ACP `session/request_permission` 直接返回 `cancel`，ZCode 在 `ZCodeRunLifecycle` 直接拒绝 `interaction/requestPermission` 与取消 `interaction/requestUserInput`）），抢占时直连 `providerRuntimeService.abort`；捕获到引擎原生会话 id 时立即登记到 `providers/shared/sessions/ephemeral-native-sessions.ts` 的运行期忽略集（`SqliteSessionSynchronizer` 扫描共享 SQLite 时跳过该 id，避免运行期间被文件监听器同步进侧栏）并清掉可能已抢先入库的外部影子 `sessions` 行（同时广播 `broadcastSessionRemoved`）；待运行 Promise 实际 settle 后分别调用 `ZCodeSessionsProvider.cleanupEphemeralSession`（开启 `PRAGMA foreign_keys = ON` 与 `busy_timeout` 直接删除 `session` 行并级联清理消息/part 及 `model-io-<id>.jsonl` 与派生缓存，避免 `v4/storage/sessionData/purge` 因会话仍在 `session_runtime_presence` 而回报 `kept` 跳过删除或全表扫描 `part` 阻塞引擎，且写库失败时显式抛错以保持忽略集生效）与 `AntigravitySessionsProvider.cleanupSession`（含 Antigravity `conversation_summaries`、`conversations_fts`、`conversation_parents` 以及 `cache/conversation_metadata.json` 清理；Antigravity 非驻留回合 `residentBetweenTurns: false` 在 `AntigravityAcpSessionManager.release()` 中等待 ACP 子进程彻底退出后再 settle 运行 Promise，防止子进程关停刷写与清理竞态）回收临时原生存储，回收完成后先兜底删除影子 `sessions` 行，再在原生回收成功时注销忽略集条目（避免抢占中止路径与子进程退出竞态）。后台取消与临时存储回收异常均输出结构化告警日志，跨模块共享的整理契约（含 `'idle' | 'clear' | 'rotation' | 'compact'` 四类触发边界、`BotConsolidationContext` 预装的本轮前台已执行记忆操作/绑定定时任务摘要/冷归档预召回记忆、`supersedesRecordId` 与 `invalidatedRecordIds` 纠错淘汰字段）、压缩噪声判定辅助函数（`isBotConsolidationCompactionNoise`）、`BotWorkspaceWatcher` 契约与 MCP `toolResult` 解包工具（`normalizeMcpToolResult` / `isMcpToolName`）统一收口于 `server/shared/`，`codex-thread-items.ts` 的 rollout 与 app-server 两条 `mcp_tool_call` 读取分支共用同一归一化辅助函数。

IM 平台与模型 Provider 独立：Slack 与微信适配器支持文本、图片、文件、语音/媒体及斜杠命令，默认复用 Bot 的 provider 与会话，也支持按渠道连接覆盖为 `BOT_COORDINATOR_PROVIDERS` 内的独立引擎/模型并受远程权限上限钳制；不创建 IM 专属模型引擎。实现边界见 [IM 通道](im-channels.md)。

本机识别器（Zipformer、X-ASR 或 Paraformer）不是新的引擎或 provider：宿主识别定稿后走与键入文字相同的交互提交与运行权限检查。录音层不解释斜杠命令，不通过语音回答审批；识别模型不可用不改变 provider 和手动 TTS 配置。
