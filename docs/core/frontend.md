# 前端架构（Frontend）
> 基准：1b556ce92 / 2027-01-01
> **核心文档**：改动 `src/shared/**` 或聊天渲染/性能相关代码时**必须同步更新本文**。
> 普通 bug 修复不动架构的不需要更新（提交时走 `--no-verify`，见 `AGENTS.md`）。

模块规范（目录职责、命名、API 访问层）见 `.agents/skills/frontend-module-standards/SKILL.md`；聊天链路的服务端侧见 [chat.md](./chat.md)。

Bot 列表和会话栏通过 Bot 摘要读取议程未读提醒数（`agendaUnread`），`bots_changed` 触发刷新。短期工作台定位为纯只读透明观察窗（仅保留顶栏「自主复查」硬熔断开关、展开检查记录/跳转会话，以及将卡片引用到聊天输入框由对话驱动更新）。

聊天输入框和快捷设置共用 `useProjectSlashCommands`，仅在当前引擎声明 `supportsContextClearing` 时显示内建 `/clear`。

聊天和定时任务的多行输入框共用 `src/shared/utils.ts` 中的 `resizeComposerTextarea`，按行高、内边距和最大高度计算尺寸，保留滚动位置。聊天输入框紧凑态高度上限为移动端 3 行（`5.5rem`）/ 桌面端 6 行（`10rem`），iOS 虚拟键盘态不超过 `5.5rem`，超过 2 行时显示全屏编辑按钮。

旧 Cursor 历史列表使用通用归档图标，不再包含专属品牌图标；桌面环境菜单仅保留 VS Code 编辑器入口。

## Antigravity 聊天与账户

