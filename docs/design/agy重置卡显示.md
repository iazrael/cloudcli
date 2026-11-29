# agy 重置卡显示（banked quota resets 只读接入）

> 状态：实现中
> 基准：v2.27.0 / 2026-11-29
> 分支：`feature/agy-banked-resets`

## 目标

Antigravity CLI 1.5.18+ 出现了 "banked quota resets"（重置卡）：用量过阈值可领取，1.5.20 起解锁条件明确为剩余配额 < 20%，领取后回满 100% 且不动每周计划。本任务只做第一步——**显示**：当 agy 的 `/usage` 输出携带可领取的重置卡时，Token Usage 模态的「用量重置卡」区块自动展示它们（只读，不给消费按钮）。领取动作不在本任务范围。

## 现场与证据（2026-11-29 实测）

- 本机 agy 即 1.5.20。二进制内实锤完整链路：后端 RPC `PredictionService/ClaimBankedQuotaReset`（`cloudcode-pa.googleapis.com`）、`QuotaSummary.banked_resets` 字段（`reset_id`/`expires_at`/`is_claimed`/`ineligible_reason` 等）、交互入口仅 `/usage` TUI 面板（"[y] Reset now"）、服务端灰度开关 `cli-enable-banked-quota-resets`、文本格式串 `%d banked %s available (%s)`。
- 实跑 `agy --print '/usage'`（当前剩余 50%/61% > 20%）：JSON 只有 `groups/buckets`，无 banked 字段；解锁后的 print 输出形状**没有样本**。
- 仓库侧链路已全部现成：`GET /providers/quota` → `AntigravityProviderAuth.getQuota` → `fetchAntigravityQuota`；协议 `ProviderQuotaData.resetCredits`（`shared/protocol/quota.ts`）与前端 `ResetCreditsCard`（`CommandResultModal.tsx`）由 Claude/Codex/ZCode 已接入。能力矩阵自动派生：`AntigravityProviderAuth` 不实现 `consumeQuotaReset` ⇒ `supportsQuotaReset=false` ⇒ 前端 `canSpend=false`，卡片只读，提示语自动切换为「请到提供方网页端使用该重置卡」。**前端与路由零改动。**

## 方案

改动集中在 `server/modules/providers/list/antigravity/antigravity-quota.provider.ts`：

1. `RawAgyUsageResponse` 增补可选 `response`（print 模式的文本表）与 `command.data.banked_resets`、`groups[].banked_resets` 探测字段。
2. 新增模块私有 `extractBankedResetCredits(raw, now)`，两路来源、宽容解析（本模块惯例：schema 跨版本不稳，全字段 optional）：
   - **JSON 优先**：顶层 `command.data.banked_resets` 与逐组 `groups[].banked_resets`。字段映射 `reset_id`→`id`、`provider|group|kind`（缺省回退组名）→`resetType`、`expires_at|expire_time`→`expireTime`（ISO 归一）、`is_claimed=true` 或已过有效期 → `available:false`。
   - **文本兜底**（仅当 JSON 一无所获）：按格式串锚定 `/(\d+) banked (.+?) available \((.+?)\)/` 逐行匹配，产出单条 credit 带 `remaining:N`（前端按 remaining 求和展示「N 张可用」），括注里可解析的日期归一为 `expireTime`，"no expiration" 或不可解析则省略。
3. `normalizeQuotaPayload` 挂载：`resetCredits.length > 0` 时附 `resetCredits`，否则保持字段缺省（与 zcode 的「无卡返回 undefined」口径一致）。

前端无需改动：未知 `resetType` 在 `resolveResetCardTypeLabel` 兜底为原始字符串（即组名，如 "Gemini Models"），按最早过期排序渲染。

## 验证

- `server/modules/providers/tests/antigravity-quota.test.ts` 新增：顶层 JSON 卡映射（含 `is_claimed`/过期判 `available:false`）、逐组 JSON 卡（组名回退 scope）、纯文本行兜底（`remaining` 聚合 + "no expiration"）、无卡时 `resetCredits` 缺省、畸形条目跳过不炸组解析。
- 跑该测试文件 + `npm run typecheck` + `npm run lint` + `npm run build`。
- 真机验证留待账号跌破 20% 后：实跑 `/usage` 抓样本，若字段名与探测不符再补丁（文档状态行更新）。

## 风险

- **样本缺失**：解锁后的真实输出形状未验证，JSON 探测字段名与文本正则均属推测；解析失败静默退化为「不显示卡片」，不影响既有配额窗口展示。
- **语义未知**：banked 卡按模型组发还是全账户回满未确认，`resetType` 用读取到的 scope 文本原样展示，不臆断归一为 `all`。
- 领取（消费）明确不做：无官方非交互入口，直调 v1internal RPC 属高风险，另行决策。
