# Bot 交互体验、权限对齐与受管 MCP 工具展示重构

> 状态：Batch 1–5 全部实现且全量门禁通过 · 基准：65bb2573 / 2026-12-22

---

## 1. 背景与现状勘察

多实例 Bot V1（PR #86）已跑通后端存储、MCP 注入与分层记忆闭环，但在真实移动端与日常使用中暴露出**五个系统性体验断层**。对照源码核实，根因在于前端仍按“数据库字段 1:1 映射 CRUD 表单”来组织交互，同时权限模型和受管 MCP 工具展示层存在语义错位与缺失。

### 1.1 问题清单与源码定位

| 类别 | 用户实际痛点 | 源码定位与根因核实 |
| :--- | :--- | :--- |
| **创建 Bot 表单过重** | 所属项目用原生下拉框且拼接超长绝对路径；不能就地新建工作目录；选模型拆成引擎/模型/推理深度 3 个割裂表单且需手输 ID；手机上强迫手写大段人设提示词 | `src/modules/bots/BotFormModal.tsx` 使用原生 `<select>` 渲染 `${displayName} (${fullPath})`；`defaultModel` / `defaultEffort` 为纯文本 `<Input>`；未复用 `ProviderSelectionEmptyState.tsx` + `ModelGroupList.tsx` 的多 Provider 模型选择器；`projects.length === 0` 时直接禁用新建按钮。另发现 `server/modules/bots/bots.service.ts:268` 的 `normalizeBotSlug` 剥离非 ASCII 字符，纯中文名（如「阿菲」）留空 slug 会报 `INVALID_BOT_SLUG` |
| **L0 人设 / L1 工作台强迫手写** | AI 时代无人愿意在手机上输入大段人设或手填工作台目标/阻塞项/备忘；暗黑模式 iOS 下 `textarea` 刺眼白底 | `BotFormModal.tsx` 直接摊开 8192 字 `soulPrompt` 文本框；`src/modules/bots/BotMemoryPanel.tsx` 默认展示 3 个大文本框 + 2048B 进度条 +「保存工作台」按钮，未提供对话式引导建档或一键 AI 整理入口；`src/index.css:504` 的 iOS 暗黑 `textarea` 样式与卡片背景冲突 |
| **侧边栏 Bots 视图冗余且缺管理** | 顶部项目筛选胶囊视觉割裂且不能切任意有 Bot 项目；通栏新建按钮与顶部 `+` 冲突；展开的对话行不能删除/重命名，且全部撞名为 Bot 名；ZCode 自动生成的标题带出「CloudCLI 机器人阿菲上下文问候」 | `src/modules/bots/SidebarBotsList.tsx:246-288` 仅拼接 `全部项目` + `selectedProject`；行内会话是裸 `<button>`，未复用 `SidebarSessionItem` / `SessionOptions`，未接通 `onDeleteSession` / `onArchiveSession` / 重命名；`bots.service.ts:489` 将 `bot.name` 写入空会话首句导致标题撞名；ZCode 的 `title_source = 'generated'` 标题生成器把 `[CloudCLI Bot Context]` 信封语义翻译进了标题，绕过了 `zcode-session-synchronizer.provider.ts` 的前缀剥离 |
| **交互权限与输入框不对齐** | 输入框已明确切换为「放行所有（`bypassPermissions`）」，运行 Bot 时依然连续弹出 7 次 `Permission required` 审批卡 | `server/modules/bots/bots-runtime.service.ts:310-314` 对**所有**回合（包含人工在场的 `source === 'interactive'`）均无条件执行 `clampPermissionModeToBotCeiling(provider, input.permissionMode, bot.permissionMode)`。新建 Bot 默认 `permissionMode = 'default'`，前端 `ComposerPermissionMenu` 放行用户切换为 `bypassPermissions` 并展示警告图标，后端却静默降级回 `default`，导致所见与所得完全割裂 |
| **MCP 工具名称晦涩、缺描述与摘要** | 时间线显示 `M bot_memory_retain x7 / category, co...`；审批卡直接暴露 `Permission required Tool: mcp__cloudcli-bot__bot_memory_retain`，普通用户根本看不懂在干什么 | 1) **协议层**：全仓 4 套自研受管 MCP（共 33 个工具）均未设置 MCP 规范的 `title` 与 `annotations`（`readOnlyHint` 等），其中 `server/shared/mcp-stdio.ts` 甚至未定义这些字段；2) **展示层**：`src/modules/chat/tools/configs/toolConfigs.ts` 仅剥离 `mcp__<server>__` 前缀，未为受管 MCP 提供人类可读的本地化名称、描述与入参语义摘要（`DESCRIPTIVE_INPUT_KEYS` 不含 `content`/`activeGoals` 导致退化为展示键名）；`src/modules/chat/composer/PermissionRequestsBanner.tsx:230-233` 直接硬编码英文并原样渲染 `request.toolName` |

