# agy 未收尾直播段重复显示（后台命令挂起时回复显示两遍）

> 状态：已实现并通过 store 测试（2026-12-05），真机验收待自然复现时确认
> 基准：v2.28.0 / 2026-12-05
> 分支：`fix/acp-open-stream-duplicate-reply`

## 目标

消除 Antigravity（agy ACP）回合在最后一段正文之后静默挂起时，同一段回复在时间线上显示两遍的问题。

## 现场与证据（2026-12-05 实测，应用会话 99007280 / 对话 f622fcf7）

- 20:33:42 用户发「还没推送完吗」，20:40:07 模型最后一段正文（step 280）落盘；此后 agy 为等待后台 `git push` 不再发任何帧，20:54 页面仍是 Processing，屏幕上这段正文出现两遍。
- 引擎 transcript（`transcript.jsonl` step 280）里正文只有一份：不是引擎重复，是前端两条行并排——落盘行 `msg_<会话>_280` 与仍在流式的 `__streaming_<会话>` 行。
- 成因链（源码）：
  - ACP 翻译器只在后续出现非正文帧（`tool_call` / `tool_call_update` / `plan` / `checkpoint`）时发 `stream_end`；运行时另有中止、失败、`end_turn`、收尾四处强制关段（`0831ea42` 修的是「`end_turn` 后被排空拖住」这个变体）。回合中途被后台命令挂起时这几处都不触发，这一段永不收尾。
  - 前端只给已收尾的占位行（`__streamed_*`）做「本回合持久化行正文完全相等则退场」；未收尾的 `__streaming_*` 行不参与对账（`isStreamedTextPlaceholder` 只认 `__streamed_` 前缀，`reconcileProviderRowText` 对无 key 的行直接判 distinct）。历史一刷新，落盘那一份出现，两份并排，再刷新也不消失。
- 复现（仓库 `SessionTimelineStore` + 脚本化历史页）：段未收尾时落盘行到位 → 2 份（旁观页、发送页、手机恢复顺序、再刷新一次均如此）；仅加一帧 `stream_end` → 1 份。
- 落盘粒度：两份 transcript（`transcript.jsonl` / `transcript_full.jsonl`）都是每步一行（290 行 / 290 个 `step_index`，无重复），step 280 的 `PLANNER_RESPONSE` 以 `status: DONE` 一次性写入完整正文。所以「本回合最后一条行就是这段正文」等价于「这一步已完整落盘」。

## 方案

未收尾的直播段同样交给落盘记录裁决，但判据比已收尾占位行更严（`reconcileOpenStreamByContent`）：

- 仅当**本回合最后一条持久化行**是同 provider 的助手正文行，且 trim 后与直播段正文**完全相等**，判 `retire`。
  - 不采用已收尾占位行的「落盘行以直播段开头即退场」：直播段还在增长，前缀相等只说明落盘与流式谁快谁慢，此时收走会把后续增量切成一条没有落盘副本的尾巴。
  - 只看最后一条行，防同回合撞字：回合内更早的一条回复恰好等于正在流式的新段时（例如两步以同一句短话开头、节流推送正好停在该句末尾），它不是这一段的落盘副本。agy 的一步正文落盘后，下一步开始前必有工具行或 `end_turn`，所以「最后一条行就是这段正文」等价于「这一步已完整落盘」。
- 两处执行：
  - `pruneRealtimeSupersededByServer`（历史页应用时）：判 `retire` 的未收尾行从实时行中移除，`discardStreamBufferIfPruned` 随之丢弃流缓冲，后续增量另起新段，不粘回旧段。
  - `computeMerged`（合并视图时）：无 key 的直播行（未收尾行与已收尾占位行）判 `retire` 就不进视图。覆盖手机恢复顺序——历史先到、订阅回放随后重建直播行，之后没有第二次刷新；回放里迟到的 `stream_end` 转出的占位行也不必等下一次刷新才消失。
- 不改服务端、不改翻译器；带 key 的行（有 `providerRowKey`）继续走原有的按 key 对账。

## 范围

- `src/modules/chat/utils/sessionTimelineStore.ts`
- `src/modules/chat/tests/sessionTimelineStore.test.ts`
- `docs/core/chat.md`

## 验证

- 先红后绿：撤掉 `sessionTimelineStore.ts` 的修复、保留新用例 → 8 个新用例里 5 个红（事故路径），另 3 个「必须保留」的用例绿；恢复修复后该文件 57/57 绿。
- 新用例（`sessionTimelineStore.test.ts`）：
  - 正常路径：未收尾段被落盘行收走，流缓冲随之丢弃，后续增量另起新段；发送页同样；历史先到、订阅回放后重建直播行的顺序只显示一份；回放里迟到的 `stream_end` 转出的占位行不进视图。
  - 保留路径：正文只是落盘行的前缀（流式未完）不收，追平后归历史；与本回合更早的回复完全相等（其后还有工具行）不收、不切分；回合未证明不收；带 key 的未收尾段不受影响。
- `npm run test:client`：254 个文件 1956/1956 绿；`npm run typecheck`、`npm run build:client` 通过。
- `npm run lint`：与 main 基线一致（295 警告、4 错误均为既有，改动的文件无新增）。
- `validate_project_docs.py docs` 通过。
- 真机验收未做（见风险）。

## 风险

- 撞字误判：模型在同一回合里把上一步的整段回复逐字重写为新段的开头，且两步之间没有任何落盘行，才会被误收。agy 不会产生这种序列，接受。
- 渐进落盘的引擎（一步正文先落一部分再改写变长）会在第一次相等时收走直播段，后续增量成为没有落盘副本的尾巴。agy 每步只写一次 `PLANNER_RESPONSE`；其他引擎的直播正文带 key 或自带行 id，不进这条规则。
- 回合证明仍是前提：历史加载前发出的消息在回合结束前无法证明归属，这一轮的重复依旧存在（既有边界，本次不改）。
- 未做真机验收：后台命令挂起的时机无法稳定复现，以 store 接缝的脚本化测试为准。
