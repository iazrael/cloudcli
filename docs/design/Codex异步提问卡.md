# Codex 异步提问卡

> 状态：首轮已实现（5e18b364）；第二轮「已答收敛」已实现（acb13520）+ 导出修复（e39bf256）；第三轮「评审拍板项落地」已实现；第四轮「提问推送通知」已实现 · 基准：147e47d3 / 2026-12-22
> 分支：`feat/async-question-push`（首轮 `feat/codex-async-question`、第二/三轮 `fix/async-question-answer-polish` 已合入）
> 目标：Codex 在回合中途提问时，页面显示可点的提问卡；点选项即答，回答插话进当前回合，不打断模型正在做的事。

## 为什么要改

真实会话 `38d203ea-0ce0-4544-a94f-690e11c0a422`（2026-12-12）：模型调用 `request_user_input_async`，让用户去网页点「I agree」后告知它，选项是「我已在网页确认」。页面把它当普通正文渲染，选项成了一颗 markdown 圆点；用户只能手动打字回答，而回合进行中发消息会中断当前回合——记录里原回合被 `turn_aborted (interrupted)`，2 秒后才开新回合。这个工具的设计本意是「边问边干」，中断正好相反。

## 引擎的真实语义

以下从本机 `codex-cli 0.171.0` 导出的协议绑定和源码标签 `rust-v0.171.0` 核实：

- `request_user_input_async` 的参数是 `questions: [{ title, options? }]`。工具立刻返回 `{"accepted":true}`，回合继续。
- 提问作为一个 `agentMessage` 线程项下发，带 `delivery: "async"` 和 `questions`。`text` 是各问题的 `标题 + "\n- 选项"`，多个问题之间空一行。实时通知和历史记录（rollout）字段名相同。
- 官方客户端的应答是一条用户消息：`<send_user_message_question_reply>` 包住 `[{ answer, question, questionItemId }]`，插话进当前回合。`questionItemId` 是 `JSON.stringify(["request_user_input_async", <消息项 id>, <问题下标>])`。界面上显示为「`> 标题` + 空行 + 回答」。
- 官方 TUI 的交互区在输入框上方：选项单选、首个为推荐项、始终可自由输入；到达时不抢焦点；回合结束时清掉未答提问。
- 上游 claudecodeui（v1.37.13）没有实现。

## 方案

### 一、线程项带上提问，正文去掉选项行

`codex-thread-items.ts` 的两个读取器（rollout 与 app-server）遇到 `delivery === "async"` 且 `questions` 非空的智能体消息时，把问题收进 `agent_message.questions`。正文里的选项行是引擎自己拼的，按同样的拼法反推：只有正文与「标题 + 选项行」完全吻合时才去掉选项行，对不上就保留原文（与官方 TUI「元数据与正文不一致就不再修饰」一致）。

用户消息若是应答信封，解析成 `user_message.answeredQuestions`，正文换成回答本身。信封不完整（缺字段、JSON 坏、前后有多余文字）时按普通文字处理，不解析。

信封只在服务端构造：前端的回答动作发的是「友好文本 + 结构化 `answeredQuestions` 选项」，Codex 运行时在发送与插话两个方向上都把答案包成信封再交给引擎。这样信封不经过 websocket，前端的乐观回显、插话卡片、排队草稿这些直接显示原文的地方不会漏出引擎格式；服务端再把它翻译回去（正文换回答、字段带上答案）。

`codex-sessions.provider.ts` 的 `normalizeHistoryEntry` 把这两个字段带到 `text` 行上；实时与历史共用这一处，两条路径不会漂移。

### 二、线协议

`shared/protocol/chatEvents.ts` 增加 `AsyncQuestion`、`AnsweredQuestion` 两个类型和两个可选字段，都只出现在 `text` 行：

- 助手行 `asyncQuestions`：`[{ id, title, options }]`，`id` 就是 `questionItemId`。
- 用户行 `answeredQuestions`：`[{ id, question, answer }]`。

`messageKinds.ts` 的 `text` 字段集和 `normalized-message-contract.ts` 的字段白名单同步登记。前端只看字段，不按引擎名分支。

### 三、Codex 插话

`codexRuntime` 补上 `steer`：活动回合的 `turnId` 存在且状态为 `running` 时调用 `turn/steer`（`expectedTurnId` 作前置条件），否则返回 `false`。常驻进程经会话管理器在它自己的连接上调用，并校验进程代次；短连接直接用本轮的连接。确认等待 10 秒（两路共用同一个 `STEER_CONFIRMATION_MS`）：引擎收下输入就应答，超时按拒绝处理，消息改走普通发送。