聊天框打开会话和回合结束时加载该会话的模型目录。切换前可从新聊天目录读取目标模型的独立档位，切换后以当前会话公布的档位为准。会话独有的选项不写入新聊天偏好。Antigravity 权限模式在输入框菜单、设置页（`AntigravityPermissionMode = PermissionMode`）与首屏回退目录（`PROVIDER_FALLBACK_CATALOG`）均开放 `auto`，当 CLI 未公布 `auto` 时聊天流通过 `taskNotices.antigravityAutoUnavailable` 展示单次回落提示。思考文字复用可折叠的 Reasoning 组件和展示开关。设置页按登录状态显示连接徽章。打开账户页后，Antigravity 缺少邮箱时异步补查，Codex 使用 ChatGPT 登录时异步查套餐。同一登录状态下切换智能体时直接复用内存中的详情和未完成的查询。重新检查登录后使用新的状态对象，旧请求不能更新新账号。详情按服务器返回的 24 小时有效期后台刷新，刷新期间保留原值，网络错误后清除过期信息并最多重试两次。Antigravity 套餐按握手返回的有效期单独展示，过期后等待正常会话再次提供套餐。数据来源见 [Provider 架构](providers.md#antigravity-原生模型和账户)。

## 技术栈与入口

React 18 + TypeScript + Vite 7（`vite.config.js`，别名 `@` → `src/`，`@shared` → 仓库根 `shared/`），测试 vitest，i18n 用 react-i18next。入口 `src/main.tsx` → `src/App.tsx`：两个工作区路由 `/` 与 `/session/:sessionId`，Context 挂载顺序也在 `App.tsx`。

侧栏首次打开设置时通过 `React.lazy` 加载设置弹窗，`Suspense` 只包住该弹窗。设置页依赖插件面板，插件又通过工作区引用侧栏。保留这处动态导入可避免 `module-plugins` 和 `module-settings` 互相静态导入。

## Git 提交列表

Git 面板接近底部时请求[下一页提交](overview.md#git-提交历史)。控制器一次只发一个请求，离开提交页时取消请求。追加时按哈希去重，再用完整列表绘制分支线。翻页失败时保留已有记录，暂停自动加载，用户可在底部重试。

## 版本通知与升级

设置 → 智能体 → 账户中的 CLI 版本行由 `ProviderCliVersion` 渲染。服务端返回 `manual` 时提示按原安装方式更新。已安装且有更新命令时，即使没有最新版本号也显示“运行更新程序”，只有确认有新版时才显示升级目标。

侧栏使用 GitHub 发布说明和服务端升级计划。启动请求携带用户看到的目标提交或 npm 版本，服务端重新判断能否执行。npm 版本匹配时才展示对应发布说明。弹窗跟踪本次任务，重启期间保留最近状态，关闭弹窗后清除本页的任务选择，允许失败后重试。

## 全局状态分层

| Context | 文件 | 管什么 |
| --- | --- | --- |
| `WebSocketContext` | `src/shared/context/WebSocketContext.tsx` | WS 单例；帧同步分发给订阅者，**帧不进 React state**；帧类型 `ServerEvent` 定义在 `src/shared/types.ts`，此处只 re-export |
| `AuthContext` | `src/modules/auth/context/AuthContext.tsx` | token、登录态 |
| `ThemeContext` / `UiPreferencesContext` | `src/shared/context/` | 主题与 UI 偏好（`userSettings.ts` 统一读写：服务端 `auth.db` 是 source of truth，localStorage 只做首屏镜像；主题、语言、在役引擎权限、代码编辑器设置、`uiPreferences` 开关包、聊天消息字体偏好 `chatFontFamily`、内置终端字号 `terminalFontSize` 都归它） |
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
- **各引擎默认权限模式与 Bot 会话权限护栏**：五家活跃引擎（含 Codex 的 `plan` 计划模式）的新建会话默认读取 `auth.db` 用户偏好中各引擎保存的 `permissionMode`（`PROVIDER_PERMISSION_PREFERENCE_KEYS`）；未发送草稿内的手动切换仅保存在当前标签页内存（`draftPermissionModesRef`），在新建会话、切换项目、打开已有会话或落定会话 ID 时自动清空，不跨标签页或跨项目串值。新建/打开 Bot 会话时服务端返回持久化 `permissionMode`，`useChatProviderState` 在本地无该会话显式覆盖前以 `default` 兜底并从 `/active-model` 恢复服务端记录的 `permissionMode`（防止 Provider 全局 `bypassPermissions` 泄漏到新建 Bot 首轮），且用户在输入框切换已有会话权限时同步调用 `api.providers.setSessionActivePermissionMode` 落库。
- **多 Provider 统一模型弹窗**：`src/shared/ui/UnifiedModelPicker.tsx` 收口可搜索、按供应商折叠的跨引擎模型选择器（支持 `allowedProviders` 过滤，如 Bot 场景仅展示 `BOT_COORDINATOR_PROVIDERS`），由聊天空态 `ProviderSelectionEmptyState`、`BotFormModal`、`BotAutomationTab`、`BotImChannelsTab` 与设置页 `BotConsolidationSettingsSection` 共用。 设置页的父弹窗层级为 9999，Bot 配置与记忆的模型选择器须将 Portal 外层放在它上方，否则父弹窗会拦截点按。
- **回退镜像**：`src/shared/providerCatalogFallback.ts` 只用于首屏与请求失败兜底，由 parity 测试钉住与后端一致；**其 key 顺序是全应用引擎规范顺序**（一处改动不要在别处另排顺序）。
- 共享模型选择器由调用方传入当前选项和保存失败状态（`modelSaveFailed`）。菜单区分保存失败与模型目录加载失败，聊天会话的保存与回滚由 [聊天状态层](./chat.md#模型选择与分组呈现composermodelmenu) 处理。
- 本地选择持久化为 `<provider>-model` / `<provider>-effort`（`useChatProviderState` 直接读写 localStorage，设备本地，不经 preference store）；共享选择器 `src/shared/ui/ComposerModelMenu.tsx` 与全站推理强度控件 `src/shared/ui/ReasoningEffortControl.tsx`（元数据源 `src/shared/ui/reasoningEffortMeta.ts`，由聊天、Bot 基本/自动化/IM 渠道、后台整理设置、定时任务共用）完全按当前模型目录的 `effortOptions` 动态投影温谱渐变刻度滑轨与独立执行模式开关，不按引擎名写分支，并按 `scopeKey + model` 隔离执行模式回退深度，配合 `useComposerMenuAnchor` 在桌面短上沿空间自动向下翻转及整层滚动兜底。
- 引擎外观：`src/shared/providerDisplay.ts`（显示名）、`src/shared/ui/LLMProviderLogo.tsx`（Logo）。

### 会话标签只有一个字段

会话的显示名一律取 `ProjectSession.summary`，`getSessionTitle()` 是唯一入口。
类型里**没有** `name` 备选字段：曾经有过，后端从未下发，而优先读它的代码因此显示占位名。
新增读取点不要再加 `|| session.name` 之类的兜底。

浏览器标题由常驻的 `useProjectsState` 根据当前项目和会话更新。Projects、Conversations、搜索结果和移动端折叠侧栏共用这一个入口；条件显示的项目列表不负责 `document.title`，列表卸载后改名仍可同步。基础标题与完成提醒共用 `src/shared/utils.ts` 的标题入口：同一会话改名保留 `[Done]`，用户返回后按原期限清除；切换会话清除上一会话的提醒。

同一个会话在前端有两份拷贝：侧边栏那一行（`projects[].sessions`）和当前打开的会话（`selectedSession`）。工作区头部和浏览器标题读的是后者，所以所有项目/会话刷新入口（`fetchProjects` 与断线重连静默刷新、`handleSidebarRefresh`、`session_upserted` 增量、URL/列表同步）都统一经 `mergeSessionSelectionMetadata`（`src/modules/project-workspace/utils/sessionSelectionMetadata.ts`）将工作区可见的稳定元数据（`summary`、`__provider`、`__projectId`、worktree、`isPinned`、`botId` 等）合并到 `selectedSession`，忽略 `lastActivity` / `messageCount` 等侧边栏高频字段以保持对象引用稳定；字段实际变更时剥离一次性搜索定位字段，防止新标题把对话滚回先前搜索命中的位置。侧边栏重命名与顶栏重命名复用同一个 `useProjectsState.renameSession` 回调，不再在改名后全量拉取项目列表；`useChatSessionState` 的 `chat.subscribe` effect 只依赖 `sessionId` 和 `projectId`，避免元数据更新触发重复订阅。

引擎自动标题、Bot 起名、后端 `sessionsService.renameSessionById`（手动改名与定时任务命名）以及 `sessionsService.setSessionPinnedById`（置顶/取消置顶）均以「仅元数据」增量（`session_upserted` 带 `metadataOnly`）广播，只更新元数据：不重读消息、不打待看标记、不改活跃时间。带新名字的普通增量仍然按原义处理（会话有动静），但元数据照样合并。

侧边栏跨项目置顶会话由 `SessionPinsProvider`（`src/modules/sidebar/context/SessionPinsContext.tsx`）统一管理：挂载时通过 `GET /api/providers/sessions/pinned` 拉取全量活跃置顶会话，之后**无常驻定时轮询**，改为订阅 WebSocket `session_upserted` / `session_removed` / `websocket_reconnected` 实时同步与断线重连兜底；写操作串行排队并区分读写序列号防乱序与吞错，失败时由 `SidebarPinnedSessions` 展示可重试错误条而非 `alert()`。Conversations 视图在非搜索态顶部挂载 `SidebarNewConversation`（默认指向当前打开项目，否则等最近对话首次返回或失败后取最近对话项目，按 `sortedProjects` 兜底；其余项目经 `ActionMenu` 最多列 10 个并提供「所有项目」入口），其后展示独立置顶区，下方 Recent 列表通过 `excludePinned` 去重，并在非搜索态下同样订阅 `session_upserted` / `session_removed` / `websocket_reconnected` 做零额外 HTTP 请求的增量插入、排序、删除与静默重连同步（同步回写 ref 防止同帧批处理互相覆盖，并过滤已归档项目）；Projects 视图仅挂载错误条并在每项目内按 `isPinned` 置前渲染。`ActionMenu` 的 portal 菜单按剩余视口高度限制 `maxHeight` 并内部滚动，自身滚动不再触发页面滚动关闭。通知音播放（`src/shared/utils.ts`）在页面非可见态跳过创建 `AudioContext`，并在空闲/切后台/恢复超时或未进入 `running` 时自动关闭上下文，避免在 iOS PWA 后台占住音频会话。

### 消息类型的归属

服务端↔客户端的消息形状**不在前端定义**，而在仓库根 `shared/protocol/chatEvents.ts`，`src/shared/types.ts` 从那里 re-export
（细节见 [providers.md](./providers.md) 的「线上契约」），包含 `ActiveBackgroundTask`（后台活跃任务）等统一运行时契约。前端曾另有一份自己的副本，与服务端悄悄漂移了七个字段。

前端在协议之上的本地扩展写在 `src/shared/types.ts`，必须显式列出：

- `TimelineMessageKind` = 协议的 `MessageKind` + `interactive_prompt`。后者由 composer 本地合成，引擎永不产出；把它挡在 `MessageKind` 之外，就不会有人误以为某家引擎该发这个 kind。
- `NormalizedMessage` = 协议消息换上 `TimelineMessageKind`，再加乐观回显的簿记字段 `replacesAnchorId`。它从不上线，只活在「发出去」与「持久化回合顶替掉它」之间；发送时刻的转录位置不挂在消息上——composer 取 store 的末行持久化 id 作 `turnBaseRowId` 随 `chat.send` 上报（协议协同见 [chat.md](./chat.md)），store 据此把该回合实时层的所有权锚定在 `baseServerRowId`。

新增一个跨端字段时改协议文件，**不要**在前端这边补声明——那正是漂移的来路。
Bot/IM 响应中与服务端相同的 DTO 由 [shared/protocol](../../shared/protocol/) 提供，界面仍从原 shared types 入口导入。前端特有的展示状态不进入协议。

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
（`chat_subscribed`、`protocol_error`、`loading_progress`）的载荷当时根本没有定义，
现已统一进 `shared/protocol/frames.ts`（其中 `LoadingProgressEvent` 由前后端共用一份定义，`phase` 收敛为 `'loading' | 'complete'`）。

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
报告由七段组成（`schemaVersion: 5`）：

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
- **语音生命周期轨迹**（`voiceDiagnostics.ts`）：记录语音输入起录、麦克风就绪、`/ws/voice` 建连、预缓冲补发、收尾与协议错误码的耗时和计数（`voiceTrace`），不含任何音频样本与转写文本；在设置 → 诊断「清除历史」及退出登录时同步清空。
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

12. **文件树按目录按需加载，按名找文件只走服务端搜索**：打开项目只读根目录一层，目录第一次展开时才请求（`useLazyFileTree`，批量接口 `api.listDirectories`）；刷新只重读根目录和当前展开链，收起的目录标为过期，下次展开再读。支持白名单软链目录（节点带 `isSymlink` 标记）：读写仅限显式配置的 `WORKSPACES_ROOTS`（兼容 `WORKSPACES_ROOT`，排除默认 home 回退与系统关键目录），只读扩展 `CLOUDCLI_EXTRA_READ_ROOTS`，删除软链本身只 `unlink` 链接。工具栏提供按项目记住的「显示隐藏与忽略文件」开关（浏览器本地 `cloudcli-file-tree-show-hidden`，跳过 ignore 规则但常驻排除 `.git`/`.svn`/`.hg`），移动端支持长按上下文菜单。文件树搜索框、聊天 `@` 提及、命令面板、聊天文件引用解析统一调 `api.searchFiles`，由服务端用 ripgrep 列文件、排序后只返回前几十条。前端不得再拉整个项目的文件列表：大项目会把服务端内存、网络和手机渲染一起拖垮。

13. **点击先出界面，回包绑定这次打开**：用户经外网隧道访问时，一个往返可能要几秒。打开弹窗、面板这类操作要在点击当下就显示，已有的本地数据先填上，其余显示加载状态，后续请求在挂载时并行发出，不能等前一个请求回来再打开。回包只填充发起它的那一次打开：用户关掉后，迟到的回包不得重新弹出界面，也不得改写其他状态。聊天内置命令弹窗（`/cost` `/help` `/models` `/status`）按此实现，见 `useChatComposerState.executeCommand`。

## i18n

- 目录 `src/modules/i18n/`：15 种语言目录，命名空间按文件存在（8 种：auth/chat/codeEditor/common/git/scheduled/settings/sidebar），覆盖面以 `src/modules/i18n/locales/` 现状为准；语言清单在 `languages.ts`。`scheduled` 目前只有 en / zh-CN / zh-TW 三份，其余语言整包回退英文。
- **翻译按语言懒加载**：`resources.ts` 用 `import.meta.glob` 动态引用全部 JSON，Vite 按 `vite.config.js` 的 `locale-<lang>` 规则切成每语言一个懒 chunk；启动只加载当前语言 + en（`initI18n`，在 `main.tsx` 首帧渲染前完成），切换语言走 `switchLanguage`（先载 bundle 再 `changeLanguage`），跨设备偏好同步同样走它。bundle 加载失败降级为显示 key，不阻塞启动。
- 新增用户可见文案必须走 i18n key；**en / zh-CN / zh-TW 三份必须给全**，其余语言可暂缺（回退英文）——这是当前维护约定。

## PWA 与版本

侧栏从 GitHub Releases 读取版本信息，展示当前版或可更新版本的说明；无法自动更新的安装仍由部署者在服务器上完成。服务端返回 `supported: true` 的安装覆盖三种自更新/部署策略（`git-checkout`、`fixed-runtime` 与 POSIX 可写 `npm-global`，对应 `availableMode`: `pull` / `rebuild` / `deploy` / `npm`，详见上文「版本通知与升级」与 [overview.md](./overview.md#构建与部署)）：`ProjectWorkspaceShell` 挂载的 `src/shared/hooks/useSystemUpdate.ts` 每 30 分钟、页面重新可见及 WebSocket 重连时读取 `/api/system/update/status`（有更新任务进行中时切为每 2 秒轮询，即使弹窗已关闭）；当 `availableMode` 非空（或 `fixed-runtime` 存在可部署提交/配置异常）时，侧栏提示打开 `SelfUpdateDialog`，在其中高亮目标版本并执行更新或部署重启。弹窗仍开着时，自己发起的任务成功后自动刷新；若弹窗已关闭或从后台返回，且服务端 `builtCommit` 与页面加载时的 `BUILD_INFO.commit` 不同，则暴露 `reloadAvailable`，在侧栏底部、收起态图标栏及移动端工作区顶部小条提供主动刷新入口。

- `public/manifest.json` + `public/sw.js`（当前由 `src/main.tsx` 与 `index.html` 注册）；HTML 始终走网络，hash 静态资源走 cache-first，API 与 WebSocket 永不经 SW；因此刷新可拿到新版本，已缓存资源可复用。设置 → 关于的版本提示用 `__APP_VERSION__`（vite define）与含 git describe 的 `__BUILD_INFO__` 判断长驻窗口是否过期。
- iOS 状态栏与独立视口：`apple-mobile-web-app-status-bar-style` 固定为 `default`。`index.html` 仅在非 iOS 独立窗口下启用 `interactive-widget=resizes-content`，避免 iOS PWA 在后台收起键盘或从 Spotlight 带键盘切入时把原生固定布局视口卡死在半屏（iOS PWA 键盘高度统一走 `visualViewport` 贴合）。独立窗口中的 `.ios-pwa-status-strip` 是页面顶部一条 11px 高的固定色带，供 WebKit 取样以减轻系统模糊；色带取 `--background`，背景裁剪到空文本，不会遮住页面或拦截点击。页面初次加载、从缓存恢复或回到前台时，`src/shared/iosPwaStatusBar.ts` 让色带离开顶边一帧再回去（若检测到 iPhone 竖屏无聚焦输入却残留半屏布局高度则同步轻触 viewport meta 触发重排），给 WebKit 重新取样与恢复视口的机会。顶部安全区仍由 `env(safe-area-inset-top)` 决定。取样和模糊由系统控制，需在已安装的 iOS PWA 上验证冷启动和后台恢复。
- 冷启动会话恢复：`src/shared/sessionProtection*` / `useSessionProtection`——仅 standalone 模式记忆并预验证回跳；恢复 effect 必须声明在记录 effect 之前（顺序敏感）。
- 移动端侧栏收起时，`useSidebarSwipeToOpen` 在窗口捕获阶段监听左边缘触摸，跳过弹窗及其遮罩、菜单和全屏编辑器。它同步取消可取消的 `touchstart`，配合 `html, body` 的 `overscroll-behavior-x: none` 减少原生后退。仅在起始事件已取消且控件未处理短按时补发点击或聚焦。确认横滑后向起点派发 `touchcancel` 接管拖动，回弹期间轻点不影响侧栏恢复隐藏。热区和方向判定见 `src/modules/project-workspace/utils/sidebarSwipeGesture.ts`。
- 工作区、命令面板和插件会话跳转通过 `useStandaloneReplaceNavigate` 在独立 PWA 中替换当前历史记录，避免累积返回路径。独立模式由 `src/shared/utils.ts` 的 `getIsPWA` 判断。系统边缘手势仍需在已安装的 iOS PWA 中验证。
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

上传前本地预览、导出嵌入图片保留各自 Blob 生命周期；PDF 内嵌预览在应用内按 `React.lazy` 懒加载 `CodeEditorPdfViewer`（基于 `pdfjs-dist` 连续滚动、视口按需绘制与页码导航，解决 WebKit iframe 只渲染首页的问题），不再使用同源 iframe；[Markdown 文件预览](#markdown-文件预览)直接构建折叠节点以避免与 KaTeX 打包成环；编辑器里的音视频预览不走 Blob，由签名 URL 直读。媒体 URL 不持久化；注销不能清除已下载的媒体字节。

全站图片预览（聊天、Markdown 预览、流程图、文件树、下载管理与代码编辑器）统一使用 `UnifiedImageViewer` 的主题化外壳（`bg-background`），支持弹窗（`createPortal`、`z-[9999]`、桌面居中/可全屏）与编辑器侧栏 `inline` 两种挂载方式。头部展示文件名、精简路径、复制按钮和统一工具栏（缩放、下载、非 SVG/非 `data:` 新标签页打开、桌面弹窗全屏、关闭）；`ImageViewerSurface` 以 `hideFooterPath` 仅在底部保留分辨率行。分辨率来自浏览器解码后的 `naturalWidth`、`naturalHeight`，按图片源隔离，缩放不改变它。入口单独传入原始路径与 `projectPath`，不把临时签名地址、`blob:` 或 `data:` 当文件路径；代码编辑器、音视频/PDF 预览与图片查看器头部共用 `formatViewerDisplayPath` 精简展示（项目内显示相对路径、段数 ≥ 4 时同样按「首段/…/末2级」折叠；项目外本地路径折算家目录，段数 ≥ 4 折叠；远程 URL 去协议，段数 ≥ 3 折叠），悬停 `title`、复制按钮写入内容及复制失败状态条始终保持完整原始路径。

聊天正文的图片地址识别共用 `isImageReference`，仅判断明确图片扩展名及可用的地址形式，不读取文件；本地权限仍由图片签名入口校验。

聊天 Markdown 的本地文件、目录链接由聊天模块私有的 `usePathExists` 挂载时经 file-tree 批量存在性接口探测（转录已虚拟化，挂载行即贴近视口）；命中时一并带回路径类型（`file` / `directory`），供点击时决定进编辑器还是文件树展开；明确不存在、无权限或不可在当前项目文件树打开的外部目录判定渲染为不可点的普通文字，其余保持可点。探测只缓存成功结果，失败结果不缓存，账号切换使缓存失效。

## 多代理编排监管（`src/modules/executions/`）

详见 [execution.md](./execution.md)。`SidebarTasksHubDialog` 将全项目定时任务总览（`ScheduledJobsPanel` 的 `allProjects` + `allowCreate={false}` 模式）与跨项目编排任务合并在同一弹窗双标签内，有待审批编排任务时在入口与编排标签显示橙色角标并自动切至编排标签；任务条与编排面板使用 `LLMProviderLogo` 标识引擎，非空 Git 变更摘要默认折叠；定时任务面板的新建/编辑采用面板内全高二级视图（固定顶栏与底栏、Escape 优先退回列表、退出后恢复滚动位置），运行历史在每张任务卡片底部以手风琴单开方式内联展开。跨模块工作区路径显示折算统一在 `src/shared/utils.ts` 的 `formatWorkspaceProjectLabel`。

## 多实例 Bot 前端体验（`src/modules/bots/`）

详见 [bots.md](./bots.md) 与 [im-channels.md](./im-channels.md)（共享契约与 `useBotsList` SWR 缓存、侧栏 `Bots` Tab、`BotSessionBar` + 只读议程/长期记忆 `BotMemoryPanel`、三标签 `BotFormModal` 与 IM 配置、安全护栏及全局「Bots」设置页）。`Settings → Diagnostics` 下新增只读 `ImOpsMetricsCard`（1h/24h 切换、积压高亮）与 `BotUsageTelemetryCard`（7/30/90 天、明确标注仅存本地 SQLite 绝不上传），诊断报告 JSON 亦可选附带纯数字脱敏版 `imOpsSummary` 与 `botMetricsSummary`。

微信私聊在 Bot 的 IM 设置中单独授权。仅安装所有者可以查看本次二维码，扫码后确认连接；关闭、取消或过期均不会自动绑定。支持本人文字和语音私聊及 `/`、`!` 斜杠指令，不支持修改消息或表情回应。

全局 Bots 设置的「检索与知识库」显示 [QMD 直连状态](./bots.md#外部知识库)，连接测试调用服务端探测。诊断卡汇总外部召回耗时与降级率。

## 内置终端前端生命周期与移动端交互（`src/modules/shell/` · `standalone-shell`）

- 工作区 `Shell` 标签页固定以 `mode="interactive"` 和 `autoConnect={false}` 启动项目/工作树目录的普通交互式终端（组件入口经 `src/shared/utils.ts` 的 `resolveShellLaunchMode` 一次性完成旧参数归一化），与聊天 `selectedSession` 解耦；初次进入默认不自动建连，需在遮罩上点击「连接终端」手动启动；建连后在当前项目内以 `block / hidden` 容器保活 xterm 实例与 `/shell` 连接（隐藏态跳过 `FitAddon.fit()` 与 `resize` 上报，切回激活时同步尺寸，且仅在 `resize` 帧成功发出后更新已发送尺寸记录），同项目切换聊天会话不断连、不清屏，切换项目/工作树按路径 `key` 隔离；`ProviderLoginModal` 走 `mode="command"`。
- 明确区分四类连接动作：初次进入遮罩上的**连接终端**（`hasConnectedOnce === false`，终端图标）手动建立初始连接；断线遮罩上的普通**在 Shell 中继续**（`hasConnectedOnce === true`，重试图标）以 `forceRestart: false` 重连恢复存活 PTY（保留运行中进程与当前工作目录）；顶栏**重启**与收到服务端 `exit` 帧后的**重开**以 `forceRestart: true` 重建进程，退出后保留终端缓冲区输出且不自动循环重连。
- 移动端/窄屏交互与剪贴板安全：`ShellHeader` 采用浅色/深色自适应紧凑样式，移动端在 `Shell` 标签页弹起软键盘时自动折叠 `WorkspaceHeader` 与 `ShellHeader` 以释放可视行数；底部常驻按语义角色区分样式（功能/危险/导航/剪贴板/主确认）的紧凑 `ShellTouchBar`（软键盘收起时为 8 列双排 + 可展开第三排，软键盘弹起时自动收为 10 列单排核心键，支持 `Ctrl`/`Alt` 黏滞修饰键、中文 IME `compositionstart/end` 挂起保护、`applicationCursorKeysMode` 方向键动态切换、按需唤起软键盘与 iOS 700ms 防闪退护栏，触屏能力统一由 `src/shared/utils.ts` 的 `isTouchCapableEnvironment` 判定）；独立 `utils/shellTouchScrollController.ts` 完整接管画布捕获阶段触摸事件序列（阻止 `< 4px` 死区 `touchmove` 泄漏至 xterm）、仲裁单指惯性滚动、`alternate` 备用屏幕滚轮合成、0ms 同步锁定离底回看状态并统一未读状态更新（仅对悬浮回底按钮 UI 节流，持续输出不强拉跳底、回底无残留未读提示）、双指捏合字号缩放（尾帧保真并持久化至 `userSettings.ts` 的 `terminalFontSize`）、静止长按呼出 200 行分页且隔离外部选区的原生选择 `ShellCopyOverlay`，并集中收口 xterm `_core._renderService` 私有单元格尺寸访问；粘贴与主动用户操作统一收口至绑定 `(projectKey, mode, socket, generation)` 与 `isActive` 可见态的纯文本网关（终端切入后台立即失焦、作废异步粘贴并关闭待确认弹窗，同时放行 xterm 自动终端协议应答避免后台 CLI 查询超时；拒绝隐式图片上传；多行或含 `Tab`/控制字符文本——含手动粘贴降级框——均经 `ShellPasteModal` 展示转义预览与非括号粘贴执行风险提示，迭代剥离嵌套 7-bit/8-bit bracketed paste 闭合序列且不追加回车），`oscClipboardProvider.readText` 恒返回空串阻断 OSC 52 读取剪贴板，OSC 52 写入仅限 `command` 模式（64 KiB 上限 + 授权条转义预览）。
- xterm.js 为补丁 fork 的 npm 发布版：`@xterm/xterm` 通过 npm 别名解析自 registry 包 `npm:@azrael/xterm@^5.5.1`（fork `iazrael/xterm.js` 分支 `5.5.0-ios-ime`，手工移植上游 PR #5836 的发布产物；别名保证 `@xterm/xterm` 导入路径、addon peer 依赖与 `vendor-xterm` chunk 不变）。iOS 中文 IME 提交空格/中文标点时走 `keyCode=229` 哨兵 keydown + 延迟 `composed insertText`（无 composition/keypress 事件，WebKit Bug 169209），补丁后由 `CompositionHelper` 的 keyup/`setTimeout(0)` 兜底按基线 diff 补发（缩短→DEL、等长替换→DEL+insert、追加→仅 insert，双空格转句号不再整串重发）；`_inputEvent` 原闸门保留兼作防双发去重。回归测试 `src/modules/shell/tests/shellIosImeInput.test.ts` 按 iOS 实机事件序驱动真实 Terminal；来源、发布与重建记录、sha256 与出网原语核查见 `vendor/xterm/README.md`。
- 终端链接解析与跨端打开：`utils/shellTerminalLinks.ts` 集中隔离 xterm `_core._linkProviderService` / `_oscLinkService` 访问并提供公开 `buffer.active` 自动折行回退，统一强制 `http:` / `https:` 协议白名单；桌面端通过 `Terminal.linkHandler` 与 `WebLinksAddon` 共享处理器以 `noopener,noreferrer` 打开并跳过拖选状态；触屏轻点在 `shellTouchScrollController.ts` 内同步按点击坐标反查链接（优先 OSC 8 以保留硬换行完整 URL），命中时跳过弹键盘并展示底部 `ShellLinkActionBar`（以原生 `<a target="_blank" rel="noopener noreferrer">` 绕开 iOS 弹窗拦截并提供完整 URL 复制）；`ShellCopyOverlay` 同步列出已去重的缓冲区链接并在预览文本中渲染内联可点链接。

## 语音回合与草稿

采音准备到建连共用 15 秒超时。待核对回合可手动关闭提示并开始新录音，不重发旧回合。浏览器等本地模型就绪后才采音，经 AudioWorklet 将实际采样率的信号变成单声道 16 kHz PCM。实时字幕临时写入只读输入框，持久化仓库保留原草稿。切换到新建会话时同步迁移草稿归属。结束意图在松手时冻结草稿文本，把最后音频帧序号与草稿快照一起发给服务端（仅当 `ready` 帧声明 `supportsDraft`，旧服务端退回仅发送转写）；服务端提交识别定稿，前端不再补发 chat.send。取消和后台中断释放媒体轨道，取消或失败不清除文字草稿（仅在回合受理后移除本次携带发出的已上传附件）；受理回执确认且输入框仍等于提交快照时才清空整份草稿，uncertain 等待期间的新编辑与刷新恢复后的草稿始终保留。ASR 能力不再取决于朗读配置。语音设置卡片（`LocalAsrSettingsCard`）用主开关（`SettingsToggle`）替代原就绪徽章，头部显示当前活跃模型 `liveModelLabel`，模型选择采用自定义下拉 `AsrModelSelect`（展示下载体积、缓存/在线状态与键盘导航），顺序为「模型选择 → 进度/状态 → 主操作按钮 → 可选标点开关 → 折叠详情」；从宿主模型目录读取当前选项的语言覆盖与下载大小，仅提交固定 modelId，无需把特定识别架构写进采音逻辑；下载中显示目标模型与实际传输进度，选择或打开开关均不自动发起下载（仅已缓存模型拨开时直接启用）。`useAsrModel` 切换模型时先调用 `notifyAsrModelChanged(nextStatus)` 再释放 busy 防状态闪烁，在主识别模型或可选标点恢复子模型处于 `downloading` / `warming` 期间均维持 1 秒快轮询（标点模型热切期间同步禁用起录），仅在宿主确认就绪后开放录音。`src/shared/voiceReceipts.ts` 仅在 finish 前存账号、会话和不透明请求 ID（10 分钟有效），页面重载只恢复查回执/历史的只读动作；AuthContext 登出时同步清除 `voiceReceipts` 与 `voiceDiagnostics`，不持久化录音、实时字幕或凭据。

## 侧边栏与 Git 操作

项目日期排序只比较每个项目最近的会话时间，不应构造会话行或触发会话排序。活动时间按项目对象缓存；变更会话时替换项目对象。

Git 面板按操作语义刷新：fetch 同步本地状态、远程状态和分支引用，pull/push 不重拉分支。暂存/取消暂存的 Promise 等待索引状态刷新完成。

项目会话、最近对话和 Bot 展开的会话都保留引擎图标。仅 Bot 会话额外显示来源。`SessionOriginIcon` 优先显示微信或 Slack，其次是定时任务，其他情况显示 Bot。服务端将 IM 通道与任务绑定或运行记录映射到会话。

手机侧栏在关闭过渡结束后才隐藏整个抽屉，释放遮罩合成层。左边缘手势锁定为水平滑动后才临时显示并测量抽屉，结束后恢复由 React 控制。项目标题仅在展开时吸顶，避免长录音时关闭的侧栏仍参与绘制。

源码管理顶栏区分 Fetch 和本地刷新。手机上的 Pull 和 Push 同时显示落后或领先的提交数。回退最新本地提交仅在历史第一项提供，执行前需确认。身份配置见[系统全景](overview.md#git-身份)。

## Markdown 文件预览

编辑器从有效的 YAML 文档头提取标题、来源、时间和标签，可展开原始字段。分隔线不完整或解析失败时保留原文。独立成段的 HTTPS MP4 可按需播放并保留链接。README 的 `details` 和 `summary` 支持折叠及 `open` 初态，块内可使用 Markdown。数学公式复用 `src/shared/latexDelimiters.ts`（支持 `\(…\)` 与 `\[…\]` 转换，跳过代码与已有 `$$` 公式）。代码示例中的标签保持原样，不执行任意 HTML，不改写源文件。

## 设置页加载与保存

`useProviderAuthStatus` 按 Provider 缓存最近一次成功探测结果。设置页重新挂载时沿用缓存，刷新失败不清空原结果。`useSettingsController` 分开处理加载回填与用户修改，只有用户修改才触发自动保存。单纯打开设置页不会提交通知偏好。

凭证设置（API Key 与 GitHub Token）使用 `SettingsToggle` 开关切换启用/停用状态，激活态隐藏删除按钮（须先停用开关后才显示删除按钮）；变更后刷新列表期间保持现有列表挂载，避免界面闪烁丢失上下文。

## 跨会话延时消息

`src/shared/hooks/usePendingScheduledMessages.ts` 供任务中心、工作区和角标使用。首次挂载、任意会话的延时消息变更、重新连接和取消成功都会刷新。每次刷新分配递增序号，仅最新请求能更新列表和加载状态。列表归属和操作见[延时消息](scheduling.md#延时消息)。

## 推理强度控件

`ReasoningEffortControl` 根据模型支持的选项生成档位。排序、标签、颜色、默认提示和执行模式说明由 `src/shared/ui/reasoningEffortMeta.ts` 统一解释。显示文案与传给 Provider 的原始值分开，聊天、Bot 和定时任务共享这套映射。


`ReasoningEffortControl` 支持点选、拖动、方向键及 Home、End。换模型后不支持原档位时回到默认，执行模式单独显示。权限模式使用 `PermissionModePicker`，默认呈现当前项，展开后才列出可选项。[IM 连接](im-channels.md) 复用该组件，提供「跟随 Bot」和不高于 Bot 权限的固定档位，继承或受限时显示实际权限。图标和颜色来自共享的 `getPermissionModeAppearance`，可选模式仍由具体场景提供。

Bot 协调引擎的模型选择遵循共用工具文件约定（`src/shared/utils.ts`），不为个别设置页另开 lint 模块边界。