### 1.2 全仓受管 MCP 工具现状普查（4 套服务 / 33 个工具）

| 受管 MCP Server | 实现文件与协议层 | 工具数 | `title` / `annotations` | `description` 现状 | 前端时间线 & 审批卡现状 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **`cloudcli-bot`** | `server/modules/bots/bots-mcp.routes.ts`（`@modelcontextprotocol/sdk` v1.32.2） | 4 | **全缺** | 中文描述（面向 LLM） | 时间线裸露 `bot_memory_retain` + 键名列表；审批卡裸露 `mcp__cloudcli-bot__bot_memory_retain` |
| **`cloudcli-execution`** | `server/modules/execution/execution.routes.ts`（`@modelcontextprotocol/sdk` v1.32.2） | 9 | **全缺** | 中文描述（面向 LLM，部分偏长） | 时间线裸露 `task_dispatch` / `task_get` 等；审批卡裸露 `mcp__cloudcli-execution__*` |
| **`cloudcli-scheduled-tasks`** | `server/modules/scheduled-jobs/scheduled-jobs-mcp.ts`（`server/shared/mcp-stdio.ts`） | 6 | **全缺**（类型未定义） | 英文描述（面向 LLM） | 时间线裸露 `create_scheduled_task` 等；审批卡裸露 `mcp__cloudcli-scheduled-tasks__*` |
| **`cloudcli-browser`** | `server/modules/browser-use/browser-use-mcp.ts`（`server/shared/mcp-stdio.ts`） | 14 | **全缺**（类型未定义） | 英文描述（面向 LLM） | 时间线裸露 `browser_navigate` / `browser_click` 等；审批卡裸露 `mcp__cloudcli-browser__*` |

---

## 2. 整体设计原则

1. **极速起步，对话养成**：创建 Bot 不超过 3 个必填/常用决策点（名称、工作目录、模型），L0 人设在首次对话中由 AI 引导生成并经卡片审批落盘。
2. **工作台以“读 + AI 整理”为主**：L1 工作台默认为清爽只读状态看板，人做轻勾选/一键触发 AI 更新，手写编辑退为低频兜底。
3. **权限所见即所得，交互与无人值守解耦**：人工在场的交互式回合严格尊重输入框所选权限；定时任务与自动回调继续受 Bot 无人值守权限上限保护，彻底消除“界面显示放行、后台静默降级”的分裂。
4. **受管 MCP 一等公民展示**：协议层补齐 MCP 规范 `title` + `annotations`，前端建立受管 MCP 展示元数据注册表，时间线、分组头、权限审批卡三处统一输出可读名称、简短用途描述与人类可读参数摘要。
5. **复用优先，拒绝平行组件**：抽离共享多 Provider 模型选择器与目录 Hook；复用侧边栏既有会话项与操作菜单；遵循既有前后端模块边界与三语 i18n（`en` / `zh-CN` / `zh-TW`）规范。

---

## 3. 模块一：极速创建 Bot 与就地新建工作目录

### 3.1 `BotFormModal` 信息架构收敛

创建模式与编辑模式区分重心，创建模式首屏只保留 3 个核心区块，其余收进折叠区：

1. **名称（必填）**
   - 单个输入框，移除主界面中的 `slug` 输入框。
   - **后端中文名兜底（`server/modules/bots/bots.service.ts`）**：`normalizeBotSlug(rawSlug, fallbackName)` 在 `rawSlug` 未提供且 `fallbackName` 清洗后为空（如纯中文名「阿菲」）时，自动生成稳定短标识 `bot-${randomBytes(4).toString('hex')}`，彻底消除中文名建 Bot 报 `INVALID_BOT_SLUG` 的问题；若用户显式传入非法 `rawSlug`，仍返回 `400 INVALID_BOT_SLUG`。

2. **工作目录（自定义 Workspace Picker，替代原生 `<select>`）**
   - 采用与模型选择器一致的 `Dialog + Command` 弹出列表，支持按项目名搜索。
   - **列表行展示**：主行只显示干净的项目名（`project.displayName`），**彻底隐藏冗长绝对路径**（桌面端可选 `title` tooltip，移动端不渲染路径文本）。
   - **就地新建工作目录**：列表底部常驻「+ 新建工作目录」操作：
     - **快速模式（默认）**：只需输入目录名（例如 `afei-workspace` 或自动建议安全目录名），提交时调用新增/扩展的轻量接口（或复用 `POST /api/projects/create-project` 搭配服务端查询默认工作区根目录 `GET /api/projects/default-workspace-root`），在默认工作区根目录下自动 `mkdir` 并注册为 CloudCLI 项目，随后直接选中并继续创建 Bot，无需跳出弹窗走多步 `ProjectCreationWizard`。
     - **高级路径（折叠入口）**：按需唤起既有 `FolderBrowserModal` 浏览宿主机目录并建项目。
   - **解除空项目禁用**：`SidebarBotsList.tsx` 中不再因 `projects.length === 0` 禁用「新建 Bot」按钮，用户在零项目时也能直接通过「新建 Bot → 新建工作目录」冷启动。

