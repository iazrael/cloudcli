<p align="center">
  <img src="public/logo-128.png" width="64" height="64" alt="">
</p>
<h1 align="center">CloudCLI</h1>
<p align="center"><strong>你的私人 AI 开发工作台</strong></p>
<p align="center">自托管，支持六种编码引擎。多个 Agent 并行开发，Bot 记住项目决策，也能在 Slack 私聊里接着做。</p>
<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#多代理编排">编排</a> ·
  <a href="#工作区-bot">Bot</a> ·
  <a href="#在-slack-里和-bot-私聊">Slack</a> ·
  <a href="#引擎能力">引擎</a> ·
  <a href="https://github.com/iazrael/cloudcli/releases">版本</a>
</p>

![Claude 总控会话把 Atlas 的邮箱登录分给三个 Agent，输入框上方显示两个任务执行中、一个排队中](docs/screenshots/orchestration.png)

*图中由 Claude Code 实现页面，Codex 编写接口，ZCode 补回归测试。本文截图中的项目、对话和运行记录均为演示数据。*

## 快速开始

准备好 Git、Node.js 22 或更高版本，再[接入一个编码引擎](#引擎能力)。从源码启动本机服务只需要以下几步。

```bash
git clone https://github.com/iazrael/cloudcli.git
cd cloudcli
npm ci --include=dev
npm run build
HOST=127.0.0.1 npm run server
```

打开 [http://127.0.0.1:3001](http://127.0.0.1:3001)，首次访问时创建账号。点击侧栏的 **＋** 添加项目，选择 **新建会话**，挑一个引擎和模型就能开始。

Windows PowerShell 启动时把最后一行换成以下两行。

```powershell
$env:HOST = "127.0.0.1"
npm run server
```

## 多代理编排

一个需求涉及多个模块时，可以让一个会话负责分工和汇总。先在 **设置 → 多代理编排** 打开开关，再用[支持总控的引擎](#引擎能力)新建会话。比如，在一个 Git 项目里试试首图中的任务。

> 给 Atlas 加上邮箱验证码登录。先约定接口，再让 Claude Code 做登录页、Codex 做验证码校验、ZCode 补过期和重复提交测试。每个任务用独立的 Git 工作树。完成后汇总测试结果和改动，等我确认再合并。

总控会话输入框上方的任务列表会显示各个 Agent 的模型、推理强度、状态和耗时。你可以打开执行会话补充要求，或在 **任务中心 → 编排任务** 查看其他项目的进度。

独立工作树让各个任务分别修改自己的文件。执行任务的 Agent 继承总控权限，工作树本身不提供系统级隔离。

## 工作区 Bot

邮箱登录准备上线了，谁来跟进邮件延迟和回归测试？在侧栏选择 **Bots → 新建 Bot**，给项目建一个维护助手。你可以和它商量职责，确认后把角色设定写进项目的 `AGENTS.md`。

![Atlas 维护助手的工作台，左侧列出各项目的 Bot，右侧显示待拍板事项、进行中的目标和下次复查时间](docs/screenshots/bot-workbench.png)

打开 **工作台与记忆**，把「邮件服务恢复后再跑一次登录回归」交给 Bot。开启 **自主复查** 后，Bot 会在约定时间检查进展。要调整计划或停止跟进，可以把议程项引用到输入框，直接告诉它。自主复查需要同时开启全局定时任务。

**一个工作目录只能绑定一个 Bot。** 归档会停用关联的定时任务，并保留目录绑定。永久删除后才能在原目录创建新的 Bot。

### 新会话也能查到上次的决定

切到 **长期记忆**，能搜索之前的决定、偏好和经验，也能把过期的记录标为失效。

![在新会话中询问登录模块的约定，右侧记忆面板列出验证码有效期、移动端交互和回归用例](docs/screenshots/bot-memory.png)

Bot 会在会话空闲、上下文压缩等时机整理记忆。你也可以直接编辑工作区的 `MEMORY.md`。后续对话遇到相关问题时，Bot 会检索已有记录。

默认可用本地全文检索。在 **设置 → Bot 记忆** 里可以指定后台整理用的引擎和模型，或接入兼容 OpenAI 的 Embedding 服务。启用向量检索后，待向量化的记忆、笔记和查询文本会发给你配置的服务。

## 在 Slack 里和 Bot 私聊

离开电脑后，在 Slack 里问 Atlas 维护助手「今天的构建结果怎么样？」。Bot 使用同一个工作区和长期记忆，私聊默认延续上次的会话。你可以在 Slack 看回复预览，回到 CloudCLI 查看工具调用、处理审批。

<p align="center">
  <img src="docs/screenshots/slack-dm.png" width="300" alt="Slack 私聊示意图，演示用户查询构建结果，CloudCLI 用表情确认收到并回复测试摘要">
</p>

*Slack 界面根据实机截图脱敏重绘，头像、名称和对话均为虚构。*

### 接入 Slack

1. 在 Slack App 开启 Socket Mode，订阅私聊消息事件 `message.im`，将应用安装到工作区。准备好 Bot Token 和 App-Level Token。
2. 在 CloudCLI 编辑已有 Bot，打开 **IM 连接 → 新建 Slack 连接**。填入凭据或环境变量引用（如 `env:SLACK_BOT_TOKEN`、`env:SLACK_APP_TOKEN`），测试并保存。连接名称和 Workspace ID 可以留空。
3. 将自己的 **Slack 用户 ID** 加入授权白名单，确认连接已启用，再给应用发私信。未授权的账号默认无法使用 Bot。

![Atlas 维护助手的 IM 连接设置，显示 Slack 连接状态与用户授权](docs/screenshots/bot-im.png)

在私聊里发送 `!help` 查看指令，`!status` 查看运行状态，`!stop` 停止当前任务，`!new` 开始新会话。切换会话不会清空 Bot 的长期记忆。

> 从 Git 仓库运行时，需为服务进程设置 `CLOUDCLI_ENABLE_IM=1` 才会自动连接。建议先用 `default` 作为远程权限上限。Codex 的 `acceptEdits` 模式允许在工作区内自动执行命令，不会逐条弹出审批。

## 给项目安排例行工作

在 **设置 → 定时任务** 中启用定时任务，然后从侧栏进入 **任务中心**。任务可以只执行一次，也可以按 Cron 重复执行。每条运行记录都能帮你追踪执行结果，有关联会话时可以直接打开查看。

![任务中心列出早间巡检、登录回归测试和每周发布清单，下方展示巡检的运行历史](docs/screenshots/tasks-hub.png)

- **复用会话**适合每天跟进同一件事。可以绑定已有会话，也可以首次运行时自动创建，之后按需定期轮换。
- **每次新建**适合从干净的上下文开始，比如每周汇总发布清单。可以单独选模型和推理强度。

## 检查改动并交付

在 **源代码管理** 中展开文件，逐行查看改动，再决定暂存、提交或放弃哪些文件。切到 **文件** 可以直接编辑代码，切到 **终端** 可以重新跑测试。需要核对页面效果时，还能在工作区打开浏览器面板。

![Atlas 项目中登录表单的自动填充属性和验证码校验逻辑的 Git 差异](docs/screenshots/git-diff.png)

## 在手机上接手

让手机通过可信网络访问运行 CloudCLI 的机器，在浏览器中打开服务地址，也可以把 PWA 添加到主屏幕。上面的快速开始只监听本机，跨设备使用前需要[调整监听地址](#配置与数据)或配置反向代理。

远程打开聊天中的 localhost 预览需配置独立 HTTPS 主机名：`CLOUDCLI_PUBLIC_URL=https://app.example.com`、`CLOUDCLI_PREVIEW_ORIGIN=https://preview.example.com`、`CLOUDCLI_PREVIEW_PORT=3032`。将主站和预览域分别反代到实际主站端口和回环 3032，保留 Host。只有一个主机名时（如 Tailscale）可以只换 HTTPS 端口：`CLOUDCLI_PREVIEW_ORIGIN=https://app.example.com:8444`，但仅限该主机名上所有 HTTPS 服务都可信时：cookie 不分端口，其他端口的服务会收到预览会话 cookie，预览页也能带着它们的 cookie 发请求。配置无效时只禁用预览；[部署细节与安全边界](docs/core/overview.md#认证与安全边界)。

| 看执行进度 | 确认工具请求 | 读测试结果 |
| :---: | :---: | :---: |
| ![手机上查看三个 Agent 的任务状态](docs/screenshots/mobile-tasks.png) | ![手机上核对测试命令并选择拒绝或允许一次](docs/screenshots/mobile-permissions.png) | ![手机上阅读登录流程的测试结果](docs/screenshots/mobile-chat.png) |

## 引擎能力

六种引擎都能独立聊天。你可以在同一项目下切换不同引擎的会话，按需置顶、归档或重命名。**总控**负责分派任务和接收结果，**执行**表示能作为 Worker 接收任务。按需安装即可。

| 引擎 | 总控 | 执行 | Bot |
| --- | :---: | :---: | :---: |
| Claude Code | ✓ | ✓ | ✓ |
| Codex | ✓ | ✓ | ✓ |
| ZCode | ✓ | ✓ | ✓ |
| Antigravity | ✓ | ✓ | ✓ |
| OpenCode | — | ✓ | — |
| Cursor | — | — | — |

**如何接入**

- **Codex** 已内置 CLI，准备好 `~/.codex` 登录凭据或 API Key 即可。
- **Claude Code** 需要安装 `claude` 并登录，也可以配置 API Key 或 `CLAUDE_CODE_OAUTH_TOKEN`。
- **ZCode** 可以使用桌面应用或独立 CLI。
- **Antigravity**、**OpenCode** 和 **Cursor** 分别使用 `agy`、`opencode` v2 和 Cursor CLI。在运行 CloudCLI 的机器上安装并完成登录。

<details>
<summary>查看模型选择、权限设置和单引擎对话</summary>

新建会话时可以搜索模型。不同引擎提供的权限模式、推理强度和会话操作各有差异。

| 选择模型 | 设置引擎权限 |
| --- | --- |
| ![按供应商查找模型](docs/screenshots/providers.png) | ![Claude Code 的权限模式选项](docs/screenshots/settings-permissions.png) |

单个会话也能完成从编码到验证的工作。聊天支持流式输出、断线补发、消息排队和草稿；部分引擎还支持会话分支、运行中插话和 `/btw` 旁路提问。

![Codex 在单个会话中汇报登录页面的改动和验证结果](docs/screenshots/main-chat.png)

</details>

## 配置与数据

- **监听地址**由 `HOST` 和 `SERVER_PORT` 控制，默认是 `0.0.0.0:3001`。只在本机使用时，按快速开始设置 `HOST=127.0.0.1`。
- **工作区范围**由 `WORKSPACES_ROOTS` 指定，默认是用户主目录，兼容 `WORKSPACES_ROOT`。`CLOUDCLI_EXTRA_READ_ROOTS` 可以为聊天中的文件链接额外指定只读目录。
- **引擎路径**可通过 `CLAUDE_CLI_PATH` 和 `CODEX_CLI_PATH` 指定。默认自动查找 Claude CLI，使用内置的 Codex CLI。

### 备份哪些数据

CloudCLI 默认把数据库、附件和任务产物放在 `~/.cloudcli/`。`DATABASE_PATH` 可以更改数据库位置，默认是 `~/.cloudcli/auth.db`。同一个数据库文件只允许一个服务实例使用。

各引擎保管自己的原始会话。Bot 的角色和记忆保存在项目目录里，备份时记得一起保存下面的文件。

| 工作区文件 | 内容 |
| --- | --- |
| `AGENTS.md` | Bot 的角色设定和项目规范 |
| `MEMORY.md` | 可以手动编辑的长期记忆 |
| `.bot/` | 工作台状态、记忆账本、阶段记录、归档与可重建的索引 |

CloudCLI 会把 `.bot/` 加入仓库本地的 Git 排除规则。只备份 Git 提交会漏掉这些内容。

## 开发与部署

```bash
npm run dev           # Vite 5173 + 服务端 3001
npm run test:client   # 前端测试
npm test              # 后端测试
npm run typecheck
npm run lint
```

开发服务与生产服务同时运行时，使用不同的端口和 `DATABASE_PATH`。如果已经安装了 `cloudcli` 命令，可以用 `cloudcli status` 查看配置和数据位置。

Web、手机 PWA 和桌面端共用同一套界面，支持切换语言和深浅主题。桌面端使用 Electron，先启动 Vite，再运行 `npm run desktop:dev`。macOS 和 Windows 打包命令分别为 `npm run desktop:dist:mac` 和 `npm run desktop:dist:win`。

- [文档索引](docs/README.md) · [系统架构与部署](docs/core/overview.md) · [引擎接入](docs/core/providers.md) · [聊天链路](docs/core/chat.md) · [前端架构](docs/core/frontend.md)
- [贡献指南](CONTRIBUTING.md) · [仓库开发与发布约定](AGENTS.md) · [上游原版说明](docs/README.upstream.md)

CloudCLI 基于 [siteboon/claudecodeui](https://github.com/siteboon/claudecodeui) 开发，沿用 [AGPL-3.0-or-later](LICENSE) 许可。
