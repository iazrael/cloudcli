# Token 用量口径统一

状态：已实施
基准：2.24.0 / 2026-11-19

## 目标

1. `/cost` 详情里的「总 token」是会话累计消耗，且对每家用同一种口径统计。
2. 详情里显示上下文窗口大小。
3. 输入框的 token 按钮只表示「当前上下文占用了多少」，并与详情里的累计量分开。
4. 各引擎的详情字段一致：同一组行，缺数据时显示占位而不是少一行。

## 现状问题

- `ProviderTokenUsageResult.used` 一字段两义：Claude / Codex 实时事件是「最近一次请求的上下文占用」，OpenCode / ZCode 的会话总量是「累计消耗」，Antigravity 看事件类型又是另一种。给用户的感觉就是"不同 agent 显示的字段不一样"。
- Codex 实时事件用 `last_token_usage`（上下文），历史与 `/token-usage` 用 `total_token_usage`（累计），同一会话刷新前后差 100 倍。
- `/cost` 路由只回传 `used` 与 `total`，累计量根本没进详情；`tokenBreakdown` 有数据才出现，导致不同引擎看到的行不一样。
- 手机端页面挂起后 token 用量只在「切会话」或「一轮结束」时刷新，WebSocket 重连只同步消息；因此按钮会长时间停在旧值（实测停在会话开始后 44 秒的 46,196）。

## 方案

### 契约（`server/shared/types.ts`）

```ts
type ProviderTokenUsageResult = {
  used: number;            // 当前上下文占用：最近一次请求的 prompt + 输出
  total?: number;          // 上下文窗口
  inputTokens, outputTokens, breakdown;   // 与 used 同口径
  cumulative?: { used, inputTokens, outputTokens };  // 会话累计消耗
  unsupported?, message?
}
```

- 全部字段由各 provider 的 sessions 切面填，来源都是原生记录，不做估算。
- `cumulative.used = inputTokens + outputTokens`，输入含缓存命中；缓存明细仍放在 `cache*Tokens`。

### 各引擎的来源

| 引擎 | `used`（上下文） | `cumulative`（累计） | `total`（窗口） |
| --- | --- | --- | --- |
| claude | 最后一条主线程 assistant 的 input+cache+output（不变） | 全部 assistant 行求和（含子代理） | SDK 报告值，回落到 `CONTEXT_WINDOW` |
| codex | `last_token_usage` | `total_token_usage` | `model_context_window` |
| opencode | 最后一条 assistant 消息的 `tokens` | `session_v2` 的 token 列，或逐条求和 | 引擎不提供 |
| zcode | 最后一条带 `tokens` 的消息 | 全部消息求和 | 引擎不提供 |
| antigravity | 最后一个 step 的 usage | `result.usage`（本身是本次运行累计），没有 result 时累加 step；ACP 模式按转录顶层记录累加，`cache_read_tokens` 与 `total_tokens` 超出 input+output 的缓存部分都折进输入两半（与其他引擎同口径，见文末 2026-12-19 补记） | 运行时已知的窗口常量 |
| cursor | 不支持 | — | — |

Codex 的实时事件与 roll-out 读取共用 `services/codex-usage.ts` 的一个解析函数，保证两条路径永远同值。

Antigravity 的累计块由运行时直接产出：`token_budget` 帧与持久化的 `token_usage.json` 都带 `cumulative`（step 到达时逐步累加，`result` 的 usage 是权威运行累计，到达时替换并补发一帧终值），`getTokenUsage` 读快照即可拿到累计；快照缺 `cumulative`（旧文件）才落到转录读取器。

ACP 模式（默认）的口径与帧序（实测 agy 1.5.x，2026-12-14）：

- turn 途中的 `usage_update` 通知只带 `used`（上下文占用）与 `size`（窗口），没有输入/输出拆分——这是 agy 的 ACP 协议形状，不是 cloudcli 能读取的缺失。
- turn 结束时 `session/prompt` 响应若带 `usage`，即为该会话权威账单（`total_tokens` 含缓存读，`input_tokens` 只算新鲜输入，两者之差由运行时折进输入两半，见文末 2026-12-19 补记）：运行时以此发出带真实两半的终帧并写 `token_usage.json`。agy 偶尔不带（旧版本、异常回合），此时两半为零。
- 因此 turn 途中的 `usage_update` 帧必须携带最近一次账单的两半：账单按会话存在运行时的模块级表里（`acpLastBills`），每轮新建的 translator 和轮间路由的 translator 创建时都从中播种，回合结束时写回，ACP 连接退出时清除。否则账单帧会被下一轮的中途帧顶掉、面板回到「—」。
- 转录读取器认识 ACP 转录的顶层 `{input_tokens, cache_read_tokens, output_tokens}` 记录：输入两半（上下文与累计）都把 `cache_read_tokens` 计入，输出两半照旧；快照与账单帧同口径，只是把 agy 重试过的内部 step 也计入，数字可能略高于账单。