3. **默认大脑（统一多 Provider 模型选择器 + 条件式推理深度胶囊）**
   - **共享能力抽离**：
     - 将 `src/modules/chat/hooks/useChatProviderState.ts` 中的多引擎模型目录拉取与缓存逻辑抽离为共享 Hook `src/shared/hooks/useProviderModelCatalog.ts`（带模块级内存缓存与按需刷新，避免 Chat 与 Bot 重复请求）。
     - 将 `ProviderSelectionEmptyState.tsx` + `ModelGroupList.tsx` 的跨 Provider 模型选择弹窗抽离为共享组件 `src/shared/ui/UnifiedModelPicker.tsx`，支持 `allowedProviders?: readonly LLMProvider[]`（Bot 场景传入 `BOT_COORDINATOR_PROVIDERS`，自动过滤不支持主控会话的 `opencode` / `cursor`）。
   - **表单内交互**：
     - 将原有「默认引擎」「默认模型」「默认推理深度」3 个表单项合并为**一张可点击的「默认模型」触发卡片**（显示 Provider Logo + `引擎名 · 模型显示名`，创建时默认带入上次常用值或当前会话值）。
     - 选中模型后，根据目录中该模型的 `effort.values` 判断是否支持推理深度：若支持，在触发卡片下方直接内联展示与 `ComposerModelMenu` 一致的**推理深度胶囊行**（默认 / 低 / 中 / 高等）；若不支持则自动隐藏。

4. **折叠的「高级设置」**
   - **默认与无人值守权限**：默认保持 `default`（默认审批）；切至 `bypassPermissions` 保留既有显式风险勾选确认；文案明确说明该权限决定新会话初始档位与定时任务上限。
   - **自定义标识 `slug`**（可选，编辑态可查看/修改）。
   - **创建模式隐藏 `soulPrompt` 文本框**：主 CTA 为**「创建并开始设定」**，创建成功后自动调用 `openSession` 创建首条对话并跳转进入，由对话式建档接管人设设定。
   - **编辑模式**保留「在对话中调教人设」主按钮，原有 `soulPrompt` 文本框收入折叠的「查看/手动编辑 L0 原文」区块作为低频兜底。

---

## 4. 模块二：对话式 L0 人设建档与 L1 只读状态看板

### 4.1 对话式 L0 人设建档（Bootstrap + 提案审批卡）

坚持 V1 零额外后台模型原则，直接由 Bot 自身主模型在交互会话中引导完成：

1. **首次空态引导**
   - 当会话绑定了 `botId`、该 Bot 的 `soulPrompt.trim() === ''` 且当前会话尚无消息时，聊天区渲染轻量引导面板：
     - 展示欢迎语与 3–4 个一键快捷方向胶囊（如「代码审阅与发版守护」「项目巡检与定时跟进」「个人任务与资料整理」「自由聊聊我的需求」）。
     - 用户点选或直接语音/打字一句话描述目标，Bot 用 1–2 轮简短追问确认职责边界、沟通风格和工作流习惯。
2. **安全提案闭环：新增只读 MCP 工具 `bot_profile_propose`**
   - **安全不变量**：绝不允许模型绕过人工确认直接静默改写 L0 `soul_prompt`（防止提示词注入篡改核心人格与规则）。
   - 在 `server/modules/bots/bots-mcp.routes.ts` 新增第 5 个工具 `bot_profile_propose`：
     - **入参**：
       ```ts
       {
         soulPrompt: string;        // 完整 L0 角色说明与守则（<= 8192 字）
         summary: string;           // 3–5 行面向用户的要点摘要
         suggestedGoals?: string[]; // 可选，建议同步写入 L1 的初始主线目标
         suggestedWakeupNote?: string;
       }
       ```
     - **行为**：仅校验长度与结构并返回规范化提案载荷（`status: 'proposed'`），**不写库**。
   - **前端提案审批卡（`BotProfileProposalCard`）**：
     - 注册为 `cloudcli-bot` 的专用工具渲染器，在对话时间线中将 `bot_profile_propose` 渲染为结构化卡片：
       - 顶部显示 Bot 徽章 +「人设与守则草案」；
       - 默认展示 `summary` 要点与 `suggestedGoals` 标签，支持一键展开查看完整 `soulPrompt`；
       - 底部提供**「应用此人设」**与**「继续调整」**按钮。
     - 用户点击「应用此人设」后，前端调用既有 `PUT /api/bots/:botId`（写入 `soulPrompt`，若用户勾选同步初始目标则一并 `PATCH /api/bots/:botId/working-state`），卡片切换为「已应用」状态，并提供一键「开启正式新对话 / `/clear` 使新人设生效」快捷按钮。
