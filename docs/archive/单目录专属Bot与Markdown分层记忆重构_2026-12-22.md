# 单目录专属 Bot 与 Markdown 分层记忆重构

> 已存档：Phase 1–3 及评审加固已实现。现行文档见 [系统全景](../core/overview.md)、[Provider 架构](../core/providers.md)、[前端架构](../core/frontend.md)

> 状态：Phase 1–3 全阶段及评审加固（创建回滚与单 Bot 异常隔离、`MEMORY.md` 与账本 `recordId` 同步增删改及存量自动导出、抢占后 CAS 零落盘与按 `sessionId` 持久化游标、`bots_changed` 实时推送与文件监听、`proposalId` 精确提案指纹）已全部实现；第五轮「整理恢复路径加固」已实现，检查点丢失后的账本恢复与验证见第 7 节 · 基准：49d1ab12 / 2026-12-22

---

## 1. 背景与核心设计约束

多实例 Bot V1 验证了会话级动态 MCP、权限分轨与基础记忆账本，但随着日常高频使用，暴露出「数据库大字段（DB-base）与底层 Coding CLI 原生文件工作流割裂」的结构性矛盾：

1. **底层引擎天性错位**：Claude Code、Codex、ZCode、Antigravity 原生自动加载工作目录根下的 `AGENTS.md`，且最擅长直接 `Read / Edit / Grep` 本地 Markdown；把人设与工作台锁死在 SQLite 列（8192 字 `soul_prompt` + 2048B `working_state_json`）既限制扩展，又需要额外上下文信封包裹。
2. **记忆缺乏后台自动提炼闭环**：仅靠对话回合内主模型自觉调用 `bot_memory_retain` / `bot_state_patch` 容易漏记，也缺少中期按日归档与向长期记忆沉淀的归并机制。
3. **同目录多 Bot 的伪需求复杂度**：为了兼容“同一目录挂多个 Bot”，此前不敢直接初始化工作目录的 `AGENTS.md` 与 `MEMORY.md`。

### 核心架构铁律（拍板定案）

- **一个工作目录，只能绑定一个 Bot（`1 Workspace ↔ 0..1 Bot`）**：工作目录即该 Bot 的专属领地；若需第二个专职 Bot，直接新建独立工作目录（或独立 git worktree）。
- **控制面留 DB，人设与短/中/长期记忆全面 MD 文件化（MD-base）**：数据库仅负责身份、路由、模型/权限配置与定时任务关联；人设规范、短期工作台、中期经历、长期记忆均以工作目录内的 Markdown 文件为唯一真相源，数据库与 SQLite FTS5/向量库仅做派生缓存与检索索引。
- **用户侧彻底屏蔽程序分层代号**：统一采用自然认知概念——**角色人设与工作规范**、**短期工作台**、**中期记录**、**长期记忆**。

---

## 2. 数据模型收敛与「一目录一 Bot」约束

### 2.1 数据库控制面瘦身（`auth.db`）

`bots` 表退回纯控制面：
- 唯一约束由 `UNIQUE(project_path, slug)` 收紧为 **`UNIQUE(project_path)`**。
- 保留控制列：`bot_id`、`project_path`、`slug`、`name`、`avatar`、`status`（`active` | `archived`）、`default_provider`、`default_model`、`default_effort`、`permission_mode`（默认 `acceptEdits`）。
- 存量迁移策略：
  - 启动迁移时扫描 `bots` 表：对单目录单 Bot 的存量记录，首次访问或启动时自动将非空 `soul_prompt`、`working_state_json` 及 `~/.cloudcli/bots/<botId>/ledger.jsonl` 导出至该工作目录对应的 Markdown 文件（幂等不覆盖已有用户内容）。
  - 若存量库存在同一 `project_path` 绑定多个 Bot 的历史数据：保留最近活跃的 `active` Bot 绑定原目录，其余自动迁入子工作目录或标记待迁移提示，确保 `UNIQUE(project_path)` 平滑落地。
