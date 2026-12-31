---
name: release
description: 执行 CloudCLI 发版全流程（代码审查、文档归档核查、版本递增、打标签、干净工作树构建、GitHub Release 与 npm 发布触发、发布后验收）。当用户说「发布」「发版本」「发版」或要求发布新版本时必须加载并严格按顺序执行。
---

# CloudCLI 发版流程

当用户要求「发布 / 发版本」时，必须**严格按以下顺序**执行（务必先打 tag 再构建，否则侧栏版本号指纹会漂移）：

## 0. 冻结主干、发版前强制审查与文档检查

- **先放发版锁冻结主干**：在主仓库执行 `npm run release:lock`（经 `.githooks/reference-transaction` 冻结 `main`，阻止并行会话在发版窗口内 `worktree:merge` 改写主干），记下输出的 `NEXUS_RELEASE_TOKEN=<token>`。若下方审查发现问题且用户决定取消本次发版，立即执行 `npm run release:unlock` 解除冻结。
- **代码审查优先，每次必做**：在起草发布说明之前，先对 `<last-tag>..HEAD` 运行 `$code-review` 技能；存在硬性问题时阻塞发版直到修复，绝不跳过。
- **发现任何问题立即停步**：无论是硬性违规还是待权衡的异味，都必须暂停流水线，列出问题请用户决定（本次修复 / 延后 / 按现状发布），**不得擅自修复后继续**。
- **文档归档核查**：按 [docs/README.md](../../../docs/README.md) 的归档规则检查本次涉及模块，确认无已完成却滞留在 `docs/requirements/` 或 `docs/design/` 的内容、无同模块散稿、无 `docs/core/` 缺口。

## 1. 起草发布说明

- 基于 `git log <last-tag>..HEAD` 整理用户可见变更，按「新功能 / 问题修复」（仅在值得说明时加「内部」）分组。
- 过滤纯内部重构、测试、chore 提交，文末附 Compare 链接。
- 版本号规则：包含新功能时递增 minor，仅修复时递增 patch。

## 2. 递增版本号

- 执行 `npm version X.Y.Z --no-git-tag-version`（同步更新 `package.json` 与 `package-lock.json`）。

## 3. 提交版本变更

- 仅暂存上述两个文件并凭第 0 步获取的发版令牌提交：`NEXUS_RELEASE_TOKEN=<token> git commit --no-verify -m "chore(release): bump version to X.Y.Z"`（每个 shell 命令独立，令牌须内联传入；`.githooks/reference-transaction` 只对持该令牌的提交放行 `main` 推进）。

## 4. 创建附注标签

- 在构建前先打附注标签：`git tag -a vX.Y.Z -m "CloudCLI X.Y.Z"`。

## 5. 在干净工作树中构建校验

主仓库日常可能存在并行会话的未提交改动，直接构建会把 `-dirty` 编进构建指纹，因此必须从 tag 检出干净工作树：

1. `git worktree add --detach /tmp/rel-vX.Y.Z vX.Y.Z`
2. `cp -Rc node_modules /tmp/rel-vX.Y.Z/`（本仓无 `pnpm-lock.yaml`，直接 `pnpm install` 会失败）
3. 在 `/tmp/rel-vX.Y.Z` 中执行构建，并核验产物的构建指纹为 `vX.Y.Z-<hash>` 且不含 `-dirty`。

## 6. 推送与创建 GitHub Release

- 推送主分支与标签：`git push origin main --follow-tags`（推送 `vX.Y.Z` 标签会自动触发 `.github/workflows/publish-npm.yml` 发布 `@azrael/cloudcli` 到 npm）。
- 创建 Release：`gh release create vX.Y.Z -R iazrael/cloudcli --title "CloudCLI X.Y.Z" --notes-file ...`（务必传 `-R iazrael/cloudcli`，否则 `gh` 默认指向上游仓库）。
- 推送与 Release 完成后立即释放发版锁：`npm run release:unlock`（解冻 `main`）。

## 7. 停在部署前，交由用户触发

- 涉及重启生产 PM2 的部署步骤**不得由 agent 执行**。
- 暂停并提示用户完成本地实例部署（通过网页一键部署，或在 `/tmp/rel-vX.Y.Z` 中运行 `node scripts/deploy.mjs`；非交互 shell 需带 `PATH="$HOME/Library/pnpm:$PATH" PNPM_HOME="$HOME/Library/pnpm"`）。
- 等用户确认部署完成后再继续第 8 步验收。

## 8. 发布后四项验收

1. `pm2 status` 确认 `cloudcli` 在线且为新版本；
2. `curl http://localhost:3030/` 返回 200；
3. 固定运行目录的 `dist/assets/*.js` 构建指纹不含 `-dirty`；
4. `gh release view vX.Y.Z -R iazrael/cloudcli` 确认 Release 已生效。

## 9. 清理临时发布工作树

- 删除工作树：`git worktree remove --force /tmp/rel-vX.Y.Z`（若目录已删除则执行 `git worktree prune`），避免残留无效工作树记录破坏 Worktrees 面板列表。
- 确认无残留发版锁（若发版中途异常退出未释放，执行 `npm run release:unlock`）。