回显配对：引擎对插话的回显行 id 是引擎自生成的（`UserMessageItem.id = new_item_id()`），发送 id 记在 `clientId` 字段里随行带回。线程项读取器把它带成用户行的 `clientMessageId`，前端实时处理在报 `delivered` 时优先用配对；否则已读走的回答会在回合结束时被误判成未读、塞回输入框（独立审查发现的 blocker，已修）。

WebSocket 侧 `chat.steer`、`chat_steer_accepted`、`STEER_UNAVAILABLE` 及前端的回退都是现成的，不改；网关把客户端的 `answeredQuestions` 选项原样带给运行时。`supportsSteering` 由「运行时有没有 `steer`」推导，Codex 回复中时 composer 因此出现「插话」按钮（`canSteerRunningTurn`），能力基线测试随之更新。

### 四、前端

展示形态（已与产品确认）：时间线卡片 + 输入框上方待回答条。信封不出现在前端任何位置：卡片和待回答条发的是结构化回答（`AsyncQuestion` 的 id + 回答文本），由服务端包成引擎信封。

- **时间线卡片**（`AsyncQuestionCard`）：助手正文恰为提问本身时不再重复渲染（见第五节），下面跟一张提问卡，每个问题一行选项按钮，点选项即答；「其他…」展开行内输入。回合在跑时走 `chat.steer`，回合已结束走普通发送（`chat.send` 的 `answeredQuestions` 选项）。回答后卡片折叠成一行「标题（截断）· 已回答」，点按展开完整标题与全部选项；答案不再以 chip 重复。
- **待回答条**（`AsyncQuestionBar`）：有未答提问时显示在输入框上方，全部未答问题各占一张紧凑卡。回合不停出新内容会把卡片顶出视口，这一条保证随时能答。可跳过——只在本条里隐藏（本地 state），转录卡上还在。
- **回答气泡**：带 `answeredQuestions` 的用户行正文就是回答本身；不再在正文上方引用所答问题——提问由上方紧邻的折叠卡片表达，问答靠相邻配对。
- **已答状态**：`collectAsyncQuestions` 从时间线行推导——助手行的 `asyncQuestions` 是提问、用户行的 `answeredQuestions` 是回答，卡片、待回答条、气泡三处共用这一个推导，不设平行状态（frontend.md 的规则）。回答在途时（插话已接走、回显未到）按钮禁用，状态由 composer 的 `pendingAnswers` 跟随插话卡片的生命周期清理。

不做 30 秒自动跳过：真实场景里用户离开两分半才回来，计时跳过会误伤。

## 五、已答收敛（2026-12-12 第二轮）

首版把同一问答渲染了四处：助手正文（提问标题）、提问卡（标题 + 答案 chip）、用户行引用（问题再引一遍）、回答气泡。已回答的提问不再有操作价值，信息却四处重复。收敛为「问只出现一次（卡片）、答只出现一次（气泡）、靠相邻配对」：

- **正文去重**：助手行正文与提问标题完全一致时（服务端只在正文与「标题 + 选项行」拼装完全吻合时才剥选项行，前端按剥完的标题拼装式精确比对，`isQuestionOnlyRow`）不再渲染正文，提问由卡片承载。引擎在问题外多说了话时对不上拼装式，正文照常渲染——这是特性不是缺陷。
- **已答卡片折叠**：整卡折成一行「? 标题（单行截断）· 已回答」，点按展开完整问题与全部选项（只读列表，不再可点，选中的选项标实心点、自由文本回答则不标）；展开后标题由展开块唯一表达，折叠行只剩状态标签，不重复两遍；答案 chip 移除，回答只在气泡里出现。未答卡片维持完整交互不动。
- **用户行引用改条件渲染**：回答行与前一行提问卡相邻时不引用——相邻即配对；被工具行、正文等隔开时（steer 回显落在流中间是常态）气泡上沿以「↩ 问题标题（单行截断）」引用所答问题，短答案不至于无从辨认。
- **静态导出**：导出文档走同一渲染且默认展开（`defaultExpanded`，由 `TranscriptRenderContext` 的 `isExporting` 打开），折叠交互在无 JS 的导出里不吞掉问题与选项。导出侧用 `collectAsyncQuestions` 从行推导答案传给渲染（`TranscriptExportDocument`），否则已答卡在导出里会错显成未答开放卡——独立产品评审发现的缺陷，已修。

改动面：`src/modules/chat/utils/asyncQuestions.ts`（`isQuestionOnlyRow`）、`transcript/MessageComponent.tsx`（正文去重、删引用块）、`transcript/AsyncQuestionCard.tsx`（折叠态）与对应测试。协议、服务端、待回答条均不动。

## 改动范围

