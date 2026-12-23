# Bot 记忆系统接入 QMD 外部知识库增强

> 状态：设计待实施 · 基准：8685111d / 2026-12-23

## 目标

在不改变 CloudCLI「一工作目录一专属 Bot」与 `local-primary`（`.bot/ledger.jsonl` + `.bot/index.db` + `MEMORY.md`）权威地位的前提下，利用已预留的 `BotExternalMemoryProvider` 扩展位接入本机 `qmd`（Query Markup Documents）知识库服务，补齐单仓 Bot 记忆的跨项目复用短板：

1. **跨工作区知识旁路召回**：让每个 Bot 在首轮热快照、续轮静默联想（`mode=recall`）和显式 `bot_memory_recall` 工具调用时，可按需召回独立共享知识目录（`ingest` 蒸馏笔记、跨仓踩坑记录、通用架构规范）中的高相关片段。
2. **严控延迟与 Mac mini M4（16GB）内存预算**：通过 `qmd` 常驻 HTTP daemon + 检索档位分层 + 外部召回独立子超时，确保外部知识库慢查询或宕机时**绝不拖死本地快速命中**，也不与本机 oMLX `bge-m3-mlx-8bit` 争抢统一内存。
3. **清晰的知识资产与索引更新边界**：明确独立共享知识库与单仓 `.bot/` 的写入来源隔离、半自动晋升流程以及基于单飞锁的 `qmd update && qmd embed` 增量更新机制。

**非目标**：

- 不以 `qmd` 替代或接管工作区 `.bot/ledger.jsonl`、`MEMORY.md` 或 `.bot/index.db`；
- 不将单仓会话碎日志（`.bot/episodes/`）或全量账本自动镜像写入共享 `qmd` 目录；
- 不在 `recall()` 请求路径中同步执行 `qmd update` / `qmd embed`。

## 知识资产边界与写入来源

| 资产类型 | 存储位置 | 权威归属与生命周期 | 写入方式 | 是否纳入 `qmd` 外部召回 |
| :--- | :--- | :--- | :--- | :--- |
| 单仓人设与规则 | `<project>/AGENTS.md` | 绑定当前 Bot / 仓库 | 人工维护或提案确认 | 否（本仓直读） |
| 单仓热区长期记忆 | `<project>/MEMORY.md` | 绑定当前 Bot（28/20 水位） | `BotMemoryManager` + P1 双向对账 | 否（本地 `.bot/index.db` 检索） |
| 单仓冷归档长期记忆 | `<project>/.bot/knowledge/memory-archive.md` | 绑定当前 Bot | `BotMemoryManager` 自动水位归档 | 否（本地 `.bot/index.db` 检索） |
| 单仓中期日志与账本 | `<project>/.bot/{ledger.jsonl,episodes/,STATE.md,index.db}` | 绑定当前 Bot，随 `cleanWorkspaceMeta` 清理 | `BotMemoryManager` / `BotAutoConsolidator` | 否（严禁跨仓直读） |
| **`ingest` 蒸馏知识库** | 独立共享目录（如 `~/knowledge/ingest/` 或独立 `ingest` 仓） | 跨仓个人知识资产，独立于任意 Bot | 会话收尾由 `ingest:init` / `ingest:reflow` 半自动蒸馏 | **是（核心 collection）** |
| **跨仓踩坑笔记 / 通用规范** | 独立共享目录（如 `~/knowledge/runbooks/`、`~/knowledge/specs/`） | 跨仓工程沉淀 | 人工撰写，或从单仓 `memory-archive.md` 人工脱敏后晋升 | **是（核心 collection）** |

> 为什么不让 Bot 自动直写共享 `ingest`：单仓对话含临时报错、仓库特有路径与未定稿方案，自动直写会向所有 Bot 扩散噪音。正确链路是「**日常自动巩固进单仓 `.bot/` → 关键排障/拍板后由 Bot 或用户触发 `ingest:reflow` 蒸馏进独立共享目录 → 触发 `qmd` 增量建索**」。

## 范围

