![CloudCLI — Multi-Engine AI Coding Console](https://raw.githubusercontent.com/iazrael/cloudcli/main/docs/logo-header-en.svg)

**English** · [简体中文](https://github.com/iazrael/cloudcli/blob/main/README.zh-CN.md) · [User Guide](https://github.com/iazrael/cloudcli/blob/main/docs/guide.md) · [Releases](https://github.com/iazrael/cloudcli/releases) · [npm](https://www.npmjs.com/package/@azrael/cloudcli)

Self-hosted AI coding workbench supporting five coding engines (with multi-agent orchestration and workspace bots) across Web, mobile PWA, and Electron desktop — run parallel agents in isolated Git worktrees, maintain long-term project memory with workspace bots, continue tasks from Slack / WeChat DMs, and dictate turns with local streaming ASR.

![Multi-agent orchestration in CloudCLI](https://raw.githubusercontent.com/iazrael/cloudcli/main/docs/screenshots/orchestration.png)

*Demo screenshot: Claude Code builds the UI, Codex implements the API, and ZCode writes regression tests in parallel.*

## Quick Start

Requires **Git**, **Node.js 22+**, and at least one [supported coding engine](#supported-engines).

```bash
npm install -g @azrael/cloudcli
HOST=127.0.0.1 cloudcli
```

Or run without global install:

```bash
HOST=127.0.0.1 npx @azrael/cloudcli
```

Open [http://127.0.0.1:3001](http://127.0.0.1:3001), create your account, add a project, and start a session.

<details>
<summary>Run from source (Git checkout)</summary>

```bash
git clone https://github.com/iazrael/cloudcli.git
cd cloudcli
npm ci --include=dev
npm run build
HOST=127.0.0.1 npm run server
```

Windows PowerShell:

```powershell
$env:HOST = "127.0.0.1"
npm run server
```

> Running from a Git checkout isolates CloudCLI data and engine roots under `.dev-runtime/` by default (instead of reading `~/.cloudcli/` or host engine directories). Set `CLOUDCLI_DEV_SHARED_HOME=1` if you want a source checkout to share your host home and engine directories.

</details>

## Highlights

- **Multi-Agent Orchestration**: Split a task across multiple engines in isolated Git worktrees, monitor progress in one bar, and review diffs before merging. ([Guide](https://github.com/iazrael/cloudcli/blob/main/docs/guide.md#multi-agent-orchestration))
- **Workspace Bots & Long-Term Memory**: Bind a maintainer bot per project (`.bot/`, including `.bot/AGENTS.md` and `.bot/MEMORY.md`), schedule autonomous follow-ups, and search past decisions via local FTS or OpenAI-compatible embeddings. ([Guide](https://github.com/iazrael/cloudcli/blob/main/docs/guide.md#workspace-bots--long-term-memory))
- **Slack & WeChat DM Integration**: Chat with your workspace bot over Slack Socket Mode or WeChat DMs (development preview) using the same workspace and memory, with file/media delivery, per-channel models, user allowlists, and `/` or `!` commands (`help` / `skills` / `status` / `stop` / `new` / `clear` / `compact` / `btw`). ([Guide](https://github.com/iazrael/cloudcli/blob/main/docs/guide.md#slack-dm-integration))
- **Local Streaming Voice Input**: Optional on-host Sherpa-ONNX recognition (default X-ASR 480ms, ZH/EN and Cantonese trilingual models plus optional punctuation) that merges existing drafts and attachments on release. ([Guide](https://github.com/iazrael/cloudcli/blob/main/docs/guide.md#local-streaming-voice-input))
- **Scheduled Tasks**: Run one-shot or Cron jobs with session reuse or clean-context runs and full execution history. ([Guide](https://github.com/iazrael/cloudcli/blob/main/docs/guide.md#scheduled-tasks))
- **Built-In Workbench & Mobile PWA**: Diff review, file editor, terminal, browser preview, and remote mobile approvals. ([Guide](https://github.com/iazrael/cloudcli/blob/main/docs/guide.md#review-edit--mobile-pwa))

## Supported Engines

Five engines support standalone interactive chat, multi-agent orchestration (coordinator & worker), and workspace bots. Install only the ones you use ([setup details](https://github.com/iazrael/cloudcli/blob/main/docs/guide.md#engine-setup)).

| Engine | Coordinator | Worker | Bot |
| --- | :---: | :---: | :---: |
| Claude Code | ✓ | ✓ | ✓ |
| Codex (bundled CLI) | ✓ | ✓ | ✓ |
| ZCode | ✓ | ✓ | ✓ |
| Antigravity | ✓ | ✓ | ✓ |
| OpenCode | ✓ | ✓ | ✓ |

Existing Cursor Agent conversations are read-only. Cursor Agent and the desktop Cursor editor integration have both been removed; existing transcript files remain untouched.

## Documentation & License

- [User Guide (EN)](https://github.com/iazrael/cloudcli/blob/main/docs/guide.md) · [使用指南（中文）](https://github.com/iazrael/cloudcli/blob/main/docs/guide.zh-CN.md) · [Docs Index](https://github.com/iazrael/cloudcli/blob/main/docs/README.md)
- [Architecture & Deployment](https://github.com/iazrael/cloudcli/blob/main/docs/core/overview.md) · [Configuration & Backup](https://github.com/iazrael/cloudcli/blob/main/docs/guide.md#configuration--backup) · [Contributing](https://github.com/iazrael/cloudcli/blob/main/CONTRIBUTING.md)

Forked from [siteboon/claudecodeui](https://github.com/siteboon/claudecodeui) and licensed under [AGPL-3.0-or-later](https://github.com/iazrael/cloudcli/blob/main/LICENSE).