- 前端 `BotFormModal` 工作目录选择器：已绑定 Bot 的项目置灰并标注「已绑定：`<Bot 名称>`」，引导新建独立工作目录或选择未占用项目。

---

## 3. 工作目录初始化与标准文件布局

新建或绑定 Bot 工作目录时，由 `BotWorkspaceInitializer` 自动幂等创建如下标准结构（若目标目录已存在 `AGENTS.md` 或 `MEMORY.md`，保留原文件并兼容纳管，绝不静默覆盖；若目标目录是业务 Git 仓库，自动将 `.bot/` 写入 `.git/info/exclude` 避免污染业务提交）：

```text
<bot-workspace>/
├── AGENTS.md                        # 【角色人设与工作规范】我是谁、说话风格、红线铁律、工作流与工具规范（CLI 原生开机必载）
├── MEMORY.md                        # 【长期记忆 · 核心常驻层】高频用户偏好、环境路径、长期有效决策（精炼常驻，建议 <= 150 行）
└── .bot/
    ├── STATE.md                     # 【短期记忆 · 工作台】当前主线目标（[ ] / [x]）、当前阻塞项、下次唤醒备忘
    ├── episodes/                    # 【中期记忆 · 近期经历】按日期切分的增量会话经历与阶段性排查结论
    │   └── YYYY-MM-DD.md
    ├── knowledge/                   # 【长期记忆 · 扩展知识库】长尾专题笔记、架构档案、SOP 手册（按主题拆分的 .md）
    └── index.db                     # 【派生检索索引】SQLite FTS5 + 可选向量混合索引（可随时删除并从上述 .md 全量重建）
```

---

## 4. 短 / 中 / 长期记忆职责与后台自动整理闭环

| 层级 | 真相源文件 | 读取/注入策略 | 自动写入与整理机制 |
| :--- | :--- | :--- | :--- |
| **角色人设与工作规范** | `AGENTS.md` | 四大引擎在 `cwd` 启动时原生读取；无原生加载能力的场景由运行时兜底读取注入 | 首次对话经 `bot_profile_propose` 卡片确认后写入 `AGENTS.md`；支持在「文件」Tab 直接编辑实时生效 |
| **短期记忆（工作台）** | `.bot/STATE.md` | 新会话首轮与定时唤醒动态读取最新状态；右侧看板监听文件变更实时展示并支持勾选完成/解除阻塞 | 1. Agent 在回合内推进目标/解绑阻塞时实时更新；<br>2. UI 确认卡片或勾选清单时同步改写；<br>3. `BotAutoConsolidator` 会话收尾自动兜底同步 |
| **中期记忆（近期记录）** | `.bot/episodes/YYYY-MM-DD.md` | 新开会话与定时唤醒自动注入最近 2～3 天的高优记录摘要（随时间自然衰减淡出） | 在 **`/clear` 清空前**、**定时任务轮转前**、**产生实质交互后空闲满 5 分钟** 三个节点由后台自动提炼追加 |
| **长期记忆（核心 + 知识库）** | `MEMORY.md` + `.bot/knowledge/*.md` | `MEMORY.md` 常驻注入；`knowledge/*.md` 与历史 `episodes/*.md` 按语义+关键词混合检索召回 | 发现明确偏好/铁律时即时沉淀；后台归并器定期将 `episodes/` 中反复验证的结论升格入 `MEMORY.md` 或 `knowledge/` |

### 4.1 后台自动整理器（`BotAutoConsolidator`）

- **触发时机（事件驱动，零空转轮询）**：
  1. 会话执行 `/clear` 切换上下文前（抓取即将归档段落的增量对话）；
  2. 定时任务 `rotateReuseSessionIfDue` 轮转旧会话前；
  3. 交互会话完成至少一轮实质回合后空闲满 5 分钟（Idle Debounce，记录 `last_consolidated_turn_cursor` 防重复提炼）。
