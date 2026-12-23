# Bot 记忆收归工作区 `.bot/` 单存储

> 状态：已实现并完成第三轮评审加固（Git 模式字符转义、离线工作区删除告警、异常日志与队列校验收口，以及定时任务换绑模型保护、跨引擎权限回退与复用会话分页加载；Bots/定时任务服务端单测 127/127、全量前端单测 308 文件 / 2357 用例、`typecheck` / `lint` / `build` 全绿）
> 基准：68dd5fee / 2026-12-23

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

## 评审加固（第二轮）

1. **删除与在途写入串行屏障（P1-1）**：`BotMemoryManager` 新增 `runWorkspaceExclusive(projectPath, task)`，入参即刻置位工作区删除栅栏 `deletingWorkspaces` 并排队等待当前在途任务排空；`retain` / `invalidate` / `rebuildFromLedger` 在进入队列执行体后重新核实 `deletingWorkspaces`、Bot 存在性、工作区归属与 `active` 状态（`retain`/`invalidate` 要求 `active`），防止已排队写入在删除完成后复活 `.bot/ledger.jsonl`。
2. **删除确认弹窗与三语准确告知（P1-2）**：更新 `en`/`zh-CN`/`zh-TW` 的 `bots.json`（默认删除 Bot 保留 `.bot/` 并可由同目录新 Bot 继承；勾选清理明确告知将永久删除唯一记忆账本与日志且不可恢复；项目永久删除保留工作区磁盘文件）；`deleteBot` 返回 `workspaceMetaCleanupError`，`BotDeleteConfirmDialog` 在 `.bot/` 清理失败时保持弹窗展示告警而不静默关闭。
3. **Git 仓库子目录排除（P1-3）**：`resolveGitExcludeTarget` 向上查找真正的仓库根 `.git`（兼容普通仓库与 linked worktree `.git` 文件），写入精准仓库相对路径规则（根目录 `.bot/`，子目录 `/<rel>/.bot/`），防止子目录工作区的 `.bot/ledger.jsonl` 与 `.bot/index.db` 暴露给 `git add .`。
4. **缺库单次原子重建（P2-3）**：`markdown-hybrid-index.service.ts` 的 `needsRebuild` 在 `.bot/index.db` 缺失时返回 `true`，确保首次同步直接通过临时库 + `rename` 一次性完成账本与 Markdown 切片重建，中途失败不留半成品。
5. **规范收口**：`isExistingDirectory` 上提至 `server/shared/utils.ts` 统一复用，仅对 `ENOENT`/`ENOTDIR` 返回 `false`，权限或磁盘 I/O 异常显式抛出；抽取 `scoreLedgerFtsRow` / `computeTierWeightedFallbackScore` 消除评分重复。
6. **前序前端提交一并加固（P2-1 / P2-2 / 前端规范）**：`useBotsList` 迁入 `src/shared/hooks/useBotsList.ts`，补充监听 `AUTH_TOKEN_REFRESHED_EVENT` 与统一请求/加载代次绑定，补齐 `useSyncExternalStore` 注释；`getDeepActiveElement` / `isEditableElement` 上提至 `src/shared/utils.ts` 供 `iosPwaStatusBar.ts` 与 `useVisualViewportKeyboardOffset.ts` 共用。

## 评审加固（第三轮）

1. **Git ignore 模式字符转义（P1-2）**：`bot-workspace.store.ts` 对仓库相对路径中的 Git fnmatch 特殊字符（`\`、`*`、`?`、`[`、`]`、首字符 `#`/`!`、尾空格）执行转义（例如 `app/[id]` 写入 `/app/\[id\]/.bot/`），防止含方括号的目录泄露 `.bot/` 或误排除兄弟路径；异常读取分支统一记录 `console.warn`。
2. **离线工作区清理显式报错（P2-1）**：`removeWorkspaceMetaDir` 区分「工作区存在但 `.bot/` 不存在（返回 `false`）」与「工作区目录本身不可访问/离线（抛错写入 `workspaceMetaCleanupError`）」，避免挂载盘离线时弹窗静默关闭导致恢复后账本复活。
3. **记忆管理器队列检查去重与规范收口**：`bot-memory-manager.service.ts` 抽取共享的队内外工作区校验 helper；`server/shared/utils.ts` 与 `src/shared/utils.ts` 规范分组注释与消费者说明；`useBotsList.ts` 异常降级补日志。
4. **定时任务换绑与分页同步加固（`8ebe5fc7`）**：
   - `ScheduledJobForm` 与 `scheduled-jobs.service.ts` 换绑已有会话时清除旧 `options.model`/`effort`，调度器对已有自身模型的 `reuse` 会话起跑时不透传旧 `model`/`effort`（P1-1）；
   - `ScheduledJobForm` 支持在 `reuse` 模式下按项目分页拉取更多会话并按名称筛选，突破侧栏首屏 20 条上限（P2-2）；
   - 跨引擎换绑时将不支持的 `permissionMode` 自动回退到目标引擎可用档位，前后端保持一致（P2-3）；
   - 定时任务表单/Hook/API 公共入参类型收敛至 `src/shared/types.ts`，并同步更新 `docs/core/chat.md`。
