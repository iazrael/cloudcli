# IM 通道（Slack 与微信私聊）
> 基准：1b556ce92 / 2027-01-01
> **核心文档**：本文描述 `server/modules/im-channels/` 的隔离存储、双平台驱动、队列合批与阶段感知打断、安全边界、IM 会话工具与微信私聊适配。改动 `server/modules/im-channels/**` 时**必须同步更新本文**。
> 普通 bug 修复不动架构的不需要更新（提交时走 `--no-verify`，见 `AGENTS.md`）。

相关文档：[bots.md](./bots.md)（Bot 与记忆系统）· [overview.md](./overview.md)（全景与数据库）· [providers.md](./providers.md)（引擎接入）· [chat.md](./chat.md)（聊天链路）· [frontend.md](./frontend.md)（前端架构）

## 定位与物理隔离

- **历史绑定不换引擎**：Slack/微信入站和已入队消息派发都会检查绑定的会话、有效引擎（连接自选或 Bot 默认）。遇到已退役的 Cursor 时，给出未执行提示，不另建会话或将消息投给其他引擎；原绑定和历史不因升级被迁移。

- **启停顺序**：HTTP 监听前初始化 `im.db`、派发器并恢复任务；监听后顺序自动连接启用通道（单次独立计时）；关停时跳过剩余自动连接、等待进行中的启动停止后再关库。
- **隔离存储**：独立 `im.db`（`IM_DATABASE_PATH` 或 `DATABASE_PATH` 同目录，POSIX 下主库与 WAL/SHM 权限 `0600`）+ 独立 `<imDbPath>.runtime.lock` + `im-credentials.json`（`0600`，支持 `CLOUDCLI_IM_*`/`SLACK_*` 前缀的 `env:` 引用）。损坏或被锁时 Fail-Closed 停用 IM，不影响主站。
- **自动连接守卫（`isImAutoConnectEnabled`）**：`CLOUDCLI_DISABLE_IM=1|true` 优先级最高；`NODE_ENV=test` 与 `CLOUDCLI_SMOKE_DEV=1` 默认禁用；`installMode === 'git'` 默认不自动连接，需显式设 `CLOUDCLI_ENABLE_IM=1|true`。

## 表结构（`im.db` schema v9）

| 表名 | 用途 |
| --- | --- |
| `im_schema_migrations` | 记录当前 schema 版本（`v9`） |
| `im_connections` | 连接配置、`remote_permission_mode`（新连接默认 `'bot_default'`）、安全代次 `config_version`、单渠道模型覆盖（`model_mode` 与 `custom_*`）、连/断线时间戳（`last_connected_at`、`last_disconnected_at`） |
| `im_identity_bindings` | 外部平台身份与本地用户/Bot 绑定 |
| `im_conversations` | 频道/线程到 CloudCLI 会话槽位映射 |
| `im_inbox` | 入站队列、防抖 `dispatch_after`、屏障 `coalesce_barrier`、`attachment_count`、合批字段与 `status`（含 `queued`/`awaiting_instruction`/`merged`/`superseded` 等）；含活跃快照部分索引 `idx_im_inbox_active_snapshot` |
| `im_outbox` | 保序出站队列、流式预览覆盖与分段投递状态 |
| `im_session_intents` | 孤儿会话创建意图与崩溃回收 |
| `im_sdk_state` | 连接级私有状态、通用入站附件描述（`in-media`）与出站附件快照（`im-out`） |
| `im_metrics_hourly` | 按 `(hour_utc, connection_id, bot_id)` 聚合的本地运维计数（保留 7 天，防重启丢失 24h 统计） |

## 平台驱动与能力注册表

- `im-platform-registry.service.ts` 集中收口全部平台差异：显示名、表情反应、流式编辑预览、屏障进度段、输入心跳、终态切段、防抖归属、背压重试、崩溃 `uncertain` 恢复、清 SDK 锁、所有者策略、绑定管理、凭据探测/CRUD、transport 创建、报错脱敏与附件读取。
- 对称实现 `slackPlatformDriver`（`im-slack-transport.service.ts`）与 `weixinPlatformDriver`（`im-weixin-transport.service.ts`）；组合根通过不透明 `driverOverrides` 注入测试桩。
- 公共服务（路由、派发、连接管理、MCP、数据库）保持零平台硬编码分支与私有标识符泄漏；验证登录型渠道统一返回 `IM_VERIFIED_IDENTITY_REQUIRED`。

