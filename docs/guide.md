# CloudCLI User Guide

> Baseline: 7eb37544 / 2026-12-31 · English | [简体中文](guide.zh-CN.md)

## Multi-Agent Orchestration

When a feature spans multiple modules, let one coordinator session split work across worker agents and aggregate results. Enable **Settings → Multi-Agent Orchestration**, then open a session with an engine that supports orchestration.

Example prompt in a Git repository:

> Add email verification code login to Atlas. Agree on the API contract first, then have Claude Code build the login page, Codex implement code verification, and ZCode add expiration and duplicate-submission tests. Use an isolated Git worktree for each task, then summarize test results and diffs for my review before merging.

The task bar above the composer shows each worker's model, reasoning effort, status, and elapsed time. You can open any worker session to add guidance, or track runs across projects in **Task Hub → Orchestration**.

Isolated worktrees keep file edits separate per task. Worker agents inherit the coordinator's permissions; worktrees do not provide OS-level sandboxing.

## Workspace Bots & Long-Term Memory

Go to **Bots → New Bot** in the sidebar to create a project maintainer bot. Discuss its responsibilities and persist the role definition into the workspace's `.bot/AGENTS.md` (separate from the repository root `AGENTS.md`, which the bot never modifies).

![Workspace bot workbench](screenshots/bot-workbench.png)

Open **Workbench & Memory** to hand off follow-up goals (for example, re-running login regression tests after an email service recovers). With **Autonomous Review** enabled (requires global Scheduled Tasks), the bot checks progress on schedule. Reference any agenda item in the composer to adjust or stop follow-ups.

**Each workspace directory binds to at most one bot.** Archiving pauses its scheduled tasks while keeping the binding; permanently delete the bot before binding a new one to the same directory.

### Long-Term Memory

Switch to **Long-Term Memory** to search past decisions, preferences, and lessons learned, or mark outdated entries as superseded.

![Bot long-term memory](screenshots/bot-memory.png)

Bots consolidate memory automatically during session idle or context compaction, and you can also edit `.bot/MEMORY.md` directly. Local full-text search works out of the box. In **Settings → Bots** (with **Background Models** and **Retrieval & Knowledge Base** sub-tabs), you can configure the global default background engine plus per-action overrides (`consolidation`, `dream`, `agenda_check`, `title_generation`; autonomous review can also be overridden per bot), or connect an OpenAI-compatible Embedding endpoint for hybrid vector retrieval (note: notes, memories, and queries are sent to your configured embedding endpoint when enabled) and inspect or test a read-only QMD external knowledge base (`CLOUDCLI_BOT_QMD_URL`).

- **Dreaming, candidate staging & topic notes**: trigger **Dream Now** in **Long-Term Memory**, or enable scheduled dreaming under Bot **Settings → Automation & Memory** (default `04:00–06:00` window, triggered after ≥30 min idle and cooldown). Routine inferences stage in `.bot/memory-candidates.json` first (auto-promoted after appearing across 2 sessions, or manually promoted/dismissed). Dreaming merges duplicate facts, splits long topics into `.bot/knowledge/<slug>.md` notes (up to 12), archives older cold facts above the high-water mark into `.bot/knowledge/memory-archive.md`, holds high-impact changes in a reviewable proposal before applying, keeps 5 rollback backups before writing, and supports per-operation undo by `opId`.
- **Activity timeline**: open **Workbench & Memory → Activity** to filter dream runs, incremental consolidation, autonomous reviews, scheduled jobs, and cold archives, inspect change details, and jump back to source sessions.

## Slack DM Integration

Continue working with a workspace bot from Slack using the same workspace and long-term memory. Direct messages resume the latest session by default; you can read previews in Slack and return to CloudCLI for tool details and approvals.

<p align="center">
  <img src="screenshots/slack-dm.png" width="300" alt="Slack DM demo">
</p>

### Setup Steps

1. Enable **Socket Mode** on your Slack App, subscribe to `message.im`, and grant `files:read` if users will send files or images to the bot in Slack DMs (`files:write` is needed for outbound files). Install the app to your workspace and collect the Bot Token and App-Level Token.
2. Edit a bot in CloudCLI and open **IM Connections → New Slack Connection**. Enter tokens or environment variable references (`env:SLACK_BOT_TOKEN`, `env:SLACK_APP_TOKEN`), test, and save.
3. Add your **Slack User ID** to the allowlist, enable the connection, and DM the app. Unauthorized users are blocked by default.