3. **调教已有 Bot**
   - 在 `BotFormModal`（编辑态）和 `BotSessionBar` 菜单中提供「对话调整人设」入口：点击后向当前对话预填或发送“帮我根据当前人设做一轮修订，并用提案卡给我确认”的引导消息，走同一套 `bot_profile_propose` 审批闭环。

### 4.2 L1 工作台重构为「只读状态看板 + AI 整理」

重构 `src/modules/bots/BotMemoryPanel.tsx` 的「工作台 (L1)」标签页：

1. **默认只读看板态（零大白框）**
   - **当前主线目标**：渲染为卡片清单行，每条支持悬停/点按一键「✓ 标为完成（从主线移除）」，即点即调用 `PATCH /api/bots/:botId/working-state` 轻更新。
   - **当前阻塞项**：渲染为琥珀色提示条，每条支持一键「解除」轻操作。
   - **下次唤醒备忘**：简洁引用块展示；为空时仅显示轻量空态提示。
   - **2048 Bytes 预算指示**：默认收起到面板底部状态栏以低对比度小字显示（如 `工作台容量 3% · 52/2048B`）；仅当占用 >= 80% 或超限时展开警示进度条。
2. **AI 驱动维护（核心主动作）**
   - 面板顶部或底部提供显著按钮**「让 Bot 梳理更新」**（支持在只读空态和有内容态一键触发）：
     - 点击后通过回调向当前对话发送一条明确指令（如：“请结合本会话最新进展，整理并更新你的 L1 工作台（主线目标、阻塞项和下次唤醒备忘）。”），由 Bot 调用既有 `bot_state_patch` MCP 写库，面板监听 `BOTS_CHANGED_EVENT` 实时更新。
   - 若当前 Bot 未处于活跃对话（例如已归档），该按钮禁用并显示原因。
3. **低频手动编辑态 + 暗黑样式修复**
   - 右上角提供图标按钮「手动编辑」，点击后才切换为表单编辑模式。
   - 修复 iOS Safari 暗黑模式下 `textarea` 背景刺眼发白的问题：对工作台/表单 `textarea` 显式统一深色表面类（覆盖全局 `src/index.css:504` 的裸规则冲突，确保边框与背景柔和贴合 `bg-muted/40 dark:bg-muted/30`）。

---

## 5. 模块三：侧边栏 Bots 视图收口与会话完整管理

### 5.1 压缩头部层级与条件式项目筛选

针对 `src/modules/bots/SidebarBotsList.tsx` 移动端首屏 5 层堆叠问题进行收口：

1. **条件式项目筛选下拉**：
   - 仅收集**实际拥有至少 1 个 Bot 的项目**构建选项（每项展示 `项目名` + 数量角标），首项为「全部项目（N）」。
   - **智能隐藏**：当有 Bot 的项目数 `<= 1` 且无已归档 Bot 时，整行筛选条直接不占空间（或仅在存在已归档 Bot 时保留极简切换图标）；多于 1 个项目时，渲染单个紧凑下拉按钮（替代会无限增长的平铺胶囊），右侧用紧凑按钮/勾选收纳「已归档」。
2. **消除双「新建」按钮视觉冲突**：
   - 保留清晰新建入口，将 Bots 列表顶部的通栏高饱和蓝按钮改为更紧凑的次级样式或与工具栏同行合并，避免与侧边栏右上角蓝色「新建项目」图标视觉打架。

### 5.2 Bot 会话行接通完整管理能力（删除 / 归档 / 重命名）

- **复用既有会话行组件**：在 `src/modules/sidebar/SidebarContent.tsx` 中向 `SidebarBotsList` 透传 `projectListProps` 里已有的会话操作回调（`onDeleteSession`、`onArchiveSession`、`onSaveEditingSession`、`onStartEditingSession`、`onCancelEditingSession`、`onSetSessionPinned` 等），Bot 展开后的会话列表直接复用 `SidebarSessionItem`（或共用 `SessionOptions` 菜单）：
  - 移动端：会话行右侧展示 `···` 按钮，点击拉起统一底部操作表（重命名 / 归档 / 删除 / 复制 ID）；
  - 桌面端：hover 显示操作菜单，支持行内重命名、归档与删除确认弹窗。
- **状态联动**：删除或归档 Bot 绑定会话后，自动派发 `dispatchBotsChanged(botId)` 并刷新侧边栏项目会话列表；若删除的是当前打开的会话，自动清空选中态与普通会话保持一致。

### 5.3 修复会话标题撞名与信封泄露

1. **修复新对话全叫「阿菲」**：
   - `server/modules/bots/bots.service.ts:489` 中 `openOrCreateBotSession` 创建新空会话时，不再把 `bot.name` 强塞进 `custom_name` / `initialMessage` 造成所有会话同名。改为留空或使用本地化默认占位（前端渲染「新对话」+ 相对时间），待用户发出第一条真实消息后由各引擎/服务端按真实用户输入生成标题。