- **并发礼让与单飞保护**：复用 `botRunRegistry` 单 Bot 锁；若整理期间用户发起新消息，立即中止后台整理将锁让渡给前台交互。
- **结构化增量提取**：仅读取上次游标后的新增对话，默认经 `bot-agent-extractor.service.ts` + `runEphemeralAgentPrompt` 调用 Bot 对应本地 Agent（Codex 复用 `ephemeral: true` 只读辅助线程并带 `outputSchema`，Claude 走 `persistSession: false` 无工具 SDK 调用，ZCode/Antigravity 走无持久化单次运行）输出严格校验的 `{ episodeSummary, episodeBullets, statePatch, durableFacts }`（自动清理已完成目标和已解除阻塞，失败/超时平滑回退规则提炼，前台抢占即刻 `AbortSignal` 中断且零落盘），原子更新 `.bot/STATE.md`、追加当日 `episodes/YYYY-MM-DD.md`、合并修订 `MEMORY.md` 并刷新 `.bot/index.db`。

---

## 5. 混合检索与第三方记忆框架可插拔设计

保留并升级 `BotMemoryAdapter` 契约，分两层演进：

1. **内置默认适配器：`MarkdownHybridMemoryAdapter`（零外部强依赖，对齐 QMD 切片检索思路）**
   - 按 Markdown 标题层级（H1/H2/H3）与文件 `mtime` + SHA-256 增量切片入库 `.bot/index.db`。
   - **基础态（零配置开箱即用）**：复用现有 CJK 2-gram/3-gram `FTS5` + BM25 + 时间衰减打分。
   - **增强态（可选 Embedding）**：当配置了本地（Ollama / oMLX）或云端（OpenAI / Gemini）Embedding 接口时，在同一 SQLite 索引启用向量检索，执行 **BM25 + 向量相似度 RRF 混合重排**。
2. **外部记忆框架适配器（可选插件位）**
   - 支持通过 `BotMemoryAdapter` 挂载外部记忆服务（如 `Mem0Adapter` 或外部标准 Memory MCP Server 桥接），同时保持本地 Markdown 同步落盘，确保数据主权与随时无损退回本地的能力。

---

## 6. 分阶段落地路线与风险控制

| 阶段 | 交付范围 | 验证标准 |
| :--- | :--- | :--- |
| **Phase 1：单目录单 Bot + 工作区 MD 初始化** | `UNIQUE(project_path)` 迁移与前端选择器互斥；`BotWorkspaceInitializer` 自动生成 `AGENTS.md` / `MEMORY.md` / `.bot/STATE.md`；人设卡片与右侧短期工作台切换为读写 Markdown 原件（含存量 DB 自动导出迁移） | 1. 同一目录无法重复建第二个 Bot，选择器清晰置灰提示；<br>2. 新建 Bot 后工作目录立即可见结构化 `AGENTS.md`、`MEMORY.md`、`.bot/STATE.md`；<br>3. 在「文件」Tab 编辑 `AGENTS.md` 或 `.bot/STATE.md` 与 Bot 配置/右侧工作台双向一致 |
| **Phase 2：中期日志与 `BotAutoConsolidator` 自动整理** | 实现 `/clear`、定时轮转、5 分钟空闲三处自动提炼钩子；落地 `.bot/episodes/YYYY-MM-DD.md` 写入与近期摘要自动装配 | 1. 用户无需点任何整理按钮，多轮对话空闲或 `/clear` 后工作台目标、阻塞与当日中期日志自动更新；<br>2. 前台发消息时后台整理毫秒级礼让不卡顿 |
| **Phase 3：Markdown 切片混合检索 + 第三方 Adapter 插槽** | `.bot/index.db` 升级为 Markdown H2/H3 切片索引（FTS5 + 可选 Embedding RRF 混合召回），开放外部 Memory Adapter 配置项 | 1. 删除 `.bot/index.db` 后可从工作区 `.md` 秒级完整重建；<br>2. 未配 Embedding 时 FTS5 全绿降级，配齐后同义词语义召回生效 |

