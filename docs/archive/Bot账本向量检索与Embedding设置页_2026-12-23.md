# Bot 账本向量检索与 Embedding 设置页

> 已存档：方案已落地。现行文档见 [系统全景](../core/overview.md)
> 状态：已落地 · 基准：f3b69149 / 2026-12-23

## 目标

1. 将 Bot 记忆账本视图表（`memory_records`）接入与工作区 Markdown 切片一致的 **FTS5 + 向量余弦相似度 RRF 混合检索**，并消除单次 `recall()` 中对同一查询词的重复 Embedding 请求。
2. 在前端设置弹窗提供「Bot 记忆」配置页，支持动态配置 Embedding 接口地址、模型名、API Key（脱敏存储）、最小余弦阈值（`minVectorCosine`）与请求超时（`timeoutMs`），支持热生效、预设填充、模型列表拉取、连通性测试及一键恢复跟随环境变量。

## 范围

- **后端**：
  - `server/modules/bots/bot-embedding-settings.service.ts`（新建）：基于 `app_config` 持久化 UI 配置，兼容 5 个 `CLOUDCLI_BOT_EMBEDDING_*` 环境变量回退、API Key 脱敏、动态 Provider / `minVectorCosine` 解析器、连通性探针与 `/v1/models` 拉取。
  - `server/modules/bots/markdown-hybrid-index.service.ts`：Schema 升至 v3；`memory_records` 新增 `embedding_json` / `embedding_dim` / `embedding_model` 列；抽离 `computeTextsEmbeddingsSafely`（复用 `f3b69149` 的 32 条串行分批与部分失败隔离）；`applyCommittedBatch`、`rebuildWorkspace`、`recallLedger` 接入向量写入、惰性补算与 RRF 混合召回；支持动态 `embeddingProvider` / `minVectorCosine` 解析器与 `precomputedQueryVector` 共享。
  - `server/modules/bots/bot-memory-manager.service.ts`：默认接入 `bot-embedding-settings.service.ts` 的动态解析器；`recall()` 单次计算 query 向量共享给 `recallLedger` 与 `recallWorkspace`。
  - `server/modules/bots/bots.routes.ts`：在 `/:botId` 前注册 `/settings/embedding`（GET / PUT / DELETE）、`/settings/embedding/test`、`/settings/embedding/models`。
  - `server/shared/types.ts`：补充跨模块共享的 Bot Embedding 设置与连通性测试响应类型。
- **前端**：
  - `src/shared/types.ts`、`src/shared/constants.ts`、`src/shared/api.ts`：扩展 `SettingsMainTab` 增加 `'bots'`，集中注册 `/api/bots/settings/embedding*` API。
  - `src/modules/settings/SettingsSidebar.tsx`、`src/modules/settings/Settings.tsx`、`src/modules/settings/tabs/BotMemorySettingsTab.tsx`（新建）：实现 Bot 记忆 Embedding 设置页、oMLX / Ollama 预设、拉取模型、连通性测试与恢复环境变量操作。
  - `src/modules/i18n/locales/{en,zh-CN,zh-TW}/settings.json`：补齐三语设置文案。
- **文档**：同步更新 `docs/core/overview.md`。

## 方案

1. **账本向量检索（Schema v3）**：
   - `WORKSPACE_INDEX_SCHEMA_VERSION` 升至 `'3'`，利用既有 `needsRebuild` 自动触发 `.bot/index.db` 临时库原子重建。
   - `memory_records` 新增 `embedding_json`、`embedding_dim`、`embedding_model` 列，`index_meta` 新增 `ledger_embedding_model`。
   - 账本向量文本拼接 `When: <whenCondition>` + `Tags: <tags>` + `content`。
   - 所有向量计算均在 SQLite 同步事务外按 `32` 条串行分批执行，失败/超时记录警告并将失败批置 `null`，绝不阻断 `retain` 或 `recall`；仅全部活跃记录均获得向量时写入 `ledger_embedding_model`，`recallLedger` 在查询前对缺失或旧模型行执行惰性补算。
   - `recallLedger` 采用 FTS5 BM25 + 向量余弦（过滤 `< minVectorCosine`）RRF 融合，保留 `importance`（0.12）与 `recency`（0.08）权重。
   - `BotMemoryManager.recall()` 对非空 `query` 仅调用一次 `embed([query])` 并通过 `precomputedQueryVector` 同时透传给 `recallLedger` 和 `recallWorkspace`。
2. **动态配置与热生效**：
   - `app_config` 键 `bot_memory_embedding_settings` 存 UI 覆盖；未设置时自动回退 5 个环境变量（`URL` / `MODEL` / `API_KEY` / `TIMEOUT_MS` / `MIN_COSINE`）并返回 `source: 'env'`；UI 保存后立即清空缓存热生效；`DELETE` 删除覆盖行退回环境变量托管。
   - `GET` 仅返回 `hasApiKey` / `apiKeyPreview`（脱敏），绝不下发明文密钥；`PUT` 不传 `apiKey` 保留原值，`clearApiKey: true` 清空。
   - `/test` 支持未保存表单草稿或复用已存密钥，返回 `{ ok, latencyMs, dimensions, model, error? }`；`/models` 根据 `endpointUrl` 推导同域 `/v1/models` 拉取模型列表，失败降级手填。
3. **前端设置页**：
   - 在设置侧边栏新增 `bots`（「Bot 记忆」）页签，使用 `SettingsSection` / `SettingsCard` / `SettingsRow` / `SettingsToggle`，提供启用开关、oMLX / Ollama 快捷预设、接口地址、模型名 + 拉取模型、API Key（含清除）、最小余弦阈值、请求超时、测试连通性、保存配置与恢复环境变量配置。

## 验证

- 后端单测：
  - `server/modules/bots/tests/bot-hybrid-memory.test.ts`：保持 `f3b69149` 全部用例绿灯，新增账本同义词向量召回、账本 32+8 分批与部分失败补算、单次 `recall()` 仅调用 1 次 `embed()`、动态切换 `modelId` / `minVectorCosine` 热生效、异常降级纯 FTS5。
  - `server/modules/bots/tests/bot-embedding-settings.test.ts`（新建）：覆盖 5 个环境变量回退、UI 覆盖与 `DELETE` 恢复、API Key 脱敏/保留/清空、`/test` 与 `/models` 路由及与 `/:botId` 路由无冲突。
- 前端单测：`src/modules/settings/tests/botMemorySettings.test.tsx`（新建），覆盖加载回显、预设填充、连通性测试成功/失败、保存不覆盖原 API Key、重置环境变量。
- 全量门禁：`tsx --tsconfig server/tsconfig.json --test server/modules/bots/tests/*.test.ts`、`npm run test:client`、`npm run typecheck`、`npm run lint`、`npm run build`。

## 风险

- Schema 从 v2 升至 v3 后，每个活跃 Bot 工作区首次访问 `.bot/index.db` 时会触发一次原子全量重建并按 32 条切批补算向量；若 Embedding 服务离线，会在超时后平滑降级为纯 FTS5 并保留重建后的索引，不影响可用性。
- `/test` 和 `/models` 会从服务端向用户填写的 HTTP(S) 地址发起请求，受 JWT 鉴权保护并强制校验 `http:`/`https:` 协议与 `<= 30s` 超时上限。
