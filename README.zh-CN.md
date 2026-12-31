![CloudCLI — 多引擎 AI 编码控制台](https://raw.githubusercontent.com/iazrael/cloudcli/main/docs/logo-header.svg)

[English](https://github.com/iazrael/cloudcli/blob/main/README.md) · **简体中文** · [使用指南](https://github.com/iazrael/cloudcli/blob/main/docs/guide.zh-CN.md) · [版本](https://github.com/iazrael/cloudcli/releases) · [npm](https://www.npmjs.com/package/@azrael/cloudcli)

自托管的私人 AI 开发工作台，支持五种编码引擎（均支持多代理编排与工作区 Bot），覆盖 Web、手机 PWA 与 Electron 桌面端——多 Agent 在独立 Git 工作树并行开发，工作区 Bot 沉淀项目记忆，也能在 Slack / 微信私聊里接着做，并支持本机流式语音输入。

![Claude 总控会话把任务分给三个 Agent 并行执行](https://raw.githubusercontent.com/iazrael/cloudcli/main/docs/screenshots/orchestration.png)

*演示截图：Claude Code 实现页面、Codex 编写接口、ZCode 补回归测试并行推进。*

## 快速开始

需要 **Git**、**Node.js 22+**，并按需接入至少一个[编码引擎](#引擎能力)。

```bash
npm install -g @azrael/cloudcli
HOST=127.0.0.1 cloudcli
```

也可以不全局安装直接运行：

```bash
HOST=127.0.0.1 npx @azrael/cloudcli
```

打开 [http://127.0.0.1:3001](http://127.0.0.1:3001)，首次访问创建账号，添加项目即可开始会话。

<details>
<summary>从源码启动（Git 仓库）</summary>

```bash
git clone https://github.com/iazrael/cloudcli.git
cd cloudcli
npm ci --include=dev
npm run build
HOST=127.0.0.1 npm run server
```

Windows PowerShell：

```powershell
$env:HOST = "127.0.0.1"
npm run server
```

> 从 Git 仓库源码启动时，CloudCLI 默认将数据与各引擎目录隔离在仓库下的 `.dev-runtime/`（不会读写 `~/.cloudcli/` 或宿主机引擎目录）。如需在源码运行中复用宿主机数据与引擎目录，请设置 `CLOUDCLI_DEV_SHARED_HOME=1`。

</details>

## 核心能力

- **多代理编排**：一个总控会话把任务拆给多个引擎在独立 Git 工作树并行开发，统一汇总进度与改动，确认后再合并。（[详情](https://github.com/iazrael/cloudcli/blob/main/docs/guide.zh-CN.md#多代理编排)）
- **工作区 Bot 与长期记忆**：按项目绑定维护助手（`.bot/AGENTS.md`、`.bot/MEMORY.md` 等，统一存放在 `.bot/`），支持自主复查，以及本地全文检索或兼容 OpenAI 的向量混合检索。（[详情](https://github.com/iazrael/cloudcli/blob/main/docs/guide.zh-CN.md#工作区-bot-与长期记忆)）
- **Slack 与微信私聊协作**：Slack Socket Mode 与微信私聊（开发预览）共用同一工作区和记忆，支持双向文件/媒体收发、渠道独立模型、用户白名单及 `/` / `!` 控制与技能指令（`help` / `skills` / `status` / `stop` / `new` / `clear` / `compact` / `btw`）。（[详情](https://github.com/iazrael/cloudcli/blob/main/docs/guide.zh-CN.md#在-slack-里和-bot-私聊)）
- **本机流式语音输入**：内置可选本地 Sherpa-ONNX 识别（默认 X-ASR 480ms，支持中英与粤语三语及可选标点恢复），离线主机本地处理，松手合并草稿与附件发出。（[详情](https://github.com/iazrael/cloudcli/blob/main/docs/guide.zh-CN.md#本机语音输入流式-asr)）
- **定时任务**：支持单次与 Cron 循环任务，可选复用会话或每次新建，完整记录运行历史。（[详情](https://github.com/iazrael/cloudcli/blob/main/docs/guide.zh-CN.md#定时任务)）
- **内置工作台与手机 PWA**：集成 Git 差异审查、文件编辑、终端、浏览器面板与移动端审批。（[详情](https://github.com/iazrael/cloudcli/blob/main/docs/guide.zh-CN.md#检查改动与手机接手)）

## 引擎能力

以下五种编码引擎均支持独立对话、多代理编排（总控与执行）及工作区 Bot。按需安装即可（[接入方式](https://github.com/iazrael/cloudcli/blob/main/docs/guide.zh-CN.md#引擎接入)）。

| 引擎 | 总控 | 执行 | Bot |
| --- | :---: | :---: | :---: |
| Claude Code | ✓ | ✓ | ✓ |
| Codex（内置 CLI） | ✓ | ✓ | ✓ |
| ZCode | ✓ | ✓ | ✓ |
| Antigravity | ✓ | ✓ | ✓ |
| OpenCode | ✓ | ✓ | ✓ |

已有的 Cursor Agent 对话仍可只读查看。Cursor Agent 和桌面端 Cursor 编辑器入口已移除，不会删除原生记录。

## 文档与许可

- [使用指南（中文）](https://github.com/iazrael/cloudcli/blob/main/docs/guide.zh-CN.md) · [User Guide (EN)](https://github.com/iazrael/cloudcli/blob/main/docs/guide.md) · [文档索引](https://github.com/iazrael/cloudcli/blob/main/docs/README.md)
- [系统架构与部署](https://github.com/iazrael/cloudcli/blob/main/docs/core/overview.md) · [配置与数据备份](https://github.com/iazrael/cloudcli/blob/main/docs/guide.zh-CN.md#配置与数据备份) · [贡献指南](https://github.com/iazrael/cloudcli/blob/main/CONTRIBUTING.md)

CloudCLI 基于 [siteboon/claudecodeui](https://github.com/siteboon/claudecodeui) 开发，沿用 [AGPL-3.0-or-later](https://github.com/iazrael/cloudcli/blob/main/LICENSE) 许可。