| 文件 | 改什么 |
| --- | --- |
| `shared/protocol/chatEvents.ts`、`messageKinds.ts` | `AsyncQuestion`、`AnsweredQuestion` 类型；`text` 行的两个字段 |
| `server/shared/normalized-message-contract.ts` | 字段白名单登记 |
| `server/modules/providers/list/codex/codex-thread-items.ts` | 两个读取器收 `questions`；应答信封解析；行与消息上带字段 |
| `server/modules/providers/list/codex/codex-sessions.provider.ts` | `normalizeHistoryEntry` 透传两个字段 |
| `server/modules/providers/list/codex/codex-runtime.provider.ts`、`codex-session-manager.ts` | `steer`；常驻回合的插话调用 |
| `src/shared/types.ts`、`src/shared/utils.ts` | 类型再导出；应答信封的构造 |
| `src/modules/chat/transcript/`、`src/modules/chat/composer/`、`src/modules/chat/hooks/` | 提问卡、待回答条、回答气泡、回答动作 |
| `src/modules/chat/locales/*/chat.json` | 文案 |
| `docs/core/chat.md`、`docs/core/providers.md` | 同步协议与能力 |

## 验证

1. 线程项：同一提问在 rollout 与 app-server 两种读法下得到相同的行；正文去掉选项行；正文与元数据不吻合时保留原文。
2. 应答信封：完整信封解析成 `answeredQuestions`；单对象与数组两种写法；坏信封按普通文字处理。
3. 线协议：两个字段通过出站契约，不被剥掉。
4. 插话：活动回合调用 `turn/steer` 并带 `expectedTurnId`；无活动回合返回 `false`；进程代次不符时拒绝。能力基线更新。
5. 前端：卡片三态（待答、已答、回答中）、待回答条的显示与跳过、回答气泡的引用显示、`STEER_UNAVAILABLE` 回退为普通发送。
6. 开发端口上用真实 Codex 会话走一遍「提问 → 点选项 → 回合不中断 → 卡片显示已答」，截图目视检查；回合结束后再答一次，确认按新回合发送且模型正常读到。

## 风险与回滚

- **插话是新接入的调用**。回合刚结束时 `turn/steer` 会被拒，靠现有的 `STEER_UNAVAILABLE` 回退兜底。模型在下一次工具调用边界才读到回答，不是即时。
- **能力面扩大**：Codex 回复中时 composer 多出「插话」按钮，影响面比提问卡大，需要一并验收。
- **信封格式必须完全一致**，否则 Codex 当普通文字处理，卡片也关联不上回答。
- **回合结束后回答**走新回合：信封在非插话回合里的解析行为尚未在源码中核实，以第 6 项实测为准；不行就退回官方兜底格式「`> 标题` + 回答」。
- **回滚**：改动集中在 Codex 模块、协议的两个可选字段和一处前端渲染，revert 一个提交即可；老字段不受影响。

## 进度与缺口

- 第二轮（已答收敛）：前端四处渲染去重已实现；窄测试 13 项、前端全量 1989 通过，双端 typecheck、lint（262 条，与 main 基线持平，触达文件 0 警告）、build:client 通过。
- 第二轮遗留：含已答提问的真实会话目视截图未做（dev 端口与生产共用会话数据，造数会污染真实会话；组件测试已覆盖折叠/展开/去重的 DOM 结构），随下次真实会话顺带核对。
- 独立产品评审（2026-12-12）：结论「基本合理但有隐患」。已修：导出文档未传答案推导，已答卡错显成未答开放卡（第三轮）。拍板项落地（第三轮）：插话回显隔开时条件引用、展开态标题去重、只读选项标中、折叠行触控高度。维持 backlog：用户不经卡片直接打字回答时卡片保持未答可点（首轮即有，低频高成本）。

- 服务端（协议字段、线程项读写、信封解析与包装、`turn/steer`）与前端（卡片、待回答条、回答气泡、回答动作、i18n）已实现；服务端全量 2854 通过、前端全量 1983 通过，双端 typecheck 与 lint（回到基线 300 条）通过。
- 开发端口（3011/3012）历史会话目视验收通过：转录内提问卡（正文选项行已剥掉、改为可点按钮）与输入框上方待回答条均正常渲染。实时插话闭环（提问 → 点选项 → 回合不中断 → 回显已答）因账号 Codex 配额耗尽（14:27 恢复）暂未实测，待配额恢复后补。
- 不在本次范围：`send_message_to_user_async`（同样 `delivery: "async"` 但无选项）的高亮；~~提问到达时的推送通知~~（第四轮）。
- 已知差异（均为优雅降级，不影响闭环）：选项长度上限按 JS UTF-16 长度过滤、官方 TUI 按 UTF-8 字节，CJK 长选项两侧取舍不同，最坏情况是正文保留圆点列表；旧版桌面端「以整条消息 id 应答」的信封无法按问题 id 配对，卡片会一直显示未答（官方 TUI 有兜底，本仓未做）。