### 风险与边界保护
- **防覆盖已有业务 `AGENTS.md`**：绑定已有代码仓时，若根目录已存在 `AGENTS.md`，初始化器绝不覆盖，而是在提案确认时采用受控追加区块（`<!-- cloudcli-bot:start --> ... <!-- cloudcli-bot:end -->`）或引导用户在预览 diff 后落盘。
- **防后台整理幻觉污染核心规则**：`BotAutoConsolidator` 仅允许自动更新 `.bot/STATE.md`、`.bot/episodes/` 与 `MEMORY.md` 事实条目，**严禁后台静默改写 `AGENTS.md` 核心人设与工作红线**（改 `AGENTS.md` 仍须经用户手动编辑或提案卡确认）。
- **文件系统故障隔离与事务回滚**：新建 Bot 若工作区初始化写盘失败立即回滚 `bots` 行，绝不残留 `BOT_PROJECT_CONFLICT` 孤儿；查询与列表按单 Bot 捕获文件系统异常并附带 `workspaceSyncError` 状态字段，任何单个损坏工作区不会拖垮其他正常 Bot；人设与工作台更新采用先写磁盘原件、成功后再刷 DB 镜像的顺序。
- **记忆身份一致与抢占 CAS 保护**：`MEMORY.md` 受管条目附带 `<!-- mem:<recordId> -->` 身份注释，存量未作废长期记忆按 `offset` 分页全量自动幂等导出至 `MEMORY.md`（存在活跃语义记录时无条件同步 `.bot/index.db`，全部成功后才标记导出完成）；面板标失效（`invalidate`）或单事件替换（`supersedesRecordId`）在发现同正文仍存在其他有效记录时就地重绑至剩余有效 `recordId`，否则移除对应条目并刷新 `.bot/index.db`；工作区 Markdown/索引同步或重建失败均显式抛错，同 `opId` 幂等重试自动修复本地 Markdown/索引并补写尚未成功的外部记忆提供者；后台整理在落盘前将提炼计划与时间/触发元信息检查点写入 `.bot/consolidation-cursors.json`，跨天、换触发器或重启重试直接复用原载荷避免 `opId` 冲突与重复写日志，工作台仅 CAS 冲突/2048B 超限跳过，磁盘写盘失败中止整理并保留原游标；新建/恢复 Bot 后即刻挂接工作区文件监听（缺 `.bot/` 目录待创建时自动补挂并记录异常日志）。
- **已归档 Bot 两步永久删除**：通过 `DELETE /api/bots/:botId?cleanWorkspaceMeta=true|false` 仅允许删除 `status === 'archived'` 的 Bot（活跃 Bot 返回 `409 BOT_NOT_ARCHIVED`）；原子事务解绑历史 `sessions`（置空 `bot_id`/`bot_l0_snapshot` 转为普通项目会话）、删除绑定定时任务与 `bots` 行释放目录占用，并经 `bot_storage_cleanup_queue` 回收 `~/.cloudcli/bots/<botId>`；根目录 `AGENTS.md`/`MEMORY.md` 始终保留，仅用户显式勾选时移除 `.bot/` 缓存目录；前端在侧边栏已归档 Bot 菜单与已归档会话顶部提示条提供二次确认弹窗，并在收到 `bots_changed(deleted)` 时即时解绑当前与列表会话。

---

## 7. 整理恢复路径加固（第五轮）

前几轮把提炼计划检查点写进了 `.bot/consolidation-cursors.json`，但「检查点落盘之后、游标提交之前」出岔子的恢复路径还有缺口。本轮只修这几处，不动公开接口、`consolidation-cursors.json` 的字段、提炼算法。

### 7.1 缺口与修法

