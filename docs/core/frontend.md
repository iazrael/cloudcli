# 前端架构（Frontend）

> 基准：784e5930 / 2026-12-25
> **核心文档**：改动 `src/shared/**` 或聊天渲染/性能相关代码时**必须同步更新本文**。
> 普通 bug 修复不动架构的不需要更新（提交时走 `--no-verify`，见 `AGENTS.md`）。

模块规范（目录职责、命名、API 访问层）见 `.agents/skills/frontend-module-standards/SKILL.md`；聊天链路的服务端侧见 [chat.md](./chat.md)。

Bot 列表和会话栏通过 Bot 摘要读取议程未读提醒数（`agendaUnread`），`bots_changed` 触发刷新。短期工作台定位为纯只读透明观察窗（仅保留顶栏「自主复查」硬熔断开关、展开检查记录/跳转会话，以及将卡片引用到聊天输入框由对话驱动更新）。

聊天输入框和快捷设置共用 `useProjectSlashCommands`，仅在当前引擎声明 `supportsContextClearing` 时显示内建 `/clear`。

聊天和定时任务的多行输入框共用 `src/shared/utils.ts` 中的 `resizeComposerTextarea`，按行高、内边距和最大高度计算尺寸，保留滚动位置。聊天输入框紧凑态高度上限为移动端 3 行（`5.5rem`）/ 桌面端 6 行（`10rem`），iOS 虚拟键盘态不超过 `5.5rem`，超过 2 行时显示全屏编辑按钮。

## 技术栈与入口

React 18 + TypeScript + Vite 7（`vite.config.js`，别名 `@` → `src/`，`@shared` → 仓库根 `shared/`），测试 vitest，i18n 用 react-i18next。入口 `src/main.tsx` → `src/App.tsx`：两个工作区路由 `/` 与 `/session/:sessionId`，Context 挂载顺序也在 `App.tsx`。

侧栏首次打开设置时通过 `React.lazy` 加载设置弹窗，`Suspense` 只包住该弹窗。设置页依赖插件面板，插件又通过工作区引用侧栏。保留这处动态导入可避免 `module-plugins` 和 `module-settings` 互相静态导入。

## 全局状态分层

| Context | 文件 | 管什么 |
| --- | --- | --- |
| `WebSocketContext` | `src/shared/context/WebSocketContext.tsx` | WS 单例；帧同步分发给订阅者，**帧不进 React state**；帧类型 `ServerEvent` 定义在 `src/shared/types.ts`，此处只 re-export |
| `AuthContext` | `src/modules/auth/context/AuthContext.tsx` | token、登录态 |
| `ThemeContext` / `UiPreferencesContext` | `src/shared/context/` | 主题与 UI 偏好（`userSettings.ts` 统一读写：服务端 `auth.db` 是 source of truth，localStorage 只做首屏镜像；主题、语言、六家引擎权限、代码编辑器设置、`uiPreferences` 开关包、聊天消息字体偏好 `chatFontFamily` 都归它） |
| `SessionProtectionContext` | `src/shared/context/SessionProtectionContext.tsx` | 会话保护 / PWA 冷启动恢复 |
| `ProjectsStateContext` | `src/modules/project-workspace/context/ProjectsStateContext.tsx` | 项目/会话列表（消费 `session_upserted` 等侧边栏 WS 帧） |
| `PermissionContext` | `src/modules/chat/context/PermissionContext.tsx` | 聊天权限批准 |
| `PluginsContext` | `src/modules/plugins/context/PluginsContext.tsx` | 插件 |
| `DownloadContext` | `src/modules/downloads/context/DownloadContext.ts` | 下载请求入口 `(source, name)`；下载模块所有，共享查看器与各业务入口经 `@/modules/downloads` barrel 消费 |

聊天消息**不走 Context**：走 `SessionTimelineStore`（框架无关）+ `useSessionStore` 适配器，见 [chat.md](./chat.md) 的四层结构。

审批附言状态既不走 Context 也不进时间线：`src/modules/chat/utils/approvalNoteStatusStore.ts` 是按会话分桶的内存 store（`useSyncExternalStore` 订阅，每会话留 10 条）。`approval_note_status` 帧由 `useChatRealtimeHandlers` 写入（时间线路由动作是 `none`，不建消息行），`chat_subscribed.approvalNoteStatuses` 在订阅时水合；阶段只升不降，`failed` / `cancelled` 是终态、不被重放的旧帧覆盖；用户关掉的状态条只记在本页，其后的非终态更新不再出现。输入框上方横幅在有挂起审批卡或本会话有附言状态时挂载。

插件槽位有三种：`tab`（工作区标签页）、`toolRenderers`（聊天工具行）、`permission-card`（审批卡内；宿主不自带界面，文案与交互由插件提供）。只有 `tab` 进 `WorkspaceTabs`；`permission-card` 按 `permissionCardProviders`（引擎 id 或 `*`，不声明即对所有引擎生效）匹配当前会话引擎后挂进 `PermissionRequestsBanner`，原生同意/拒绝按钮仍由宿主渲染，插件提交期间置灰。插件拿到的宿主接口只有 `submitDecision`（走审批回执端点）和指向自己插件服务端的 `rpc`；`tab` 与工具行渲染器宿主另有 `archiveProject`/`deleteProject`（按路径解析项目）与 `archiveSession`/`deleteSession`，走侧栏同款端点并做同款本地清理与静默刷新（`usePluginProjectActions`），结果一律是值不是 rejection；状态条另有 `dismissNoteStatus` / `insertIntoComposer`。插件碰不到登录令牌与 WebSocket。`permission-card` 模块与工具行渲染器同一套加载方式（带鉴权取资产 → Blob URL import，按「插件:入口」缓存，更新/卸载时失效）；加载或渲染失败只打 console.error，回退为纯原生审批卡。