## 渠道级响应模型与跨引擎轮转

- `resolveImConnectionModelTarget` 支持每个 Slack / 微信连接独立选择继承 Bot 默认模型，或指定 `BOT_COORDINATOR_PROVIDERS` 内的专属引擎、模型与推理强度。
- 偏好修改不递增安全代次 `config_version`；切回 `bot_default` 时保留历史 `custom_*` 以便恢复；创建/更新前先校验自定义配置再落凭据。
- 同引擎复用会话并同步写回 `sessions.{model,effort}` 与 `options.{model,effort}`；跨引擎则失效旧槽位、异步触发 `BotAutoConsolidator` 交接沉淀至 `.bot/episodes/`，再建新会话绑定。
- `/status`、`/new`、`/btw`、`/clear` 及命令探测共用当前目标模型；派发排队的 `/compact` 或 Skill 前二次校验支持度，不支持则取消并通知，保留原会话映射。

## 权限与安全边界

- **所有者边界**：Slack 与微信统一采用 `installation_owner_only`，仅首位且仍启用的安装所有者可创建、探测、查看、修改、绑定与删除连接（禁用 `IS_PLATFORM` 与默认用户回退，首位失活不移交权限；归档 Bot 仍允许停用/删除连接与解绑）。
- **默认拒绝与出站围栏**：默认拒绝白名单；每次投递无条件复核活跃项目、绑定、`config_version`、频道/线程与未归档会话归属；控制回复 `ctrl_` 按自身身份复核，缺身份旧回复取消投递。
- **权限上限与审批脱敏**：微信扫码和 Slack 新连接默认跟随 Bot，已有连接保留原值。连接可固定为 `plan`、`default`、`acceptEdits` 或 `bypassPermissions`。建会话、每轮执行和 `/status` 通过 `resolveImPermissionCeiling` 取当前 Bot 权限和连接上限中较低的一档。渠道引擎不支持该档时使用 `default`。消息准备期间若实际权限变化，启动前取消该消息，需重新发送。跟随免审批 Bot 的 IM 消息可免审批执行命令。审批摘要经 `maskCredentialLikeText` 打码常见凭据后截断至 160 字（无法识别未知凭据写法）。
- **状态守卫与调度**：收件箱转换统一走 CAS（终态不可逆、`/stop` 后禁复活或补插出件，`recoverAfterRestart` 覆盖 `running + engine_launched=0` 窗口）；按 `engine_launched` 区分 `DISPATCH_ERROR`/`MID_RUN_ERROR` 并原子入队 `terminal_notice`。
- **公平与投递耐久**：同 Bot 跨会话按 `excludeConversations` 公平调度（单会话严格 FIFO）；先落库再 ACK；Outbox 按连接单飞投递，429 独立退避（30 分钟窗口兜底）；`final:*` 永久失败时同事务取消后续段并发单条 `delivery_incomplete_notice`（不可达错误除外）；7/30 天保留期脱敏与重启对账。

## 消息合并与阶段感知打断