2. **修复 ZCode 标题出现「CloudCLI 机器人阿菲上下文问候」**：
   - **根因**：ZCode 引擎的 LLM 标题生成器读取首轮消息时，将 `[CloudCLI Bot Context] ...` 英文信封内容翻译汇总进了 `title_source = 'generated'` 的标题，绕过了正则前缀剥离。
   - **双层修复**：
     - **信封层（`server/modules/bots/bot-context.service.ts`）**：在交互首轮信封末尾补充精简指令，要求会话标题/摘要仅基于用户输入正文，不要提及本段上下文元数据。
     - **同步层（`server/modules/providers/list/zcode/zcode-session-synchronizer.provider.ts` + `server/modules/bots/`）**：当会话已绑定 `bot_id` 且用户首轮真实输入（剥离信封后）已存在时，若引擎 `generated` 标题命中信封泄露特征（如包含 `CloudCLI` + `上下文`/`Bot Context`/`机器人` 等）或首轮已有干净首句摘要，则拒绝用污染标题覆盖 `sessions.custom_name` / 同步标题，保留基于真实用户首句的干净标题。

---

## 6. 模块四：Bot 权限模型与输入框对齐

### 6.1 问题本质与新权限契约

现状之所以出现「输入框选了放行所有，却仍连弹 7 次审批」，是因为 `bots-runtime.service.ts:310` 把 **Bot 无人值守安全上限** 错误地套用在了 **人工在场的交互式回合** 上，并且没有把钳制结果反映到 UI。

新契约将权限拆分为清晰的两条轨道：

| 运行来源（`BotRunSource`） | 实际生效权限计算规则 | 安全性保障 |
| :--- | :--- | :--- |
| **`interactive`（人工在场交互回合）** | **直接采用输入框当前选中的 `input.permissionMode`**（校验目标 provider 支持即可），不再被 `bot.permissionMode` 静默钳制；首次开新会话时，初始权限默认继承 `bot.permissionMode` | 用户本人正在界面交互并显式切换了输入框权限档位，与普通会话完全一致；若期间派发编排 Worker，`resolveCoordinatorWorkerPermission` 仍以该会话当前权限为上限校验 |
| **`scheduled` / `callback`（定时任务 / 编排回调 / 自动轮转）** | **继续严格执行 `clampPermissionModeToBotCeiling(provider, requested, bot.permissionMode)`** | 无人值守路径绝不可隐式提权至 `bypassPermissions`，必须经 Bot 配置中显式勾选 `allowUnattendedElevation` 授权 |

### 6.2 具体代码改造点

1. **后端运行时（`server/modules/bots/bots-runtime.service.ts`）**：
   - `prepareSessionTurn` 中：
     - 当 `input.source === 'interactive'` 时：校验 `input.permissionMode` 属于目标 provider 的 `capabilities.permissionModes`（无效则回退 `bot.permissionMode`），**直接透传**作为 `effectivePermissionMode`，不调用 `clampPermissionModeToBotCeiling`。
     - 当 `input.source === 'scheduled' || input.source === 'callback'` 时：保持 `clampPermissionModeToBotCeiling` 不变。
   - `scheduledJobBotHook.createBoundBotSession`：继续保持 `clampPermissionModeToBotCeiling` 不变。
2. **前后端同步与 UI 清晰化**：
   - **输入框切换即持久**：确认 Bot 绑定会话在 `ChatInterface` / `useChatProviderState` 切换 `ComposerPermissionMenu` 权限时，与普通会话一致同步更新当前 `session.permission_mode`。
   - **`BotSessionBar.tsx`**：顶栏展示的权限信息改为反映**当前会话实际生效权限**（当与 Bot 定时上限不同时，可在 tooltip 说明“当前对话：放行所有 · 定时任务上限：默认审批”），避免顶栏显示「默认审批」而底部显示「放行所有」的自相矛盾。
   - **`BotFormModal.tsx` 文案**：将「权限上限」标签调整为**「默认与无人值守权限」**，辅助说明明确写出：“新对话默认采用此权限（交互时可在输入框随时切换）；定时任务与自动唤醒不会超过此权限。”

---

## 7. 模块五：全仓受管 MCP 工具元数据与前端展示/审批卡统一升级

解决用户看不到可读工具名、看不懂用途描述、审批卡裸露 `mcp__server__tool` 的问题，从**协议层（服务端）**与**展示层（前端）**双管齐下。

### 7.1 协议层：补齐 4 套受管 MCP 的 `title`、`annotations` 与结构化描述

MCP 协议（`@modelcontextprotocol/sdk` v1.32.2 已原生支持）为每个工具定义了面向客户端与用户的标准元数据：
- `title`：人类可读的短名称（如 `写入长期记忆` / `派发执行任务` / `创建定时任务` / `打开网页`）；
- `description`：清晰、简洁、面向模型与人的用途说明；
- `annotations`：标准行为提示（`title`、`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`），便于引擎客户端判断只读安全工具与风险工具。

