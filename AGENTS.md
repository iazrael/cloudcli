# Repository guidance

## Documentation before implementation

- 所有实现任务先写文档，再修改业务代码或测试。已有对应需求或设计时直接补充。需要单独跟踪的请求写入 `docs/requirements/`，需要设计的任务在 `docs/design/` 写明目标、范围、方案、验证和风险。
- 简单任务写最小必要说明，不为凑流程扩展文档。设计文档头部的“状态”是唯一进度记录处；现行架构文档只写已实现事实。
- 文档先行不增加审批轮次：L1/L2 在文档写好后直接实施；L3 按已有审批规则执行，已获批准的方案落文档后继续实施。

## 文档归档规则（每次交付和发版前执行）

本仓库使用 `project-docs`。下列项目规则优先于通用技能中把需求长期保留、每篇原稿单独存档的默认做法。

1. `docs/requirements/` 放尚未实现的用户请求，`docs/design/` 放尚未完成的方案。按代码、测试及用户验收核实进展，不能只看状态或文件日期。部分完成时把已实现的事实写入 Core，原处只留剩余事项和必要背景。用户明确结束的工作按实际范围归档，写清哪些未做。
2. `docs/core/` 是已实现行为和架构的唯一现行依据。归档前逐项核对入口、行为、约束、失败恢复和模块边界，补缺、纠正旧说法。优先并入现有章节，确实无处可放时新建模块文档并登记到下表、同步检查脚本和索引。跨模块内容只在责任模块写一次，其他地方链接过去。
3. 已实现的需求和设计在同一批改动中移出原目录，按模块合并进 `docs/archive/` 对应汇总。先查已有汇总，沿用路径和目录编号，同一模块不按日期、需求、修复批次另建文件。新模块才建汇总。保留原稿来源、历史决策、验收结果与未做范围，补目录和 Core 链接。汇总目录使用稳定的 `#entry-N` 锚点，新增条目顺延编号。历史与现状冲突时明确标注，不能把计划写成已实现事实。
4. 整理文档时同时检查需求、设计、已有归档和 Core。发版前再检查本次涉及模块有无已完成但滞留的内容、同模块散稿和 Core 缺口。更新 `docs/README.md` 和所有受影响的引用，验证相对链接、目录锚点、归档来源与 `git diff --check`。不要为保持目录存在而新建空文档。
5. 按以上规则完成常规合并和归档，不为这些步骤重复询问。无法核实完成、可能丢失非重复原文或需要修改业务行为时，先说明具体问题。

## Core architecture docs (must stay in sync)

This fork's core architecture guides live in `docs/core/` (written in Chinese). Changes to the code below **must update the matching doc**:

| Doc | Covers | Triggered by changes to |
| --- | --- | --- |
| `docs/core/overview.md` | Process topology, data & persistence, auth, build & deploy | `server/index.ts`, `server/modules/database/{schema,migrations}.ts`, build output layout, deployment |
| `docs/core/providers.md` | Engine integration framework & capability matrix | `server/modules/providers/**`, `server/shared/{types,interfaces}.ts` |
| `docs/core/chat.md` | Chat pipeline & the frontend timeline store | `server/modules/websocket/**`, `src/modules/chat/**` |
| `docs/core/frontend.md` | Frontend state layering, performance rules, i18n, PWA | `src/shared/**`, chat rendering/perf code |
| `docs/core/bots.md` | Workspace Bots, memory system, agenda review, and IM channels | `server/modules/bots/**`, `server/modules/im-channels/**`, `src/modules/bots/**` |
| `docs/core/scheduling.md` | Delayed messages, scheduled jobs and Bot inheritance | `server/modules/scheduled-jobs/**`, `server/modules/scheduled-messages/**`, `src/modules/scheduled-jobs/**` |
| `docs/core/execution.md` | Multi-agent orchestration, worktree execution, and async task continuations | `server/modules/execution/**`, `server/modules/task-continuations/**`, `src/modules/executions/**` |

Rules:

- **Architecture only, no trivia.** Update docs when interfaces, protocols, extension points, capabilities, or performance invariants change; keep the docs lean, not long.
- **Ordinary bug fixes that don't touch architecture: just `git commit --no-verify`.** Never pad the architecture docs just to satisfy the check.
- The pre-commit guard (`scripts/hooks/check-doc-sync.mjs`) blocks core-code commits whose doc wasn't staged; its error message spells out these two exits.
- Upstream's `docs/architecture/` (six English chat-runtime docs) is maintained via upstream merges; 04/05 are partially superseded by this fork's rework — treat `docs/core/chat.md` as authoritative.

## External PR security gate（外部 PR 安全门）

每个外部贡献者的 PR，合并前必须过安全检测，正确性评审不能替代：

