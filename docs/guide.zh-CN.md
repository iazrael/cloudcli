# CloudCLI 使用指南

> 基准：7eb37544 / 2026-12-31 · [English](guide.md) | 简体中文

## 多代理编排

一个需求涉及多个模块时，可以让一个会话负责分工和汇总。先在 **设置 → 多代理编排** 打开开关，再用支持总控的引擎新建会话。

在 Git 项目里可以这样下达任务：

> 给 Atlas 加上邮箱验证码登录。先约定接口，再让 Claude Code 做登录页、Codex 做验证码校验、ZCode 补过期和重复提交测试。每个任务用独立的 Git 工作树。完成后汇总测试结果和改动，等我确认再合并。

总控会话输入框上方的任务列表会显示各 Agent 的模型、推理强度、状态和耗时。你可以打开执行会话补充要求，或在 **任务中心 → 编排任务** 查看其他项目的进度。

独立工作树让各个任务分别修改自己的文件。执行任务的 Agent 继承总控权限，工作树本身不提供系统级隔离。

## 工作区 Bot 与长期记忆

在侧栏选择 **Bots → 新建 Bot**，给项目建一个维护助手。和它商量好职责后，把角色设定写进工作区的 `.bot/AGENTS.md`（与项目根 `AGENTS.md` 分离，Bot 不会改写项目根 `AGENTS.md`）。

![Atlas 维护助手的工作台](screenshots/bot-workbench.png)

打开 **工作台与记忆**，把「邮件服务恢复后再跑一次登录回归」这类事项交给 Bot。开启 **自主复查** 后（需同时开启全局定时任务），Bot 会按约定时间检查进展。要调整计划或停止跟进，把议程项引用到输入框告诉它即可。

**一个工作目录只能绑定一个 Bot。** 归档会停用关联的定时任务并保留目录绑定；永久删除后才能在原目录创建新的 Bot。

### 长期记忆

切到 **长期记忆**，可搜索之前的决定、偏好和经验，也能把过期记录标为失效。

![在新会话中检索长期记忆](screenshots/bot-memory.png)

Bot 会在会话空闲、上下文压缩等时机自动整理记忆，你也可以直接编辑工作区的 `.bot/MEMORY.md`。默认可用本地全文检索；在 **设置 → Bots**（「后台模型 / 检索与知识库」双子页）里可配置全局默认后台引擎以及按动作覆盖（`consolidation` / `dream` / `agenda_check` / `title_generation`，单 Bot 自主复查模型亦可在 Bot 设置中覆盖），或在「检索与知识库」接入兼容 OpenAI 的 Embedding 服务启用混合向量检索（启用后，待向量化的记忆、笔记和查询文本会发给你配置的服务），并查看或测试只读 QMD 外部知识库（`CLOUDCLI_BOT_QMD_URL`）。

- **梦境整理、候选观察池与专题笔记**：可在 **长期记忆** 面板点击「立即做梦」，或在 Bot **配置 → 自动化与记忆** 开启定时梦境（默认 `04:00–06:00` 窗口，空闲 ≥30 分钟且过冷却期触发）。常规推断会先进入候选观察池（`.bot/memory-candidates.json`，跨会话复现 2 次自动晋升，也可手动晋升或忽略）；梦境会归并重复事实、把长主题拆成 `.bot/knowledge/<slug>.md` 专题笔记（最多 12 篇）、将超出高水位的冷记忆归档到 `.bot/knowledge/memory-archive.md`，高危变更暂存提案等待审阅确认，落盘前自动保留 5 份回滚备份，单条记忆操作也支持按 `opId` 撤销。
- **动态时间线**：打开 **工作台与记忆 → 动态**，可按梦境、增量整理、自主复查、定时任务和冷归档筛选查看全部后台记录与变更明细，并一键跳回来源会话。

## 在 Slack 里和 Bot 私聊

离开电脑后，可以在 Slack 里继续和工作区 Bot 协作。Bot 共用同一个工作区与长期记忆，私聊默认延续上次会话；你可以在 Slack 看回复预览，回到 CloudCLI 查看工具调用和处理审批。

<p align="center">
  <img src="screenshots/slack-dm.png" width="300" alt="Slack 私聊示意图">
</p>

### 接入步骤

1. 在 Slack App 开启 Socket Mode，订阅私聊消息事件 `message.im`；如需在 Slack 私聊向 Bot 发送图片或文件还需授予 `files:read` 权限（Bot 主动发文件需 `files:write`），安装到工作区并准备好 Bot Token 和 App-Level Token。
2. 在 CloudCLI 编辑已有 Bot，打开 **IM 连接 → 新建 Slack 连接**，填入凭据或环境变量引用（如 `env:SLACK_BOT_TOKEN`、`env:SLACK_APP_TOKEN`），测试并保存。
3. 把自己的 **Slack 用户 ID** 加入授权白名单，确认连接已启用，再给应用发私信。未授权账号默认无法使用 Bot。