#### 改动清单

1. **升级 `server/shared/mcp-stdio.ts`**：
   - 扩展 `McpToolDefinition` 类型，新增可选 `title?: string` 与 `annotations`；
   - `initialize` 维持 `protocolVersion: '2024-11-05'` 以确保对既有客户端与桥接单测向后兼容，`tools/list` 正常透传 `title` 与 `annotations`。
2. **补齐全部 4 套受管 MCP Server 的工具元数据**：
   - **`cloudcli-bot`**（`server/modules/bots/bots-mcp.routes.ts`，4 + 1 个工具）：
     - `bot_state_get`：`title: '读取工作台与状态'`，`readOnlyHint: true`
     - `bot_state_patch`：`title: '更新工作台状态'`，`idempotentHint: true`
     - `bot_memory_recall`：`title: '检索 Bot 记忆'`，`readOnlyHint: true`
     - `bot_memory_retain`：`title: '写入 Bot 记忆'`，`idempotentHint: true`
     - `bot_profile_propose`（新增）：`title: '提交人设提案'`，`readOnlyHint: true`
   - **`cloudcli-execution`**（`server/modules/execution/execution.routes.ts`，9 个工具）：
     - `task_capabilities`（查询编排能力，`readOnlyHint: true`）、`task_dispatch`（派发编排任务）、`task_batch_seal`（封存任务批次）、`task_continue`（续跑返工任务）、`task_get`（查询任务详情，`readOnlyHint: true`）、`task_list`（列出编排任务，`readOnlyHint: true`）、`task_cancel`（取消编排任务）、`task_merge`（合并任务分支）、`task_cleanup`（清理任务工作树，`destructiveHint: true`）。
   - **`cloudcli-scheduled-tasks`**（`server/modules/scheduled-jobs/scheduled-jobs-mcp.ts`，6 个工具）：
     - `create_scheduled_task`（创建定时任务）、`list_scheduled_tasks`（查看定时任务，`readOnlyHint: true`）、`update_scheduled_task`（更新定时任务）、`delete_scheduled_task`（删除定时任务，`destructiveHint: true`）、`run_scheduled_task_now`（立即运行定时任务）、`get_scheduled_task_runs`（查看任务运行记录，`readOnlyHint: true`）。
   - **`cloudcli-browser`**（`server/modules/browser-use/browser-use-mcp.ts`，14 个工具）：
     - `browser_create_session`（创建浏览器会话）、`browser_list_sessions`（查看浏览器会话，`readOnlyHint: true`）、`browser_snapshot`（获取页面快照，`readOnlyHint: true`）、`browser_take_screenshot`（截取页面截图，`readOnlyHint: true`）、`browser_navigate`（打开网页）、`browser_click`（点击页面元素）、`browser_type`（输入文本）、`browser_fill_form`（填写表单）、`browser_press_key`（按下键盘按键）、`browser_select_option`（选择下拉选项）、`browser_upload_file`（上传本地文件）、`browser_wait_for`（等待页面状态，`readOnlyHint: true`）、`browser_tabs`（管理浏览器标签页）、`browser_close_session`（关闭浏览器会话）。

### 7.2 展示层：前端统一受管 MCP 工具目录、语义摘要与审批卡重构

由于各 CLI 引擎（Claude / ZCode / Codex / Antigravity）在消息流与权限事件中只回传 `toolName`（如 `mcp__cloudcli-bot__bot_memory_retain`）和 `toolInput`，并不透传 MCP `tools/list` 的 `title` / `description`，前端必须拥有权威的受管 MCP 展示层解析器，同时对第三方未知 MCP 也提供优雅降级。

1. **新增前端受管 MCP 展示注册表：`src/modules/chat/tools/configs/managedMcpTools.ts`**
   - 统一解析 `mcp__<server>__<tool>`（同时兼容不带前缀的短名 fallback）：
     ```ts
     type ManagedMcpToolMeta = {
       server: 'cloudcli-bot' | 'cloudcli-execution' | 'cloudcli-scheduled-tasks' | 'cloudcli-browser';
       tool: string;
       serverLabelKey: string;       // i18n: 如「Bot 记忆」「任务编排」「定时任务」「遥控浏览器」
       titleKey: string;             // i18n: 如「写入 Bot 记忆」
       descriptionKey: string;       // i18n: 一句白话说明，用于审批卡与详情副标题
       riskLevel?: 'read' | 'write' | 'destructive';
       summarizeInput?: (input: Record<string, unknown>) => string;
     };
     ```
   - **语义入参摘要器（彻底告别 `category, content, evide...`）**：
     - `bot_memory_retain`：提取 `[tier/category] + content 前 48 字`，例如 `[偏好] 移动端优先通过对话生成配置`；
     - `bot_memory_recall`：提取 `query`（为空则显示「拉取最近记忆」）；
     - `bot_state_patch`：汇总变更项，如 `更新 2 条主线目标 · 1 条阻塞`；
     - `task_dispatch`：提取批量任务数或 `provider + prompt 摘要`；
     - `create_scheduled_task`：提取 `name` + `cron / runAt`；
     - `browser_navigate` / `browser_click` / `browser_type`：提取 `url` / `text || selector` / 输入内容摘要；
     - **通用兜底（`summarizeToolInput` 同步增强）**：在 `DESCRIPTIVE_INPUT_KEYS` 中补充 `'content'`, `'title'`, `'message'`, `'reason'`, `'taskId'`，让第三方 MCP 工具也能优先展示语义值而不是字段名列表。
   - **第三方未知 MCP 友好格式化**：对不在内置 4 套受管列表中的 `mcp__<server>__<tool>`，将 `snake_case` / `kebab-case` 规范化为可读短语，并拆出 `server` 作为轻量来源徽章（如 `github · Create issue`）。