![Slack IM connection settings](screenshots/bot-im.png)

**DM commands (shared across Slack and WeChat)** — both `!` and `/` prefixes are supported:
- Control: `help`, `skills`, `status` (includes awaiting-file batch count), `stop`, `new` (keeps long-term memory intact), `clear`.
- Engine-native: `compact`, `btw` (side question without interrupting the main run).
- Extensions: installed Skills and custom Markdown commands (`.claude/commands/*.md` / `~/.claude/commands/*.md`). Web-only commands (`config` / `memory` / `models` / `cost`) direct you back to the web UI.

**Per-channel model & cross-engine rotation**: each Slack or WeChat connection can either follow the Bot default or pick a custom engine, model, and reasoning effort across the 5 Bot coordinator providers. Switching within the same engine applies in place; switching across engines consolidates the old session into `.bot/episodes/` and binds a fresh session on the new engine.

**Coalescing, phase-aware interruption & approval masking**: consecutive plain messages go through a 3-second debounce (up to 8 seconds max wait) before batching; commands bypass batching and flush earlier queued text. Before a turn enters tool/approval/progress/artifact execution, a new message silently supersedes the old thinking turn; once in execution, new messages stay queued with a single lightweight notice. File-only messages without instructions wait in `awaiting_instruction` (one reminder after 5 minutes, 7-day TTL). Remote approval notices mask common credential-shaped patterns before truncating summaries to 160 characters (not a substitute for avoiding secrets in commands).

> When running from a Git checkout, set `CLOUDCLI_ENABLE_IM=1` to auto-connect IM channels (set `CLOUDCLI_DISABLE_IM=1` to force-disable auto-connect in any install mode). New connections inherit Bot permissions. Existing connections keep their settings. You can lower the remote permission ceiling per connection in the Bot’s IM settings. If the Bot skips approvals, messages on connections that follow it can run commands without approval. Codex `acceptEdits` allows commands inside the workspace without per-command prompts.

## Scheduled Tasks

Enable Scheduled Tasks in **Settings → Scheduled Tasks**, then manage jobs in **Task Hub**. Jobs support one-shot or Cron schedules with full run history and linked sessions.

![Task Hub](screenshots/tasks-hub.png)

- **Reuse session**: ideal for recurring follow-ups, with optional periodic rotation.
- **New session each run**: ideal for clean-context checklists, with per-job model and reasoning effort.

Creating or editing a job opens a dedicated subview inside the panel (returning restores scroll position), and run history expands inline inside each job card.

## Review, Edit & Mobile PWA

Review diffs line by line, stage/commit/discard changes in **Source Control**, edit files in **Files**, run tests in **Terminal** (initial entry requires clicking **Connect Terminal** to start the PTY; subsequent disconnects reconnect with **Continue in Shell**), or inspect pages in the built-in browser panel. Markdown previews render YAML article headers (title, source, publish date, tags, and expandable raw YAML) and offer on-demand playback for standalone HTTPS MP4 links while keeping the original link.

![Git diff view](screenshots/git-diff.png)

### Mobile Access & Remote Localhost Preview

Access CloudCLI over a trusted network (or VPN/tunnel) from your phone browser and install it as a PWA. By default, the quick start binds to `127.0.0.1`; update `HOST` or place it behind a reverse proxy for cross-device access. The compact chat composer caps at 3 lines on mobile and 6 lines on desktop, with a fullscreen editor button appearing after 2 lines.

To open localhost previews remotely, configure a dedicated HTTPS preview origin:

- `CLOUDCLI_PUBLIC_URL=https://app.example.com`
- `CLOUDCLI_PREVIEW_ORIGIN=https://preview.example.com`
- `CLOUDCLI_PREVIEW_PORT=3032`

If you have only one hostname, use a separate HTTPS port such as `CLOUDCLI_PREVIEW_ORIGIN=https://app.example.com:8444` only when you trust every HTTPS service on that host. Cookies are shared across ports. Other services can receive the preview cookie and preview requests can carry their cookies.