**缺口 1：检查点只认「整段历史一字不差」。** 能否复用旧计划，原先只比对「当前全部未处理消息」的签名和检查点里的 `baseOpKey`。检查点落盘后对话只要再追加一条，签名就对不上，旧计划被整个丢掉：旧消息重新提炼、旧 `durableFacts` 丢失、已经写过的中期记录换了个 `opId` 再写一遍。

修法：`baseOpKey` 本身就带批次边界，格式是 `consolidate:<botId>:<sessionId>:<起始下标>:<结束下标>:<签名>`。恢复时先解析旧检查点的边界，再核对三件事：前缀属于当前 Bot/会话、起始下标等于当前游标解析出的起点、当前历史里 `[起始, 结束)` 这一段的签名和原来一致。三件都对才算「历史只追加」，这时按这个顺序走：

1. 旧计划按原日期、原触发器、原基线重放到原批次末尾（`opId` 不变，所以 episode 标记、账本都是幂等的）；
2. 给旧批次提交一次游标（到原批次末尾、不带 pending）；
3. 同一次调用里接着提炼新增消息，新增批次重新读一次工作台当基线，照常写检查点、落盘、提交最终游标。

批次签名覆盖每条消息的完整正文。旧版只取前 160 个字符，无法区分正好 160 个字符的消息与更长的消息。正文长度达到 160 时，签名输入额外包含长度，旧版这类未完成批次会重新提炼。短消息的签名和已提交游标的定位规则保持不变。

任何一件对不上（历史被改写、截断、起点漂移）就丢弃旧计划，对当前增量重新提炼，不拿旧计划套到别的消息上。

**缺口 2：磁盘检查点校验太松。** `parsePersistedPendingConsolidation` 只看了 `episodeSummary`。`dateKey` 乱写会直接拼进 episode 文件路径（`path.join(episodesDir, dateKey + '.md')`），能写到 `.bot/episodes/` 外面；`statePatch.activeGoals` 是字符串、`durableFacts` 不是数组这类坏数据，恢复时每次抛错，而检查点只有成功才清，会话就永久卡死；旧检查点没有 `baselineWorkingState`，恢复时拿当前工作台当基线，CAS 必过，用户手改被旧 `statePatch` 盖掉。

修法（`bot-workspace.store.ts`）：

- `dateKey` 必须是真实日历日期（`YYYY-MM-DD` 且日历上存在，`2026-02-30`、`2026-13-01`、带路径片段的都算坏）。
- `timestampMs` 必须是整数、有限、落在 `Date` 可表示范围内。
- `plan` 逐项校验：`episodeBullets` 是字符串数组；`statePatch` 只允许 `activeGoals`/`blockers` 为字符串数组、`nextWakeupNote` 为字符串；`durableFacts` 每项 `content` 是字符串、`category` 在四个合法值内、`importance` 是 1–5 整数或省略、`tags` 是字符串数组或省略。
- `baselineWorkingState` 缺省 = 旧检查点，照常接收；存在就必须是完整的三字段结构，否则整条算坏数据。
- 坏数据一律丢弃 `pending`（游标的 `processedCount`/`lastMessageKey` 照常保留）并打 `warn` 日志说明原因。
- `appendEpisodeEntry` 落盘前再卡一次 `dateKey`，不合格返回 `false` 并打日志，保证 episode 只会写进 `.bot/episodes/`。

缺基线的旧检查点：episode、中期账本、`durableFacts` 照常恢复，但跳过旧 `statePatch`（没有基线就没法 CAS，宁可不改工作台），打一条 `info`。有基线的继续 CAS，冲突就跳过。

**缺口 3：游标先改内存再写盘。** `saveSessionCursor` 先 `cursorBySessionId.set(...)` 再写盘，`writeConsolidationCursor` 抛错被内部吞成 `false`、返回值也没人看：整理报 `consolidated`，内存游标已推进，磁盘上还是检查点。`savePendingConsolidation` 虽然开了 `throwOnError`，但目录不存在时返回 `false` 也会继续。