![IM 连接设置](screenshots/bot-im.png)

**Slack 与微信私聊通用指令**（均兼容 `!` 和 `/` 前缀）：
- 控制命令：`help`（查看指令）、`skills`（查看可用 Skills）、`status`（查看状态与待补充附件批次数）、`stop`（停止当前任务）、`new`（开启新会话，保留长期记忆）、`clear`（清空当前上下文）。
- 引擎原生命令：`compact`（压缩上下文）、`btw`（旁问，不打断主对话）。
- 扩展命令：支持已安装的 Skills 与自定义 Markdown 命令（`.claude/commands/*.md` / `~/.claude/commands/*.md`）。网页端专用命令（`config` / `memory` / `models` / `cost`）会直接提示回网页端操作。

**渠道独立模型与跨引擎轮转**：在单个 Slack 或微信连接卡片中，可选择「跟随 Bot 默认」或指定「渠道专属模型」（支持全部 5 家 Bot 协调引擎、模型与推理强度）。同引擎切换原地生效；跨引擎切换会自动将旧会话沉淀到 `.bot/episodes/`，再按新引擎开新会话继续。

**消息合并、阶段感知打断与审批脱敏**：连发普通消息先经过 3 秒短防抖（首条起最多 8 秒）再按批合并；命令不参与合并并立即冲刷前文。Bot 尚未进入工具/审批/进度/出件阶段时，新消息会静默打断旧思考并接续；已进入执行阶段时新消息留在队列，并发送一次轻提示。单独发文件或图片而未附说明时，会挂起等待你的后续指令（5 分钟提醒一次，7 天有效）。远程触发审批通知时，命令/参数摘要会先按固定规则为常见凭据写法打码再截断到 160 字（无法保证认出所有敏感写法）。

> 从 Git 仓库运行时，需为服务进程设置 `CLOUDCLI_ENABLE_IM=1` 才会自动连接（任意安装模式下也可设 `CLOUDCLI_DISABLE_IM=1` 强制禁用自动连接）。新连接默认跟随 Bot，已有连接保留原设置。在 Bot 的「IM 连接」中可调低「远程权限上限」。跟随免审批 Bot 时，微信或 Slack 消息可免审批执行命令。Codex 的 `acceptEdits` 模式允许在工作区内自动执行命令，不会逐条弹出审批。

## 定时任务

在 **设置 → 定时任务** 启用定时任务，从侧栏进入 **任务中心**。支持单次或 Cron 循环执行，每条运行记录都可追溯结果并跳转到关联会话。

![任务中心](screenshots/tasks-hub.png)

- **复用会话**：适合每天跟进同一件事，支持按需定期轮换。
- **每次新建**：适合从干净上下文开始，可单独选模型和推理强度。

新建或编辑任务会切到面板内的独立二级视图（返回后恢复列表滚动位置），运行历史在每张任务卡片底部内联展开。

## 检查改动与手机接手

在 **源代码管理** 逐行看 diff 并暂存/提交/放弃改动，在 **文件** 编辑代码、**终端** 跑测试（初次打开需点击「连接终端」手动启动 PTY，断线后点「在 Shell 中继续」恢复），或用工作区内置浏览器核对页面。Markdown 预览支持渲染 YAML 文章头（标题、来源、发布时间、标签与可展开的原始 YAML），独立成段的 HTTPS MP4 链接提供按需播放并保留原链接。

![Git 差异视图](screenshots/git-diff.png)

### 手机 PWA 与远程 localhost 预览

让手机通过可信网络访问 CloudCLI，在浏览器打开地址或添加到主屏幕即可。快速开始默认仅监听本机，跨设备使用需调整 `HOST` 或配反向代理。聊天输入框紧凑态最高为移动端 3 行、桌面端 6 行，超过 2 行后出现全屏编辑按钮。

远程打开聊天中的 localhost 预览建议配置独立 HTTPS 主机名：

- `CLOUDCLI_PUBLIC_URL=https://app.example.com`
- `CLOUDCLI_PREVIEW_ORIGIN=https://preview.example.com`
- `CLOUDCLI_PREVIEW_PORT=3032`

只有一个主机名时，可改用另一个 HTTPS 端口，例如 `CLOUDCLI_PREVIEW_ORIGIN=https://app.example.com:8444`。仅当该主机名下所有 HTTPS 服务都可信时才这样配置。Cookie 不区分端口，其他服务会收到预览 Cookie，预览页发请求也可能带上其他服务的 Cookie。

