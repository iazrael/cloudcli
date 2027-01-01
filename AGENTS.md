# CloudCLI 项目规则

## 保护生产环境和宿主机

- 生产实例是 PM2 的 `cloudcli`（端口 `3030`）。只有用户本人可以部署或重启。禁止执行 `pm2 restart`、`pnpm run deploy`、调用 `/api/system/update` 或间接触发这些操作。
- 浏览器验证遇到首次引导时，点 **Skip** 跳过 Git 配置。只有专门测试全局写入时才可修改，测试后点 **Restore global config**，用 `git config --global user.name` 核对原值。

## 开发与合入

只读任务无需建工作树。改动一律在 `.worktrees/` 下完成，禁止直接改主仓或手动执行 `git worktree add`（发版按 `release` 技能例外）。

1. 在主仓运行 `npm run worktree:new <branch>`（会自动生成 `.env.worktree` 分配独立端口）。需要预览时在工作树内直接运行 `npm run dev`。
2. 在工作树内验证并提交，执行 `git rebase main` 后重新验证。
3. 回主仓单独运行 `npm run worktree:merge <branch>`。快进合入后会按 [nexus.config.json](nexus.config.json) 同步依赖并构建。若命令失败，保留工作树，用 `git merge-base --is-ancestor <branch> main` 确认是否已合入，再排查对应步骤。修复仍走工作树。
4. 确认已合入且合入后验证通过，再从主仓运行 `npm run worktree:rm <name>` 回收本次工作树。

## 模块规范

- 新建、修改、重构或评审 `server/` 下的后端代码时，必须先阅读并遵循[后端模块规范](.agents/skills/backend-module-standards/SKILL.md)。该规范仅适用于后端。
- 新建、修改、重构或评审 `src/` 下的前端代码时，必须先阅读并遵循[前端模块规范](.agents/skills/frontend-module-standards/SKILL.md)。该规范仅适用于前端。

## 测试价值

- 回归测试应描述独立的业务不变式或用户可观察行为，而不是记录某次修复。优先复用已有场景或数据驱动用例。
- 不为单纯的文案、颜色、CSS 类名、图标或等价实现替换新增独立单元用例；不要用“不等于旧值”代替正确性断言。若布局、可访问性或视觉状态本身是明确要求，应验证其可观察效果，必要时使用真实浏览器。
- 合并或移除测试前，确认保留的断言仍能捕获原业务回归；对权限、数据一致性、并发、恢复、跨引擎契约等关键规则不得仅因测试数量而删减。

## 文档

- 需要单独跟踪的需求先写入 `docs/requirements/`，需要设计的改动先写入 `docs/design/`。进度只记在设计文档头部的「状态」。简单修复无需另建文档。
- 现行架构以 `docs/core/` 为准。接口、协议、扩展点、能力或性能约束变化时同步更新。提交检查的路径映射见 [check-doc-sync.mjs](scripts/hooks/check-doc-sync.mjs)。
- 只有普通修复未改变架构且仅被文档检查拦截时，才可用 `git commit --no-verify`。先确保 `lint-staged` 通过，并用 `commitlint` 校验拟提交的消息。
- 交付和发版前按[文档维护与归档规则](docs/README.md#文档维护与归档规则)同步现状、归档已完成的需求和设计。
