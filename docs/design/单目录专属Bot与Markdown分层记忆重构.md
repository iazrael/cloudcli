# 单目录专属 Bot 与 Markdown 分层记忆重构

> 状态：Phase 1–3 全阶段及评审加固（创建回滚与单 Bot 异常隔离、`MEMORY.md` 与账本 `recordId` 同步增删改及存量自动导出、抢占后 CAS 零落盘与按 `sessionId` 持久化游标、`bots_changed` 实时推送与文件监听、`proposalId` 精确提案指纹）已全部实现 · 基准：5afb9cff / 2026-12-22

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
