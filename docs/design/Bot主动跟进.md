# Bot 工作台议程与自主跟进重构
> 状态：已完成 · 基准：edcd7b34 / 2026-12-24 · 单轨工作台议程、只读观察窗与受控真工具复查重构。

## 1. 背景与目标

早期短期工作台同时维护了两套割裂的数据：`.bot/STATE.md`（`activeGoals / blockers / nextWakeupNote`）与 `bot_followups` 表。两者仅靠触发器与无工具规划模型单向拆分，存在四处结构性缺陷：

1. **双账本割裂**：同一事项在上下两处重复展示，取消或完成跟进不回写工作台；`bot-context.service.ts` 不注入跟进状态，导致后续对话与定时巡检对已取消事项失明。
2. **内核硬编码特定运维脚本且通用复查无工具**：旧代码硬编码了 `mds_stores`、`5900`、`job-homes` 三个专用采集分支，其余通用目标（`review`）禁用了全部工具与命令，无法真实取证。
3. **跨渠道鉴权断路**：跟进工具原本限制在 `source === 'interactive'` 且按 `(bot, owner)` 拆分，导致 IM 对话与定时巡检回合调用跟进工具触发 `403`，无法共享同一工作台。
4. **UI 过度表单化与决策丢失**：工作台堆叠了大量直接改库按钮，绕过常驻会话上下文改状态，且“不再跟进”仅修改布尔状态位，未将用户的拍板边界沉淀至长期记忆（`MEMORY.md`）。

**重构目标**：
- **单一事实源**：废除双轨拆分器，将短期工作台收口为唯一的**「工作台议程（Workbench Agenda）」**，`.bot/STATE.md` 与 `workingState` 均与议程表同源派生与对账。
- **纯只读透明观察窗**：移除针对单条事项的全部直接改库按钮与手动编辑表单；仅保留顶栏系统级「自主复查」硬熔断总开关，以及卡片上的「引用到输入框」与「查看记录 / 跳转会话」辅助入口。一切事项增删改由网页对话、IM 对话、定时巡检或后台复查中的 Bot 统一维护。
- **受控真工具复查**：移除全部硬编码运维采集分支，到期事项通过 `runDetachedChatTurn` 在 Bot 无人值守权限上限（`clampPermissionModeToBotCeiling`）内执行只读取证与结构化结算。
- **决策沉淀闭环**：用户拍板“不再跟进”或确认结论时，议程结项与长期决策记忆（`category: 'decision'`）同步落盘至 `MEMORY.md`，使后续巡检与对话自动获取该边界。

## 2. 范围与非目标

- **包含**：
  - 数据库 `bot_agenda_settings` / `bot_agenda_items` / `bot_agenda_events` 表结构收口、存量 `working_state_json` 与旧 `bot_followups` 幂等迁移、`.bot/STATE.md` 双向同源镜像；
  - 统一 MCP 工具 `bot_agenda`（`list / upsert / resolve`）及 `interactive / im / scheduled` 全回合授权；
  - 基于 `runDetachedChatTurn` 的到期合并自主复查调度、每日预算、失败退避熔断与免打扰通知投递；
  - `BotAutoConsolidator` 回合后防漏调对账；
  - `BotMemoryPanel.tsx` 短期工作台纯只读化改版与 `ChatInterface.tsx`「引用到输入框」接线。
- **不包含**：
  - 不改动 `Scheduled Jobs`（固定 Cron 例行巡检）本身的调度模型；
  - 不改动中长期记忆账本（`.bot/ledger.jsonl`、FTS5 + 向量混合检索）的底层存储格式。

## 3. 核心架构方案

### 3.1 单一数据模型与 `.bot/STATE.md` 同源对账

议程归属于工作区专属 Bot（`1 workspace ↔ 1 Bot`）：

1. **`bot_agenda_settings`（每 Bot 一行）**：保存 `bot_id`、`enabled`（系统级自主复查硬熔断开关）、`timezone`、`notify_user_id`、`check_session_id`（专用复查复用会话）、`daily_day`、`daily_runs`、`last_check_at`。项目归档、Bot 归档、关联用户停用或全局定时任务关闭时自动置 `enabled = 0` 并撤销待发通知重试。
2. **`bot_agenda_items`（工作台唯一议程表）**：保存 `id`、`bot_id`、`title`、`status`（`waiting_user` 待拍板 | `active` 进行/观察中 | `completed` 已完成 | `dropped` 不再跟进）、`detail`（最新取证摘要或待答问题）、`check_criteria`、`next_check_at`、`check_interval_minutes`、`stop_at`、`resolution_note`、`decision_memory_id`、`source_session_id`、`version`、`failure_count`、`last_error`、`lease_until` 及时间戳。
3. **`bot_agenda_events`（检查与流转记录表）**：记录每次创建、复查取证、转待拍板、结项与异常的 `at`、`kind`、`summary`、`next_check_at`、`session_id`、`unread` 与 `delivery` 状态。
4. **`.bot/STATE.md` 与 `workingState` 同源同步**：
   - 议程变更时确定性派生 `workingState`（`active` → `activeGoals`、`waiting_user` → `blockers`、近期检查摘要 → `nextWakeupNote`），原子写入 `.bot/STATE.md` 与 `bots.working_state_json`；
   - 外部直接编辑 `.bot/STATE.md`、应用人设提案初始目标或后台整理器的 `patchWorkingState` 亦反向对账入 `bot_agenda_items`，确保单一事实源零分叉。
   - 升级迁移自动吸收存量 `working_state_json` 与在途 `bot_followups`（剔除 `已定/不再跟` 旧前缀行）并移除旧触发器。

