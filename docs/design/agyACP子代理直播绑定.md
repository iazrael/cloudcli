# agy ACP 子代理直播绑定与运行状态

> 状态：实施中
> 基准：v2.29.0 / 2026-12-06
> 分支：`fix/agy-acp-subagent-live-card`（工作树 `.worktrees/agy-acp-subagent-live-card`）

## 目标

Antigravity 走 ACP 时，子代理**运行期间**就在时间线里显示成卡片，输入框上方的状态条同时列出正在运行的子代理。评审结束后的显示与现在一致。

## 现场与证据（2026-12-06，agy 1.5.25）

- **回执的位置**：父会话转录里，`invoke_subagent` 的回执是一条普通的 `GENERIC` 行（`source: MODEL`、`status: DONE`），正文形如 `Created the following subagent: {"conversationId": "<uuid>", …}`。本机 18 个含回执的会话共 50 条回执行，全部如此，没有一条包在 `<SYSTEM_MESSAGE>` 里。
- **帧序列**（临时空目录起真实 `agy acp`，直接录 JSON-RPC）：`tool_call(in_progress)` 之后 **11 毫秒**就是 `tool_call_update(completed)`，完成帧不带 `content`，更没有子代理 id；回执行在这之后约 1 秒内落盘。
- **prompt 不会早返回**：1.5.25 的 `session/prompt` 一直挂起到子代理汇报、父级写完收尾才返回 `end_turn`（1.5.14 探针记的是"模型可以先回 end_turn"，见 [[agyACP运行时]]）。所以子代理运行期间会话处于前台回合，状态条是"处理中"而不是"后台工作"。
- **子代理的步骤不上流**，只写进它自己的转录（[[子agent卡片统一]] 的 tail 机制不变）。
- **并行派发很常见**：真实转录里一个规划条目声明 2、3、7 个 `invoke_subagent` 调用各有一例，每个调用对应一行回执，按创建顺序排列（现有注释写的是"并行很少"）。
- **为什么结束后能看到**：那时时间线刷新走历史读取，那条路从"下一步的正文"里找回执，是对的。现有单测 `acp-drain` 的桩根本不发回执，绑定路径没有覆盖。
- **续聊时的重放**：`session/load` 之后、load 返回之前，引擎重放历史；`invoke_subagent` 以单帧 `tool_call(status=completed)`、无 content 的形式重放。调用如果保留到绑定为止，这种重放出来的旧调用就可能抢走后续新派发的回执。

## 缺陷

| # | 位置 | 问题 |
| --- | --- | --- |
| A | ACP 对账 `reconcileSpawnsAndReports` | 只在 `<SYSTEM_MESSAGE>` 块里找回执，永远匹配不上 |
| B | 同上，`spawnSettled` 分支 | 收到完成帧就删除待绑定调用，回执约 1 秒后才到，即使 A 修好也会错过 |
| C | 同上，绑定循环 | 绑定后不广播 `background_tasks` |
| D | 同上 | 所有未绑定的 id 都绑到第一个待绑定调用，角色也全取第一个 spec |
| E | `acpBoundSpawnIds` | 不含进程启动前已有的回执；服务重启后的第一轮会把旧回执当成新 agent（A 修好后才会暴露） |
| F | `AntigravityRuntimeProvider` | 没有实现 `listBackgroundWork`，`running-sessions` 轮询拿不到它的任务，前台状态条无从显示 |
| G | `ActivityIndicator` | 任务名只在"回合已结束"的后台阶段显示 |

## 方案

### 后端（`server/modules/providers/list/antigravity/`）

- **读回执**：`antigravity-subagent.ts` 增加 `readSpawnReceipts(rows)`，扫全部已完成的引擎行（排除用户行），每条回执行给出它列出的 conversationId。历史读取的既有逻辑不动。
- **调用保留到绑定为止**（`antigravity-runtime.provider.ts` 的 ACP 路径）：`tool_call` 登记调用；`tool_call_update` 只记下时间，不再删除。
- **重放出来的旧调用不登记**（`antigravity-acp-translator.ts`）：`tool_call` 到达时就已是终态（completed / failed / cancelled）的派发帧，是重放的历史而不是本轮的派发，不报 `spawnStarted`。
- **按顺序绑定**：回执行按转录顺序，逐条交给下一个还没绑定的调用。一次调用最多收 `max(1, 帧里声明的 spec 数)` 个 id，角色与提示词按位置取；没有待绑定调用时，这条回执留着不动。
- **先记旧回执**：发出本轮 prompt 之前，把转录里已有的回执 id 全部记为已绑定。于是"未绑定"就只可能是本轮派出的 agent，重启后也不会错绑。
- **排空不挂死**：未绑定的调用只在引擎最后一次报告它之后的宽限期内（3 个轮询周期）算作未完成。没有回执的派发不会把回合挂住。
- **对外可见**：绑定后广播 `background_tasks`；运行时补上 `listBackgroundWork()`，内容就是登记簿。

### 前端（`src/modules/chat/composer/ActivityIndicator.tsx`）

任务名不再限于后台阶段：前台回合进行中，只要会话上有运行中的任务，就在动作词后面列出（"处理中… 子代理 Independent Code Reviewer"），颜色和停止按钮不变。状态条是六家引擎共用的，其他引擎在前台跑子代理或后台命令时同样会列出。

## 验证

- 单测先行：桩按 1.5.25 的真实帧序列发 `invoke_subagent`，回执写在真实的 `GENERIC` 行里且晚于完成帧。单个派发与并行派发（两个调用、两行回执）各跑一遍：断言运行期间出现 `task_status: started`、`Agent` 行、带 `parentToolUseId` 的子步骤和 `background_tasks`，汇报后出现 `completed`；并行时每个调用只拿到自己那个 agent、角色各归各；`listBackgroundWork` 在运行期间列出这些 agent、结束后为空；prompt 之前已有的旧回执不会被重绑。
- `readSpawnReceipts` 用真实转录行做用例：普通行里的回执能读出，用户行和汇报行不算回执。翻译器：到达即已完成的派发帧不报 `spawnStarted`。
- 前端：前台活动项带任务时显示任务名，仍保留停止按钮和主色圆点。
- 真实引擎：修复后用同一提示词经运行时跑一轮，确认上面各帧在运行期间到达。
- `npm run typecheck`、`npm run lint`、相关单测；界面在手机宽度下截图目视验收。

## 风险与边界

- 回执不写调用 id，调用与回执靠顺序对应；引擎若改变派发顺序，并行派发的角色会错位，单个派发不受影响。
- 历史读取在并行派发时只绑定第一个 agent，其余显示为已停止。这是既有缺陷，本次只把直播做对，历史那条另行处理。
- 父级静默超过空闲超时（默认 30 分钟）仍会被看门狗终止，print 路径相同；本次不改看门狗。