输入框草稿和排队消息也不走 Context：`src/shared/chatDrafts.ts` 按作用域（会话 id，或新会话的 `project:<id>`）存，服务端 `auth.db` 为准，localStorage 只做首屏镜像，订阅用 `subscribeToChatDrafts`。文本保存和队列追加、清空使用独立接口；重载逐字段保留尚未确认的本地文本和请求期间变化的队列。排队消息只由服务端发出，页面只回显与派发指纹匹配的本地消息，其他内容由历史补齐，见 [chat.md](./chat.md) 的「排队消息与草稿协议」。退出登录使未完成请求的结果失效，不能重新填回上一用户的数据。「引用到新会话」的引用块同样写进 `project:<id>` 草稿作用域，引用来源只记录在消息文本内的 `/session/<id>` 归属链接里，不设独立状态（机制见 [chat.md](./chat.md) 引用回复一节）。工作区经 `ChatInterfaceProps.onStartNewSession` 把 `handleNewSession` 交给聊天，是聊天开新会话的唯一入口。

项目展开偏好由 `UiPreferencesContext` 管理，默认关闭；开启后允许多个普通项目分组展开。展开集合使用数据库 projectId，保存在当前浏览器中。读取失败时仍能手动展开项目，写入失败时记录告警并保留内存中的展开状态。运行中分组使用独立的折叠集合。权限模式名称按输入栏实际剩余宽度显示，布局测量跟随输入栏、工具和发送控件的尺寸变化，不用屏幕断点推断输入区宽度。

`SessionProtectionContext` 的活动表区分主轮和后台等待两个阶段。后台等待包括任务执行和后续汇报，卡片消失不等于活动结束；后台结束事件只清后台阶段，新主轮会建立自己的活动。阶段交接不依赖毫秒时间比较。消息排队、中止资格和提示音按后台等待状态判断，具体链路见 [chat.md](./chat.md)。

活动项还带一个"在等引擎"的标志：常驻引擎把已提交的回合握在原生线程空闲之前，这段时间活动药丸显示"排队中——等引擎空闲"，按钮说明它取消的是排队中的消息，而不是停止正在跑的回合。这个标志既来自 `running-sessions` 的轮询，也来自引擎自己发的活动状态帧；两者都走同一份活动项，轮询不报它的时候保留上一次的值。"在汇报"（`reporting`，挂在后台条目上）走同一条路：后台工作结束后引擎自己起一轮汇报，药丸显示"正在汇报后台结果"，仍有后台工作时在旁边列出，没有时不显示任务数；运行时在会话还有工作时总是明确报出这个标志，汇报结束就报 false，否则保留上次值的规则会让它停在 true。

主轮进行中时，`running-sessions` 轮询把该会话仍在运行的任务（`tasks`）挂在活动项上，药丸在动作词后面列出任务名（"处理中… 子代理 xxx"），圆点仍是主轮颜色、停止按钮保留。任务名跟着活动项走：这一轮在排队等引擎时同样列出，按钮仍是取消排队；任务名不再只在后台阶段显示。

前后端共用的 `NormalizedMessage` 是聊天时间线的 wire contract；provider 给出的跨路行身份和历史正文完整度必须由 WebSocket 与历史接口原样传入 `SessionTimelineStore`，不能在视图模型层重新生成。身份的分段与对账规则见 [chat.md](./chat.md)。本地图片的签名申请与字节加载分离，机制见下文“图片直连与缓存”。

`WebSocketContext` 只分发当前 socket 的回调，已被替换连接的迟到正文、打开和错误回调不能改变新连接。连接建立后，聊天接收器主动订阅已有会话，先通过确认建立网关代次，再让带代次的事件进入时间线。`SessionTimelineStore` 的连续应用游标与确认水位分开；有界缺口缓存、逐事件状态和指令执行、历史恢复基线见 [chat.md](./chat.md)。接收器不另建去重账。历史恢复失败提示使用 `chat.replay.recoveryFailed` 文案，简体、繁体和英文登记在各语言的 `chat.json`，其他语言沿现有英文回退。提示复用错误卡，不增加持久化消息；恢复成功后移除。
人设卡片从历史消息读取服务端确认时间，不使用浏览器存储记录应用状态。

输入框上方只展示待发送和发送失败的定时消息，当前会话运行结束时刷新消息。定时任务由任务管理页展示和删除。


## Provider 相关前端（零分支原则）

