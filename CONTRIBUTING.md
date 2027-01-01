# Contributing to CloudCLI

Thanks for your interest in contributing to CloudCLI (`@azrael/cloudcli`)! Before you start, please read [`AGENTS.md`](AGENTS.md) and the module standards under `.agents/skills/`.

## Before You Start

- **Search first.** Check [existing issues](https://github.com/iazrael/cloudcli/issues) and [pull requests](https://github.com/iazrael/cloudcli/pulls) to avoid duplicating work.
- **Discuss first** for large changes. Open an [issue](https://github.com/iazrael/cloudcli/issues/new) before starting major architectural or UX changes.
- **Bug fixes are welcome.** Keep PRs focused on a single issue.

## Prerequisites

- **Git** and **Node.js** 22 or later
- At least one supported coding engine CLI/runtime installed and configured (Claude Code, Codex, ZCode, Antigravity, or OpenCode)

## Getting Started

1. Fork and clone the repository:
   ```bash
   git clone https://github.com/<your-username>/cloudcli.git
   cd cloudcli
   ```
2. Install dependencies:
   ```bash
   npm ci --include=dev
   ```
3. Create an isolated development worktree (direct edits to `main` are blocked by `.githooks/`):
   ```bash
   npm run worktree:new feat/your-feature-name
   cd .worktrees/feat-your-feature-name
   ```
   `worktree:new` writes `.env.worktree` with dedicated `SERVER_PORT` / `VITE_PORT` values and clones `node_modules`.
4. Start the development server:
   ```bash
   npm run dev
   ```
   Git checkouts isolate data and engine directories under `<repo>/.dev-runtime/` by default. Set `CLOUDCLI_DEV_SHARED_HOME=1` only if you intentionally want to share host directories.

## Project Structure

```
cloudcli/
├── src/                      # React 18 + TypeScript + Vite 7 frontend
│   ├── modules/              # Feature modules (chat, project-workspace, sidebar,
│   │                         #   settings, bots, executions, scheduled-jobs,
│   │                         #   shell, standalone-shell, git-panel, file-tree,
│   │                         #   code-editor, browser-use, plugins, auth,
│   │                         #   provider-auth, mcp, skills, i18n, downloads,
│   │                         #   command-palette, onboarding, project-creation-wizard,
│   │                         #   quick-settings-panel, version-upgrade)
│   └── shared/               # Shared API client, types, contexts, UI, hooks, utils
├── server/                   # Express + TypeScript backend
│   ├── index.ts              # Process entrypoint (REST, static dist/, WebSocket, shutdown)
│   ├── load-env.ts           # Env loader (explicit env > .env.worktree > .env)
│   ├── modules/              # Feature modules (providers, websocket, bots, im-channels,
│   │                         #   execution, task-continuations, scheduled-jobs,
│   │                         #   scheduled-messages, database, auth, agent, assets,
│   │                         #   browser-use, cli, commands, diagnostics, file-tree,
│   │                         #   git, local-proxy, media, notifications, plugins,
│   │                         #   projects, settings, system, user, voice, worktrees)
│   └── shared/               # Shared backend interfaces, types, and utilities
├── shared/                   # Cross-end wire contracts (shared/protocol/) and helpers
├── electron/                 # Electron desktop main process
├── scripts/                  # Build, self-update, deploy, dev guards, and git hooks
├── docs/                     # Core architecture docs (docs/core/), guides, archives
└── public/                   # Static assets, icons, PWA manifest, API docs
```

See [`docs/core/overview.md`](docs/core/overview.md) and [`docs/README.md`](docs/README.md) for architecture details.

## Development Workflow & Scripts

- `npm run dev` — Start both Vite and the backend server with HMR
- `npm run build` — Build frontend (`dist/`) and backend (`dist-server/`)
- `npm test` — Run backend tests (`tsx --test`)
- `npm run test:client` — Run frontend tests (`vitest run`)
- `npm run test:desktop` — Run Electron main-process tests
- `npm run typecheck` — Run TypeScript checks for both frontend and backend
- `npm run lint` — Run `oxlint` across `src/` and `server/`
- `npm run smoke:dev` — Run isolated API smoke checks (`--client` also starts Vite)

Follow `.agents/skills/backend-module-standards/SKILL.md` for `server/` changes and `.agents/skills/frontend-module-standards/SKILL.md` for `src/` changes.

## Documentation & Hooks

- `.githooks/` runs `nexus-devflow` guards, `lint-staged` / `oxlint`, `commitlint`, and [`scripts/hooks/check-doc-sync.mjs`](scripts/hooks/check-doc-sync.mjs).
- Update the matching document under `docs/core/` when changing public behavior, APIs, protocols, or architecture.
- For ordinary bug fixes with no architectural impact that are only blocked by the doc-sync hook, run `lint-staged` and `commitlint` first, then commit with `git commit --no-verify`.

## Commit Convention

We follow [Conventional Commits](https://conventionalcommits.org/):

```
<type>(optional scope): <description>
```

Common types: `feat`, `fix`, `perf`, `refactor`, `docs`, `style`, `chore`, `ci`, `test`, `build`.

Add `!` after the type or include `BREAKING CHANGE:` in the footer for breaking changes.

## Pull Requests

- Keep PRs focused and use a Conventional Commits title.
- Run relevant tests plus `npm run typecheck`, `npm run lint`, and `npm run build` before submitting.
- Include screenshots or recordings for UI changes.
- Rebase onto `main` before merging; in this repository merge via `npm run worktree:merge <branch>` and clean up with `npm run worktree:rm <name>`.

## Releases

Releases follow the workflow in `.agents/skills/release/SKILL.md` (lock `main`, review, doc archival check, version bump, annotated tag, clean-worktree build, npm publish via GitHub Actions, and post-release verification). `CHANGELOG.md` carries upstream history only.

## License

By contributing, you agree that your contributions will be licensed under the [AGPL-3.0-or-later License](LICENSE), including the additional terms specified in Section 7 of the LICENSE file.