2. **三处展示面全部接入统一解析器**：
   - **时间线单行/折叠卡片（`ToolRenderer.tsx`）**：标题显示可读名称（如「写入 Bot 记忆」），右侧摘要显示语义内容，图标按所属受管服务区分色系或小徽章；hover/展开后的「原始参数」仍可查看底层 `mcp__...` 名称与完整 JSON，方便开发者排障。
   - **合并工具组（`ToolGroupContainer.tsx`）**：如连续 7 次记忆写入，展示为 `写入 Bot 记忆 x7 / [偏好] ...` 而非 `bot_memory_retain x7 / category, co...`。
   - **权限审批卡（`PermissionRequestsBanner.tsx`）**：
     - **彻底消除裸 ID 与英文硬编码**：全部接入 `chat` 三语 i18n（`需要确认操作` / `查看参数详情` / `拒绝` / `允许一次` / `允许并记住`）；
     - 标题区清晰展示：**可读工具名**（如「写入 Bot 记忆」）+ **来源标签**（如 `Bot 记忆`）+ **一句话用途说明**（如「向当前 Bot 的中长期记忆账本记录一条经验、决策或偏好」）；
     - 参数摘要区直接高亮一行核心语义预览（无需展开 JSON 就能判断安不安全），原始工具 ID（`mcp__cloudcli-bot__bot_memory_retain`）收进折叠的「查看参数详情」里。

---

## 8. 分批实施路线与验收清单

遵循「小步快跑、每批独立可验收、不破坏既有门禁」的原则，拆为 **4 个 Batch** 顺序落地（可在独立 worktree 依次推进并合并）：