- **能力/目录的唯一来源是后端**：`useProviderCapabilities`（`GET /api/providers/capabilities`）+ `useChatProviderState`（聊天侧管理自定义模型增删并同步写入共享缓存）与共享缓存 Hook `src/shared/hooks/useProviderModelCatalog.ts`（走 `api.providers.models`，模块级缓存、在途去重与变更订阅，聊天改动自定义模型后 `BotFormModal` 等非聊天消费者实时同步）。
- **Bot 会话首轮权限继承与即时持久化**：新建/打开 Bot 会话时服务端返回持久化 `permissionMode`，`useChatProviderState` 在本地无该会话显式覆盖前以 `default` 兜底并从 `/active-model` 恢复服务端记录的 `permissionMode`（防止 Provider 全局 `bypassPermissions` 泄漏到新建 Bot 首轮），且用户在输入框切换已有会话权限时同步调用 `api.providers.setSessionActivePermissionMode` 落库。
- **多 Provider 统一模型弹窗**：`src/shared/ui/UnifiedModelPicker.tsx` 收口可搜索、按供应商折叠的跨引擎模型选择器（支持 `allowedProviders` 过滤，如 Bot 场景仅展示 `BOT_COORDINATOR_PROVIDERS`），由聊天空态 `ProviderSelectionEmptyState`、`BotFormModal` 与设置页 `BotConsolidationSettingsSection` 共用。 设置页的父弹窗层级为 9999，Bot 记忆的模型选择器须将 Portal 外层放在它上方，否则设置页会拦截点按。
- **回退镜像**：`src/shared/providerCatalogFallback.ts` 只用于首屏与请求失败兜底，由 parity 测试钉住与后端一致；**其 key 顺序是全应用引擎规范顺序**（一处改动不要在别处另排顺序）。
- 共享模型选择器由调用方传入当前选项和保存失败状态（`modelSaveFailed`）。菜单区分保存失败与模型目录加载失败，聊天会话的保存与回滚由 [聊天状态层](./chat.md#模型选择与分组呈现composermodelmenu) 处理。
- 本地选择持久化为 `<provider>-model` / `<provider>-effort`（`useChatProviderState` 直接读写 localStorage，设备本地，不经 preference store）；共享选择器 `src/shared/ui/ComposerModelMenu.tsx` 完全按当前模型目录的 `effortOptions` 动态投影推理深度分段条与执行模式卡片，不按引擎名写分支，并按 `scopeKey + model` 隔离执行模式回退深度，配合 `useComposerMenuAnchor` 在桌面短上沿空间自动向下翻转及整层滚动兜底。
- 引擎外观：`src/shared/providerDisplay.ts`（显示名）、`src/shared/ui/LLMProviderLogo.tsx`（Logo）。

### 会话标签只有一个字段

会话的显示名一律取 `ProjectSession.summary`，`getSessionTitle()` 是唯一入口。
类型里**没有** `name` 备选字段：曾经有过，后端从未下发，而优先读它的代码因此显示占位名。
新增读取点不要再加 `|| session.name` 之类的兜底。

浏览器标题由常驻的 `useProjectsState` 根据当前项目和会话更新。Projects、Conversations、搜索结果和移动端折叠侧栏共用这一个入口；条件显示的项目列表不负责 `document.title`，列表卸载后改名仍可同步。基础标题与完成提醒共用 `src/shared/utils.ts` 的标题入口：同一会话改名保留 `[Done]`，用户返回后按原期限清除；切换会话清除上一会话的提醒。

同一个会话在前端有两份拷贝：侧边栏那一行（`projects[].sessions`）和当前打开的会话（`selectedSession`）。工作区头部和浏览器标题读的是后者，所以名字到达时两份都要写，只写侧边栏会让头部停在旧名。改名（用户手动改、引擎自己起名）走同一条合并路径，并沿用手动改名的做法：丢掉一次性搜索定位信息，否则新名字会把对话滚回先前搜索命中的位置。

OpenCode 引擎名称和 Codex 自动标题以「仅元数据」增量（`session_upserted` 带 `metadataOnly`）到达，只改名字：不重读消息、不打待看标记、不改列表排序与活跃时间。带新名字的普通增量仍然按原义处理（会话有动静），但名字照样合并。

### 消息类型的归属

服务端↔客户端的消息形状**不在前端定义**，而在仓库根 `shared/protocol/chatEvents.ts`，`src/shared/types.ts` 从那里 re-export
（细节见 [providers.md](./providers.md) 的「线上契约」），包含 `ActiveBackgroundTask`（后台活跃任务）等统一运行时契约。前端曾另有一份自己的副本，与服务端悄悄漂移了七个字段。

前端在协议之上的本地扩展写在 `src/shared/types.ts`，必须显式列出：

- `TimelineMessageKind` = 协议的 `MessageKind` + `interactive_prompt`。后者由 composer 本地合成，引擎永不产出；把它挡在 `MessageKind` 之外，就不会有人误以为某家引擎该发这个 kind。
- `NormalizedMessage` = 协议消息换上 `TimelineMessageKind`，再加乐观回显的簿记字段 `replacesAnchorId`。它从不上线，只活在「发出去」与「持久化回合顶替掉它」之间；发送时刻的转录位置不挂在消息上——composer 取 store 的末行持久化 id 作 `turnBaseRowId` 随 `chat.send` 上报（协议协同见 [chat.md](./chat.md)），store 据此把该回合实时层的所有权锚定在 `baseServerRowId`。

新增一个跨端字段时改协议文件，**不要**在前端这边补声明——那正是漂移的来路。
账号配额的形状（`ProviderQuotaData` 等）同样出自协议（`shared/protocol/quota.ts`），
此前它在前后端共有三份、命名还不一致。

### 回合中途提问的已答状态只从行推导

引擎中途提问（`text` 行的 `asyncQuestions`）与其回答（用户 `text` 行的 `answeredQuestions`）都随协议行走，已答状态由 `collectAsyncQuestions`（`src/modules/chat/utils/asyncQuestions.ts`）从消息列表推导，时间线卡片、composer 待回答条与回答气泡三处共用，不建平行 store 状态；回答在途的禁用态是 composer 本地的 `pendingAnswers`，生命周期跟随插话卡片（见 [chat.md](./chat.md)）。

### 帧是联合类型，不是字典

WebSocket 进来的帧类型 `ServerEvent` 定义在 `shared/protocol/frames.ts`，是按 `kind` 判别的联合，
**没有索引签名**。读任何字段之前必须先确定是哪种帧，用 `shared/protocol/frameNarrowing.ts` 的谓词；
`sessionId` 与 `seq` 并非每种帧都有（重连通知、加载进度就没有），用 `readFrameSessionId()` /
`readFrameSeq()` 读。
新增网关帧要同时登记到 `frameNarrowing.ts` 的 `GATEWAY_KINDS` 和时间线 store 的路由表 `SERVER_EVENT_ROUTES`（如 `execution_tasks_changed`、`bots_changed` 均作为非时间线信号路由为 `none` 并由 `useProjectsState` 派发全局事件）：
路由表里没有的 kind 一律按未知内容行追加进当前会话的时间线。

此前它是 `{ kind?, type?, sessionId?, seq?, [key: string]: unknown }`，
时间线 store 从中读 22 个字段，全部未经检查。三种网关帧
（`chat_subscribed`、`protocol_error`、`loading_progress`）的载荷当时根本没有定义。

### 能力一律读矩阵，不看引擎名

判断"这家引擎能不能做某事"只有一个来源：`useProviderCapabilitiesMap()`。
组件里不要出现 `provider === 'xxx'` 形式的能力判断——
配额卡曾因为把显示名和引擎 id 相比而静默失效。矩阵未加载完成前不提供该功能，
避免先给出再收回。

引擎专属的**文案**（如某家为何查不到配额）走语言包按引擎 key 查找，缺 key 就不渲染，
不要为它写分支；Logo 与登录说明这类天生因引擎而异的展示数据同理，不进能力矩阵。

MCP 服务器表单按 `useProviderMcpCapabilities()` 渲染。首屏与请求失败回退到
`src/shared/mcpCapabilitiesFallback.ts`——该文件**零 import**，因为跨树 parity 测试要从服务端目录读它；
改后端声明而忘了改它会直接让测试红。
- 新增引擎的前端步骤见 [providers.md](./providers.md) 第六步——composer 不写 provider 分支，一切按能力矩阵渲染。

## 诊断报告（统一入口）

诊断只有**一份报告、两个入口**：设置 → 诊断，和聊天导出菜单里的「Diagnostics (.json)」。
两者调用同一个 `src/shared/diagnostics/diagnosticsReport.ts`，区别只在有没有会话可描述。
报告由六段组成（`schemaVersion: 5`）：

- **启动与 PWA**（`startupDiagnostics.ts`）：当前及最近五次页面启动的导航/绘制指标、
  应用生命周期标记、聚合后的资源耗时、长任务、PWA/SW/Cache Storage 状态和运行环境。
- **连接帧**（`frameRecorder.ts`）：WebSocket **双向**帧的常驻录制。
- **滚动筛查**（`scrollScreening.ts`）：在聊天消息面板上筛出「手指划了却没滚动」的触摸。
  「列表滚不动」有三种成因——虚拟列表总高塌陷到只剩一屏（无可滚区间）、透明图层盖住面板
  （手指根本没碰到滚动容器）、主线程被长任务占满（触摸事件排队）——事后长得一模一样，
  修法却相反。因此每条记录都带上判定所需的事实：本次触摸的位移与 `scrollTop` 实际变化、
  面板几何与计算后的 `overflow-y`/`touch-action`/`contain`/`transform`、面板中心点的
  `elementFromPoint` 命中者、以及触摸事件从产生到被处理的最大延迟。
  平时零开销：passive 监听，只在触摸时比两个数，判定成立才读一次样。
- **视口轨迹**（`viewportDiagnostics.ts`）：移动端键盘/视口问题的取证——键盘弹起、进入/退出
  全屏编辑、失焦等事件触发时记一条纯数字几何快照（`innerHeight`/`visualViewport`/固定块与
  输入框的计算样式与角色标签），120 条环形缓冲、跨刷新存活；只记数字，永不读输入内容。
- **时间线**：导出时刻的三区状态——`server`（持久化行 id 列表）、`liveOverlay`（`ownership`、`phase`、`baseServerRowId`、`settleAttempts`、`isBackgroundReport`、`rowIds`，空闲时为 `null`）与 `ephemeralNotices`（本地临时提示/错误行 id 列表）。排查重复回复或滞留行先看 `liveOverlay` 的所有权与结算阶段。
- **服务端运行结束记录**：`GET /api/diagnostics/runs`，即后端对每次 run 为什么结束的判定
  （见 [chat.md](./chat.md)）。拉取失败写 `{ error }`，不让一段失败毁掉整份报告。

为什么要合成一份：用户报障时说的是「又慢又断」，他不该先判断该导哪种报告；而慢和断的证据
本来就分散在报告各段，分成两份文件只会每次都少一半。

三条设计约束：

- **默认开着**。环形缓冲有上限、正文只存摘要，代价是几百 KB；需要先打开才录的日志，
  等于在真正出问题的那一次没有日志。
- **跨刷新存活**。帧按节流写进 sessionStorage（`pagehide` 兜底），下次加载读回并保留原
  `load` 标记，报告里能看出刷新边界在哪。只在内存里的录制等于没有：等用户想起要导出时，
  出事的那个标签页通常已经刷新过了——这是实测栽过的坑。
- **store 是按挂载创建的，不是模块单例**，所以报告不能直接 import 它；由 `useSessionStore`
  注册一个读取器，导出控件按当前会话 id 取。

隐私是格式契约：报告不得包含聊天正文、凭证、Cookie、请求头或 URL query。帧只留决定行身份的
字段（`kind` / `id` / `toolId` / `role` / `seq`、网关代次与订阅游标、确认窗口和 `stale` + 截断摘要）；只有构建产物的 `/assets/`
路径可保留文件名，API、其他同源资源和外站资源分别归类为 `/api`、`same_origin_other`、
`external`；服务端运行记录只有标识、计时和计数。浏览器不支持的性能条目写 `null`，不可伪造为零。
应用可用性路径若变更，须继续用 `markStartupMilestone()` 标记入口执行、React 首次提交、
认证完成与工作区首次提交，使版本间报告可比。记录只留在本地，用户手动下载；不得自动上报。

## 性能守则（硬约束，都是踩过坑的）

1. **行身份稳定**：时间线 store 的两条不变量（字节等价行复用实例；更新只有原地 upsert / 保身份全量替换两种）。`React.memo`、WeakMap 转换缓存（`useChatMessages.ts`）、DOM 锚定全部依赖它。
2. **滚动与虚拟化**：转录由 virtua 的 `Virtualizer` 虚拟化，视口逻辑归 `useTranscriptViewport`（贴底、距顶两屏预取旧页、按下标跳转）。**滚动位置的正确性来自布局，不来自补偿**：virtua 测量每一行并据此改写滚动偏移，所以业务代码不得自行做高度差补偿、rAF 稳定循环或 `setTimeout` 贴底，也不要直接摸 `scrollTop`——要移动视口就用 `scrollToIndex`。消息区底部留白必须由 `useTranscriptViewport` 同时喂给包装 padding 和贴底 `scrollToIndex` 的 `offset`：virtua 看不到外层包装的 padding，只靠 CSS 留白会让末行被输入框上方的浮动活动条遮住。前插旧页的那一次提交必须带 `shift`，否则会被当成追加。**禁止给消息行加 `content-visibility: auto`**：行自己改高度会把虚拟化没造成的高度变化喂给浏览器的启发式，与测量打架（已实锤移除，`transcriptRowCss.test.ts` 守着）。唯一的例外是 `ChatMessagesPane` 清理 virtua iOS 补偿残留的内联 `overflow-y: hidden`（见 [chat.md](./chat.md#渲染性能优化)）：那是对依赖缺陷的兜底，不改滚动位置，不要按本条当违规删掉。
3. **行下标是唯一寻址方式**：虚拟列表按下标定位，所以「哪些行会被渲染」只能有一个来源。分组（`groupConsecutiveTools`）在状态层完成，行数、搜索命中下标、贴底目标全部取自同一个 `transcriptItems`；不要再引入第二层可见窗口切片。
4. **高亮**：`src/shared/syntaxHighlighter.ts` 用 PrismLight + 显式语言注册表（`codeHighlightLanguages.ts`），不要换回全量 Prism。
5. **流式**：流式行必须经 `StreamingMarkdown`（前缀/尾块两段 `MarkdownBody`，前缀 memo 命中）+ store 的 100ms tick，别在每 delta 上重解析全文。
6. **WS 帧**：任何新功能不得在帧回调里直接 setState；进 store，靠 notify 批量提交。
7. **滚动的验收只看行，不看 `scrollTop`**：`scripts/perf/chat-scroll-up-stability.mjs` 断言屏幕上的行走了多远（`visualProgress`）、有没有逆向漂移（`visualBacktrack`）。虚拟化会主动改写 `scrollTop` 来让行不动，因此基于 `scrollTop` 的断言两头不准——既放过了旧实现的卡顿，又会把新实现的正常补偿报成故障。
8. **Git 变更面板按需取 diff**：`useGitPanelController` 只负责 `fetch` 单个文件的 diff，status 刷新时只清掉已不在变更列表里的缓存；`ChangesView` 在某行展开时才请求，`FileChangeItem` 折叠时**不挂载** `GitDiffViewer`。几百个变更文件若一次性预取并常驻 DOM（每行 diff 一个节点），移动端浏览器会被内存打死。
9. **折叠体首次展开才挂载**：`CollapsibleContent`（thinking、工具输出共用）从未展开过就不渲染内容，展开过一次后保持挂载，用于收起动画；原生 `<details>` 导出形态始终保留内容。贴底打开会话时，视口内的折叠 thinking 不应为了隐藏而解析 markdown。
10. **Markdown 解析预算**：micromark 解析强调标记的耗时，与单个行内文本块的长度成平方关系。`MarkdownBody` 在最长的行内文本块（不计围栏代码，表格逐行计算）超过 `INLINE_RUN_PARSE_LIMIT`（10,000 字符）时，原样输出纯文本。模型复读出来的 190KB 单行 thinking 曾让页面卡死近一分钟。

11. **高频进度不走 React state**：聊天附件的上传百分比存在上传队列里，缩略图用 `useSyncExternalStore` 单独订阅，只在整数百分比变化时通知。进度变化不能重渲染输入框和 `ChatInterface`。

12. **文件树按目录按需加载，按名找文件只走服务端搜索**：打开项目只读根目录一层，目录第一次展开时才请求（`useLazyFileTree`，批量接口 `api.listDirectories`）；刷新只重读根目录和当前展开链，收起的目录标为过期，下次展开再读。文件树搜索框、聊天 `@` 提及、命令面板、聊天文件引用解析统一调 `api.searchFiles`，由服务端用 ripgrep 列文件、排序后只返回前几十条。前端不得再拉整个项目的文件列表：大项目会把服务端内存、网络和手机渲染一起拖垮。

13. **点击先出界面，回包绑定这次打开**：用户经外网隧道访问时，一个往返可能要几秒。打开弹窗、面板这类操作要在点击当下就显示，已有的本地数据先填上，其余显示加载状态，后续请求在挂载时并行发出，不能等前一个请求回来再打开。回包只填充发起它的那一次打开：用户关掉后，迟到的回包不得重新弹出界面，也不得改写其他状态。聊天内置命令弹窗（`/cost` `/help` `/models` `/status`）按此实现，见 `useChatComposerState.executeCommand`。

## i18n

- 目录 `src/modules/i18n/`：15 种语言目录，命名空间按文件存在（8 种：auth/chat/codeEditor/common/git/scheduled/settings/sidebar），覆盖面以 `src/modules/i18n/locales/` 现状为准；语言清单在 `languages.ts`。`scheduled` 目前只有 en / zh-CN / zh-TW 三份，其余语言整包回退英文。
- **翻译按语言懒加载**：`resources.ts` 用 `import.meta.glob` 动态引用全部 JSON，Vite 按 `vite.config.js` 的 `locale-<lang>` 规则切成每语言一个懒 chunk；启动只加载当前语言 + en（`initI18n`，在 `main.tsx` 首帧渲染前完成），切换语言走 `switchLanguage`（先载 bundle 再 `changeLanguage`），跨设备偏好同步同样走它。bundle 加载失败降级为显示 key，不阻塞启动。
- 新增用户可见文案必须走 i18n key；**en / zh-CN / zh-TW 三份必须给全**，其余语言可暂缺（回退英文）——这是当前维护约定。

## PWA 与版本

侧栏从 GitHub Releases 读取版本信息，只展示当前版或可更新版本的说明。安装方式不参与判断，更新由部署者在服务器上完成。

- `public/manifest.json` + `public/sw.js`（当前由 `src/main.tsx` 与 `index.html` 注册）；HTML 始终走网络，hash 静态资源走 cache-first，API 与 WebSocket 永不经 SW；因此刷新可拿到新版本，已缓存资源可复用。设置 → 关于的版本提示用 `__APP_VERSION__`（vite define）与含 git describe 的 `__BUILD_INFO__` 判断长驻窗口是否过期。
- iOS 状态栏与独立视口：`apple-mobile-web-app-status-bar-style` 固定为 `default`。`index.html` 仅在非 iOS 独立窗口下启用 `interactive-widget=resizes-content`，避免 iOS PWA 在后台收起键盘或从 Spotlight 带键盘切入时把原生固定布局视口卡死在半屏（iOS PWA 键盘高度统一走 `visualViewport` 贴合）。独立窗口中的 `.ios-pwa-status-strip` 是页面顶部一条 11px 高的固定色带，供 WebKit 取样以减轻系统模糊；色带取 `--background`，背景裁剪到空文本，不会遮住页面或拦截点击。页面初次加载、从缓存恢复或回到前台时，`src/shared/iosPwaStatusBar.ts` 让色带离开顶边一帧再回去（若检测到 iPhone 竖屏无聚焦输入却残留半屏布局高度则同步轻触 viewport meta 触发重排），给 WebKit 重新取样与恢复视口的机会。顶部安全区仍由 `env(safe-area-inset-top)` 决定。取样和模糊由系统控制，需在已安装的 iOS PWA 上验证冷启动和后台恢复。
- 冷启动会话恢复：`src/shared/sessionProtection*` / `useSessionProtection`——仅 standalone 模式记忆并预验证回跳；恢复 effect 必须声明在记录 effect 之前（顺序敏感）。
- Web Push 复用 SW：`src/modules/settings/hooks/useWebPush.ts`，服务端 VAPID 在 `server/modules/notifications/`。`public/sw.js` 收到新 `push` 时会关闭同 `tag` 或同 `sessionId` 的旧 `permission.required` 通知。

## 扩展检查单

| 要做什么 | 注意 |
| --- | --- |
| 新增聊天 UI 块 | 遵守行身份/两种更新形态；数据进 `SessionTimelineStore`，不建平行 state；`MessageComponent` / `ToolRenderer` 已 memo，别破坏输入身份。`ChatMessage.type` 是 `user\|assistant\|error` 三值联合（无索引签名），新 assistant 子形态走 `is*` 旗标 + convertRow + MessageComponent 分支 |
| 新增全局 Context | 挂到 `App.tsx` 并更新本文表格；能进 store 的别开新 Context |
| 新增设置分区 | `src/modules/settings/`（各分区独立组件），文案走 i18n 三语言。全局功能开关（Browser、定时任务）都在这里：保存后广播一个 `*SettingsChanged` window 事件，工作区 Tab 与 composer 入口用对应 hook 监听，不轮询 |
| 新增面板/标签页 | `src/modules/project-workspace/`（Shell 布局 + 标签页） |
| 引入新依赖 | 先确认不破坏性能守则（全量 Prism、per-frame setState、CV:auto 都是禁区） |

## 大结果附件

`OutputAssets` 从结果里的受限资源地址提取图片和完整文本入口，重复地址只展示一次。入口默认折叠，展开前不挂载图片组件，因此浏览器不会为整段读图历史一次性拉取所有图片。图片复用 `ChatMessageImages` 和统一查看器；全文复用文件附件下载。图片引用即使落在旧的 `images.data` 字段，也先申请签名 URL，再由浏览器直接加载。

HTML、PDF 导出通过 assets API 顺序读取引用的资源并内嵌 data URL，附件用原生 `details` 与下载链接显示，不依赖 React 事件。JSON 导出保留消息并附资源映射。读取失败使导出明确失败，不生成缺少附件的文件。完整导出需要在浏览器汇总资源，因此不能用日常聊天读取的内存预算承诺导出峰值。

## 图片直连与缓存

`useSignedMedia` 供聊天、Markdown 预览、文件树和编辑器媒体预览（图片、音频与视频）共用。Hook 只保留签名 URL、有效期与错误，不保存媒体字节；浏览器通过 `<img>`/`<video>` 加载，音视频边下边播，视频走 Range 单区间（语义见 [overview.md](./overview.md)「签名媒体直连」）。视口附近的组件才申请，查看器立即申请；缺少 IntersectionObserver 时立即申请保证可用。相邻申请按接口上限分批，同一账号和引用共享进行中的申请与有效结果，已完成条目受容量限制。组件挂载时如果同一引用已有有效票据，首帧直接使用，不等视口判断，也不显示占位。

转录图片的行会被虚拟列表卸载，重新挂载时高度必须和卸载前一致，否则 virtua 会把高度差写进滚动偏移。用户附件和助手生成图都是固定大小的缩略图，高度与图片无关。Markdown 图片高度不定，由 `useRememberedImageSize` 按图片引用在内存里记住解码后的原始尺寸，容量有上限，刷新页面后清空。尺寸已知时，占位和图片用同一个盒子；尺寸未知时才用固定占位，所以每张图在一次页面生命周期内最多换一次高度。

签名元数据不缓存，图片响应允许浏览器保存：max-age 窗口内直接复用缓存，过期后以 ETag 再验证；普通鉴权 API 继续使用 `no-store`，图片响应不带令牌刷新头。签名即将过期时，新的读取和保存操作按需续签；已显示图片不定时更换地址。图片加载失败最多自动续签一次，错误不无限重试。换引用或卸载后的异步结果不能更新旧组件；账号切换、退出登录和会话失效会使缓存及旧请求结果失效。

工作区的服务端文件通过 `DownloadContext` 把来源和显示名交给登录态内的 `DownloadHost`，预览或 Tab 卸载不会销毁任务。桌面浏览器走签名附件直连原生下载；移动端 / iOS PWA 自动入队串行下载，支持 OPFS 时流式写入私有文件系统（优先可写流，旧 WebKit 由 Worker 逐块写入），完成后通过非阻塞提示和底部抽屉提供统一的「保存」入口（支持文件分享时唤起系统分享面板，否则回退 Blob 链接，保存后保留任务供重复操作），并为大文件与失败态提供「浏览器直接下载」兜底。移除任务、清空已完成或退出时释放临时文件，启动时通过 Web Locks 跳过其他窗口仍在使用的文件。

上传前本地预览、导出嵌入图片以及 PDF 预览保留各自的 Blob 生命周期；编辑器里的音视频预览不走 Blob，由签名 URL 直读。媒体 URL 不持久化；注销不能清除已下载的媒体字节。

全站图片预览（聊天、Markdown 预览、流程图、文件树、下载管理与代码编辑器）统一使用 `UnifiedImageViewer` 的主题化外壳（`bg-background`），支持弹窗（`createPortal`、`z-[9999]`、桌面居中/可全屏）与编辑器侧栏 `inline` 两种挂载方式。头部展示文件名、精简路径、复制按钮和统一工具栏（缩放、下载、非 SVG/非 `data:` 新标签页打开、桌面弹窗全屏、关闭）；`ImageViewerSurface` 以 `hideFooterPath` 仅在底部保留分辨率行。分辨率来自浏览器解码后的 `naturalWidth`、`naturalHeight`，按图片源隔离，缩放不改变它。入口单独传入原始路径与 `projectPath`，不把临时签名地址、`blob:` 或 `data:` 当文件路径；代码编辑器、音视频/PDF 预览与图片查看器头部共用 `formatViewerDisplayPath` 精简展示（项目内显示相对路径、段数 ≥ 4 时同样按「首段/…/末2级」折叠；项目外本地路径折算家目录，段数 ≥ 4 折叠；远程 URL 去协议，段数 ≥ 3 折叠），悬停 `title`、复制按钮写入内容及复制失败状态条始终保持完整原始路径。

聊天正文的图片地址识别共用 `isImageReference`，仅判断明确图片扩展名及可用的地址形式，不读取文件；本地权限仍由图片签名入口校验。

聊天 Markdown 的本地文件、目录链接由聊天模块私有的 `usePathExists` 挂载时经 file-tree 批量存在性接口探测（转录已虚拟化，挂载行即贴近视口）；命中时一并带回路径类型（`file` / `directory`），供点击时决定进编辑器还是文件树展开；明确不存在、无权限或不可在当前项目文件树打开的外部目录判定渲染为不可点的普通文字，其余保持可点。探测只缓存成功结果，失败结果不缓存，账号切换使缓存失效。

## 多代理编排监管（`src/modules/executions/`）

- API 与类型集中放在 `src/shared/api.ts`（`api.executions.*`）和 `src/shared/types.ts`（全部使用 `type`）；`execution_tasks_changed` 轻量信号已纳入 `shared/protocol/{chatEvents,frames,frameNarrowing}.ts`，在 `SessionTimelineStore` 与 `useProjectsState` 中作为非时间线信号转发为 `executionTasksChanged` 窗口事件。
- `ExecutionTaskStrip` 挂载在总控会话输入框上方，显示活跃、近期失败或中断、工作树未清理的 Worker，终态按总控、任务和更新时间在本机收起（含 `waiting_approval` 高亮、点击跳转、停止按钮）以及崩溃重启后滞留的 `needs_review` 回调（`重投 / 忽略`）。
- 侧栏 `buildProjectSessionTree` 除同引擎 `forkedFromSessionId` 外，还按 `orchestrationParentSessionId` 将跨引擎 worker 折叠挂在总控会话下。
- `useExecutionEnabled` 在设置保存后刷新工作区标签页。开启时 `ExecutionsPanel` 按项目展示任务和审批；面板没有手动派发表单，派发由总控模型或外部编排器经 MCP / REST 完成，面板只在已结束、已确认停止且工作树还在的任务卡上提供续跑输入（能力接口只由设置页的引擎徽章使用）。关闭后隐藏项目编排页。跨项目入口已收口至侧边栏的 `SidebarTasksHubDialog` + `useSidebarTasksHub`（挂载于 `Sidebar`，触发器位于 `SidebarHeader` 右上角、`SidebarCollapsed` 图标栏及 `CommandPalette` 的 `OPEN_TASKS_HUB_EVENT`，侧栏底部仅保留设置），将全项目定时任务总览管理（`ScheduledJobsPanel` 的 `allProjects` + `allowCreate={false}` 模式，按项目筛选、展示工作区标签、支持编辑与运行历史跨项目跳会话）与跨项目编排任务（复用 `executions` 导出的 `ExecutionTaskPanel` + `useExecutionTasks`）合并在同一弹窗双标签内；有待审批编排任务时在入口与编排标签显示橙色角标且打开时自动切至编排标签，否则默认进入定时任务标签。定时任务面板的新建/编辑采用面板内全高二级视图（固定顶栏与底栏、Escape 优先退回列表、退出后恢复滚动位置），运行历史在每张任务卡片底部以手风琴单开方式内联展开。跨模块工作区路径显示折算逻辑统一在 `src/shared/utils.ts` 的 `formatWorkspaceProjectLabel`。设置仅保留总开关、初始化脚本开关、全局并发和单轮超时。任务卡提供「移除记录」，面板提供批量「清除已结束记录」，可否移除由服务端判定（见 [providers.md](./providers.md)「本机执行 MCP」）；终态未确认停机改为状态文字琥珀色标识，不再显示「已确认停机 / 未确认停机」文案。

任务摘要中的提交数与未提交文件数允许为 `null`，表示 Git 状态未知，界面不能显示为零。

## 多实例 Bot 前端体验（`src/modules/bots/`）

- **集中契约与 API**：全部 Bot 类型与常量位于 `src/shared/types.ts`（`BotSummary`、`BotWorkingState`、`BotMemoryInspectRecord`、`BotContextBadge`、`BotConsolidationSettingsView`、`BotEmbeddingSettingsView` 等）和 `src/shared/constants.ts`（`BOT_WORKING_STATE_MAX_BYTES`、`BOT_SOUL_PROMPT_MAX_CHARS`、`BOT_COORDINATOR_PROVIDERS`（转出自 `shared/protocol/capabilities.ts`，与服务端同一份）、`BOTS_CHANGED_EVENT`、`EFFORT_MODE_TITLES`），API 客户端集中于 `src/shared/api.ts`（`api.bots.*` 含 `/api/bots/settings/{embedding*,consolidation}` 与 `api.scheduledJobs` 的 `botId` 参数）；三语命名空间 `bots` 在 `src/modules/i18n/config.ts` 与 `locales/{en,zh-CN,zh-TW}/bots.json` 同步登记，设置页「Bot 记忆」（`BotMemorySettingsTab` + `BotConsolidationSettingsSection`）文案登记在三语 `settings.json` 的 `botMemory` / `botConsolidation`。
- **左侧独立导航列表（`SidebarBotsList`）与列表缓存（`useBotsList`）**：`SidebarModeTabs` 扩展 `SidebarSearchMode` 新增一等模式 `bots`（`[ 项目 | Bots | 对话 | 运行中 | 归档 ]`，右侧工作区顶栏 5 个 Tab 保持不变）。跨模块共享 Hook `useBotsList`（`src/shared/hooks/useBotsList.ts`）按 `projectPath + includeArchived` 维护模块级 stale-while-revalidate 内存缓存，命中缓存时首帧直接渲染并在后台静默刷新，后台刷新失败保留旧列表不覆盖界面，手动重试与自动拉取共用统一请求路径并按 `requestKey` 绑定 loading 状态，监听 `BOTS_CHANGED_EVENT` 同步更新，并在 `AUTH_ACCOUNT_CHANGED_EVENT` / `AUTH_SESSION_EXPIRED_EVENT` / `AUTH_TOKEN_REFRESHED_EVENT` / `storage(auth-token)` 触发且账号域变化时清空缓存并递增代次丢弃旧账号在途回包。`useSidebarController` 常驻持有 Bots 列表数据与视图状态（`includeArchived`、`expandedBotIds`，仅在 `searchMode === 'bots'` 时激活拉取，顶部刷新按钮联动 `reloadBots`），切换侧栏 Tab 不再重复转圈或丢失展开状态；`SidebarBotsList` 接收可选 `botsState`（独立渲染时回退内置 `useBotsList`），鉴于后端强制 1 工作区 ↔ 1 Bot，列表直接平铺展示 Bot 卡片并在卡片底部标签行显示所属工作区名（不再按项目分组或提供项目下拉筛选）。普通「项目」列表中的 Bot 会话行亦展示轻量 Bot 图标徽章。
- **聊天融合与右侧停靠工作台（`BotSessionBar` + `BotMemoryPanel`）**：`useProjectsState` 在深链与实时 `session_upserted` 合并中保留 `botId`；`ChatInterface` 在 Bot 会话顶部挂载 `BotSessionBar`（身份徽章、权限上限、归档只读提示与一键恢复/删除、配置弹窗与工作台切换），右侧并排停靠 `BotMemoryPanel`（窄屏自动切为遮罩抽屉），分为只读「工作台」（顶栏自主复查总开关、三段议程观察与一键引用到输入框）与「长期记忆」（固定拉取 `semantic` 长期记忆，支持关键词搜索、分类筛选、显示已失效、来源会话跳转、标失效与原子重建索引，已移除中期层级筛选与适用条件展示）；`useChatMessages` 与 `MessageComponent` 消费后端剥离的 `NormalizedMessage.botContextBadge`（区分 `interactive`、`wakeup` 与 `recall` 模式，存在 `contextBody` 时点击徽章展开只读上下文面板）；`ChatMessagesPane` / `TranscriptExportDocument` 则按回复轮次聚合 Bot 主动调用的只读记忆查询工具（`bot_memory_recall`、`bot_memory_read`、`bot_state_get`），在 Bot 回复顶部头像旁经 `BotReplyAvatarHeader` 渲染可点击展开的对称徽章。
- **安全护栏与单 Bot 设置双标签**：`BotFormModal` 创建态保持轻量弹窗（不展示 IM 配置），编辑态扩展为「基本与人设 / IM 连接」两标签（新增 `BotImChannelsTab`，API 收口于 `src/shared/api.ts` 的 `api.imChannels.*`，支持连接管理、白名单、活跃会话重置及 `needs_reconciliation`/投递失败记录确认归档，单 Bot 记忆保留在 `BotMemoryPanel` 侧栏不重复嵌入，不动全局设置页「Bot 记忆」；对 Codex 的 `acceptEdits` 档位给出无命令审批提示）；默认审批档 `acceptEdits`，开启 `bypassPermissions` 需显式勾选确认（说明 Worker 权限传导风险），已移除人设 textarea 与 slug UI，改为 `AGENTS.md` 摘要只读展示与打开编辑器入口；`BotDeleteConfirmDialog` 负责已归档 Bot 的永久删除确认（准确区分默认保留 `.bot/` 与勾选永久删除 `.bot/` 记忆目录，且在 `.bot/` 清理失败时保留弹窗展示告警）；`ProjectDeleteBotsWarning` 在 `SidebarModals` 的项目删除确认框中列出将被移除的 Bot 配置与定时任务（并说明工作区磁盘文件保留）。
