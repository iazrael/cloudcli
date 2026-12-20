# ZCode 后台 Bash 收卡对账
> 已存档：已落地并随 2.35.0 发布（2026-12-20 对照代码核实）；机制见 docs/core/providers.md「子 agent 卡片」节内 ZCode 收卡对账段。

> 状态：已实现（2026-12-13） · 基准：947d0a91 / 2026-12-13
> 分支：`fix/zcode-bash-settle-reconcile`
> 目标：后台 Bash 卡完成收不了卡（卡越堆越多、完成通知到不了前端）的根因修复。

## 现状与根因（均已核实）

首版设计（[已存档](../archive/ZCode后台Bash任务卡片_2026-12-12.md)）假设「引擎注入的 `<task-notification>` 消息经 `message.upserted` 事件送达客户端」。这一假设不成立：

- 真实会话 sess_24ff09c8（2026-12-13 00:05-00:41，6 条后台命令全部堆卡）与另一会话（Vite dev server）同一症状：**模型在回复里明确确认读到完成通知**（「后台任务通知已确认：dev server 进程已终止」），客户端却始终收不到任何事件——无通知行、不收卡。
- 引擎 bundle（0.16.9，`/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs`）：以 `<task-notification>` 开头的消息被可见性分类器（`isConversationProviderContextOnlyMessage`，来源集合含 `background_task`）归为 **providerContextOnly**——只进模型上下文与会话存储，不向 app-server 客户端发布。`UserMessage → "message.upserted"` 的 schema 映射虽在，但对这类消息不生效。
- 引擎日志：16:07:02Z 通知入队，16:17:27Z 下一回合开始才注入模型上下文——注入惰性，且全程无客户端事件。
- cloudcli 侧链路单元测试全绿（normalizer 用真实捕获原文、runtime 登记→摘卡→广播 46 例）：解析与摘卡逻辑无辜，等的是永不存在的信号。

根因：**收卡依赖的引擎事件不存在**。首轮设计从 bundle schema 反推传输形状，未实测 wire（当时实时插话闭环因配额未实测，恰好漏过）。

## 方案：与会话存储对账，不依赖引擎事件

通知是会话存储里的持久 user 行（模型上下文即来源于此，cloudcli 历史读取本就返回它）。runtime 在会话有未收的后台 Bash 卡时，周期性读存储对账：

- **武装**：`registerBashBackgroundTask` 登记成功时，按 app 会话武装对账器（每会话一个 interval，默认 15s，`ZCODE_BASH_RECONCILE_INTERVAL_MS` 可覆盖供测试）。
- **对账**（`zcode-bash-settle-reader.ts`，只读连接）：按 `part.data LIKE '%<task-notification>%'` 预滤该会话的行，经 normalizer 同一解析函数严格解析（必须以前缀开头，防误配引用行），产出 `{rowId, taskId, toolUseId, status, summary}`；`rowId` 沿历史行 id 拼法（`message_id_part_id`），实时帧与刷新后的持久行折成一行。
- **收卡**：命中未收任务（taskId、兜底 toolUseId 任一匹配）→ 先发 `task_notification` 帧（页面出通知行，与原设计视觉一致），再摘卡、广播 strip。重复 tick 幂等：收掉的卡不再命中。
- **自停**：tick 发现会话已无未收 Bash 卡即摘除 interval。回合中、回合后、跨回合均对账（对账器独立于 run 生命周期）。

`canInterrupt` 快照在对账广播里为 false（对齐回合后 watcher 语义）；若收卡发生在回合进行中，下一次 strip 广播/订阅 ack 会带回正确值。

## 明确不做

- **引擎侧补客户端事件**：正道但在上游；本方案落地后它反而成为可选优化（事件先到先收，对账兜底）。
- **服务重启后 strip 重建**：沿用首版边界（注册表进程内存态，重启即空，无卡可收）。

## 验证

1. 回归测试（先红后绿）：stub 引擎走 bash 流程但**不发** `message.upserted`；`ZCODE_STORAGE_DIR` 指向种子 SQLite（含通知行）；断言卡在超时内被收、帧 id 等于存储行 id、strip 广播清空。
2. 既有 46 例 runtime + 4 例 normalizer 全绿（真实事件路径不受影响）。
3. `npm run typecheck`、`npm run lint`、`build:server` 全绿。

## 风险与回滚

- **只读 SQLite 并发**：与历史读取同一模式（readonly 连接、即用即关），无新风险。
- **查询成本**：`session_id` 等值过滤 + LIKE 预滤 + LIMIT 200，每会话每 15s 一次、仅在卡在挂时运行；卡是稀有短命对象。
- **回滚**：改动集中在 zcode 模块三个文件 + 测试，revert 单提交即可。

## 进度

- 实现与测试均已落地：回归测试先红（卡不收、5s 超时）后绿（50ms 对账即收）；服务端全量 2866 通过 0 失败，typecheck、lint（0 错误）、build:server 通过。
- 真实会话验收：部署后第一个 tick 应把 sess_24ff09c8 堆积的 6 张卡一次收空（存储里 6 行通知都在），顺带目视确认通知行出现。