| 批次 | 聚焦目标 | 主要改动范围 | 核心验收标准 |
| :--- | :--- | :--- | :--- |
| **Batch 1：权限对齐 + MCP 工具展示/审批卡全仓升级**（最高痛点优先） | 消除“放行所有仍狂弹审批”的阻断 Bug；让 4 套受管 MCP 在时间线和审批卡全部人类可读 | `server/modules/bots/bots-runtime.service.ts`、`server/shared/mcp-stdio.ts`、`server/modules/{bots,execution,scheduled-jobs,browser-use}/*mcp*`、`src/modules/chat/tools/configs/managedMcpTools.ts`、`ToolRenderer.tsx`、`ToolGroupContainer.tsx`、`PermissionRequestsBanner.tsx`、`BotSessionBar.tsx` + 三语 i18n | 1. Bot 会话在输入框切「放行所有」后，调用 `bot_memory_retain` 等工具不再弹审批；定时唤醒路径仍受 Bot 上限钳制（单测覆盖）；<br>2. 时间线、合并组与审批卡展示中文可读名、用途描述和语义摘要，不裸露 `mcp__...` 与键名列表；<br>3. 4 套 MCP `tools/list` 均返回规范 `title` 与 `annotations` |
| **Batch 2：侧边栏 Bots 整理 + 会话管理 + 中文 slug 与标题修复** | 让 Bots 侧边栏干净好用、会话可删可改名、消灭中文 slug 报错与标题污染 | `src/modules/bots/SidebarBotsList.tsx`、`src/modules/sidebar/SidebarContent.tsx`、`server/modules/bots/bots.service.ts`、`bot-context.service.ts`、`zcode-session-synchronizer.provider.ts` | 1. 仅 1 个项目有 Bot 时隐藏筛选栏；多项目时以下拉框展示有 Bot 的项目；<br>2. Bot 下会话支持移动端/桌面端删除、归档、重命名；<br>3. 纯中文名留空 slug 可正常创建；<br>4. 新建对话不再撞名「阿菲」，ZCode 标题不再泄露 `CloudCLI 机器人...上下文` |
| **Batch 3：共享模型选择器 + 极速创建 Bot + 就地新建工作目录** | 重写创建/编辑弹窗，消灭原生路径下拉和 3 个割裂模型表单 | `src/shared/hooks/useProviderModelCatalog.ts`、`src/shared/ui/UnifiedModelPicker.tsx`、`src/modules/chat/transcript/ProviderSelectionEmptyState.tsx`、`src/modules/bots/BotFormModal.tsx`、`server/modules/projects/projects.routes.ts` | 1. 工作目录选择器不显示绝对路径，支持弹窗内直接输入目录名新建工作目录并自动注册项目；<br>2. 零项目时也可直接点击「新建 Bot」；<br>3. 模型与推理深度复用统一多 Provider 选择器 + 条件胶囊，自动过滤非 Coordinator 引擎；<br>4. 创建首屏仅需名称/目录/模型三项，创建后自动进入首条对话 |
| **Batch 4：对话式人设建档 + 短期工作台状态看板** | 彻底告别手机手写长文，跑通“聊出来人设 + AI 维护工作台” | `server/modules/bots/bots-mcp.routes.ts`、`bot-context.service.ts`、`src/modules/bots/BotMemoryPanel.tsx`、`src/modules/bots/BotProfileProposalCard.tsx`、`src/modules/chat/`、`src/index.css` | 1. 空人设 Bot 进入首轮显示轻量引导态；模型调用 `bot_profile_propose` 渲染人设提案卡，点击「应用」落盘且未确认前绝不自动改写 DB；<br>2. 工作台默认只读看板，支持单项勾选完成/解除阻塞；<br>3. 2048B 进度条平时弱化收起，iOS 暗黑模式编辑态 `textarea` 无白底闪烁 |
| **Batch 5：去程序员术语 + 默认权限/顶栏按钮/提案卡收起/自动维护修复** | 消除真实使用中的 5 项体验断层：去 L0~L3 黑话、默认 `acceptEdits`、顶栏按钮伪选中、提案卡确认后收起并清阻塞、Agent 自动维护短期工作台 | `server/modules/database/{schema.ts,repositories/bots.db.ts}`、`server/modules/bots/{bots.service.ts,bot-context.service.ts,bots-mcp.routes.ts}`、`src/modules/bots/{BotFormModal.tsx,BotSessionBar.tsx,BotProfileProposalCard.tsx,BotMemoryPanel.tsx}`、`src/modules/chat/tools/configs/managedMcpTools.ts` + 三语 i18n | 1. 前后端可见文案与模型注入提示词全量移除 `L0/L1/L2/L3`，统一为「角色人设与工作规范 / 短期工作台 / 中期记录 / 长期记忆」；<br>2. 新建 Bot 默认权限改为 `acceptEdits`（自动接受编辑）；<br>3. `BotSessionBar` 的「工作台与记忆」按钮未展开时改为 `ghost` 样式，消除默认伪选中；<br>4. `BotProfileProposalCard` 确认后持久化已应用态（结合 `localStorage` 与线上 `bot.soulPrompt` 比对）并自动折叠为单行回执条，后端更新人设时自动清理关联的待确认草案阻塞项；<br>5. 交互会话系统指令补齐自动调用 `bot_state_patch` 维护主线目标与阻塞的规则，面板撤掉大号蓝色手动整理按钮，降级为次级轻量同步动作 |

### 8.1 通用验证门禁（每个 Batch 合并前必过）

- 后端测试：`npm test`（重点覆盖 `server/modules/bots/tests/`、`server/modules/execution/tests/`、`server/modules/scheduled-jobs/tests/`、`server/modules/browser-use/tests/`）
- 前端测试：`npm run test:client`（覆盖 `src/modules/bots/tests/`、`src/modules/chat/tests/`、`src/modules/sidebar/tests/`）
- 静态门禁：`npm run typecheck`、`npm run lint`、`npm run build`
- 移动端实机/视口验收：在 390px 宽暗黑模式下走通「新建工作目录并建 Bot → 对话生成人设并审批应用 → 切放行所有连续写记忆 → 在工作台看板一键整理 → 侧边栏删除多余会话」全流程。

---

## 9. 风险与回滚策略

- **交互式权限放开的安全边界**：仅放开人工在场的 `source === 'interactive'` 回合使其与普通会话对齐；`scheduled`、`callback` 与自动轮转路径继续强执行 `clampPermissionModeToBotCeiling`，并保留单测锁死防止回归。
- **跨 Provider 模型选择器共享重构**：Batch 3 抽离 `UnifiedModelPicker` 时，保持 `ProviderSelectionEmptyState` 的既有测试（`customModelsOnly.test.tsx` 等）100% 原样通过，避免影响普通聊天空态。
- **`bot_profile_propose` 与引擎兼容性**：提案工具为纯 JSON 返回的标准 MCP 工具，不依赖任何单一引擎专有 UI 协议；若未加载专用卡片渲染器，仍会通过受管 MCP 展示层优雅降级为可读折叠卡片，不会导致消息流异常。
- **独立回滚**：4 个 Batch 各自闭环，无破坏性数据库 schema 变更（不新增表、不改既有列约束），任意批次均可独立回退。