- **CloudCLI 后端（`server/modules/bots/`）**：
  - 新增 `server/modules/bots/qmd-external-memory.provider.ts`：实现 `BotExternalMemoryProvider` 的只读 `QmdExternalMemoryProvider`（对接 `qmd` 原生 HTTP daemon `POST /query` 与 `GET /health`）。
  - `server/modules/bots/markdown-hybrid-index.service.ts`：
    - `createExternalHttpMemoryProvider.retain` 与 `invalidate` 对齐，静默兼容 `404` / `501`（方便外部只读桥接）；
    - 新增环境变量工厂或统一装配入口读取 `CLOUDCLI_BOT_QMD_*` 配置。
  - `server/modules/bots/bot-memory-manager.service.ts`：
    - `recall()` 为外部 Provider 增加独立子超时软预算，避免外部慢查询导致 `AbortSignal` 提前打断并连带丢弃已完成的本地 `ledgerHits` + `workspaceHits`；
    - 装配 `createEnvQmdExternalMemoryProvider()`（当配置了 `CLOUDCLI_BOT_QMD_URL` 时自动注册为只读外部 Provider，与 `CLOUDCLI_BOT_EXTERNAL_MEMORY_URL` 并存互不冲突）。
- **运维与索引更新脚本（独立于 CloudCLI 请求链路）**：
  - `qmd` 集合初始化、路径 Context 描述、常驻 HTTP daemon 启动说明；
  - 带单飞锁的增量建索脚本（`qmd update && qmd embed`），支持 `ingest:reflow` 收尾触发与 `launchd` 低峰兜底。
- **活文档与测试（实施落地时同步更新）**：
  - `docs/core/overview.md`
  - `server/modules/bots/tests/bot-hybrid-memory.test.ts`、`server/modules/bots/tests/bots-runtime.test.ts`

## 方案

### 1. 接入形态：内置只读 `QmdExternalMemoryProvider`（直连 `qmd` 原生 HTTP Daemon）

`tobi/qmd` 的 HTTP daemon（`qmd mcp --http --daemon`，默认监听环回地址 `127.0.0.1` 端口 `8181`）已原生提供无 MCP 协议开销的 `POST /query`（别名 `/search`）和 `GET /health`，并且刻意保持只读（索引更新仅通过 CLI `qmd update` / `qmd embed` 完成）。

- **推荐方案（内置适配器）**：在 `server/modules/bots/qmd-external-memory.provider.ts` 实现 `BotExternalMemoryProvider`：
  - 仅实现 `id: 'qmd'` 与 `recall(input, signal)`，**不实现 `retain` 和 `invalidate`**；
  - `BotMemoryManager` 既有逻辑在检测到 `!provider.retain` / `!provider.invalidate` 时直接跳过，**零冗余写请求、零告警噪音**；
  - 无需额外部署和维护第三个中转 HTTP 进程，Mac mini 上只需保活 `qmd` daemon 自身；
  - 全部 `qmd` 协议细节隔离在该适配器文件内，`BotMemoryManager`、`bot-context.service.ts`、`bots-runtime.service.ts` 保持零耦合。
- **兼容备选（外部薄桥接）**：若后续需做跨机器代理或更复杂的定制路由，仍可指向 `CLOUDCLI_BOT_EXTERNAL_MEMORY_URL`，由独立薄桥接暴露 `POST /recall`（`/retain`、`/invalidate` 返回 `501` 或 `204`）。

### 2. 检索档位分层与 Mac mini M4（16GB）预算控制

`qmd` 在冷启动 CLI 时加载 GGUF 模型耗时约 15–20 秒，完全无法满足交互回合 `1200ms` 硬超时；同时在 16GB 统一内存的 Mac mini M4 上，若本机已运行 oMLX `bge-m3-mlx-8bit`，再常驻 `qmd` 的 1.7B Query Expansion + Reranker 重模型容易引发内存换页与尾延迟抖动。

因此约定以下运行与分层策略：

1. **必须使用常驻 HTTP daemon**：由 `launchd` / `pm2` 托管 `qmd mcp --http --daemon`（绑定本机环回 `127.0.0.1` 端口 `8181`，严禁暴露 `0.0.0.0`），避免每次调用冷启动。
2. **双档位检索模式**（通过环境变量可调）：
   - **默认轻快档（`CLOUDCLI_BOT_QMD_SEARCH_MODE=lex` 或 `hybrid`，默认 `lex` 起步）**：
     - `lex`（纯 BM25 SQLite FTS5）：典型延迟 `< 20ms`，零额外模型内存占用，最适合先跑通线上验证；
     - `hybrid`（`lex + vec` 组合子查询，**不启用** LLM Query Expansion 与 Reranker）：典型延迟 `50–200ms`，兼顾中文语义与低内存占用。
   - **重排深度档（`deep`）**：仅建议显式开启用于人工调试或独立 MCP 工具调用，不建议在交互续轮自动联想中默认开启。