- **出网通道全量排查**：对新增行 grep 全部网络原语（`fetch`/`XMLHttpRequest`/`axios`/`https.request`/`net`/`dgram`/WebSocket 客户端、spawn `curl`/`wget`/`ssh`/`nc`/PowerShell 网络命令）与全部 URL；每个命中逐一定性（localhost 测试夹具、lockfile 元数据、文档示例可放过，其余必须解释归属）。遥测/上报模式（telemetry/analytics/beacon）按零容忍核查。
- **供应链核查**：新依赖查 `package.json` 的 `scripts`（安装脚本）、`repository` 归属，并与 registry 原版比 digest；生产 runtime 与主仓的副本都要核对一致。
- **敏感数据流向**：读票据、keychain、auth.db、凭据的代码，sink 必须全在本地（校验/判断），不得进入任何出网路径。
- **防 agent 欺骗**：默认假设 PR 是 AI 生成的。不信 PR 描述和测试声明——声称 no-op 的抽查非目标平台路径、声称测试通过的本地实跑；对每条要公开提出的指控先拿原文或复现取证；不因行文工整、响应迅速而降低门槛。
- **验证环境纪律**：合并外部 PR 后主仓立即 `npm ci`；验证 worktree 里的新依赖必须确认解析自本仓 node_modules（`node -e "require.resolve('<pkg>')"` 看路径），不得依赖父目录或家目录的散装包。

## Backend code

For every task that creates, modifies, refactors, or reviews backend code under `server/`, load and follow `$backend-module-standards` from `.agents/skills/backend-module-standards/SKILL.md`. Apply it only to backend code; do not impose those architecture rules on the frontend.

## Browser verification discipline

When a browser-automation session verifies this app and hits the first-run onboarding, **always skip the Git configuration step** (the "Skip" button). It wrote `git config --global` historically and corrupted the host identity twice on 2026-12-26. Saving an identity in settings or the explicit "write to global git config" action is safe to test (it records the previous values first), but if you trigger the global write, click "Restore global config" afterwards and verify with `git config --global user.name`.

## Service Operations & Process Management

The **production instance** runs from the fixed runtime directory `~/.cloudcli/runtime/node_modules/@azrael/cloudcli` as a static copy fully detached from this repo — editing repo code or running dev here never affects it. PM2 persists its config in `~/.pm2/ecosystem.config.cjs` (process env vars must live there; PM2-managed processes never read `.zshrc`).

- Application name: `cloudcli`
- Publish a new build: `pnpm run deploy` (build → pack → isolated staging install → fixed-runtime cutover → PM2 restart → health check → `pm2 save`); the script keeps the current `package.json` version, and `--bump` opts in to auto-incrementing the patch version and committing it. **Only the user may run this command**, because it restarts PM2. Deployments are serialized by `~/.cloudcli/deploy.lock`, retain the previous runtime for automatic rollback, and update the global `cloudcli` command to point at the fixed runtime. Release-pipeline deploys keep the tagged release version, which is already the default. The script re-launches itself as a detached background process logging to `~/.cloudcli/deploy.log`, so closing the terminal — or the cutover restarting the server that hosts the calling session — no longer aborts the deploy; the caller only tails that log. Inside a cloudcli-hosted session the cutover still drops your own connection, so watch `~/.cloudcli/deploy.log` for the rest.
- Service port: `3030` (`http://localhost:3030`)
- Restart command: `pm2 restart cloudcli` (**must be run by the user**)
- UI self-update: the version modal's "Update & restart" (`POST /api/system/update`, runner `scripts/self-update.mjs`) pulls, rebuilds and restarts PM2 on a git checkout. It is a restart mechanism: **only the user clicks it**; the agent must never call that endpoint.
- Logs command: `pm2 logs cloudcli`
- Status command: `pm2 status`
- Local dev keeps the defaults (`3001` server + `5173` vite), so dev and production coexist; after config changes run `pm2 save` so `pm2 resurrect` doesn't restore a stale snapshot.

Use PM2 commands when inspecting the server process, rather than ad-hoc background node processes. The agent must never restart PM2 or trigger any command that restarts PM2; only the user may do so.

**Important Note on Server Restarts**:
Restarting PM2 abruptly drops the live websocket/HTTP connection. The agent must not execute `pm2 restart`, `pnpm run deploy`, or any indirect restart mechanism, even after warning the user. Do not remind the user to run `pnpm run deploy` after ordinary code merges — the user triggers one-click deploy from the web UI whenever they want changes live. Only pause and report a required restart when the current task itself explicitly depends on a live restart to continue (such as the release pipeline).

## Release pipeline

Saying "发布/发版本" (release a version) means running this whole pipeline unattended, in this exact order — the tag must exist before the build, or the sidebar version string drifts:

