# 引擎 · Antigravity（存档汇总）
> 已存档：由原 17 篇已落地设计/归档原稿按模块合并而成，供历史决策与实测记录检索。现行文档见 [docs/core/providers.md](../core/providers.md) · [docs/core/chat.md](../core/chat.md)
> 合并日期：2027-01-01

## 收录目录（17 篇）

- [1. agy 步骤清单卡](#entry-1)
- [2. agy 重置卡显示（banked quota resets 只读接入）](#entry-2)
- [3. agy 后台任务清单卡（manage_task Action=list）](#entry-3)
- [4. agy 回放守卫游标判定（修首 chunk 被误吞导致的重复回复）](#entry-4)
- [5. agy 未收尾直播段重复显示（后台命令挂起时回复显示两遍）](#entry-5)
- [6. agy ACP 子代理直播绑定与运行状态](#entry-6)
- [7. antigravity 历史回合失败可见](#entry-7)
- [8. Antigravity 真实上下文窗口读取](#entry-8)
- [9. Antigravity 推理档位补齐 xhigh 与 max](#entry-9)
- [10. agy ACP 运行时（提问+权限双桥接）](#entry-10)
- [11. Antigravity 人设草案卡显示修复](#entry-11)
- [12. Antigravity MCP 工具参数与结果展示](#entry-12)
- [13. Antigravity 分叉与旁问](#entry-13)
- [14. Antigravity 上下文清除](#entry-14)
- [15. Antigravity 旁路与分叉重构及移除 Print 模式](#entry-15)
- [16. Antigravity 自动中文标题](#entry-16)
- [17. Antigravity 原生 ACP](#entry-17)

---

<a id="entry-1"></a>

## 1. agy 步骤清单卡（原 `agy步骤清单卡_2026-12-20.md`）

> 原文件：`docs/archive/agy步骤清单卡_2026-12-20.md`

> 已存档：已落地并随 2.35.0 发布（2026-12-20 对照代码核实）；机制见 docs/core/chat.md「接收侧」工具卡片条目。

状态：已实现

- 目标与范围：让 Antigravity 聊天里的 `update_steps` 显示为现有 Checklist 卡片，适用于实时和历史消息。
- 方案：在聊天工具配置层把 `steps`（数组或 JSON 数组字符串）的 `title` 和 `status` 映射为清单项，复用步骤状态、进度、折叠和查看原始参数的显示。实测历史数据使用 `done` 表示完成，并支持 `update_steps` 枚举中的 `failed`、`skipped` 状态；`QueueItemStatus` 与 `Queue` 同步补齐 `failed`（红叉）/ `skipped`（灰横线）图标与文本样式，标题在存在失败或跳过步骤时附加对应计数（如 `4/5 done · 1 failed`）。
- 验证：覆盖两种输入形式、已完成/进行中/待处理/失败/跳过状态、空清单、错误结果和无效数据，并检查窄屏渲染。
- 风险：格式不符合预期（含未知状态）时保留原始输入和工具结果，避免显示不完整的进度。

---

<a id="entry-2"></a>

## 2. agy 重置卡显示（banked quota resets 只读接入）（原 `agy重置卡显示_2026-12-20.md`）

> 原文件：`docs/archive/agy重置卡显示_2026-12-20.md`

> 已存档：已落地并随 2.35.0 发布（2026-12-20 对照代码核实）；机制见 docs/core/providers.md「重置卡（banked reset）随配额载荷搭车」。

> 状态：实现中
> 基准：v2.27.0 / 2026-11-29
> 分支：`feature/agy-banked-resets`

### 目标

Antigravity CLI 1.5.18+ 出现了 "banked quota resets"（重置卡）：用量过阈值可领取，1.5.20 起解锁条件明确为剩余配额 < 20%，领取后回满 100% 且不动每周计划。本任务只做第一步——**显示**：当 agy 的 `/usage` 输出携带可领取的重置卡时，Token Usage 模态的「用量重置卡」区块自动展示它们（只读，不给消费按钮）。领取动作不在本任务范围。

### 现场与证据（2026-11-29 实测）

- 本机 agy 即 1.5.20。二进制内实锤完整链路：后端 RPC `PredictionService/ClaimBankedQuotaReset`（`cloudcode-pa.googleapis.com`）、`QuotaSummary.banked_resets` 字段（`reset_id`/`expires_at`/`is_claimed`/`ineligible_reason` 等）、交互入口仅 `/usage` TUI 面板（"[y] Reset now"）、服务端灰度开关 `cli-enable-banked-quota-resets`、文本格式串 `%d banked %s available (%s)`。
- 实跑 `agy --print '/usage'`（当前剩余 50%/61% > 20%）：JSON 只有 `groups/buckets`，无 banked 字段；解锁后的 print 输出形状**没有样本**。
- 仓库侧链路已全部现成：`GET /providers/quota` → `AntigravityProviderAuth.getQuota` → `fetchAntigravityQuota`；协议 `ProviderQuotaData.resetCredits`（`shared/protocol/quota.ts`）与前端 `ResetCreditsCard`（`CommandResultModal.tsx`）由 Claude/Codex/ZCode 已接入。能力矩阵自动派生：`AntigravityProviderAuth` 不实现 `consumeQuotaReset` ⇒ `supportsQuotaReset=false` ⇒ 前端 `canSpend=false`，卡片只读，提示语自动切换为「请到提供方网页端使用该重置卡」。**前端与路由零改动。**

### 方案

改动集中在 `server/modules/providers/list/antigravity/antigravity-quota.provider.ts`：

1. `RawAgyUsageResponse` 增补可选 `response`（print 模式的文本表）与 `command.data.banked_resets`、`groups[].banked_resets` 探测字段。
2. 新增模块私有 `extractBankedResetCredits(raw, now)`，两路来源、宽容解析（本模块惯例：schema 跨版本不稳，全字段 optional）：
   - **JSON 优先**：顶层 `command.data.banked_resets` 与逐组 `groups[].banked_resets`。字段映射 `reset_id`→`id`、`provider|group|kind`（缺省回退组名）→`resetType`、`expires_at|expire_time`→`expireTime`（ISO 归一）、`is_claimed=true` 或已过有效期 → `available:false`。
   - **文本兜底**（仅当 JSON 一无所获）：按格式串锚定 `/(\d+) banked (.+?) available \((.+?)\)/` 逐行匹配，产出单条 credit 带 `remaining:N`（前端按 remaining 求和展示「N 张可用」），括注里可解析的日期归一为 `expireTime`，"no expiration" 或不可解析则省略。
3. `normalizeQuotaPayload` 挂载：`resetCredits.length > 0` 时附 `resetCredits`，否则保持字段缺省（与 zcode 的「无卡返回 undefined」口径一致）。

前端无需改动：未知 `resetType` 在 `resolveResetCardTypeLabel` 兜底为原始字符串（即组名，如 "Gemini Models"），按最早过期排序渲染。

### 验证

- `server/modules/providers/tests/antigravity-quota.test.ts` 新增：顶层 JSON 卡映射（含 `is_claimed`/过期判 `available:false`）、逐组 JSON 卡（组名回退 scope）、纯文本行兜底（`remaining` 聚合 + "no expiration"）、无卡时 `resetCredits` 缺省、畸形条目跳过不炸组解析。
- 跑该测试文件 + `npm run typecheck` + `npm run lint` + `npm run build`。
- 真机验证留待账号跌破 20% 后：实跑 `/usage` 抓样本，若字段名与探测不符再补丁（文档状态行更新）。

### 风险

- **样本缺失**：解锁后的真实输出形状未验证，JSON 探测字段名与文本正则均属推测；解析失败静默退化为「不显示卡片」，不影响既有配额窗口展示。
- **语义未知**：banked 卡按模型组发还是全账户回满未确认，`resetType` 用读取到的 scope 文本原样展示，不臆断归一为 `all`。
- 领取（消费）明确不做：无官方非交互入口，直调 v1internal RPC 属高风险，另行决策。

---

<a id="entry-3"></a>

## 3. agy 后台任务清单卡（manage_task Action=list）（原 `agy后台任务清单卡_2026-12-20.md`）

> 原文件：`docs/archive/agy后台任务清单卡_2026-12-20.md`

> 已存档：已落地并随 2.35.0 发布（2026-12-20 对照代码核实）；此为过程原稿。

> 状态：实施中（2026-11-16）
> 分支：`feat/agy-manage-task-list-card`
> 目标：agy 时间线里的 "Task / list" 行目前只剩一行工具名，看不到它查到的后台任务。把 Action=list 的结果放行并渲染成后台任务卡（任务名 + 命令 + 运行中状态，空态一行灰字），直播与刷新历史都生效。

### 现状与数据形态

- 截图里的 "Task / list" 是 agy 引擎的 `manage_task` 工具、`Action=list`。它查的不是计划清单，是**正在跑的后台命令任务**（backgrounded run_command）。
- 引擎结果（transcript GENERIC 行，`tool_result` 清洗后原样到前端）两种形态，均从本地 `~/.gemini/antigravity-cli/brain/*/.../transcript.jsonl` 实证：
  - 新式（紧凑数组）：
    ```
    Created At: ...
    Completed At: ...
    You have 1 background task(s) currently running:
    [{"taskId":"<brain>/task-3148","toolName":"run_command","toolSummary":"Run prep-sprites.mjs and render 18-tower comparison grid","description":"node scripts/...","startTime":"...","logUri":"file://..."}]
    ```
  - 旧式（每个对象一行 pretty JSON），前缀同样带 `You have N background task(s) currently running:`。
  - 空态：`No background tasks are currently running.`
- 完成通知是后续 SYSTEM_MESSAGE 行（`Task id "..." finished with result: Command exited with code N`），headless 无结构化状态；这些行清洗后任务身份丢失（既有定案：阶段一启发式关联不做）。本任务不碰完成关联。

### 为什么现在看不见

- `toolConfigs.ts` 的 `manage_task.result.hideOnSuccess: true` + `shouldHideToolResult`（toolConfigs.ts）把成功结果整体隐藏；`MessageComponent` 的结果区因此跳过。
- 即使放行，`manage_task.result` 没有 `type`/`contentType`，`mode="result"` 的 ToolRenderer 走到末尾 `return null`，什么都不画。
- `hideOnSuccess` 是静态布尔，而 `shouldHideToolResult(toolName, toolResult)` 收不到工具入参，无法按 Action 区分。

### 方案（纯前端渲染层，两路通用）

1. `hideOnSuccess` 类型放宽为 `boolean | ((input) => boolean)`；`shouldHideToolResult` 增加第三个可选参 `toolInput` 并解析谓词。调用方（`MessageComponent`、`ToolRenderer` 行内输出、`tools/index.ts` 若有）把 `toolInput` 传入。
2. `manage_task.result`：`hideOnSuccess: (input) => Action !== 'list'`（status/kill 维持隐藏）；`type: 'collapsible'`、标题 "Task list"、新 `contentType: 'background-tasks'`。
3. 新解析器（纯函数，独立模块可单测）：剥离 `Created At/Completed At` 头，识别 `You have N background task(s) currently running:` 后的紧凑数组或逐行对象，兜底不可解析（返回 null，渲染层回落为普通文本折叠，不丢信息）。
4. 新渲染组件：每行 = 运行中状态点 + toolSummary（缺省取 description 首行）+ description 等宽截断（title 全文）；空态一行灰字。logUri 是 `file://` 本机路径，WebUI 打不开，不渲染链接。
5. 标签沿用本模块英文惯例（toolConfigs 现有标签均未走 i18n）。

### 验证

- 解析器单测：紧凑数组 / 逐行对象 / 空态 / 带头两行 / 非 list 噪声文本。
- `MessageComponent`/`ToolRenderer` 现有工具测试套件回归。
- 真实历史会话（fa6c6012，美术素材重制）刷新后确认卡片出现且旧会话不受影响。

### 风险

- `shouldHideToolResult` 签名变化触及三处调用点，均为增量可选参数，行为不变。
- 解析失败回落为文本折叠，最坏退回"多显示一段原文"，不破坏现有行。

---

<a id="entry-4"></a>

## 4. agy 回放守卫游标判定（修首 chunk 被误吞导致的重复回复）（原 `agy回放守卫游标判定_2026-12-20.md`）

> 原文件：`docs/archive/agy回放守卫游标判定_2026-12-20.md`

> 已存档：已落地并随 2.35.0 发布（2026-12-20 对照代码核实）；机制见 docs/core/providers.md Antigravity 段的回放守卫。

> 状态：已实现并通过 antigravity 运行时测试（2026-11-26）
> 基准：v2.26.0 / 2026-11-26
> 分支：`fix/antigravity-replay-cursor`

### 目标

消除 antigravity（agy ACP）续跑会话时，模型真实回复的第一个 chunk 被 replay guard 误判为历史回放而丢弃的问题。该丢字使前端流式占位行与持久化行开头不一致，内容形状比对永远无法收敛，回复在时间线与导出中显示两遍。

### 现场与证据（2026-11-26 实测，会话 e1fcdd6a / 对话 8478ba29）

- 引擎 transcript（`transcript_full.jsonl` step 113）完整回复以「已把 `zcode`」开头；而 websocket 帧里本轮第一条 `stream_delta` 是「把 `zcode`…」——首 chunk「已」在流里缺失，其余 1741 字符逐字一致。
- 丢失位置：`antigravity-runtime.provider.ts` 的 replay guard。每个 `continuity === 'resumed'` 的 run 都武装守卫（agy 的 `session/load` 会把整段历史当 `agent_message_chunk` 重放），逐 chunk 用 `isReplayTailMatch` 分类：
  ```ts
  return tailText.includes(probe) || tailText.endsWith(probe.slice(0, 40));
  ```
  首个真实 chunk「已」（单字）在 12k 字历史尾巴里必然 `includes` 命中（上轮回复含「已有 24 条有效软链」），被当回放丢弃；下一 chunk 不在尾巴里才转 live。守卫全程只丢这一小段。
- 前端 `sessionTimelineStore.ts` 的 `reconcileStreamedPlaceholderByContent` 只在「完全相等 / 服务端行以实时文本开头 / 实时文本以截断服务端行开头」三种形状下收掉占位行；开头差一字全部不成立 → verdict `retain` → 占位行永久残留。前端设计「宁可保留不误删」正确，不在本次修改范围。

### 方案

把「全局 includes 撞字」改成「游标续接」：回放是按时间序的、且终点就是转录尾巴的末尾，所以已消费位置之后的文本不可能再是回放。

新增两个纯函数（替换 `isReplayTailMatch`，仍仅供运行时与测试使用）：

- `classifyBufferedReplay(tailText, bufferText)`：尾巴就绪后对缓冲整体定性。
  1. 尾巴为空 → 非回放（交由调用方按 live 冲刷）。
  2. 缓冲尾部（≤400 字符）恰好是尾巴的**后缀** → 整段缓冲都是回放，游标置尾巴末尾；此后逐 chunk 一律 live。
  3. 缓冲尾部在尾巴中段命中（`indexOf`）→ 回放在尾巴中途中止，游标置命中终点，残余回放继续逐 chunk 消费。
  4. 缓冲尾部前 40 字符与尾巴末尾重合（引擎重复投递边界）→ 整段回放，游标置末尾。
  5. 其余 → 缓冲以新文本结尾（模型在尾巴就绪前已开写），交由调用方按 live 冲刷。
- `consumeReplayChunk(tailText, cursor, chunkText)`：逐 chunk 消费。
  1. 空白 chunk → 保持回放态丢弃、游标不动（与原「whitespace hold」一致）。
  2. 游标已到尾巴末尾（或尾巴为空）→ live。**这是本次缺陷的关键不变量。**
  3. chunk 头部（≤120 字符，与原探针口径一致）在游标处续接尾巴 → 回放，游标推进。
  4. 游标前方 ≤200 字符的跳读窗口内命中 → 回放（容忍 history 清洗造成的空白漂移），游标跳到命中终点。
  5. chunk 头部与尾巴末尾重合 → 回放（边界重复），游标置末尾。
  6. 其余 → live，首个新 chunk 起交由 live。

运行时改动仅在 `antigravity-runtime.provider.ts`：守卫状态加 `tailCursor`，缓冲翻转与逐 chunk 两处调用点换用上述函数；尾巴读取（`fetchHistory` limit 6、12k 截断）与失败回退（读不到尾巴按 live）不变。

### 范围

- `server/modules/providers/list/antigravity/antigravity-runtime.provider.ts`
- `server/modules/providers/tests/antigravity-acp-runtime.test.ts`

不改前端归一、不改 translator、不改尾巴构造。

### 验证

- 单测（`antigravity-acp-runtime.test.ts`）：
  - 纯函数覆盖：续接、跳读、尽尾转 live、**真实事故场景**（尾巴含「已」、缓冲整段回放后游标在末尾、首 chunk「已」→ live）、空白 hold、无尾巴 live、边界重合。
  - 端到端：resident 会话第二轮（continuity resumed）下，stub 先重放上一轮回复再输出「已」+ 新回复 + 断言最终 delta 拼接含完整新回复且不含重放文本（HOME fixture 内置 transcript 以控制尾巴）。
- `npm run test`（providers 相关文件）+ `npm run typecheck` + `npm run build`。

### 风险

- 游标判据过严可能把残余回放当 live（旧回复粘进新气泡——守卫最初要防的回归）：跳读窗口 + 边界重合规则保留容错；端到端测试覆盖「重放文本必须被吞掉」。
- 缓冲翻转走到 live 冲刷分支时，缓冲头部若含早期回放仍会粘出（与现状一致，非本次回归面）；实测中尾巴读取慢于回放完成，主路径走「整段缓冲=回放」分支。

---

<a id="entry-5"></a>

## 5. agy 未收尾直播段重复显示（后台命令挂起时回复显示两遍）（原 `agy未收尾直播段重复显示_2026-12-20.md`）

> 原文件：`docs/archive/agy未收尾直播段重复显示_2026-12-20.md`

> 已存档：已落地并随 2.35.0 发布（2026-12-20 对照代码核实）；机制见 docs/core/chat.md「回合级单权威所有权」的直播段对账。

> 状态：已实现并通过 store 测试（2026-12-05），真机验收待自然复现时确认
> 基准：v2.28.0 / 2026-12-05
> 分支：`fix/acp-open-stream-duplicate-reply`

### 目标

消除 Antigravity（agy ACP）回合在最后一段正文之后静默挂起时，同一段回复在时间线上显示两遍的问题。

### 现场与证据（2026-12-05 实测，应用会话 99007280 / 对话 f622fcf7）

- 20:33:42 用户发「还没推送完吗」，20:40:07 模型最后一段正文（step 280）落盘；此后 agy 为等待后台 `git push` 不再发任何帧，20:54 页面仍是 Processing，屏幕上这段正文出现两遍。
- 引擎 transcript（`transcript.jsonl` step 280）里正文只有一份：不是引擎重复，是前端两条行并排——落盘行 `msg_<会话>_280` 与仍在流式的 `__streaming_<会话>` 行。
- 成因链（源码）：
  - ACP 翻译器只在后续出现非正文帧（`tool_call` / `tool_call_update` / `plan` / `checkpoint`）时发 `stream_end`；运行时另有中止、失败、`end_turn`、收尾四处强制关段（`0831ea42` 修的是「`end_turn` 后被排空拖住」这个变体）。回合中途被后台命令挂起时这几处都不触发，这一段永不收尾。
  - 前端只给已收尾的占位行（`__streamed_*`）做「本回合持久化行正文完全相等则退场」；未收尾的 `__streaming_*` 行不参与对账（`isStreamedTextPlaceholder` 只认 `__streamed_` 前缀，`reconcileProviderRowText` 对无 key 的行直接判 distinct）。历史一刷新，落盘那一份出现，两份并排，再刷新也不消失。
- 复现（仓库 `SessionTimelineStore` + 脚本化历史页）：段未收尾时落盘行到位 → 2 份（旁观页、发送页、手机恢复顺序、再刷新一次均如此）；仅加一帧 `stream_end` → 1 份。
- 落盘粒度：两份 transcript（`transcript.jsonl` / `transcript_full.jsonl`）都是每步一行（290 行 / 290 个 `step_index`，无重复），step 280 的 `PLANNER_RESPONSE` 以 `status: DONE` 一次性写入完整正文。所以「本回合最后一条行就是这段正文」等价于「这一步已完整落盘」。

### 方案

未收尾的直播段同样交给落盘记录裁决，但判据比已收尾占位行更严（`reconcileOpenStreamByContent`）：

- 仅当**本回合最后一条持久化行**是同 provider 的助手正文行，且 trim 后与直播段正文**完全相等**，判 `retire`。
  - 不采用已收尾占位行的「落盘行以直播段开头即退场」：直播段还在增长，前缀相等只说明落盘与流式谁快谁慢，此时收走会把后续增量切成一条没有落盘副本的尾巴。
  - 只看最后一条行，防同回合撞字：回合内更早的一条回复恰好等于正在流式的新段时（例如两步以同一句短话开头、节流推送正好停在该句末尾），它不是这一段的落盘副本。agy 的一步正文落盘后，下一步开始前必有工具行或 `end_turn`，所以「最后一条行就是这段正文」等价于「这一步已完整落盘」。
- 两处执行：
  - `pruneRealtimeSupersededByServer`（历史页应用时）：判 `retire` 的未收尾行从实时行中移除，`discardStreamBufferIfPruned` 随之丢弃流缓冲，后续增量另起新段，不粘回旧段。
  - `computeMerged`（合并视图时）：无 key 的直播行（未收尾行与已收尾占位行）判 `retire` 就不进视图。覆盖手机恢复顺序——历史先到、订阅回放随后重建直播行，之后没有第二次刷新；回放里迟到的 `stream_end` 转出的占位行也不必等下一次刷新才消失。
- 不改服务端、不改翻译器；带 key 的行（有 `providerRowKey`）继续走原有的按 key 对账。

### 范围

- `src/modules/chat/utils/sessionTimelineStore.ts`
- `src/modules/chat/tests/sessionTimelineStore.test.ts`
- `docs/core/chat.md`

### 验证

- 先红后绿：撤掉 `sessionTimelineStore.ts` 的修复、保留新用例 → 8 个新用例里 5 个红（事故路径），另 3 个「必须保留」的用例绿；恢复修复后该文件 57/57 绿。
- 新用例（`sessionTimelineStore.test.ts`）：
  - 正常路径：未收尾段被落盘行收走，流缓冲随之丢弃，后续增量另起新段；发送页同样；历史先到、订阅回放后重建直播行的顺序只显示一份；回放里迟到的 `stream_end` 转出的占位行不进视图。
  - 保留路径：正文只是落盘行的前缀（流式未完）不收，追平后归历史；与本回合更早的回复完全相等（其后还有工具行）不收、不切分；回合未证明不收；带 key 的未收尾段不受影响。
- `npm run test:client`：254 个文件 1956/1956 绿；`npm run typecheck`、`npm run build:client` 通过。
- `npm run lint`：与 main 基线一致（295 警告、4 错误均为既有，改动的文件无新增）。
- `validate_project_docs.py docs` 通过。
- 真机验收未做（见风险）。

### 风险

- 撞字误判：模型在同一回合里把上一步的整段回复逐字重写为新段的开头，且两步之间没有任何落盘行，才会被误收。agy 不会产生这种序列，接受。
- 渐进落盘的引擎（一步正文先落一部分再改写变长）会在第一次相等时收走直播段，后续增量成为没有落盘副本的尾巴。agy 每步只写一次 `PLANNER_RESPONSE`；其他引擎的直播正文带 key 或自带行 id，不进这条规则。
- 回合证明仍是前提：历史加载前发出的消息在回合结束前无法证明归属，这一轮的重复依旧存在（既有边界，本次不改）。
- 未做真机验收：后台命令挂起的时机无法稳定复现，以 store 接缝的脚本化测试为准。

---

<a id="entry-6"></a>

## 6. agy ACP 子代理直播绑定与运行状态（原 `agyACP子代理直播绑定_2026-12-20.md`）

> 原文件：`docs/archive/agyACP子代理直播绑定_2026-12-20.md`

> 已存档：已落地并随 2.35.0 发布（2026-12-20 对照代码核实）；机制见 docs/core/providers.md「子 agent 卡片」Antigravity 行。

> 状态：已实施（2026-12-06；单测、真实引擎两条路径、手机宽度界面验收通过，结果见“验证”）
> 基准：v2.29.0 / 2026-12-06
> 分支：`fix/agy-acp-subagent-live-card`（工作树 `.worktrees/agy-acp-subagent-live-card`）

### 目标

Antigravity 走 ACP 时，子代理**运行期间**就在时间线里显示成卡片，输入框上方的状态条同时列出正在运行的子代理。评审结束后的显示与现在一致。

### 现场与证据（2026-12-06，agy 1.5.25）

- **回执的位置**：父会话转录里，`invoke_subagent` 的回执是一条普通的 `GENERIC` 行（`source: MODEL`、`status: DONE`），正文形如 `Created the following subagent: {"conversationId": "<uuid>", …}`。本机 18 个含回执的会话共 50 条回执行，全部如此，没有一条包在 `<SYSTEM_MESSAGE>` 里。
- **帧序列**（临时空目录起真实 `agy acp`，直接录 JSON-RPC）：`tool_call(in_progress)` 之后 **11 毫秒**就是 `tool_call_update(completed)`，完成帧不带 `content`，更没有子代理 id；回执行在这之后约 1 秒内落盘。
- **prompt 不会早返回**：1.5.25 的 `session/prompt` 一直挂起到子代理汇报、父级写完收尾才返回 `end_turn`（1.5.14 探针记的是"模型可以先回 end_turn"，见 [[agyACP运行时]]）。所以子代理运行期间会话处于前台回合，状态条是"处理中"而不是"后台工作"。
- **子代理的步骤不上流**，只写进它自己的转录（[[子agent卡片统一]] 的 tail 机制不变）。
- **引擎放弃子代理时会早返回**（修复后经运行时跑真实引擎时遇到）：子代理的一条命令被拒绝后，引擎结束这个子代理、不让它汇报，父级 `session/prompt` 立刻返回 `end_turn`；子代理转录停在一条权限错误行，此后再无变化。
- **长命令期间转录不动**（普查本机 53 个真实子代理转录的 1218 个相邻行间隔）：“发起工具调用 → 结果落盘”最长 256 秒（p99 135 秒），13 个间隔超过 60 秒；而步骤之间最长 12 秒，出错后续写最长 2 秒，纯文字收尾后最长 22 秒。前台命令没有进行中标记，只有转后台的工具会写一行 `RUNNING`。所以只看“多久没写”，分不清“在跑长命令”和“被放弃”。
- **并行派发很常见**：真实转录里一个规划条目声明 2、3、7 个 `invoke_subagent` 调用各有一例，每个调用对应一行回执，按创建顺序排列（现有注释写的是"并行很少"）。
- **为什么结束后能看到**：那时时间线刷新走历史读取，那条路从"下一步的正文"里找回执，是对的。现有单测 `acp-drain` 的桩根本不发回执，绑定路径没有覆盖。
- **续聊时的重放**：`session/load` 之后、load 返回之前，引擎重放历史；`invoke_subagent` 以单帧 `tool_call(status=completed)`、无 content 的形式重放。调用如果保留到绑定为止，这种重放出来的旧调用就可能抢走后续新派发的回执。

### 缺陷

| # | 位置 | 问题 |
| --- | --- | --- |
| A | ACP 对账 `reconcileSpawnsAndReports` | 只在 `<SYSTEM_MESSAGE>` 块里找回执，永远匹配不上 |
| B | 同上，`spawnSettled` 分支 | 收到完成帧就删除待绑定调用，回执约 1 秒后才到，即使 A 修好也会错过 |
| C | 同上，绑定循环 | 绑定后不广播 `background_tasks` |
| D | 同上 | 所有未绑定的 id 都绑到第一个待绑定调用，角色也全取第一个 spec |
| E | `acpBoundSpawnIds` | 不含进程启动前已有的回执；服务重启后的第一轮会把旧回执当成新 agent（A 修好后才会暴露） |
| F | `AntigravityRuntimeProvider` | 没有实现 `listBackgroundWork`，`running-sessions` 轮询拿不到它的任务，前台状态条无从显示 |
| G | `ActivityIndicator` | 任务名只在"回合已结束"的后台阶段显示 |
| H | ACP 排空循环 | 排空没有上界。子代理一旦被登记（A–F 修好之后），被引擎放弃、永远不会汇报的子代理会让回合无限期停在处理中 |

### 方案

#### 后端（`server/modules/providers/list/antigravity/`）

- **读回执**：`antigravity-subagent.ts` 增加 `readSpawnReceipts(rows)`，扫全部引擎行（排除用户行），每条回执行给出它列出的 conversationId。历史读取的既有逻辑不动。
- **调用保留到绑定为止**（`antigravity-runtime.provider.ts` 的 ACP 路径）：`tool_call` 登记调用；`tool_call_update` 只记下时间，不再删除。
- **重放出来的旧调用不登记**（`antigravity-acp-translator.ts`）：`tool_call` 到达时就已是终态（completed / failed / cancelled）的派发帧，是重放的历史而不是本轮的派发，不报 `spawnStarted`。
- **按顺序绑定**：回执行按转录顺序，逐条交给下一个还没绑定的调用。一次调用最多收 `max(1, 帧里声明的 spec 数)` 行回执（同一行里的 id 都归这次调用），角色与提示词按位置取；没有待绑定调用时，这条回执留着不动。
- **先记旧回执**：发出本轮 prompt 之前，把转录里已有的回执 id 全部记为已绑定。于是"未绑定"就只可能是本轮派出的 agent，重启后也不会错绑。
- **排空不挂死**：未绑定的调用只在引擎最后一次报告它之后的宽限期内（3 个轮询周期）算作未完成。没有回执的派发不会把回合挂住。
- **回合结束后判活**：引擎返回 `end_turn` 之后，排空循环每轮看一眼每个在册子代理转录的大小和修改时间。转录超过 60 秒（环境变量 `CLOUDCLI_ANTIGRAVITY_AGENT_QUIET_TIMEOUT` 可覆盖）没有变化、且末行不是进行中的步骤（等待结果的工具调用，或 `RUNNING` 的后台任务）时，这个子代理判为被放弃；全部在册子代理都被判为放弃，就按转录结算并结束回合。只要还有子代理在写、或有子代理停在步骤里（一条跑几分钟的命令）、或有后台命令、或有待绑定调用，就照旧等。
- **对外可见**：绑定后广播 `background_tasks`；运行时补上 `listBackgroundWork()`，内容就是登记簿。
- **直播下发汇报结果**：子代理汇报到达时（ACP 与 print 两条直播路径），除发送 `task_status(completed)` 外，同步下发一条挂到该 `Agent` 卡 `toolId` 的 `tool_result`（承载汇报正文），让卡片底部实时展示 `Result` 区块，与历史刷新一致。

#### 前端（`src/modules/chat/composer/ActivityIndicator.tsx`）

任务名不再限于后台阶段：前台回合进行中，只要会话上有运行中的任务，就在动作词后面列出（"处理中… 子代理 Independent Code Reviewer"），颜色和停止按钮不变。状态条是六家引擎共用的，其他引擎在前台跑子代理或后台命令时同样会列出。

### 验证

- 单测先行：桩按 1.5.25 的真实帧序列发 `invoke_subagent`，回执写在真实的 `GENERIC` 行里且晚于完成帧。单个派发与并行派发（两个调用、两行回执）各跑一遍：断言运行期间出现 `task_status: started`、`Agent` 行、带 `parentToolUseId` 的子步骤和 `background_tasks`，汇报后出现 `completed`；并行时每个调用只拿到自己那个 agent、角色各归各；`listBackgroundWork` 在运行期间列出这些 agent、结束后为空；prompt 之前已有的旧回执不会被重绑。
- `readSpawnReceipts` 用真实转录行做用例：普通行里的回执能读出，用户行和汇报行不算回执。翻译器：到达即已完成的派发帧不报 `spawnStarted`。
- 停写结算：引擎派发后立即 `end_turn`、子代理不汇报。子代理停在一步里（末行是等结果的工具调用）静默超过时限时回合不结算；步骤返回后转录持续追加 6 秒以上（长于一次判定加收尾宽限）也不结算；停写后，它才被结算为已停止、回合正常结束、登记簿清空。去掉“步骤内不结算”这一条，该用例在第一段断言处失败。
- 判定函数：末行是等结果的工具调用、`RUNNING` 行、或工具调用之后只有记账行时算“在步骤里”；结果刚返回、命令被拒、纯文字收尾、引擎报错都不算，结局判定与原来一致。
- 前端：前台活动项带任务时显示任务名，仍保留停止按钮和主色圆点。
- 真实引擎：修复后用同一提示词经运行时跑一轮，确认上面各帧在运行期间到达；再跑一轮子代理命令被拒绝的，确认回合能自己结束。
- `npm run typecheck`、`npm run lint`、相关单测；界面在手机宽度下截图目视验收。

结果（2026-12-06，agy 1.5.25）：真实引擎正常路径 `started` 在第 15.1 秒、`completed` 在第 53.1 秒到达，子代理 14 步带 `parentToolUseId`；命令被拒绝的路径在引擎放弃子代理后按上面的规则结算为已停止，回合正常结束。隔离开发实例（390×844）里运行期间卡片显示“running · N steps”，输入框上方的状态条显示“Thinking… Agent Probe Reviewer”，`running-sessions` 接口返回该任务；结束后卡片收起为已完成，状态条消失。

### 风险与边界

- 回执不写调用 id，调用与回执靠顺序对应；引擎若改变派发顺序，并行派发的角色会错位，单个派发不受影响。
- 历史读取在并行派发时只绑定第一个 agent，其余显示为已停止。这是既有缺陷，本次只把直播做对，历史那条另行处理。
- 父级静默超过空闲超时（默认 30 分钟）仍会被看门狗终止，print 路径相同；本次不改看门狗。
- 判活靠“转录有没有在变、末行是否停在步骤里”。停在步骤里的子代理一直等到用户停止：排空循环每轮给看门狗续期，看门狗在这段等待里不会触发。若引擎在一条长命令跑到一半时放弃子代理、之后不再写任何行，这张卡会一直显示运行。实测到的放弃（命令被拒）会写一行错误，不受影响；本机 55 个子代理转录没有一个停在步骤里。若某个引擎版本在子代理仍在工作时提前返回 `end_turn`，而该子代理在两步之间停顿超过 60 秒（实测最长 46 秒），它会被提前结算为已停止，刷新后以历史为准。
- 回执晚于宽限期（6 秒）才落盘时，会留给本轮下一次派发去认领，那一次派发于是拿到前一个 agent，角色和提示词对不上。实测回执都在约 1 秒内落盘，要“回执迟到”与“同一轮里紧跟着又派发”同时发生才会出现。

---

<a id="entry-7"></a>

## 7. antigravity 历史回合失败可见（原 `antigravity历史错误行_2026-12-20.md`）

> 原文件：`docs/archive/antigravity历史错误行_2026-12-20.md`

> 已存档：已落地并随 2.35.0 发布（2026-12-20 对照代码核实）；机制见 docs/core/overview.md「数据与持久化」回合失败最终错误行。

状态：已实现（2026-11-09）

### 目标

antigravity 回合最终失败（引擎重试耗尽、零回复）后，刷新会话历史只剩用户消息，失败无任何痕迹。要求历史里能看到失败。

### 范围

只改 `server/modules/providers/list/antigravity/antigravity-sessions.provider.ts` 的 `fetchHistory`（新增一个模块私有规划函数 + 一个分支）。前端零改动：`kind: 'error'` 行已有渲染路径（与 zcode/codex 历史错误行同通道）。

### 方案

引擎把每次重试失败写进 transcript（`type: ERROR_MESSAGE`，一回合可有多条），自愈的回合后续会跟 PLANNER_RESPONSE/MODEL 行。实测 241 份 transcript：41 个带错的回合里 37 个自愈、仅 4 个真失败。因此：

- **回合最终失败才报**：ERROR_MESSAGE 行之后、下一条用户消息之前，若已出现 `PLANNER_RESPONSE` 或 `source: MODEL` 行（自愈证据），该错误行静默跳过——与直播行为一致（直播只报最终结果）。
- **一回合折叠成一条**：相邻未被抑制的 ERROR_MESSAGE 行折叠为一条 `kind: 'error'` 消息，内容取最后一次的错误文本；多条时追加 `(failed after N attempts)`。行位置/时间戳/sequence 取该组最后一行。
- 单条时不加后缀，保留引擎原文。

### 验证

`antigravity.test.ts` 新增 fixture 用例：多条终局折叠、自愈静默、单条原样、正文后失败 + 跨回合边界。跑该文件全部用例 + `npm run typecheck`。

### 风险

- 误报已排除：自愈回合被抑制规则覆盖；真失败才有行。
- 序列：错误行 sequence 取引擎 step_index，与既有行同坐标系，不影响排序权威化规则。

---

<a id="entry-8"></a>

## 8. Antigravity 真实上下文窗口读取（原 `antigravity真实上下文窗口读取_2026-12-20.md`）

> 原文件：`docs/archive/antigravity真实上下文窗口读取_2026-12-20.md`

> 已存档：已落地并随 2.35.0 发布（2026-12-20 对照代码核实）；机制见 docs/core/providers.md「Token 用量口径」Antigravity 段。

状态：已实现（2026-12-08）

### 目标

移除 Antigravity 适配器里硬编码的 `1048576`（1M）上下文窗口，改为直接读取引擎记录的真实生效窗口（如 Gemini 4 为 `512,000`、Gemini 3.7/3.8 Flash 为 `256,000`、Claude 5.5 为 `840,000`），让实时帧、持久化快照、历史回读与 `/cost` 一致反映实际生效的上下文上限。

### 现场与证据（agy 1.5.26）

1. **为什么之前一直显示 1.0M**：
   - `antigravity-runtime.provider.ts` 三处（print step、print result、ACP 回合结算）均写死 `total: 1048576`，并写入 `brain/<id>/token_usage.json`。
   - `agy acp` 推的 `usage_update.size` 取自模型目录的最大上限（`(*Server).contextWindowSize` → Gemini 4 为 `1048576`、Claude 5.5 为 `1000000`），而非当前实际生效的压缩/上下文窗口。
2. **真实生效窗口在哪里**：
   - 引擎在每个会话的 SQLite 库 `conversations/<sessionId>.db` 的 `gen_metadata` 表中，为每次模型调用记录 protobuf `GeneratorMetadata`；路径 `1`（`ChatModelMetadata`）→ `9`（`ChatStartMetadata`）→ `10`（`ContextWindowMetadata`）→ `4`（`max_context_tokens`，varint）即为本次调用实际生效的上下文上限。
   - 扫描本机全部 235 个会话库（219 个非空库），`1.9.10.4` 覆盖率 100%：Gemini 4 系列为 `512,000`、Gemini 3.7/3.8 Flash 为 `256,000`、Claude Opus/Sonnet 5.5 为 `840,000`，同一会话中途切模型会随最新 `gen_metadata` 行即时切换，且与转录中实测压缩上限（~511K–515K）吻合。
   - 隔离探针实测时序：`agy acp` 的流式 `usage_update` 到达时当轮新 `gen_metadata` 行尚未提交，`session/prompt` 返回时已提交且可用 `better-sqlite3` 只读立即读出。

### 范围

- `server/modules/providers/list/antigravity/antigravity-data-root.ts`：新增 `getAntigravityConversationDbCandidates(safeSessionId)`，按新旧数据根顺序返回 `conversations/<id>.db` 候选路径（尊重 `CLOUDCLI_ANTIGRAVITY_DATA_DIR` 覆盖）。
- `server/modules/providers/list/antigravity/antigravity-context-window.ts`（模块私有）：只读查询 `conversations/<id>.db` 最新 `gen_metadata` 行，按 64 位 varint 跳过无关字段、精确解出路径 `1.9.10.4` 的 `max_context_tokens` 及对应行 `idx`。
- `server/modules/providers/list/antigravity/antigravity-acp-translator.ts`：`translateUsage` 在 `update.size` 缺失时回落 `0`（未知），不再硬编码 `1048576`。
- `server/modules/providers/list/antigravity/antigravity-runtime.provider.ts`：
  - Print 路径：用 `readAntigravityConversationContextWindow` 替代两处写死的 `1048576`（读不到时为 `0`）。
  - ACP 路径：回合前记录 `baselineGenIdx` 与是否切模型；流式 `usage_update` 优先使用 `gen_metadata` 的真实窗口（当轮已落新行或未切模型时生效，切模型后在新行落盘前不复用上一模型的旧行，暂用引擎 `update.size`）；回合结束（`session/prompt` 返回后）重读 `gen_metadata` 获取当轮最新真实窗口，发出结算帧并落盘 `token_usage.json`。会话级回合外路由（`installAcpSessionRouter`）对 `token_budget` 帧同样优先套用真实窗口。
- `server/modules/providers/list/antigravity/antigravity-sessions.provider.ts`：
  - `fetchHistory` 与 `getTokenUsage` 均从 `conversations/<id>.db` 读取真实 `max_context_tokens`，覆盖旧 `token_usage.json` 中遗留的 `1048576`，并在回退转录解析时补上 `total`。
  - 修正旧快照溢出判定：仅对不带 `cumulative` 的历史旧快照且 `total > 0` 时按 `used > total` 跳过，避免 `total === 0` 或真实触及压缩线（如 `515K / 512K`）的现代快照被误弃。
- `docs/core/providers.md`：同步「Token 用量口径」中 Antigravity 窗口来源说明。
- 测试：`server/modules/providers/tests/{antigravity-context-window.test.ts,antigravity.test.ts,antigravity-runtime.test.ts,antigravity-acp-runtime.test.ts,antigravity-acp-translator.test.ts}`。

### 验证

- 单测：protobuf 解码（含 10 字节负数 64 位 varint 如 `1.9.2 = -1`、跳过大字段、缺字段/损坏容错）、SQLite 读取（多数据根、最新有效行、缺库/空表容错）、ACP 首轮/续轮/中途切模型时序、print 路径、`fetchHistory`/`getTokenUsage` 覆盖旧 `1048576` 快照与无 `token_usage.json` 转录回退、旧版溢出快照与现代近阈值快照区分。
- 实机只读验证：对本机 `~/.gemini/antigravity-cli/conversations/*.db` 抽样验证读出值与各模型一致。
- 全量校验：`npm run typecheck && npm run lint && npm run build` 及 provider 测试全绿。

### 风险

- **Protobuf 协议演进**：`1.9.10.4` 是引擎内部 protobuf 编号，未来 `agy` 大改 schema 时可能读不到；解析器对缺字段/异常字节一律静默返回 `null` 并退回 ACP `update.size` 或 `0`，不会中断对话或抛错。
- **首轮流式瞬时值**：全新会话第一轮第一个 `usage_update` 到达时 `gen_metadata` 尚未写盘，在几毫秒后的 `session/prompt` 返回时即刻由结算帧修正为真实值并落盘；从第二轮或同轮后续步骤起全程即为真实值。
- **并发读 SQLite**：`better-sqlite3` 以 `{ readonly: true, fileMustExist: true }` 短连接打开并在 `finally` 立即关闭，只在 `usage_update` / 回合结算 / 历史与 `/cost` 查询时触发，不阻塞引擎写入。

---

<a id="entry-9"></a>

## 9. Antigravity 推理档位补齐 xhigh 与 max（原 `antigravity推理档位xhigh与max_2026-12-20.md`）

> 原文件：`docs/archive/antigravity推理档位xhigh与max_2026-12-20.md`

> 已存档：已落地并随 2.35.0 发布（2026-12-20 对照代码核实）；档位清单以 server/modules/providers/services/provider-capabilities.catalog.ts 为准。

状态：已实现（2026-11-13）

### 目标

`agy models` 新增 `gemini-4-hydrogen-xhigh`（`Gemini 4 Hydrogen (XHigh)`），`agy --help` 的 `--effort` 也支持 `low | medium | high | xhigh | max`。当前折叠逻辑只认 `low / medium / high`，导致 `Gemini 4 Hydrogen (XHigh)` 单独漏进模型列表。将 `xhigh` 与 `max` 纳入 Antigravity 档位体系，使其正常折叠进模型族的 Reasoning 菜单。

### 范围

- `server/modules/providers/list/antigravity/antigravity-model-effort.ts`：扩展 `ANTIGRAVITY_EFFORT_TIERS`、后缀与标签正则、`EFFORT_DESCRIPTIONS`（顺序按弱到强：`low`、`medium`、`high`、`xhigh`、`max`；默认档位仍优先选 `high`）。
- `server/modules/providers/list/antigravity/antigravity-models.provider.ts`：同步内置兜底模型清单 `ANTIGRAVITY_BUILTIN_RAW_MODELS`（补入 `gemini-4-hydrogen-{high,xhigh,medium,low}` 与 `gemini-pro-orchestrator-g1-pro`）。
- `server/modules/providers/services/provider-capabilities.catalog.ts`：将 `antigravity.effortLevels` 更新为 `['low', 'medium', 'high', 'xhigh', 'max']`。
- `src/modules/chat/constants/providerEffort.ts`：同步前端兜底表 `FALLBACK_PROVIDER_EFFORT_VALUES.antigravity`。
- 测试：`server/modules/providers/tests/{antigravity.test.ts,provider-capabilities.test.ts,provider-models.service.test.ts}`。

### 方案

- 档位集合从 `['low', 'medium', 'high']` 扩为 `['low', 'medium', 'high', 'xhigh', 'max']`。
- `EFFORT_SUFFIX_PATTERN` 与 `LABEL_TIER_PATTERN`（含 `findCatalogOptionForModelString` 的标签档位提取）统一覆盖 `xhigh / XHigh` 与 `max / Max`；复用同一正则/解析规则，避免两处不同步。
- `defaultTierOf` 保持优先选 `high`，避免切换模型时默认落到高耗时的 `xhigh` / `max`。
- `ANTIGRAVITY_BUILTIN_RAW_MODELS` 更新为当前 `agy models` 输出的完整基线，避免 `agy models` 失败回退时丢失 `Gemini 4 Hydrogen` 及 `Orchestrator (Argon)`。

### 验证

- TDD 先红后绿：在 `antigravity.test.ts`、`provider-capabilities.test.ts`、`provider-models.service.test.ts` 补齐用例并跑目标测试文件。
- 全量校验：`npm run typecheck && npm run lint && npm run test:client && npm run build`。

### 风险

- `agy models` 目前仅返回 `-xhigh` 模型，尚未返回 `-max` 模型；由于 `dedupeAntigravityVariantModels` 按该模型实际返回的变体过滤 `effort.values`，`Gemini 4 Hydrogen` 的 Reasoning 菜单只会出现 `Low / Medium / High / XHigh`，不会虚构 `Max`。
- 只有用户自定义模型库可为 Antigravity 额外勾选 `max`（若引擎原生支持 `--effort max` 则直接生效，与 `agy --help` 一致）。

---

<a id="entry-10"></a>

## 10. agy ACP 运行时（提问+权限双桥接）（原 `agyACP运行时_2026-12-22.md`）

> 原文件：`docs/archive/agyACP运行时_2026-12-22.md`

> 已存档：已实现并成为默认运行时。现行文档见 [Provider 架构](../core/providers.md)

> 状态：步骤 1–5 与生命周期修复已实现，浏览器端到端验收和切换默认值待做
> 基准：v2.23.0 / 2026-11-15
> 分支：`feat/antigravity-acp-runtime`

### 目标

antigravity 运行时从 print 单回合 spawn（`-p --input-format stream-json --output-format stream-json`）切换为 `agy acp` 持久会话：

1. 模型 `ask_question` 弹**可回答的问题卡**，答案当轮生效（现状：引擎无头自答空行，用户永远答不了）。
2. `session/request_permission` 接**权限卡**，批准/拒绝真实生效。
3. 后台任务完成从"注册表猜"升级为"引擎事件推"，补 [[agy后台任务清单卡]] 记录的失联三缺（通知/查询/卡片）中的通知与结果。
4. 获得 session resume、`systemPrompt.append` 注入、模式映射等后续能力基础。

### 现场与证据（2026-11-22 探针，agy 1.5.14）

- **提问闭环**：`ask_question` → `tool_call`（in_progress→pending）+ 问题文本回显 → `session/prompt` 返回 `end_turn` 挂起；下一条 `session/prompt`（答案文本）→ 引擎立即 `tool_call_update: completed` 并带真答案继续。不走 ACP v2 `elicitation/create`，是自家"回合停→下一条 prompt 即答案"约定（同 claude plan 模式形状）。
- **权限桥**：`toolPermission: request-review` 下 `session/request_permission` 到达，带完整 `toolCall`（toolCallId/name/args/kind/title/locations/content diff 预览）+ `options:[{optionId:"allow",kind:"allow_once"},{optionId:"deny",kind:"reject_once"}]`；回 `{outcome:{outcome:"selected_once",optionId:"allow"}}`→执行落盘；回 `{outcome:{outcome:"cancel"}}`→工具 `failed`、回合 `end_turn` 优雅收场。write_file 与 run_command（含 IsDaemon 后台）都走此通道。
- **后台任务**：`run_command IsDaemon:true` 回合结束后引擎主动推 `tool_call_update: completed` + 完成消息（退出码/输出/brain `.system_generated/tasks/task-N.log` 日志路径）。
- **子代理**：父级一张 `invoke_subagent` 卡，内部步骤不上 ACP 流、只落 brain 转录——与 print 同构，agent-tail 零改动。（2026-12-06 以 agy 1.5.25 复测：`invoke_subagent` 只发 `in_progress` 与 11 毫秒后的无 content `completed` 两帧，`session/prompt` 挂起到子代理汇报才返回；直播期间如何绑卡见 [[agyACP子代理直播绑定]]。）
- **abort**：`session/cancel` 通知 → prompt 立即 resolve `stopReason:"cancelled"`，会话继续可用。
- **转录**：ACP 会话照常落 `conversations/*.db` + `brain/<id>/` + `annotations/*.pbtxt`（与 print 同构）。
- **能力**：initialize 返回 `loadSession`/resume/close/load/list、promptCapabilities（image/embeddedContext）、`_meta.antigravity{tier, systemPrompt.append}`；session/new 带模型列表 + modes（default/accept-edits/auto/plan…）+ 斜杠命令。
- **关键坑**：①用户 settings.json `"toolPermission":"always-proceed"` 吞掉全部权限请求（探针实锤零请求全放行）；合法值 `always-proceed`/`request-review`/`strict`（二进制 strings）。②`--app-data-dir` 只收相对 GeminiDir 的路径。③临时 HOME 报 `Authentication required`（凭据绑定真实钥匙串上下文）。

### 方案

#### 进程与会话模型

- 每个 cloudcli antigravity 应用会话 = 一个常驻 `agy acp` 子进程（进程内一个 ACP session）。不启用 `--process-per-session`（一进程一会话已是默认形态）。
- 空闲回收：无在途回合、无 pending 权限/提问、无后台任务 → 空闲 10 分钟（可配）kill。有任何工作永不回收。
- 崩溃兜底：进程意外退出时在途回合按现有进程退出语义收场；下次 send 重新 spawn 并 `session/load` 恢复（失败时结束本轮，保留原会话映射）。

#### 数据目录（原生共享 + 权限钉档；2026-11-22 起弃用托管目录）

- ~~spawn 带 `--app-data-dir cloudcli-acp`（独立托管目录）~~ → **改为与终端共用用户自有 `~/.gemini/antigravity-cli/`**：会话原件、summaries 索引、brain 转录全在原生根——终端 `agy --conversation` 可续聊 ACP 会话，summaries 单库（同步器无需双根扫描，侧栏收录/自动改名天然工作）。
- **前提**：settings.json 的 `toolPermission` 不得为 `always-proceed`（唯一会吞掉全部权限请求的取值）。spawn 前读-改-写用户自有 settings.json：仅当该键为 `always-proceed` 时改写为 `request-review`（其余取值含缺省不动，用户自留空间），`trustedWorkspaces` 并入会话 cwd（列表上限裁剪最旧）；其余键（模型显示名、statusLine 等）原样保留，原子替换写盘、串行队列防并发撕裂。
- 实测语义（探针）：`request-review` + `set_mode auto` → 编辑与命令零请求（auto 模式自动批准一切，CLI `--mode auto` 用法不受钉档影响）；无 `toolPermission` 键 → 引擎默认询问，权限卡正常。
- **遗留**：`~/.gemini/cloudcli-acp/` 为 2026-11-22 前创建的 ACP 会话（只读保留：转录双根读侧覆盖，历史可看可续聊降级为提示）。

#### 协议客户端（步骤 1 本体）

`antigravity-acp-client.ts`（模块私有）：ndjson JSON-RPC over stdio。id 自增 + pending 响应表 + 超时；服务端请求按方法分发到注册 handler，**未注册的回 `{}`**（探针实测引擎可接受，防挂死）；服务端通知透传订阅者。客户端不做任何 antigravity 业务语义。

#### 运行时映射（步骤 2+）

- `session/update` → NormalizedMessage：`agent_thought_chunk`→思考块、`agent_message_chunk`→文本、`tool_call`/`tool_call_update`→工具卡（`ask_question` 特判问题卡）、`session_info_update`→标题。
- **两种挂起状态机**（关键差异）：
  - 权限挂起：prompt 在途（未 resolve）+ `request_permission` 未决 → 权限卡 → resolve 后回合继续。
  - 提问挂起：prompt 已 `end_turn` + ask_question 卡 pending → 问题卡；**用户的下一条 send 就是答案**（引擎语义如此，即便内容是新指令）；turn 2 先行 `tool_call_update: completed`，随后正常直播文本。
- **回合外消息**：后台任务完成事件在无活动回合时到达 → 作为系统/助手行入时间线尾部并广播（print 模式进程已死收不到，此为新行为）。
- **早到的 end_turn 与排空（真机回归修复，2026-11-22）**：ACP 的 `session/prompt` 不像 print 那样等子 agent 汇报完才返回——模型可以先回 end_turn，子 agent（及其后的父汇总）继续在流上推帧。回合循环在 end_turn 时若仍有未绑定的 spawn 调用或已登记未汇报的 agent，就进入**排空**：保持泵与 writer 不结算，等汇报结算把登记簿清空（exit/取消随时打断），再走正常收尾；期间帧照常直播、会话保持 processing。这也让 agent 卡按真实汇报结算，而不是在早到的结算里被判 stopped。
- **提问回显抑制（真机回归修复）**：引擎在 ask_question 卡旁边会把问题原文作为 agent_message_chunk 再回显一遍（只存在于直播流，不进转录——刷新后不重复）。翻译器在卡挂起期间丢弃消息 chunk，运行时在发出答案 prompt 时解除。
- 后台任务注册表：从 `backgroundKeyAliases` 进程别名映射改为 ACP 事件驱动；通知链路复用 antigravity-background-work。
- abort：杀进程 → `session/cancel`，5 秒未结束时关连接并停止进程。
- 看门狗：pending 权限/提问不算静默。卡片 30 分钟到期后主动结算。仍有未结束的工具调用（自动转后台的长命令）时静默也不算卡死，见 providers.md「一次性 CLI 的异步任务」。
- 模式映射：`default`→default、`acceptEdits`→accept-edits、`plan`→plan（`session/set_mode`）、`bypassPermissions`→spawn 带 `--dangerously-skip-permissions`。模型选择通道待探（session/new 参数或 set_model），失败回落引擎默认。

#### 生命周期与权限切换修复

- 按应用会话独占一次回合。启动前登记这次获取，创建子进程后立即纳入取消和停机。回合释放只影响它自己获取的进程。
- 进程复用要求工作目录与启动权限一致。启动权限变更时，先停止旧进程并确认退出，再加载原引擎会话。agy 1.5.14 对缺失的会话 ID 也可能应答成功，加载前先确认托管 ACP 根里的原生会话文件存在。agy 在另一个数据根加载旧 ID 时也可能应答成功，随后 prompt 失败。目前旧 print 会话需用 print 续聊，跨根迁移数据需单独设计。旧进程还有后台任务时保留进程，本轮发送失败并提示稍后重试。恢复失败、权限模式不可用或设置失败时，本轮不发送 prompt。每轮重申审批模式。显式模式优先于旧的免审批布尔设置。
- 握手、加载、新建、模式和模型设置各有 30 秒超时，超时的连接退出。prompt 仍由输出看门狗监测，等待卡片期间暂停；卡片自己定时到期并结算。提前回答的问题在引擎返回 end_turn 后使用已经收到的决定。
- 按进程跟踪 agy 后台命令的开始与终态，前台回合内外都处理同一事件。后台命令完成后才开始计空闲时间，进程退出时清理状态。
- 校验 stdio 消息结构，坏帧留在协议边界处理。保留每个文本分片的原始空白。托管 settings 串行更新、以原子替换写盘，文件不存在时初始化，其余读取错误上报。托管设置和 agy 启动参数共用同一个数据根。
- 验证覆盖权限双向切换、恢复失败、后台跨回合及权限切换冲突、启动超时和取消、卡片过期与提前作答、坏帧、流式空白及并发配置更新。完成 provider/WS 回归和独立审查后进入真机验收。

#### 灰度开关

ACP 默认**开启**；`CLOUDCLI_ANTIGRAVITY_ACP=0` 回退 print 老路径（保留为未动回退，删除另行拍板）；空闲回收 `CLOUDCLI_ANTIGRAVITY_ACP_IDLE_MINUTES`（默认 10）。

#### 直播拼接与提问卡答案回填（2026-11-22 真机修复）

- **直播拼接**：agy 在 `session/load` 后按 ACP 语义重放整段历史（几十个工具帧+全部旧回复作为 message_chunk 涌出，流式跨过 load 响应）。运行时对 resumed 会话启用**重放守卫**：缓冲 load 后的文本流，与转录尾部（最近几行内容）比对——命中尾部引用的重放块丢弃，首个"新文本"块起转直播；tail 未就绪前只缓冲不外发（tail 读取失败则按直播放行）。守卫只开在真正执行了 `session/load` 的那一回合；常驻进程上的后续回合 continuity 为 `reused`，不再重放、也不开守卫——否则新回复里恰好在上一条回复出现过的短块（如开头的"直接"）会被当重放吞掉，实时气泡与转录对不上而重复显示。
- **提问卡答案回填**：agy 的 ask_question 完成结果是它自己的格式，前端折叠逻辑认不出，直播卡片在用户作答后仍显示未选状态。运行时把该工具结果改写为确认句式（`User has answered your questions:` + Q/A，与答案 prompt 同文），直播卡即时回填所选答案。

#### 通知预览（2026-11-22）

回合结束推送原先只有"provider: completed"——预览捕获在 writer 侧只认 `kind:'text'` 行，而 antigravity 的回复全走 `stream_delta`（zcode 同样如此，其 `text` 行仅压缩摘要），预览从未生效。运行时泵现在累积回复文本并按会话 id 写入通知预览注册表（回显抑制期间不计入），排空期的后续播报也覆盖。zcode 的同款补丁见 [[通知内容接线]] 后续补丁一节。

### 分步实施

1. ✅ 设计文档 + acp 客户端原语模块（假 stdio 服务器桩单测，9 用例）。
2. ✅ 持久会话管理器（spawn/复用/空闲回收/abort=cancel/崩溃兜底/看门狗）+ ACP 步骤翻译器 + runtime 内核替换；子代理卡从父 transcript 的 spawn 回执轮询绑定（ACP 帧不带 conversationId）。
2.5 ✅ 后台任务事件化：会话级 between-turns 路由把 run 外帧（IsDaemon 命令完成）经 `context.publishSessionEvent` 发到会话频道。
3. ✅ 权限桥（approve/deny、撤帧、TTL 僵尸清扫；agy 无限等答，无重发竞态）。
4. ✅ 提问桥（挂起循环：allow→答案 prompt 同 run 续跑；deny/过期→回合完成收场；abort→唤醒并按 aborted 结算）。
5. ✅ 模式映射（set_mode；bypass 走 spawn flag）+ 模型映射（family-tier 拼 id 对 availableModels 匹配，尽力而为）+ data-root 双根（转录/brain/token 持久化覆盖 `~/.gemini/cloudcli-acp`）+ providers.md 能力条目。
6. ⬜ 端到端真机验收（worktree dev 实例，端口 3021）；灰度开关翻转。

**独立审查修复（2026-11-22）**：①ACP spawn 复用 `buildAntigravitySubprocessEnv()`（pm2 残留 SSH 变量会把 agy 切到文件 token store 破坏认证）；②prompt 被引擎以 JSON-RPC error 拒绝时按失败结算（原先吞成 success，用户消息静默丢失）；③未知 stopReason 一律失败结算；④提问挂起 race 加入引擎死亡；⑤pending 卡期间看门狗解除武装（cardHold 计数），不再与 30m 卡 TTL 双触发竞态；⑥`closeAntigravityAcpSessions` 接入 server/index 停机序列；⑦卡片帧（显示/撤回）双通道发布（writer + publishSessionEvent）；⑧deny/过期提问改发合成"未回答，自行判断"prompt 让引擎自行收尾（避免下一条用户消息被引擎当答案吃掉）；⑨路由按 client 实体重装（respawn 时序洞）；注释与文档环境变量名修正。

**失败工具卡详情修复（2026-12-19）**：`tool_call_update` 失败帧的错误详情以内容块数组承载，翻译层失败分支只认纯字符串 `content`，数组被丢成空串——前端错误行只剩"错误"标签，无从得知失败原因。失败分支改为同样过 `describeToolContent` 展平（纯字符串优先原样保留；成功分支不变）。已落库的空详情不可恢复，仅对之后的失败生效。

**已知残留（验收段处理）**：~~①引擎会话列表的 summaries db 仍在用户自有根~~ → **已修（2026-11-22，真机发现自动改名失效的显性回归）**：ACP 会话的 conversation_summaries.db 落在托管目录，同步器只盯用户自有根，自动改名/会话收录失灵——骨架加 `getSecondaryDatabasePaths()`（默认空，单根 provider 零影响），watcher 支持 `extraRootPaths`，antigravity 子类声明 ACP 根；顺带关掉"引擎侧 ACP 会话不进侧栏"。其余残留：②`session/set_model` 的实际生效未验证（RPC 被接受 ≠ 生效）。③plan 模式自动批准回归在 ACP 下是否消失待复验。④问答卡的答案不进引擎转录的 ask 工具结果（引擎自己折叠，刷新后以转录为准）。

### 验证

- 单测：acp 客户端桩（握手/请求响应/服务端请求分发/断线）；权限/提问状态机；后台任务事件映射。
- 契约：探针场景（提问两轮闭环、权限 approve/deny、后台完成推送、session/cancel）固化为测试——agy 升级改协议时立刻发现。
- 回归：providers 套件全绿（707 基线）+ 现有 antigravity 行为对齐（subagent tail、流中断降级、token usage）。
- 真机：生产实例人工验收（提问当轮生效、权限卡、后台完成通知、长会话 resume、plan 模式复验——自动批准回归是否随权限桥消失）。
- L3 独立审查照流程走。

### 风险与边界

- acp 是非主流入口，engine 升级可能动协议细节 → 探针固化为契约回归兜底。
- 权限/提问等待期间进程长挂：看门狗豁免，否则误杀。
- 双路径并行期维护成本 → 灰度开关 + 验收后收敛（另行拍板）。
- agy 自身行为（如子代理文件写入是否自动批准、计划模式 stop hook）可能与 print 模式有差异 → 真机验收项逐条过。

### 关系文档

- [[agy后台任务清单卡]]：纯前端渲染 manage_task list（读转录），与本设计的事件化互补，不冲突。
- [[antigravity-background-tasks-lifecycle]]：print 模式后台任务定案（失联三缺），本设计的事件化是其后续治理。

---

<a id="entry-11"></a>

## 11. Antigravity 人设草案卡显示修复（原 `Antigravity人设草案卡显示修复_2026-12-22.md`）

> 原文件：`docs/archive/Antigravity人设草案卡显示修复_2026-12-22.md`

> 已存档：已完成。现行文档见 [聊天链路](../core/chat.md)

> 状态：已完成 · 2026-12-22

### 目标

修复 Antigravity 引擎在 Bot 会话中调用 `bot_profile_propose` 时，界面无法显示人设草案卡（`BotProfileProposalCard`）以及切换会话回来后「应用此人设」按钮置灰不可点的问题。

### 根因

1. **工具名与入参包装未解包**：Antigravity 通过 `call_mcp_tool` 间接调用 MCP，实际工具名和参数位于入参 `{ ServerName: "cloudcli-bot", ToolName: "bot_profile_propose", Arguments: { ... } }` 中；`ToolRenderer` 仅匹配 `bot_profile_propose` 与 `mcp__cloudcli-bot__bot_profile_propose`。
2. **连续工具调用被折叠**：`toolGrouping` 未排除 `bot_profile_propose`，导致 `bot_state_get` 与 `bot_profile_propose` 两个连续 `call_mcp_tool` 被合并折进 `MCP x2`。
3. **后端 MCP 结果未统一标准化**：`server/shared/utils.ts` 的 `isMcpToolName` 未包含 `call_mcp_tool`，导致实时流与历史加载跳过 `normalizeMcpToolResult`。
4. **历史日志工具结果带时间戳头**：Antigravity 写入 `transcript_full.jsonl` 的工具结果统一带 `Created At: ...\nCompleted At: ...\n` 两行前缀（实时 ACP 帧不含该头）；`cleanAntigravityMessageContent(..., 'tool_result')` 未剥离该头，导致 `normalizeMcpToolResult` 与 `BotProfileProposalCard` 无法将返回体解析为 JSON，读不到 `status: "proposed"` 而锁死确认按钮。

### 改动范围

- `src/modules/chat/tools/configs/managedMcpTools.ts`：新增 `isBotProfileProposalTool` 与 `unwrapBotProfileProposalInput`，识别直接名称与 `call_mcp_tool` 包装的 `bot_profile_propose` 并解包 `Arguments`。
- `src/modules/chat/tools/ToolRenderer.tsx`：改用上述 helper 识别并渲染 `BotProfileProposalCard`。
- `src/modules/chat/utils/toolGrouping.ts`：在 `isGroupableToolMessage` 中排除 `bot_profile_propose`，禁止折进工具组。
- `server/shared/utils.ts`：`isMcpToolName` 增加 `call_mcp_tool`，使实时流与历史消息对 `call_mcp_tool` 结果执行相同的 MCP 拆包。
- `server/modules/providers/list/antigravity/antigravity-sessions.provider.ts`：在 `cleanAntigravityMessageContent` 的 `mode === 'tool_result'` 路径剥离 Antigravity 历史日志工具结果前的 `Created At:` / `Completed At:` 两行头，使其与实时流输出一致，同时保留 `assistant` 路径的 `looksLikeToolResultPayload` 孤儿拦截。
- 对应单测：`mcp-tool-result.test.ts`、`managedMcpTools.test.tsx`、`toolGrouping.test.ts`、`antigravity.test.ts`。

### 验证与风险

- 验证：运行上述定向单测、全量客户端/服务端相关测试、`typecheck`、`lint` 与 `build`。
- 风险：`isMcpToolName('call_mcp_tool')` 会对所有 Antigravity MCP 调用结果运行 `normalizeMcpToolResult`；该函数对非 MCP envelope 文本保持原样且幂等，无破坏性影响。

---

<a id="entry-12"></a>

## 12. Antigravity MCP 工具参数与结果展示（原 `AntigravityMCP工具参数与结果展示_2026-12-22.md`）

> 原文件：`docs/archive/AntigravityMCP工具参数与结果展示_2026-12-22.md`

> 已存档：已完成。现行文档见 [聊天链路](../core/chat.md)

> 状态：已完成 · 2026-12-22

### 目标

让 Antigravity 引擎的 `call_mcp_tool` 调用与其他引擎的 MCP 工具保持一致：支持折叠展开查看 `Arguments` 入参与返回结果，并对内置托管 MCP 显示本地化可读标题、来源徽章和入参语义摘要。

### 根因

1. `src/modules/chat/tools/configs/toolConfigs.ts` 将 `call_mcp_tool` 配置为 `input.type: 'one-line'` 且 `result.hideOnSuccess: true`，只渲染一行 `MCP / ServerName/ToolName`，无法展开查看参数与成功结果。
2. `src/modules/chat/tools/configs/managedMcpTools.ts` 的 `resolveMcpToolPresentation` 与 `summarizeManagedMcpToolInput` 仅解析 `mcp__<server>__<tool>` 或裸工具名，未解包 Antigravity `call_mcp_tool` 的 `{ ServerName, ToolName, Arguments }` 包装。
3. `src/modules/chat/tools/ToolRenderer.tsx` 对非托管 `call_mcp_tool` 退化调用 `formatToolDisplayName('call_mcp_tool')`，会暴露内部包装名而非实际 MCP 工具名。

### 改动范围

- `src/modules/chat/tools/configs/managedMcpTools.ts`：新增 `unwrapAntigravityMcpCall`，在 `resolveMcpToolPresentation` 与 `summarizeManagedMcpToolInput` 中解包 `call_mcp_tool` 的 `ServerName`/`ToolName`/`Arguments`，复用现有托管 MCP 元数据与第三方 MCP 展示逻辑。
- `src/modules/chat/tools/configs/toolConfigs.ts`：
  - 将 `call_mcp_tool` 改为 `collapsible`（默认折叠，展开展示 `Arguments` JSON 与内联 `Output` 结果，移除 `hideOnSuccess: true`）。
  - 保留 `label: 'MCP'` 供连续工具分组头使用，`title` 优先取 `toolAction`/`toolSummary`，其次摘要 `Arguments`，最后回退 `ServerName/ToolName`。
  - `extractToolResultText` 对 `call_mcp_tool` 同样执行 `readWrappedMcpText` 拆包兜底。
- `src/modules/chat/tools/ToolRenderer.tsx`：非托管 `call_mcp_tool` 的显示名使用解包后的工具名（`ToolName` / `ServerName/ToolName`），悬停提示展示来源 server 与真实工具名。
- 对应单测：`managedMcpTools.test.tsx`、`agyBackgroundTaskList.test.ts`。

### 验证与风险

- 验证：运行 `managedMcpTools.test.tsx`、`agyBackgroundTaskList.test.ts`、`mcpToolOutput.test.tsx`，以及 `npm run test:client`、`npm run typecheck`、`npm run lint`、`npm run build:client`。
- 风险：`call_mcp_tool` 改为 `collapsible` 后默认仍折叠，不增加聊天流纵向噪音；错误结果走既有 `ToolErrorDisplay` 红色展开路径，不受影响。

---

<a id="entry-13"></a>

## 13. Antigravity 分叉与旁问（原 `Antigravity分叉与旁问_2026-12-23.md`）

> 原文件：`docs/archive/Antigravity分叉与旁问_2026-12-23.md`

> 已存档：功能已落地。现行文档见 [Provider 架构](../core/providers.md)
> 状态：已落地 · 基准：e7d93019 / 2026-12-23

### 目标与范围

复用 CloudCLI 现有的侧栏分叉、消息分叉和 /btw 入口。改动限于 Antigravity provider、测试和文档，不改公共协议、数据库结构和主会话权限。

### 方案

- 分叉使用独立 agy acp 进程。检查 initialize 的 fork 能力。整段调用 session/fork，按轮次分叉要求 agy 1.5.28 以上，在用户行用原生 step_index 生成 step-N，传给嵌套的 _meta.jetbrains.air.fork.messageId。缺失原生步骤时不显示按钮。无效锚点报错，禁止降级为整段复制。
- 实测 1.6.3 分支可通过 session/load 回放，但没有继承 JSONL。优先读取原生转录，给缺失的前缀补充只读历史，按步骤去重。验证续聊后和重新加载时显示一致。
- print 模式明确拒绝 /btw，ACP 未声明原生旁问。用独立临时 fork 继承上下文，复用临时会话忽略机制。限制工具使用，拒绝权限申请，仅转发分支回答。取消、超时和失败时关闭独立进程。只清理本次创建且核验过的临时分支，保留主会话和用户主动创建的分支。

### 验证与风险

用两轮合成对话核对整段、首轮截断、历史回显、续聊和旁问隔离。测试覆盖旧版本、无效锚点、取消、异常清理和主会话保护。运行 provider 测试、构建、类型检查和 lint。

临时分支会消耗模型额度，进程异常退出可能留下原生记录。权限申请被拒绝并不保证所有内置工具都禁用，需验证隔离效果。回滚时撤销 provider 注册与实现，不删除用户分支。

---

<a id="entry-14"></a>

## 14. Antigravity 上下文清除（原 `Antigravity上下文清除_2026-12-24.md`）

> 原文件：`docs/archive/Antigravity上下文清除_2026-12-24.md`

> 已存档：已落地。现行文档见 [聊天链路](../core/chat.md#清空会话上下文上游-1787)
> 状态：已落地 · 基准：ba33f6b2 / 2026-12-24

沿用现有清除接口和历史分段，保留应用会话、Bot 绑定与历史。清除后禁止常驻 ACP 复用旧引擎会话，避免分段消息 ID 冲突。按能力过滤命令提示。验证连续清除、忙碌拒绝、历史回读、新建引擎会话和 Bot 初始化。若出现上下文串用，关闭能力开关。

---

<a id="entry-15"></a>

## 15. Antigravity 旁路与分叉重构及移除 Print 模式（原 `Antigravity旁路与分叉重构及移除Print模式_2026-12-24.md`）

> 原文件：`docs/archive/Antigravity旁路与分叉重构及移除Print模式_2026-12-24.md`

> 已存档：功能已落地。现行文档见 [Provider 架构](../core/providers.md)
> 状态：已落地 · 基准：6e3ee0f8 / 2026-12-24

### 目标与范围

1. **重构 Antigravity 旁路（`/btw`）**：移除 `plan` 模式和“见 `tool_call` 即 `client.close()` 强杀进程”的做法，改为独立 `strict` 配置子目录 + `session/request_permission` 只读白名单放行 + `_meta.antigravity.systemPrompt.append` + 模型同步 + 优雅退出。
2. **优化 Antigravity 分叉（`forkSession`）**：前置源会话存在性校验、轻量化启动（`--include-default-customizations=false`）、`session/close` + 关闭 `stdin` 优雅退出后再读原生 SQLite 截取 `cloudcli-fork.jsonl`。
3. **移除 Antigravity Print 模式运行时**：删除 `antigravity-runtime.provider.ts` 中的 print 执行分支、`CLOUDCLI_ANTIGRAVITY_ACP` 开关与纯 print 单测，并将 E2E 集成测试迁移到 ACP；保留 `AntigravitySessionsProvider.normalizeMessage` 以维持 `IProviderSessions` 契约和跨引擎行身份一致性测试。

### 实测依据（`agy 1.6.4` 探针）

- `request-review + default` 下工作区 `write_file` 会直接自动放行、不触发 `session/request_permission`；`toolPermission: "strict"` 会把所有工具（含 `read_file`、`write_file`、`run_command`）都拦截到 `session/request_permission`。
- `agy acp --cli_dir_name cloudcli-side-question` 读取 `<dataRoot>/cloudcli-side-question/settings.json`，同时共享主目录 `conversations/*.db`，无需修改用户主 `settings.json`。
- `session/fork` 接受 `_meta.antigravity.systemPrompt.append`，返回 `modes`/`models`，且不重放历史通知。
- `session/close` 后关闭 `stdin` 可让 `agy acp` 在 ~600ms 内退出码 0 正常退出。

### 方案

- **`antigravity-acp-client.ts`**：新增 `shutdown(timeoutMs = 3_000)`，关闭 `stdin` 等待自然退出，超时才兜底 `close()`（`SIGTERM` → `SIGKILL`）。
- **`antigravity-acp-session-manager.ts`**：导出 `checkResumeSource`、`SIDE_QUESTION_CLI_DIR_NAME = 'cloudcli-side-question'` 和 `ensureSideQuestionSettingsPinned(cwd)`（原子写入 `<dataRoot>/cloudcli-side-question/settings.json`，锁定 `toolPermission: 'strict'` 并合并 `trustedWorkspaces`）。
- **`antigravity-fork.provider.ts`**：
  - `withFork`：前置 `checkResumeSource`；支持 `session/cancel`（中断时）→ `session/close` → `client.shutdown()`；支持 `afterExit` 钩子在子进程退出后再执行后置操作并保留失败回滚；影子会话清理命中时调用 `broadcastSessionRemoved`。
  - `antigravityFork.forkSession`：启动参数带 `--include-default-customizations=false`，退出后读 `conversations/<id>.db` 写 `cloudcli-fork.jsonl`。
  - `askAntigravitySideQuestion`：启动参数带 `--cli_dir_name cloudcli-side-question --sandbox --include-default-customizations=false`；通过 `session/fork` 的 `_meta.antigravity.systemPrompt.append` 注入旁路边界；保持 `default` 模式；按 `request.model` 匹配 `availableModels` 调 `session/set_model`；`session/request_permission` 仅对只读白名单（`read_file`、`view_file`、`view_file_outline`、`view_code_item`、`find_by_name`、`grep_search`、`list_dir`、`code_search`）回 `selected`（`allow_once`），其余一律 `selected`（`reject_once`，兜底 `cancel`）；跨工具调用分段插入 `SIDE_QUESTION_ANSWER_SEPARATOR`。
- **`antigravity-runtime.provider.ts`**：移除 print 执行路径、`CLOUDCLI_ANTIGRAVITY_ACP` 及 print 专属状态/依赖，`run()` 与 `abort()` 统一走 ACP。

### 验证与风险

- 单元与集成测试：`antigravity*.test.ts`（含迁移至 ACP 的 `antigravity-chat-e2e.test.ts`）、`row-identity-conformance.test.ts`、`provider-capabilities.test.ts`、`ephemeral-structured-prompt.test.ts`（229/229 通过）。
- 真机烟测：本机 `agy 1.6.4` 实测分叉、旁路只读放行 + 写入拒绝且正常完成 + 临时库回收 + 用户 `settings.json` 未变更，全部通过。
- 质量门禁：`npm run typecheck`、`npm run lint`、`npm run build` 均通过。
- 风险与回滚：移除 `CLOUDCLI_ANTIGRAVITY_ACP=0` 后不可回退 print 模式；未在只读白名单内的新增只读工具会被安全拒绝。回滚可直接 `git revert`。

---

<a id="entry-16"></a>

## 16. Antigravity 自动中文标题（原 `Antigravity自动中文标题.md`）

> 原文件：`docs/design/Antigravity自动中文标题.md`

> 状态：已实现（2026-12-25）

### 目标

Antigravity（`agy`）原生在 `conversation_summaries.db` 中自动写入的会话标题多为英文，影响中文阅读。本方案为 Antigravity 封装独立的 `generateTitle` 接口与后台标题调度服务，固定调用 `gemini-helium-low` 始终生成简洁中文标题，并在开启时阻止同步器用引擎原生英文标题覆写本地标题。

### 范围

- 后端 `server/modules/providers/`：
  - 新增 `list/antigravity/antigravity-session-title.ts`：封装 `generateAntigravitySessionTitle`，走 `runEphemeralAgentPrompt` 的 `antigravity-oneshot` 无工具临时会话通道，使用 `gemini-helium-low` 生成简洁中文单行标题。
  - 改动 `server/modules/database/{schema,migrations,repositories/sessions.db}.ts`：`sessions` 表新增可空列 `auto_title_status`（`NULL` / `'generated'` / `'failed'` / `'legacy'`），持久化单次生成结果，重启不丢状态；迁移时存量已有非占位符标题的 `antigravity` 会话标为 `'legacy'`。
  - 新增 `services/antigravity-session-title.service.ts`：对外提供 `generateTitle`、`enqueue`、`getSettings`、`updateSettings`，进程内串行排队、同目标合并去重、30s 总截止时间、写库后发 `metadataOnly` 广播；每会话最多尝试一次（首轮中断/重启未触发时，后续首个正常回合补跑一次），失败直接持久化 `'failed'` 不重试，并尝试读取 agy 原生标题立即回填。
  - 改动 `list/antigravity/antigravity-runtime.provider.ts`：正常用户回合成功后异步入队，不阻塞主聊天；`unattended` / `suppressNotifications` 临时回合不入队，杜绝递归。
  - 改动 `list/antigravity/antigravity-session-synchronizer.provider.ts`：当 Antigravity 自生成标题开关开启、模型可用且会话状态不是 `'failed'` 时，将 `conversation_summaries.db` 的 `title` 标记为 `generated: false`（仅无名/占位名时兜底，不覆写已有标题）；关闭开关、模型下线或生成失败后恢复跟随引擎原生标题。
  - 改动 `provider.routes.ts`：提供 `GET/PUT /api/providers/antigravity/session-titles/settings`（默认开启，持久化于 `app_config`）。
  - 改动 `server/shared/types.ts`：新增跨文件共享类型 `AntigravitySessionTitleTarget`。
- 文档：`docs/core/providers.md` 同步架构说明。
- 不含前端页面开关或手动重生成按钮。

### 方案

1. **标题生成（`antigravity-session-title.ts`）**：
   - 固定使用 `model: 'gemini-helium-low'`、`effort: 'low'`（即使 `agy models` 回退到内置目录，带后缀 id 也能经 `resolveAntigravityModelArgs` 原样透传）。
   - 复用 `runEphemeralAgentPrompt({ provider: 'antigravity', ... })`：`disableMcp: true`、`unattended: true`、`residentBetweenTurns: false`、`suppressNotifications: true`，自动屏蔽侧边栏索引并在结束后清理临时原生会话。
   - 提示词要求始终输出简洁中文单行标题（不超 36 字、无 Markdown/引号/前缀/结尾标点），严格返回 `{"title":"..."}` JSON，将用户输入视为纯数据；解析时做 JSON 提取、去污染校验和截断。
2. **后台调度（`antigravity-session-title.service.ts`）**：
   - `CONFIG_KEY = 'antigravity_session_titles_enabled'`，缺省为 `true`。
   - 资格检查：开关开启、未超截止时间、会话存在且 `provider === 'antigravity'`、`provider_session_id` 匹配、未归档、未手动锁名（`name_locked = 0`）、非分支会话（`forked_from_session_id IS NULL`）、非 Bot 会话（`bot_id IS NULL`）。
   - 使用 `sessionsDb.applyAutomaticSessionName` 条件更新本地名称，成功后通过 `broadcastSessionUpserted(sessionId, { metadataOnly: true })` 通知前端。
   - 失败仅记 `[AntigravityTitle]` 警告日志，保留首句/原名，不中断主聊天。
3. **防覆盖与模型下线降级（`antigravity-session-synchronizer.provider.ts`）**：
   - 仅当开关开启、当前账号动态模型目录未确认下线 `gemini-helium-low`、且该原生会话未发生标题生成失败时，`deriveSessionName` 返回 `{ name: title, generated: false }`，防止 agy 英文标题覆盖本地中文标题；用户手动改名锁（`name_locked = 1`）语义不变。
   - 若 `agy models` 动态目录不含 `gemini-helium-low`（跳过内置 fallback 误判），调度服务直接跳过标题生成，同步器恢复 `generated: true`，不再压制或覆盖 agy 自动生成的标题；若某会话在生成时调用失败，该会话同样放行 agy 原生标题。

### 验证

- 新增单元测试：`antigravity-session-title.service.test.ts`（覆盖 `generateTitle`、中文解析与消毒、串行与去重、资格过滤、开关关闭中止、模型下线与单次失败放行原生标题、同步器防覆盖、路由读写）。
- 更新/复跑已有测试：`antigravity.test.ts`、`provider.routes.test.ts`。
- 执行 `npm run typecheck`、`npm run lint`、`npm run build`。

### 风险与回滚

- **额外请求与清理**：每次新会话首轮会额外触发一次 `gemini-helium-low` 临时请求；已复用 `ephemeral-structured-prompt` 的防索引标记与磁盘清理逻辑，若失败或超时自动保留首句标题并放行 agy 原生标题。
- **模型下线降级**：当账号动态目录不再提供 `gemini-helium-low` 时，自动跳过生成并恢复跟随 agy 原生标题；也可随时通过 `PUT /api/providers/antigravity/session-titles/settings` 手动关闭。

---

<a id="entry-17"></a>

## 17. Antigravity 原生 ACP（原 `Antigravity原生ACP_2026-12-28.md`）

> 原文件：`docs/archive/Antigravity原生ACP_2026-12-28.md`
> 已存档：原生模型选择、账户状态和思考展示已落地。现行文档见 [Provider 架构](../core/providers.md#antigravity-原生模型和账户)

agy 1.6.4 的 session/new 提供 model 和当前模型的 thought_level，切换模型后档位会变。用隔离临时目录里的无提示词会话读取新聊天目录，逐个查询档位。真实聊天使用自己的配置，切换失败或发送前选择变化时停止。旁路提问和标题使用同样的模型 ID，移除旧后缀推断。仅支持提供 configOptions 的引擎。

思考文字走共用 thinking 消息，恢复历史时避免重复。账户仅复用正常握手证据，额度读取 usage --json。验证覆盖真实引擎、模拟协议、历史恢复、设置和模型选择。改动可随提交整体回退。