Reverse-proxy the main domain to the server port and the preview domain to loopback `3032` while preserving the `Host` header. Invalid settings disable preview only; see [System Overview](core/overview.md#认证与安全边界) for security details.

| Task Progress | Tool Approvals | Test Results |
| :---: | :---: | :---: |
| ![Mobile tasks](screenshots/mobile-tasks.png) | ![Mobile approvals](screenshots/mobile-permissions.png) | ![Mobile chat](screenshots/mobile-chat.png) |

## Engine Setup

- **Codex**: CLI is bundled; provide `~/.codex` login credentials or an API key.
- **Claude Code**: install `claude` and sign in, or set an API key / `CLAUDE_CODE_OAUTH_TOKEN`.
- **ZCode**: works with the ZCode desktop app or standalone CLI.
- **Antigravity / OpenCode**: install and sign in with `agy` or `opencode` v2 on the host machine.

**Upgrading from a version with Cursor Agent?** Existing indexed sessions open read-only; their native transcripts must still be on disk. New chats and resuming via Cursor Agent are unavailable. Select another engine for a new conversation; CloudCLI does not convert old sessions. The desktop Cursor editor integration has also been removed. The regular Shell and VS Code integration remain available.

<details>
<summary>Model picker, permissions, and single-engine chat screenshots</summary>

| Model Picker | Permission Modes |
| :---: | :---: |
| ![Providers](screenshots/providers.png) | ![Permissions](screenshots/settings-permissions.png) |

![Single-engine chat](screenshots/main-chat.png)

</details>

## Configuration & Backup

| Variable | Purpose | Default |
| --- | --- | --- |
| `HOST` / `SERVER_PORT` | Listen address and port | `0.0.0.0` / `3001` |
| `WORKSPACES_ROOTS` | Allowed workspace roots (`:` on POSIX, `;` on Windows; `WORKSPACES_ROOT` supported; also allows read/write symlink traversal inside projects) | Home directory |
| `CLOUDCLI_EXTRA_READ_ROOTS` | Additional read-only roots for file links and read-only symlinked folders (`:` on POSIX, `;` on Windows) | — |
| `DATABASE_PATH` | SQLite database path (single instance per DB file) | npm install: `~/.cloudcli/auth.db`; Git checkout default: `<repo>/.dev-runtime/auth.db` |
| `CLOUDCLI_DATA_DIR` / `CLOUDCLI_DEV_SHARED_HOME` | Override data directory; Git checkouts isolate data and engine roots under `.dev-runtime/` by default (`CLOUDCLI_DEV_SHARED_HOME=1` opts back into host `~/.cloudcli/` and engine dirs) | — |
| `CLAUDE_CLI_PATH` / `CODEX_CLI_PATH` | Override engine CLI binary path | Auto / bundled |

In **Settings → API & Tokens**, API keys and GitHub tokens use toggle switches to enable or disable each credential. Active credentials hide the delete button — toggle a credential off first to delete it. The list stays mounted while refreshing after a change.

### What to Back Up

- App state: `~/.cloudcli/` (database, attachments, task artifacts).
- Per-project bot state (each engine keeps its own raw transcripts):

| Workspace Path | Contents |
| --- | --- |
| `.bot/AGENTS.md` | Bot role definition and operating rules (separate from repository root `AGENTS.md`, which the bot never modifies) |
| `.bot/MEMORY.md` | Editable long-term memory |
| `.bot/` (remaining files) | Read-only workbench export (`STATE.md`), topic notes & cold archive (`knowledge/`), memory ledger & candidates, episode handoffs, dream backups, and rebuildable indexes (`.bot/` is excluded from Git locally) |

## Development & Desktop App

```bash
npm run dev           # Vite (5173) + Server (3001)
npm run test:client   # Frontend tests
npm test              # Backend tests
npm run typecheck
npm run lint
```

Git checkouts automatically isolate data and engine roots under `<repo>/.dev-runtime/`, so running alongside a production instance only requires separate ports unless you opt into `CLOUDCLI_DEV_SHARED_HOME=1` (in which case use a separate `DATABASE_PATH`). Use `cloudcli status` to inspect active configuration and data paths.

For the Electron desktop app, start Vite first, then run `npm run desktop:dev`. Package installers with `npm run desktop:dist:mac` or `npm run desktop:dist:win`.

### Receiving Bot files in IM conversations

Ask the Bot in Slack or WeChat to send an image, file, audio recording, or video from the current project. This requires an engine with session MCP support. Slack supports PNG, JPEG and GIF image blocks. WeChat supports PNG, JPEG and WebP images and MP4 videos. Both send voice as audio attachments. Slack sends local video as a file. Each turn allows up to eight files totaling 32 MiB, with a per-file limit of 8 MiB on WeChat and 20 MiB on Slack. Ask the Bot to check whether Slack granted `files:write`; if that permission is missing, the Bot sends a text notice. Slack DMs also accept inbound images and files sent to the Bot (requires `files:read`, up to 20 MiB per file, 32 MiB per batch, and 20 attachments per message; file-only messages wait for follow-up instructions). Continuing in the web UI does not grant IM delivery access.

### Optional: WeChat direct messages for workspace Bots (development preview)

Open a Bot’s **IM connections → WeChat** settings, scan with your own account, enter a PIN if prompted, then confirm the binding. Send text, images, files or voice messages in a DM. For example, send a screenshot and a log, then ask for a report. Messages are grouped after 3 seconds of silence, up to 8 seconds or 10 messages. Image understanding depends on the model. Voice needs a WeChat transcript or local speech recognition. Slash commands (`/` and `!`) are shared with Slack; group chats are unsupported. Account eligibility is determined by iLink.

Replies split at paragraphs, lines, and sentences (target 200–600, up to 1,000 graphemes per message); finalized prose may also flush early on tool/approval barriers. Replies over 4,000 characters include a preview (up to 960 graphemes) and the complete `message.md`. The Markdown reply is counted separately from tool attachments.

Use the same WeChat account with only one active CloudCLI installation. Independent hosts / SQLite databases do not share its poll lease.

The standard installation includes the published npm package `@azrael/chat-adapter-weixin@0.4.0-beta.1`; no separate install is needed. CloudCLI loads it only when using WeChat. If the package is missing or damaged, only WeChat is unavailable; Slack still works. Offline tests cover the published package, not actual receipt on a phone. Reauthorize the same connection if its authorization expires. For an uncertain send check your phone before discarding the reply. Do not share QR/PIN material, credential files or the IM database.

### Local streaming voice input

Toggle the master switch under **Settings → Voice** to enable local speech recognition. The default model is **X-ASR 480ms** (about **134 MB** archive download, ~169 MB extracted), disabled by default with no API key, separate ASR service, or automatic download during installation. Switch across 6 pinned models in the dropdown: `Zipformer`, `X-ASR 160ms / 480ms / 960ms`, `Paraformer INT8 (ZH/EN)`, and `Paraformer INT8 (ZH/YUE/EN)`, plus optional **CT-Transformer** punctuation restoration (~64.7 MB). Model downloads honor only explicit proxy environment variables (`HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`) and never consult macOS system proxy settings. Audio is processed on the CloudCLI host. The first verified host is an Apple Silicon Mac. Connect the phone over HTTPS, allow microphone access, and forward same-origin WebSocket upgrades through your reverse proxy.

Tap the microphone to start and tap again to finish, or hold to record and release to finish. **Finishing sends** a normal chat turn; cancel to discard. Releasing freezes any existing text draft and already-uploaded attachments and **merges them with the recognized transcript** into one message (cleared once accepted if unchanged; preserved on cancel, failure, or unconfirmed receipt). Live captions render in the mirrored input area; natural pauses do not submit. If a connection fails after finishing, check the original session instead of resubmitting a copy.

An administrator can also import the pinned model files shown in settings from the staging directory (`Zipformer` uses four int8 files + `tokens.txt`; `X-ASR` uses a non-int8 `decoder.onnx`; `Paraformer` uses three files with no joiner: `encoder.int8.onnx`, `decoder.int8.onnx`, `tokens.txt`; punctuation uses a single `model.int8.onnx`). Disable recognition without deleting the cache, or remove the model to reclaim space. **Breaking change:** the previous batch transcription API and STT-only configuration are removed; refresh a stale web client. Manual text-to-speech is unchanged; automatic spoken replies are not included.