0. **Code review first, every release.** Run the `$code-review` skill over `<last-tag>..HEAD` before drafting notes; hard findings block the release until fixed. No release skips this step. **Any finding — hard violation or judgement-call smell — stops the pipeline**: present the findings and ask the user how to proceed (fix in this release, defer, or proceed as-is) before bumping, tagging, or building. Do not auto-fix and continue.
1. Draft release notes from `git log <last-tag>..HEAD`: user-facing changes grouped under 新功能/问题修复 (内部 only when notable), drop internal refactors/tests/chore, append the compare link. Bump minor when features landed, patch otherwise.
2. Bump two places: `npm version X.Y.Z --no-git-tag-version` (updates `package.json` and `package-lock.json`).
3. `git commit --no-verify -m "chore(release): bump version to X.Y.Z"`, scoped to exactly those two files.
4. `git tag -a vX.Y.Z -m "CloudCLI X.Y.Z"` (annotated, before any build).
5. Build and deploy **from a clean worktree of the tag** — the main tree is routinely dirtied by parallel sessions, which bakes `-dirty` into the build fingerprint: `git worktree add --detach /tmp/rel-vX.Y.Z vX.Y.Z`, `cp -Rc node_modules /tmp/rel-vX.Y.Z/` (the repo has no pnpm-lock, so `pnpm install` there fails), then build in the worktree and verify the fingerprint is `vX.Y.Z-<hash>` without `-dirty`.
6. `git push origin main --follow-tags`, then `gh release create vX.Y.Z -R iazrael/cloudcli --title "CloudCLI X.Y.Z" --notes-file ...` — always pass `-R`; gh defaults to the upstream repo. Pushing the `vX.Y.Z` tag automatically triggers `.github/workflows/publish-npm.yml` to publish `@azrael/cloudcli` to npm.
7. Stop before the restart-producing deploy step. Tell the user to run `node scripts/deploy.mjs` from the worktree themselves; non-interactive shells need `PATH="$HOME/Library/pnpm:$PATH" PNPM_HOME="$HOME/Library/pnpm"` so pnpm and the stable global CLI entry are available. Resume verification only after the user confirms it completed.
8. Verify four things: pm2 online with the new version, `curl http://localhost:3030/` returns 200, the fixed runtime's `dist/assets/*.js` fingerprint has no `-dirty`, and `gh release view` confirms the release.
9. Delete the release worktree: `git worktree remove /tmp/rel-vX.Y.Z` (add `--force` since it carries untracked build output; `git worktree prune` if the directory is already gone). Leftover registrations with a deleted directory break the Worktrees panel listing.

## Parallel development worktrees

Every code change starts in its own worktree under `.worktrees/`, so multiple terminals or AI sessions work without stepping on each other. Do not edit code directly in the main repo, and never hand-run `git worktree add`. The `npm run worktree:*` scripts and `.claude/settings.json` hooks call `nexus-devflow` from `nexus-kit`, pinned in `devDependencies` (installed into `node_modules/.bin/nexus-devflow` by `npm ci`, no global `PATH` install needed). The cloudcli settings (directory, ports, recycle whitelist, post-create and post-merge commands) live in `nexus.config.json`.

1. `npm run worktree:new <branch>` creates the tree, syncs dependencies via `scripts/dev/sync-worktree-deps.mjs post-create` (APFS copy-on-write `cp -Rc` clone of the main repo's `node_modules` on macOS when `package-lock.json` matches, falling back to `npm ci --include=dev --no-audit --no-fund --prefer-offline` because sessions launched from the cloudcli production instance inherit `NODE_ENV=production`), and registers a dev port P. Ignore the `--port P --strictPort` hint the command prints; start this repo's dev servers with `SERVER_PORT=<P> VITE_PORT=<P+1> npm run dev`.
2. When the work is done and verified, run `git rebase main` in the tree and verify again on the rebased code.
3. `cd` back to the main repo and run `npm run worktree:merge <branch>` on its own. It fast-forwards only, then runs `scripts/dev/sync-worktree-deps.mjs post-merge` (skips `npm ci` when `package-lock.json` is unchanged) and `npm run build` in the main repo; a non-zero exit means merged but not validated, so keep fixing.
4. After the merge succeeds, run `npm run worktree:rm <name>` from the main repo. It refuses to run while your shell sits inside that tree. It stops the tree's servers and pm2 apps, and it refuses to drop uncommitted or unrecoverable files unless you pass `-- --force`.

`worktree:ls` lists trees, and `worktree:isolate` detaches a shared item. `.claude/settings.json` wires the WorktreeCreate and WorktreeRemove hooks to the same CLI, so `claude --worktree` and subagents with `isolation: "worktree"` get the same tree setup. See [the documentation index](docs/README.md) for the platform operations archive.

## Frontend code

For every task that creates, modifies, refactors, or reviews frontend code under `src/`, load and follow `$frontend-module-standards` from `.agents/skills/frontend-module-standards/SKILL.md`. Apply it only to frontend code; do not impose those architecture rules on the backend.