修法：两处写盘收口到一个入口，写盘不抛错且返回 `true` 才更新 `cursorBySessionId`；否则抛 `BOT_WORKSPACE_WRITE_FAILED`，本次整理按 `failed` 返回，磁盘上的检查点原样留着，下次重试从检查点重放。

**缺口 4：同 `opId` 重试把失效记录重放给外部 provider。** `retain` 命中已提交的 `opId` 时会补推外部记忆 provider，靠内存里的 `mirroredExternalOpsByBot` 去重。这个集合 `close()` 和重启后是空的，记录若在首次提交后被标失效或被新记录替代，重试会把旧内容再推一遍。

修法（`bot-memory-manager.service.ts`）：重试路径推送前先查索引（`listRecords` 带 `includeInvalidated`），记录已 `invalidated` 就跳过并打日志。被替代在索引里同样记成 `invalidated`，所以两种情况一起覆盖。仍有效的记录照旧补推，同 `opId` 幂等和 409 冲突判定不变，`BotExternalMemoryProvider` 契约不动。

### 7.2 验证

测试放在模块内 `server/modules/bots/tests/`，先写失败用例复现再改代码：

- `bot-auto-consolidator.test.ts`：追加消息后恢复（旧消息不重提炼、旧事实不丢、日志不重复、新增消息同次处理、原日期/触发器不变）；历史改写/截断不误用旧计划；有基线时手改受 CAS 保护；缺基线的旧检查点跳过 `statePatch` 但恢复其余内容；最终游标写失败（抛错 / 返回 `false`）不报成功、不推进，恢复后从检查点重放且无重复写入；检查点写失败零落盘；损坏的日期/时间/plan/基线被拒并留日志；`appendEpisodeEntry` 的越界 `dateKey` 写不出 `.bot/episodes/`。
- `bot-hybrid-memory.test.ts`：失效后关闭重开再重试同 `opId`，外部 provider 不再收到该记录；被替代的记录同理；仍有效的记录首次推送失败后，重试能补推且只补一次。

命令：`tsx --tsconfig server/tsconfig.json --test server/modules/bots/tests/*.test.ts`、`npm run typecheck`、`npm run lint`、`npm run build`。

实测（2026-12-22，rebase 到 main `49d1ab12` 之后）：

- 新增 10 个用例先在未改代码上跑：7 项失败且失败点就是对应缺陷（旧事实丢失、旧 patch 盖手改、写盘失败仍报 `consolidated`、坏检查点每次抛错、越界 `dateKey`、失效记录被重推），另 3 项是回归守卫；改完代码后全过。
- bots 模块测试 68 项（main 58 + 新增 10）。全量跑 5 次：2 次 68/68，另 3 次只挂 `bot-workspace-watcher.test.ts` 的 3 秒超时用例。main 自身全量跑 3 次也有 1 次同样超时；监听器源码和该测试文件在基线、main、本轮提交三处零差异，是原有的时序飘测，本轮没动。
- `npm run typecheck` 通过；`npm run lint` 317 条警告 0 错误，与 main（317）持平，本轮触达文件 0 警告；`npm run build` 通过。

后续修复验证覆盖丢失检查点后跨天重试、部分提交和非法游标。将 `.bot` 创建事件延迟 200 毫秒，原监听测试超时，改为等待实际挂接后通过。Bot 模块 70 项测试连续运行 5 次均通过。

### 7.3 风险与回滚