3. **独立子超时（不拖死本地命中）**：
   - 环境变量 `CLOUDCLI_BOT_QMD_TIMEOUT_MS`（默认 `600` ms，必须严格小于 `AUTO_RECALL_TIMEOUT_MS = 1200` ms）；
   - `BotMemoryManager.recall()` 在 `await externalRecallPromise` 时以独立子超时竞赛（当外部调用超时或出错时仅将外部结果降级为 `[]` 并记一次限流日志，**完整保留并正常返回本地 `ledgerHits` + `workspaceHits`**）。

### 3. 环境变量与 Collection 隔离策略

```bash
# 启用 QMD 只读外部知识库增强（填写本机 qmd daemon 地址，默认端口 8181；未配置则完全跳过）
CLOUDCLI_BOT_QMD_URL=http://<loopback-host>:8181
# 允许参与 Bot 召回的 collection 白名单（逗号分隔，留空则使用 qmd 默认集合）
CLOUDCLI_BOT_QMD_COLLECTIONS=ingest-kb,shared-runbooks,shared-specs
# 检索模式：lex（推荐起步，纯 BM25 零模型内存）| hybrid（lex + vec）
CLOUDCLI_BOT_QMD_SEARCH_MODE=lex
# 单次外部召回硬超时（ms），默认 600，确保不耗尽 1200ms 自动联想预算
CLOUDCLI_BOT_QMD_TIMEOUT_MS=600
# 外部命中分数折扣系数（默认 0.85，上限 0.88），保证本仓事实优先
CLOUDCLI_BOT_QMD_SCORE_DISCOUNT=0.85
# 可选：若 qmd HTTP 网关前方加了本机反代鉴权
CLOUDCLI_BOT_QMD_API_KEY=
```

**防自环与作用域保护**：

- 若 `input.tiers` 显式只查 `['episodic']`，`QmdExternalMemoryProvider.recall()` 直接短路返回 `[]`（`qmd` 只提供跨仓 `semantic` 参考知识）。
- 若某个 `qmd` 集合中恰好收录了当前 Bot 的 `projectPath`（或命中文件路径经规范化后位于当前 `projectPath` 下），适配器直接过滤该条命中，防止与本地 `.bot/index.db` 产生同源重复注入。

### 4. 命中映射、分数校准与本地墓碑屏蔽

将 `qmd` 返回的 `qmd://<collection>/<relPath>` 结果映射为标准 `BotMemoryRecallHit`：

| `BotMemoryRecallHit` 字段 | 映射规则 |
| :--- | :--- |
| `recordId` | `qmd:${collection}:${relPath}#${headingOrChunkHash8}`（基于稳定相对路径与小节标题哈希，避免小改正文导致 ID 漂移绕过 `sessionInjectedMemoryKeys` 去重） |
| `tier` | 固定 `'semantic'` |
| `category` | 按 collection 或 frontmatter 映射，默认 `'experience'` |
| `content` | 剥离 Markdown 冗余标记与代码块围栏，保留 `[标题] 摘要正文`，单条硬截断至 `<= 220` 字 |
| `importance` | 固定 `3`（参考资料定位，低于本仓 `imp=5` 红线） |
| `score` | `Math.min(0.88, clamp01(rawScore) * scoreDiscount)`（折扣后仍需 `>= 0.50` 才会被续轮 `mode=recall` 注入，避免泛化文档刷屏） |
| `evidenceNote` | `qmd://${collection}/${relPath}`（方便 Bot 溯源或进一步用工具读取原文） |
| `recordedAtMs` | 文档 `mtimeMs`（缺省回退 `input.nowMs`） |

**单条外部脏命中屏蔽闭环**：

- 若某条跨仓 `qmd` 知识对当前项目不适用或已过时，Bot（或用户）可直接以该条目的 `recordId`（`qmd:...`）调用既有 `bot_memory_invalidate`；
- `BotMemoryManager` 在当前工作区 `.bot/ledger.jsonl` 与 `.bot/index.db` 的 `invalidated_tombstones` 记下墓碑；
- 后续 `recall()` 合并外部命中前会调用 `workspaceIndex.getInvalidatedRecordIds(projectPath, extCandidateIds)` 自动过滤该条目，**只对当前 Bot 屏蔽、不破坏共享知识库原件**。

### 5. `qmd` 索引建立与增量更新生命周期

遵循 `tobi/qmd` 的只读 daemon 原则，全部写索引操作通过 CLI 在带外完成：

1. **初始化共享目录与集合（一次性）**：
   ```bash
   qmd collection add ~/knowledge/ingest --name ingest-kb
   qmd collection add ~/knowledge/runbooks --name shared-runbooks
   qmd context add qmd://ingest-kb "Distilled Q&A, architecture decisions, and reusable engineering learnings"
   qmd context add qmd://shared-runbooks "Cross-repo postmortems, ops runbooks, and troubleshooting guides"
   qmd update
   qmd embed   # 仅在使用 hybrid / vec 模式时需要
   ```
