# Bot 记忆收归工作区 `.bot/` 单存储

> 状态：已实现并验证通过（Bot 服务端单测 69/69、数据库测试 23/23、前端单测 307 文件 / 2347 用例、`typecheck` / `lint` / `build` 全绿）
> 基准：15f0a524 / 2026-12-23

## 目标

彻底撤掉 `~/.cloudcli/bots/<botId>/` 下的第二份记忆存储（`ledger.jsonl` 与 `index-fts/memory.db`）以及对应的 `bot_storage_cleanup_queue` 清理队列，让工作区成为 Bot 记忆的唯一存储根，`~/.cloudcli/auth.db` 退回纯控制面。旧版存量 Bot 已全部清理，不再保留遗留兼容与迁移导出路径。

目标磁盘布局：

```text
~/.cloudcli/
└── auth.db                              # 仅控制面：bots / sessions / scheduled_jobs

<bot-workspace>/
├── AGENTS.md                            # 角色人设与工作规范（CLI 原生加载）
├── MEMORY.md                            # 长期核心记忆（常驻注入，人类可读可改）
└── .bot/                                # 自动写入 .git/info/exclude
    ├── STATE.md                         # 短期工作台
    ├── episodes/YYYY-MM-DD.md           # 中期按日日志
    ├── knowledge/*.md                   # 扩展知识库
    ├── ledger.jsonl                     # 唯一结构化事件账本（opId 幂等、fsync、尾行恢复）
    ├── consolidation-cursors.json       # 后台自动整理游标与检查点
    └── index.db                         # 唯一派生 SQLite（schema v2：Markdown 切片 + 账本视图）
```

## 范围

仅改动后端 Bot 模块、数据库 schema/migration、共享类型与文档，前端零改动：

- **删除**：
  - `server/modules/bots/bot-storage-paths.ts`（含 `CLOUDCLI_BOTS_DIR` 与内存库临时沙盒）
  - `server/modules/bots/sqlite-fts-memory.adapter.ts`
  - `bot_storage_cleanup_queue` 表及其 DB/Service/Runtime 清理队列代码
  - `bot-memory-manager.service.ts` 中的遗留导出（`exportedLegacyBots`、`exportSemanticMemoriesToWorkspace`）与 `purgeBotMemory`
- **改造**：
  - `server/modules/database/{schema,migrations}.ts`、`server/modules/database/repositories/bots.db.ts`
  - `server/shared/types.ts`
  - `server/modules/bots/{bot-workspace.store,bot-ledger.store,markdown-hybrid-index.service,bot-memory-manager.service,bots.service,bots-runtime.service}.ts`
  - `server/modules/bots/tests/*.test.ts`
  - `docs/core/overview.md`

## 方案

1. **账本迁入工作区 `.bot/ledger.jsonl`**：
   - `bot-workspace.store.ts` 新增 `getBotLedgerPath(projectPath)`。
   - `bot-ledger.store.ts` 改为直接接收 `projectPath`，保留完整写满循环、`fsync`、崩溃尾行截断与 Fail-Stop JSON/schema 损坏检测。
   - 账本归属升级为工作区级：放宽 `readCommittedLedgerFromOffset` 对 `parsed.botId !== botId` 的拒收校验，使同目录删除 Bot（保留 `.bot/`）后新建 Bot（新 `botId`）能无缝继承已有记忆与审计记录。
2. **合并单一派生库 `.bot/index.db`（schema v2）**：
   - `markdown-hybrid-index.service.ts` 在同一 SQLite 库内维护两组派生表：既有 Markdown 切片表（`md_files`/`md_chunks`/`md_chunks_fts`）与账本视图表（`applied_ops`/`invalidated_tombstones`/`memory_records`/`memory_fts`），`index_meta` 通过 `ledger_applied_byte_offset` 维护账本字节游标，共用一份 `extractSearchTokens`（CJK 2/3-gram + Latin）与 BM25 打分。
   - 每个 `projectPath` 仅持有一个 `better-sqlite3` 句柄；重建（`rebuildWorkspace`）先在临时文件 `.bot/index.db.<pid>.<uuid>.rebuild` 完整重放账本事件与工作区 Markdown 切片，再一次原子 `rename` 替换正式库。
   - `BotWorkspaceMarkdownIndex` 同步提供 `needsLedgerRebuild`、`getLedgerAppliedOffset`、`getAppliedOp`、`applyLedgerBatch`、`recallLedger`、`listLedgerRecords` 与 `rebuildWorkspace`（支持传入账本批次与最终字节偏移）。
