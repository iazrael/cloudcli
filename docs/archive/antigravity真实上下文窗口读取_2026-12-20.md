# Antigravity 真实上下文窗口读取
> 已存档：已落地并随 2.35.0 发布（2026-12-20 对照代码核实）；机制见 docs/core/providers.md「Token 用量口径」Antigravity 段。

状态：已实现（2026-12-08）

## 目标

移除 Antigravity 适配器里硬编码的 `1048576`（1M）上下文窗口，改为直接读取引擎记录的真实生效窗口（如 Gemini 4 为 `512,000`、Gemini 3.7/3.8 Flash 为 `256,000`、Claude 5.5 为 `840,000`），让实时帧、持久化快照、历史回读与 `/cost` 一致反映实际生效的上下文上限。

## 现场与证据（agy 1.5.26）

1. **为什么之前一直显示 1.0M**：
   - `antigravity-runtime.provider.ts` 三处（print step、print result、ACP 回合结算）均写死 `total: 1048576`，并写入 `brain/<id>/token_usage.json`。
   - `agy acp` 推的 `usage_update.size` 取自模型目录的最大上限（`(*Server).contextWindowSize` → Gemini 4 为 `1048576`、Claude 5.5 为 `1000000`），而非当前实际生效的压缩/上下文窗口。
2. **真实生效窗口在哪里**：
   - 引擎在每个会话的 SQLite 库 `conversations/<sessionId>.db` 的 `gen_metadata` 表中，为每次模型调用记录 protobuf `GeneratorMetadata`；路径 `1`（`ChatModelMetadata`）→ `9`（`ChatStartMetadata`）→ `10`（`ContextWindowMetadata`）→ `4`（`max_context_tokens`，varint）即为本次调用实际生效的上下文上限。
   - 扫描本机全部 235 个会话库（219 个非空库），`1.9.10.4` 覆盖率 100%：Gemini 4 系列为 `512,000`、Gemini 3.7/3.8 Flash 为 `256,000`、Claude Opus/Sonnet 5.5 为 `840,000`，同一会话中途切模型会随最新 `gen_metadata` 行即时切换，且与转录中实测压缩上限（~511K–515K）吻合。
   - 隔离探针实测时序：`agy acp` 的流式 `usage_update` 到达时当轮新 `gen_metadata` 行尚未提交，`session/prompt` 返回时已提交且可用 `better-sqlite3` 只读立即读出。

## 范围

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

## 验证

- 单测：protobuf 解码（含 10 字节负数 64 位 varint 如 `1.9.2 = -1`、跳过大字段、缺字段/损坏容错）、SQLite 读取（多数据根、最新有效行、缺库/空表容错）、ACP 首轮/续轮/中途切模型时序、print 路径、`fetchHistory`/`getTokenUsage` 覆盖旧 `1048576` 快照与无 `token_usage.json` 转录回退、旧版溢出快照与现代近阈值快照区分。
- 实机只读验证：对本机 `~/.gemini/antigravity-cli/conversations/*.db` 抽样验证读出值与各模型一致。
- 全量校验：`npm run typecheck && npm run lint && npm run build` 及 provider 测试全绿。

## 风险

- **Protobuf 协议演进**：`1.9.10.4` 是引擎内部 protobuf 编号，未来 `agy` 大改 schema 时可能读不到；解析器对缺字段/异常字节一律静默返回 `null` 并退回 ACP `update.size` 或 `0`，不会中断对话或抛错。
- **首轮流式瞬时值**：全新会话第一轮第一个 `usage_update` 到达时 `gen_metadata` 尚未写盘，在几毫秒后的 `session/prompt` 返回时即刻由结算帧修正为真实值并落盘；从第二轮或同轮后续步骤起全程即为真实值。
- **并发读 SQLite**：`better-sqlite3` 以 `{ readonly: true, fileMustExist: true }` 短连接打开并在 `finally` 立即关闭，只在 `usage_update` / 回合结算 / 历史与 `/cost` 查询时触发，不阻塞引擎写入。