## 六、提问推送通知（2026-12-22 第四轮）

首轮遗留的「提问到达时的推送通知」。事实核对（2026-12-22，基准 147e47d3）：带 `asyncQuestions` 的助手行走的是普通 `text` 帧链路，而服务端唯一的「等你回答」推送触发点是 `chat-session-writer.service.ts` 的 `outbound.kind === 'permission_request'` 分支，所以 Codex 提问卡到达时三个通知通道（Web Push / 桌面中继 / webhook）都不发；回合继续跑也不触发 `notifyRunStopped`。其他引擎的提问（Claude 的 AskUserQuestion、agy 的 `ask_question`、opencode 的 question）走同步 permission 管线，能收到推送——Codex 异步提问是唯一静默的形态。

### 方案

沿用 approval 卡的既有通知管线，不新增通道、不改偏好结构：

- **orchestrator**：`notification-orchestrator.service.ts` 新增 `notifyAsyncQuestion`，与 `notifyPermissionRequired` 并排。`kind: 'action_required'`（走现有 actionRequired 偏好开关）、`code: 'question.asked'`、`meta: { rowId, questions, sessionName }`，dedupeKey 为 `provider:async_question:sessionId:rowId`——同一行的重发（流式 upsert、多路径重复投递）在 20 秒去重窗口内塌缩成一条。
- **payload**：`buildNotificationPayload` 的 CODE_MAP 增加 `question.asked` 条目，正文取问题标题（单问题直接用标题；多个取第一个并附 `(+N more)`），走统一的 `providerLabel: 消息` 拼装，推送标题仍是会话名。
- **接线点**：`chat-session-writer.service.ts` 的 `send()` 在 permission 分支旁补一个 `text` + `role: 'assistant'` + `asyncQuestions` 非空的分支，调 `notifyAsyncQuestion`（options 注入点命名 `notifyAsyncQuestion`，测试可替换，与 `notifyPermissionRequest` 同款）。writer 是所有引擎实时行的唯一咽喉，未来其他引擎若实现同样的异步提问，行上带同名字段即自动获得推送，无需 per-engine 接线。
- **webhook 通道不动**：`describeLifecycleEvent` 只转发 run 生命周期 code，`question.asked` 与 `permission.required` 一样返回 null——外部 bot 管线订阅的是回合结果，问题等待属于界面内交互，不外发。

范围外刻意不做：提问被回答后的撤回推送；`send_message_to_user_async` 高亮。此前这里写「tag 相同的后续 run.stopped 推送会覆盖旧推送，无堆积问题」，与代码不符，2026-12-22 核对后更正：推送 tag 是 `<provider>:<sessionId>:<code>`（`buildNotificationPayload`，`data.tag`），`question.asked` 和 `run.stopped` 的 tag 不同，后续 `run.stopped` 推送不会覆盖提问推送。所以未处理的提问推送会一直留到用户点掉或清除，同会话多次提问会并排堆着。

### 验证

1. writer 窄测试：带 `asyncQuestions` 的助手行触发一次 `notifyAsyncQuestion`（注入 stub 收参数）；无提问的行、用户行带 `answeredQuestions` 不触发。
2. payload 测试：`question.asked` 的 CODE_MAP 单问题/多问题正文，坏 meta 回退默认文案。
3. `npm run typecheck`、`npm run lint`、服务端窄测试通过。

实测（2026-12-22）：writer 窄测试 11 项、orchestrator 窄测试 6 项通过；服务端全量 3130 通过 0 失败；typecheck 通过；lint 317 条警告与 main 基线持平、触达文件 0 警告；build 通过。引擎自启后台回合的提问**同样推送**：`publishSessionEvent` 落到会话通道的 `ChatSessionWriter.send`（`chat-run-registry.service.ts`，未注入 stub、用默认通知服务），channel 通常由 startRun 以真实 userId 建好——后台 approval 也一直这样推，提问与之对称。独立审查初版结论「后台回合不推送」是只查了 provider 侧没查 registry 侧的误判，已按代码事实修正本文档。

### 风险与回滚

- 通知走 `action_required` 偏好：关掉该开关的用户收不到提问推送——与 approval 卡一致，属预期。
- 推送正文含问题标题，等于把会话内容送进推送（iOS 锁屏可见）——approval 卡的 toolName、run.stopped 的回复预览已同样处理，风险等级不变；标题经回复预览同款 160 字符上限截断，超长推送不会撞 web push 4096 字节协议上限整体失败。
- 回滚：单提交 revert 即可，协议字段、前端、webhook 均未动。