2. **增量更新脚本（带单飞锁，防并发 `embed` 打爆 16GB 内存）**：
   - 使用固定锁目录（如 `~/.cloudcli/qmd-index.lock` 原子 `mkdir` + PID 存活探测）确保同一时刻仅运行一个更新进程；
   - 先执行 `qmd update`（仅重扫 `mtime/hash` 变化的 MD 文件），若配置了向量模式且有变更再执行 `qmd embed`；
   - **两种触发源**：
     - **事件驱动（主）**：在 `ingest:reflow` 或人工更新共享知识库提交后手动/钩子触发单次增量脚本；
     - **低峰兜底（辅）**：本机 `launchd` 每 30 分钟或夜间低峰执行一次轻量增量更新（`nice -n 10` 降优先级，避免与前台开发抢 CPU/内存）。

## 验证

1. **QMD 适配器单测（`server/modules/bots/tests/bot-hybrid-memory.test.ts`）**：
   - Mock `fetchImpl` 模拟 `qmd` `POST /query` 响应：验证 `recordId` 稳定性、`score` 折扣与上限 `0.88`、超长正文截断、collection 白名单透传、`tiers: ['episodic']` 短路返空；
   - 验证同路径防自环过滤（命中路径落在当前 `projectPath` 内时被丢弃）；
   - 验证针对 `qmd:...` `recordId` 调用 `manager.invalidate()` 后，后续 `recall()` 经本地 `invalidated_tombstones` 稳定屏蔽该条外部命中。
2. **外部慢查询不拖死本地命中回归（`bot-hybrid-memory.test.ts` & `bots-runtime.test.ts`）**：
   - 注入耗时 `1500ms` 的慢外部 Provider，同时本地账本存在高置信度命中；
   - 在 `buildInteractiveAutoRecallCommand`（`1200ms` 总超时）下验证外部在 `600ms` 子超时后优雅降级为 `[]`，**本地高置信度命中依然成功包裹 `mode=recall` 注入**。
3. **只读外部 HTTP 桥兼容性（`bot-hybrid-memory.test.ts`）**：
   - 验证 `createExternalHttpMemoryProvider` 在 `/retain` 返回 `404` / `501` 时不抛错、不打断本地写入；
   - 验证 `QmdExternalMemoryProvider` 不触发任何 `/retain` 或 `/invalidate` HTTP 请求。
4. **实机影子验证（Mac mini M4）**：
   - 先以 `CLOUDCLI_BOT_QMD_SEARCH_MODE=lex` 仅挂载 `ingest-kb` 跑 1–2 天，观察续轮联想延迟 P95、去重后注入占比与误召回率，确认无噪音后再按需切 `hybrid` 并接入 `shared-runbooks`。
5. **全量门禁**：`server/modules/bots/tests/*.test.ts`、`npm run typecheck`、`npm run lint`、`npm run build`。

## 风险

- **Mac mini M4 16GB 统一内存压力**：若同时开启 oMLX `bge-m3-mlx-8bit` 与 `qmd` 本地 GGUF 向量/重排模型，空闲回收与并发负载可能导致内存吃紧。缓解：默认从 `lex`（纯 BM25，零额外模型内存）起步；切 `hybrid` 时仅启用 `lex + vec` 并禁用 Query Expansion / Reranker，同时用 `launchd` 单飞锁把 `qmd embed` 限制在低峰。
- **`qmd` 版本接口漂移**：`tobi/qmd` 的 HTTP `/query` 载荷字段可能随版本演进。缓解：适配器内对 `results` / `hits` 字段做宽松校验与未知形状 fail-open 降级（返回 `[]` + 单次告警），绝不影响本地召回。
- **跨仓旧规范覆盖本仓新约定**：共享知识库中的老文章可能与当前仓库新架构冲突。缓解：强制分数折扣（`0.85`、封顶 `0.88`）保证本仓记忆排序靠前，并在 `mode=recall` 提示词中明确标注来源为外部参考；遇到单条冲突可直接用 `bot_memory_invalidate` 按 Bot 局部屏蔽。
- **`qmd` Daemon 不可用**：daemon 停止或重启期间 HTTP 连接拒绝。缓解：600ms 子超时 + 失败即静默降级为纯本地检索，待 daemon 恢复后自动生效，无需重启 CloudCLI。