将主站和预览域分别反代到实际主站端口和回环 `3032`，并保留 `Host` 头。配置无效时只禁用预览；安全边界详见[系统全景](core/overview.md#认证与安全边界)。

| 看执行进度 | 确认工具请求 | 读测试结果 |
| :---: | :---: | :---: |
| ![手机任务进度](screenshots/mobile-tasks.png) | ![手机工具审批](screenshots/mobile-permissions.png) | ![手机查看测试结果](screenshots/mobile-chat.png) |

## 引擎接入

- **Codex**：已内置 CLI，准备好 `~/.codex` 登录凭据或 API Key 即可。
- **Claude Code**：安装 `claude` 并登录，或配置 API Key / `CLAUDE_CODE_OAUTH_TOKEN`。
- **ZCode**：可使用桌面应用或独立 CLI。
- **Antigravity / OpenCode**：在运行 CloudCLI 的机器上安装并登录 `agy` 或 `opencode` v2。

**以前用过 Cursor Agent？** 已入库会话可从原入口只读查看，原生记录需仍在磁盘上。不再支持用 Cursor 新建或继续聊天；需要继续工作时请另选引擎新建会话，旧对话不会自动转换。桌面端 Cursor 编辑器入口也已移除；普通 Shell 和 VS Code 入口继续保留。

<details>
<summary>查看模型选择、权限设置和单引擎对话截图</summary>

| 选择模型 | 设置引擎权限 |
| :---: | :---: |
| ![模型选择](screenshots/providers.png) | ![权限模式](screenshots/settings-permissions.png) |

![单引擎对话](screenshots/main-chat.png)

</details>

## 配置与数据备份

| 环境变量 | 说明 | 默认值 |
| --- | --- | --- |
| `HOST` / `SERVER_PORT` | 监听地址与端口 | `0.0.0.0` / `3001` |
| `WORKSPACES_ROOTS` | 工作区根目录（Linux/macOS 用 `:`、Windows 用 `;` 分隔，兼容 `WORKSPACES_ROOT`；显式配置后允许项目内软链目录读写） | 用户主目录 |
| `CLOUDCLI_EXTRA_READ_ROOTS` | 聊天文件链接及项目内软链目录的额外只读目录（按系统分隔符：POSIX `:`、Windows `;`） | — |
| `DATABASE_PATH` | SQLite 数据库路径（同一库仅允许单实例） | npm 安装：`~/.cloudcli/auth.db`；Git 源码默认隔离：`<仓库根>/.dev-runtime/auth.db` |
| `CLOUDCLI_DATA_DIR` / `CLOUDCLI_DEV_SHARED_HOME` | 数据目录覆盖；Git 源码默认隔离数据与引擎目录至 `.dev-runtime/`，设 `CLOUDCLI_DEV_SHARED_HOME=1` 可复用宿主机 `~/.cloudcli/` 与引擎目录 | — |
| `CLAUDE_CLI_PATH` / `CODEX_CLI_PATH` | 指定引擎 CLI 路径 | 自动查找 / 内置 |

在 **设置 → API 和令牌** 中，API Key 与 GitHub Token 使用开关切换启用/停用状态。激活中的凭证会隐藏删除按钮，需先关闭开关停用后再删除；变更后的列表刷新期间会保持原列表挂载，避免界面闪烁。

### 备份哪些数据

- 应用数据：`~/.cloudcli/`（数据库、附件、任务产物）。
- 各引擎保管自己的原始会话；项目内的 Bot 数据需一并备份：

| 工作区文件 | 内容 |
| --- | --- |
| `.bot/AGENTS.md` | Bot 的角色设定和运行守则（与项目根 `AGENTS.md` 分离，不改写项目根文件） |
| `.bot/MEMORY.md` | 可手动编辑的长期记忆 |
| `.bot/`（其余文件） | 工作台导出快照（`STATE.md`）、专题笔记与冷归档（`knowledge/`）、记忆账本与候选池、阶段记录、梦境备份与可重建索引（`.bot/` 已自动加入本地 Git 排除规则） |

## 开发与桌面端

```bash
npm run dev           # Vite 5173 + 服务端 3001
npm run test:client   # 前端测试
npm test              # 后端测试
npm run typecheck
npm run lint
```

Git 源码检出默认将数据与各引擎目录隔离在 `<仓库根>/.dev-runtime/`，与生产实例同时运行时只需区分端口；若设置了 `CLOUDCLI_DEV_SHARED_HOME=1`，请另行指定独立的 `DATABASE_PATH`。已安装 `cloudcli` 命令时可用 `cloudcli status` 查看配置和数据位置。

Electron 桌面端先启动 Vite，再运行 `npm run desktop:dev`。macOS 和 Windows 打包命令分别为 `npm run desktop:dist:mac` 和 `npm run desktop:dist:win`。

### 在 IM 对话里接收 Bot 生成的文件

在微信或 Slack 里直接告诉 Bot 要发送什么。支持会话 MCP 的引擎可以从当前项目发送图片、文件、音频和视频。Slack 支持 PNG、JPEG、GIF 图片块，微信支持 PNG、JPEG、WebP 图片和 MP4 视频。两个渠道都以音频附件发送语音，Slack 以附件发送本地视频。微信单件最多 8 MiB，Slack 单件最多 20 MiB，每轮最多 8 件、合计 32 MiB。Slack 应用发送附件需要 `files:write`，可让 Bot 查询当前授权；缺少权限时会收到文字提示。Slack 私聊也支持直接向 Bot 发送图片或文件（需 Slack App 授予 `files:read`，单件上限 20 MiB、单批上限 32 MiB、单条消息最多 20 个附件；仅发文件未附说明时会暂存等待后续指令）。网页续聊不能通过这些工具向 IM 发消息。

### 可选：用微信私聊工作区 Bot（开发预览）

进入工作区 Bot 的 **IM 连接 → 微信**，用自己的微信扫码；有 PIN 时在同一面板填写，再确认绑定。可以连续发文字、图片、文件和语音。例如，先发报错截图和日志，再说「找出原因，把报告发给我」。通常在最后一条消息 3 秒后一起处理，最多等 8 秒，满 10 条提前处理。能否看图取决于模型，语音需要微信转写或本机识别。已支持与 Slack 相同的 `/`、`!` 私聊斜杠命令；暂不支持群聊。不是所有微信账号都一定具备 iLink 接入资格。

回复按段落、行和句子分条发送（目标 200～600 字，单条最多 1000 个字素）；遇到工具或审批屏障时也会提前发出已定稿的进度段。Markdown 超过 4000 个字符时发送开头预览（上限 960 字素）和完整的 `message.md`。完整回复文件与主动发送的附件分开计算。

同一个微信账号不要同时连接不同电脑或独立数据库；本机的独占锁不跨部署共享。

标准安装会一并安装已公开发布的 `@azrael/chat-adapter-weixin@0.4.0-beta.1`，无需手动安装；只有使用微信时才加载。包缺失或损坏只会使微信不可用，不影响 Slack。已用公开包离线测试，尚未验证真实手机收到消息。若界面提示授权失效，请在原连接重新扫码；如果发送标成待核对，先在手机检查，再决定是否放弃该次出件。不要提交扫码内容、PIN、凭证文件或完整 IM 数据库。

### 本机语音输入（流式 ASR）

在 **设置 → 语音** 打开主开关启用本机识别模型。默认模型为 **X-ASR 480ms**（压缩包约 **134 MB**，解压后约 169 MB），默认关闭，不需要独立语音服务或 API Key。模型下拉可切换 6 款固定模型：`Zipformer`、`X-ASR 160ms / 480ms / 960ms`、`Paraformer INT8（中英）` 与 `Paraformer INT8（普通话/粤语/英语）`，另可按需开启 **CT-Transformer** 标点恢复（约 64.7 MB）。下载权重仅读取显式代理环境变量（`HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`），不读取 macOS 系统代理。模型和输入音频都在你的 CloudCLI 主机处理。第一批已验证宿主是 Apple Silicon Mac；其他平台即使支持文字聊天也不表示能运行这个原生模型。手机用 HTTPS 访问已配置的主机并允许麦克风；反向代理需透传同源 WebSocket。

打开可交互的会话，轻点麦克风开始、再点结束；也可以按住说，松手结束。**结束即发送**，不是听写到草稿；请用取消放弃。松手时会把输入框里已有的文字草稿和本次已上传附件与识别结果**合并为一条消息发出**（受理且输入框未被继续编辑时清空原草稿和本次附件；取消、失败或录音未获受理时保留草稿）。输入区上方/镜像层实时显示临时字幕，自然停顿不等于发送。连接不明时先查回执和会话历史，不要照着字幕重复发送。

离线管理员可按设置页显示的导入目录与文件清单手动放入校验文件并点击“导入”（Zipformer 为 4 个 int8 文件 + `tokens.txt`；X-ASR 含非 int8 的 `decoder.onnx`；Paraformer 仅有 `encoder.int8.onnx`、`decoder.int8.onnx` 与 `tokens.txt`，无 joiner；标点模型为单个 `model.int8.onnx`）。不要解压不可信归档或改成自己的模型 URL。停用只关闭识别；删除缓存后再启用需重新安装。**旧的一次上传转写接口和 STT 模型字段已移除，不向第三方回退。** 缓存旧 PWA 时请刷新。原有手动朗读和 TTS 配置保留，本期没有自动朗读回复。