- **入口防抖**：微信由 `WeixinBatchInbox`、Slack 等非微信平台在 `im_inbox.dispatch_after` 上执行相同的 `debounceMs: 3000` / `maxWaitMs: 8000` 合批；未来到期行由定时器唤醒，忙 Bot 到期行由 `runRegistry.onReleased` 唤醒。
- **命令屏障与队列合批**：`coalesce_barrier` 与 `allow_slash_passthrough` 解耦：`/compact` 与 Skill 透传（`barrier=1, passthrough=1`）、自定义命令展开（`barrier=1, passthrough=0`）独立成批；`/status`、`/btw` 等同步命令封口队尾（`barrier=2`）并冲刷前文。
- **批次上限与附件重排**：单批最多 10 条 / 16000 字符，超限拆批；子行置 `status='merged'` 并扁平化指向主行，按 `attachment_count` 重排占位序号，`in-media` 附件按时间合并（单轮上限 20 件），主行终态前保留子行附件快照。
- **文件等说明（`awaiting_instruction`）**：Slack（`im-slack-transport.service.ts` 经 `files:read` 拉取入站附件，单件上限 20 MiB、单批上限 32 MiB，支持 `HTTPS_PROXY` 代理与 `sharp` 图片格式核验，校验并拦截私网/环回/链路本地 IPv4、IPv6 及 `::ffff:` 映射 IPv4 的十六进制/点分 SSRF 地址；下载前后校验绑定、`config_version`、活跃会话与 `in-epoch` 归属并写入 `in-media`，`onInbound` 返回拒绝时立即清理已暂存附件文件）与微信（`im-weixin-transport.service.ts`）收到含文件但无文字/语音指令的批次统一进入 `awaiting_instruction`（7 天有效，单会话最多 20 批，不占可执行队列额度）；末批到达 5 分钟后提醒一次。下条同归属普通指令同事务吸收并重排 `[图片/文件 N]`，命令不吸收；单独发图片且无前置挂起文件时仍直接执行；`/stop`、`/new`、`/clear`、重置、解绑或归档经 `resetConversationInboundState` 取消并递增 `in-epoch`。
- **阶段感知打断**：未启动引擎时（`engine_launched=0`）若新消息可并批则回退重排；已启动但尚未出现工具/审批/进度且非命令屏障时，`abortDetachedChatTurn({ expectedRunId, reason: 'superseded' })` 静默打断旧回合（1s 冷却、连续最多 3 次）。
- **落盘确认与零丢消息**：Provider 经 `onUserInputPersisted` 上报（硬校验 `sessions.provider_session_id` 已绑定）：已落盘则旧行标 `superseded` 仅发新补充；未落盘则 `requeueSupersededInbox` 退回 `queued` 合并并回滚记忆去重键。进入工具/审批/进度/出件阶段或命令屏障后不再打断，每回合最多提示一次「已收到补充，当前操作完成后一起处理。」。

## 命令路由与 REST 端点

- **命令路由（`im-command-router.service.ts`）**：兼容 `/` 与 `!` 前缀；L1 控制命令 `help` / `skills` / `status` / `stop` / `new` / `clear`；L2 引擎原生命令 `compact` / `btw`；L4 自定义 Markdown 命令（`.claude/commands/*.md`、`~/.claude/commands/*.md`）。
- 网页端专用命令（`config` / `memory` / `models` / `cost`）直接返回提示；未匹配显式命令即时报错不透传；`/new` 与 `/clear` 在有未结算消息时按忙态拒绝；运行中支持 1500ms 流式预览（终态 `edit` 覆盖，删消息降级新发）。

| REST 端点组（`/api/im-channels`，JWT + 掩码凭据摘要） | 主要能力 |
| --- | --- |
| 健康与连接 CRUD | `GET /health`（向后兼容 `{ health }`，默认附带顶层 `metrics` 运维快照，`?includeMetrics=0` 省略，`im.db` 不可用为 `null`）、`/bots/:botId/connections`、`/connections/:connectionId`、`/test`、`/test-draft` |
| 绑定与会话 | `/bindings`、`/conversations/:conversationId/reset` |
| 队列与对账 | `/inbox`、`/issues`、`/:inboxId/acknowledge`、`/:outboxId/acknowledge` |
| 微信本人扫码登录 | `/bots/:botId/weixin/login`（启动、轮询、PIN 提交、取消与显式确认） |

- **运维指标（`im-metrics.service.ts`，纯本地零外传）**：热路径 O(1) 写入 60 槽分钟环形缓冲（精确 1h 窗口）与固定容量延迟环形数组（`queueWaitMs`/`turnDurationMs` 近 1h 最多 512、近 24h 最多 1024 样本，计算 `p50Ms`/`p95Ms`/`maxMs`/`sampleCount`）；15s `.unref()` 定时器节流 flush 增量至 `im_metrics_hourly`（查询前与 `stop()` 主动 flush，按日清理 7 天前数据，DB 异常 fail-open 仅打节流告警）。`GET /api/im-channels/health` 按 `listVisibleByPrincipal` 过滤可见连接、`byBot`、实时积压、1h/24h 计数与延迟样本，避免多用户越权泄漏。
- **主动议程通知投递（`sendProactiveBotNotice`）**：由 `server/index.ts` 注入 `botsRuntime` 供工作台议程通知调用（零反向依赖）。仅向当前在线、已启用且通过 `principal_user_id === userId` 与 `dm:<workspace>:<channel>:<externalUserId>` 归属校验的本人 1:1 私聊投递（绝不推向共享群聊/频道）；微信私聊依赖近期入站 `contextToken`，缺失或失效时返回失败并不阻断 Web/Desktop 推送。
- Bot 或项目失活通过 `setBotDeactivationHook` 与 `setSessionInvalidationHook` 自动停用连接并取消未启动任务。