- 新增批次和旧批次之间多写一次游标文件（旧批次末尾那次提交），每次两批次恢复多一次小文件原子写，可接受。
- 缺基线的旧检查点恢复时会放弃那次 `statePatch`：这是刻意的保守取舍，工作台少一次自动更新，换手改不被盖。
- 缺陷 4 的失效检查走一次分页 `listRecords`，只在「配了外部 provider 且命中重复 `opId`」时发生，常规路径无额外开销。
- 检查点损坏或丢失后，同一消息批次重新提炼时先按操作 ID 查账本。已提交的中期摘要沿用原记录，不再跨天重复写日志。已提交的长期记忆按原序号重放，修复未完成的同步，剩余序号按新计划补写。普通写入继续拒绝同 ID 不同内容。原计划丢失后无法还原尚未提交的内容。
- 读取游标时拒绝负数、小数和非安全整数，记录原因后按缺少游标处理。监听测试等到实际挂接目录后再写入状态文件。
- 回滚：整提交 revert。没有存储格式变更，旧版本读得懂新版本写的检查点。

---

## 8. 配置弹窗瘦身：`AGENTS.md` 只读摘要入口与移除 `slug` UI

- **目标与范围**：在「单目录单 Bot + `AGENTS.md` 为唯一真相源」落地后，移除 `BotFormModal` 中两项历史遗留表单控件——窄弹窗内的可编辑 `soulPrompt` `<textarea>`（在移动端难阅读难编辑，且保存其他配置时会顺带覆盖 `AGENTS.md`）以及用户无需关心的 `slug` 输入框（创建态与编辑态均移除，侧边栏搜索亦不再匹配 `slug`）。后端数据库列与自动生成兜底逻辑保持不动，零迁移成本。
- **方案**：
  1. 编辑态「角色人设与工作规范」改为紧凑只读卡片：展示 `AGENTS.md` 标识、字数与前 3 行正文节选（无内嵌滚动条），提供「对话调整人设」与「打开 `AGENTS.md`」快捷按钮；点击「打开 `AGENTS.md`」关闭弹窗并调用 `onFileOpen('AGENTS.md')` 在内置文件编辑器中查看/编辑；表单保存时不再提交 `soulPrompt` 覆盖磁盘原件。
  2. 创建态「高级设置」与编辑态均移除 `slug` 输入框，前端创建/更新 Bot 不再提交 `slug`。
- **验证**：更新 `src/modules/bots/tests/botsFrontend.test.tsx`，覆盖只读 `AGENTS.md` 摘要展示、点击跳转打开文件、保存 payload 不携带 `soulPrompt`/`slug`、创建态与编辑态均无 `slug` 输入框，并跑通 `npm run test:client`、`npm run typecheck`、`npm run lint`、`npm run build:client`。
- **风险**：从侧边栏列表直接打开配置弹窗时，若当前上下文未注入文件打开器，则仅展示只读摘要而不显示「打开 `AGENTS.md`」按钮，不影响现有流程；从 Bot 会话顶栏打开时完整支持一键打开 `AGENTS.md`。

---

## 9. 记忆面板体验优化：分类下拉改用内部 `ActionMenu` 与筛选加载态

- **目标与范围**：解决中长期记忆面板两项移动端交互问题——原生 `<select>` 在 iOS 上渲染突兀，以及已有列表时切换层级/分类/搜索在接口返回前毫无 loading 反馈。
- **方案**：
  1. `BotMemoryPanel.tsx` 将原生分类 `<select>` 替换为共享组件 `@/shared/ui` 的 `ActionMenu`（选中项带 `Check` 标识），统一桌面与移动端样式。
  2. 补齐 `memoryLoading` 在非空列表时的即时视觉反馈：当前激活的层级胶囊显示旋转 `Loader2`，计数行右侧展示 `role="status"` 加载提示（新增三语文案 `drawer.loadingMemory`，同步替换空态加载误用的 `sidebar.loading`），旧列表在刷新期间降透明度并禁止误点（`aria-busy="true"`）。
- **验证**：在 `src/modules/bots/tests/botsFrontend.test.tsx` 补充 `ActionMenu` 分类筛选与非空列表切换层级时的 loading 态断言，跑通 `vitest`、`typecheck`、`lint` 与 `build`。