### 接口

`/cost` 回传：

```ts
{
  tokenUsage: { used, total },              // 上下文，供输入框按钮
  tokenBreakdown: { input, output },        // 上下文分解
  cumulativeUsage: { used, inputTokens, outputTokens }
}
```

路由在实时载荷缺 `cumulative` 时读一次 provider 的持久化快照补齐；已有累计量就不再读。实时累计块只缺个别字段（两半为零）时按字段填补，不整块覆盖——`used` 已有值保持实时值，两半取快照的非零值。

### 前端

- 输入框按钮：仍显示 `used`；标题改成「当前上下文 X / Y tokens」。`/cost` 回来的 `tokenUsage` 只覆盖上下文，不会再把累计量写进按钮。
- `/cost` 详情固定四行：累计总用量、累计输入、累计输出、上下文窗口；缺值显示 `—`。
- 页面回到前台（`visibilitychange`）时补拉一次 token 用量；WebSocket 重连已有的历史刷新也会带上上下文快照。

## 验证

- providers 各引擎的 `getTokenUsage` 单测：上下文与累计同时断言；追加一行后再次读取必须拿到新值（走增量游标）。
- `readJsonlIncrementally` 单测：只消费新增尾部、半行等待、文件被替换后重来、并发不重复计数。
- codex runtime 的 `token_budget` 事件断言累计块。
- antigravity runtime 单测：step 帧逐步累加累计、`result` 以其 usage 为准补发终帧、`token_usage.json` 携带同一累计块。
- `/cost` 路由单测：有实时累计时不读持久化；缺累计时补齐；实时块两半为零时按字段补齐且不覆盖已有字段。
- 前端 command modal 单测：四行固定、累计值正确、`used` 不再当总量。
- 手动：对一个 Codex 长会话执行 `/cost`，与 roll-out 里最后一组 `token_count` 对齐。

## 性能

用量刷新不能整份重扫转录。`server/shared/utils.ts` 的 `readJsonlIncrementally` 按路径保存游标（已读字节偏移、未换行的残行、各自累加器），只解析追加的尾部；`dev`/`ino` 变化或文件变短即从头重来，同一路径的并发调用串行化。残行未闭合时保留到下次；整行能解析但没有结尾换行时直接消费。

| 转录 | 冷读 | 之后的每次刷新 |
| --- | --- | --- |
| Codex roll-out 47MB | ~200ms | ~1ms |
| Claude 转录 54MB | ~85ms | ~1ms |

Antigravity 转录较小，保持整份读取。

## 风险

- 历史统计依赖原生记录里的逐条 usage；引擎若某天不再写逐条 usage，`used` 会回落到累计量（不会变成 0）。
- 老版本服务端 + 新前端：没有 `cumulativeUsage` 时四行显示 `—`，不回退成用上下文冒充总量。
- 累计值含缓存命中，数值会明显大于直觉的「新生成 token」，这是引擎账单口径，详情里的输入/输出行与之同源。


## Antigravity 输入两半含缓存（2026-12-19 补齐口径）

契约一条是「累计输入含缓存命中」：Codex 由引擎自报（cached 在 input 内）、Claude 显式加 cache_read/cache_creation、ZCode 引擎 input 自带缓存、OpenCode 显式加 cacheRead，四家都满足。antigravity 原是唯一例外——ACP 输入两半留在新鲜输入上，只把缓存读计入总用量（当时记为「与 agy 账单口径一致」），同一「累计输入」标签在 agy 与其他家语义不同、数值差一个数量级。改为对齐：

- `readAntigravityUsageRecord`：把 `total_tokens − input − output` 的正值折进 inputTokens（agy 账单 `total_tokens` 含缓存读、`input_tokens` 只算新鲜输入，实测 2026-12-14）；`used` 不变。step 逐步累加、result 权威账单、`token_usage.json`、ACP 中途帧复播的 `lastCumulative` 都经此函数，一处修改全部生效。
- 转录读取器：ACP 扁平分支的输入两半（上下文与累计）加 `cache_read_tokens`；嵌套 usage 与裸 `total_tokens` 分支把 total 超出 input+output 的部分折进输入。
- 上下文占用的 `used` 一直把缓存读计入，本次不变。

## OpenCode（2026-11-22 补分母）

`GET /api/session/:id` 的 tokens 只有五个分量（input/output/reasoning/cacheRead/cacheWrite），没有窗口字段——分母从 opencode 自缓存的 models.dev 目录（`opencode.db` 的 kv `models-dev:v2:catalog`）按会话模型 `<providerID>/<modelID>` 读 `limit.context`；目录缺失或模型无声明的，兜底 200K（与 ZCode 同例）。`toOpenCodeTokenBudget` 挂上 total 后，更多选项/徽标的用量行即显示。