### 3.2 统一 MCP 工具 `bot_agenda` 与决策记忆闭环

在 `/mcp/bots` 注册 `bot_agenda` 工具（所有持有合法活跃 Bot 会话令牌的非 Worker 回合均可调用，覆盖 Web 对话、IM 对话、定时巡检与后台复查）：

- `list`：返回总开关状态、活跃的 `waiting_user` 与 `active` 议程项、最近已结项记录及各自最近事件历史。
- `upsert`：新建或按 `id`（或同名未结项去重）更新 `active | waiting_user` 事项、实测证据 `detail`、`checkCriteria` 与下次自动复查时间 `nextCheckAt`（禁止工具层修改 `enabled` 总开关）。
- `resolve`：按 `id` 结项为 `completed` 或 `dropped`，写入 `resolutionNote`；当 `outcome === 'dropped'` 或提供 `decisionFact` 时，自动调用 `BotMemoryManager.retain` 写入 `category: 'decision'` 的长期语义记忆并同步 `MEMORY.md`，记录 `decision_memory_id`。

### 3.3 上下文注入与后台整理防漏调

- `bot-context.service.ts` 在会话首轮热快照和脱离式唤醒提示词中统一注入当前活跃议程（含短 ID、状态、最新取证摘要与下次复查时间），指引模型优先通过 `bot_agenda` 维护议程。
- `BotAutoConsolidator` 识别 `bot_agenda` 与 `bot_state_patch` 调用；若用户在对话中已明确结项而前台模型漏调工具，整理器的工作台变更通过同源对账自动完成议程销项并清理后续复查计划。

### 3.4 受控真工具自主复查与打扰控制

- 复用 `scheduled-job-dispatcher` 轮询触发 `pollAgendaChecks`：仅在全局定时任务与该 Bot `enabled = 1` 时领取 `status = 'active' AND next_check_at <= now` 的到期项。
- 通过 `runRegistry.tryAcquire` 非阻塞获取 Bot 单飞锁；忙时仅记 `Bot 忙，等待空闲补查`，绝不抢断或阻塞前台对话。
- 同一 Bot 同时到期事项合并至专用复查会话执行一次 `runDetachedChatTurn`（`suppressNotifications: true`，权限受 `clampPermissionModeToBotCeiling` 钳制，默认 7 天自动轮转复查会话）。复查提示词严格约束只读取证与 `bot_agenda` 结算：无变化静默推进下次时间，达标自动 `completed`，异常或卡决策转 `waiting_user` 并置 `notify: true`。
- 单 Bot 每日上限 12 次自主复查回合，重复检查最短间隔 30 分钟；连续失败按 `5 / 15 / 60 分钟` 重试，超限清空下次时间并通知一次；`22:00–08:00` 按时区暂存通知至早间合并推送。

### 3.5 纯只读工作台 UI 与「引用到输入框」

- `BotMemoryPanel.tsx` 的「短期工作台」移除全部单卡改库按钮、内联回复表单、手动编辑模式与字节进度条；
- 顶部展示运行态摘要与唯一写操作「自主复查」总开关；
- 主体按「待你拍板（`waiting_user`）」「进行中与观察中（`active`）」「最近已结项（底部默认折叠）」三段只读展示；
- 每张卡片提供「引用到对话」按钮（复用 `ChatInterface` 引用块机制写入草稿并聚焦输入框，窄屏自动收起抽屉）以及展开检查记录与跳转关联会话入口。

## 4. 验证与风险控制

- **验证**：覆盖存量升级迁移、Web/IM/定时/复查四路 MCP 鉴权、`dropped` 自动写入 `MEMORY.md` 决策记忆、模拟时钟下的到期合并复查/静默顺延/忙时退让/失败熔断、只读工作台无改库按钮及「引用到对话」入框聚焦的前后端测试，并通过 `typecheck`、`lint` 与 `build`。
- **风险与回滚**：无人值守权限上限 + 只读提示词双重约束防止后台误改；每日 12 次配额与顶栏硬熔断开关控制 Token 消耗；关闭总开关即可退化为纯对话驱动的静态只读看板。