3. **记忆管理器瘦身（`bot-memory-manager.service.ts`）**：
   - 对外契约（`retain`、`invalidate`、`recall`、`listRecords`、`readCommittedBatch`、`rebuildFromLedger`、`close`）保持兼容，`/mcp/bots` 与 `/api/bots` 路由无须改动。
   - 串行队列按规范化 `path.resolve(projectPath)` 锁定；目标工作目录不存在时写操作/重建快速失败抛出 `BOT_WORKSPACE_UNAVAILABLE`，不在 `~/.cloudcli/` 生成孤儿目录。
   - 取消 `exportedLegacyBots` 与 `purgeBotMemory`；`close(botIdOrProjectPath?)` 直接关闭对应工作区 `.bot/index.db` 句柄。
4. **生命周期与控制面简化**：
   - `schema.ts` 移除 `BOT_STORAGE_CLEANUP_QUEUE_TABLE_SCHEMA_SQL`；`migrations.ts` 增加 `DROP TABLE IF EXISTS bot_storage_cleanup_queue`。
   - `bots.db.ts`、`bots.service.ts`、`bots-runtime.service.ts` 移除清理队列、`drainPendingStorageCleanups` 与 `BOT_STORAGE_CLEANUP_PENDING`；`deleteBot` 仅停运、关句柄、删 DB 控制面行，并在 `cleanWorkspaceMeta=true` 时删除 `<projectPath>/.bot/`（保留根目录 `AGENTS.md` 与 `MEMORY.md`），返回值去掉无前端引用的 `storageCleanupPending`。
   - `onProjectForceDeleting` 停运、关句柄、删 DB 绑定定时任务，不再维护宿主目录清理队列。

## 验证

- 清理 8 个 Bot 服务端测试文件中对 `CLOUDCLI_BOTS_DIR` 的注入，改用测试工作区目录；删除 `bot_storage_cleanup_queue` 与 `resolveBotsRootDir` 过时用例。
- 新增单测覆盖：
  1. 同目录归档删除 Bot（`cleanWorkspaceMeta=false` 保留 `.bot/`）后新建 Bot（新 `botId`），无缝继承 `.bot/ledger.jsonl` 并正常 `listRecords` / `recall` / `invalidate`；
  2. 删除 `.bot/index.db` 后自动从 `.bot/ledger.jsonl` + 工作区 `.md` 单次原子重建；
  3. `deleteBot({ cleanWorkspaceMeta: true })` 彻底删除 `.bot/`（含 `ledger.jsonl` 与 `index.db`），保留 `AGENTS.md` / `MEMORY.md`；
  4. 工作区目录不存在时写入抛出 `BOT_WORKSPACE_UNAVAILABLE`。
- 跑通：`tsx --tsconfig server/tsconfig.json --test server/modules/bots/tests/*.test.ts`、`npm run test:client`、`npm run typecheck`、`npm run lint`、`npm run build`。

## 风险

- **无旧版 `~/.cloudcli/bots/` 迁移**：已确认存量旧 Bot 均已删除；若宿主机残留旧 `~/.cloudcli/bots/` 目录不会被自动读取或清理，可由用户手动移除。
- **工作区路径变动或不可用**：账本与索引随工作区移动，若目录被外部删除或挂载盘离线，记忆写入将快速失败（`BOT_WORKSPACE_UNAVAILABLE`）而不会静默落到宿主盘。
- **`bots` 表保留 `soul_prompt`/`working_state_json` 列**：本轮不动这两列以维持 `compareAndSwapWorkingStateJson` 的 SQLite CAS 保护，将 DB 变更面收敛在单条 `DROP TABLE`。