## IM 会话工具（`/mcp/im`）

- 仅 IM 发起的回合注入会话级 HTTP MCP `cloudcli-im`（直连本机 `/mcp/im`），网页续聊无发送授权；收件人与线程取自本轮收件记录，工具参数不可指定，重启后按新回合重绑。
- **工具集**：`cloudcli-im-capabilities`（查能力与限制，Slack 调 `auth.test` 读 `files:write`）、`cloudcli-im-send-message`（额外通知）、`cloudcli-im-send-{image,file,voice,video}`。
- **附件校验**：按会话实际工作目录（含 worktree）与当前引擎会话产物目录放行非敏感文件（允许 `.bot/tmp/`），拒绝越界路径、软链、敏感目录/凭据文件与超限文件；使用 `sharp` 识别图片格式；报错按原因拆分。
- **容量与原生类型**：每轮最多 8 件、合计 32 MiB；单件上限微信 8 MiB、Slack 20 MiB；语音均按音频附件发。微信原生发 PNG/JPEG/WebP 与合规 MP4；Slack 发 PNG/JPEG/GIF 图片块，其余按文件发（拒图片块时降级普通附件，缺 `files:write` 降级文字提醒）。
- **快照与投递**：工具成功代表已入队，附件快照与出件记录同事务写入 `im_sdk_state` 的 `im-out` 并立即排队，终态随保留策略清理；切换会话取消旧工具出件，结果不明时置 `uncertain` 待核对。

## 微信私聊适配与崩溃恢复

- **依赖隔离**：锁定 `@azrael/chat-adapter-weixin@0.4.0-beta.1`（`ILINK_PROTOCOL_VERSION === '3.0.0-beta-1'`），启用时懒加载；包缺失或损坏不影响 Slack 与主进程启动。
- **身份与凭据**：微信绑定随扫码确认原子创建，禁止手动增删绑定或更改本人身份；凭据仅存 `0600` 专用文件（不接受 `env:` 插值，Windows 暂不落盘），协议续传状态存于 `im.db`。
- **文字来源与命令**：`[ImWeixinTransport] Inbound text/command` 日志仅记时间与来源（`weixin_text` 或 `local_asr`）；共用 `ImCommandRouter` 支持 `/`、`!` 指令，命令批次只含文本不走媒体/语音路径。
- **批量收件**：事件与附件字节先写 `<im.db>.weixin/<连接 ID>.sqlite` 再推游标；静默 3s / 首条起 8s / 满 10 条封批，命令独立屏障投递，忽略群聊、编辑与表情；删连一并清理该库。
- **媒体与语音**：无说明附件经公共 `im_inbox` `awaiting_instruction` 托管；异步读取核验归属与 `in-epoch`，变化即丢弃；图片按序写入 assets 目录经 `sharp` 校验；语音优先取微信转写，否则 `silk-wasm`/ffmpeg 解码走本机 ASR。
- **进度段与分段**：保持输入状态提示，遇工具或审批屏障按 `progress:N` 独立发出已定稿正文（≥20 字、间隔 ≥10s、每回合最多 4 条），无剩余正文时不补空回复。`im-message-segments.ts` 对微信按 200～600 字目标、1000 字素上限拆分（超 4000 UTF-16 单元发预览 + 原文文件）；通用渠道目标 1000、上限 3500 字素。
- **崩溃恢复与已知缺口**：取得独占 `im.db` 锁后、建连前释放遗留微信 SDK 租约锁；出件以 `outbox_id` 为 `sendId`（短文本 `postText`，多段/附件 `postOrdered`），仅真正结果不明进入 `uncertain` 并阻塞同回复后续段。已完成双端在线连通、防抖与真实 SDK Hook 全链路验收；微信扫码登录流与外网 CDN 长时弱网表现以日常真机运行观察为准。
