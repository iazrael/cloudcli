# 页面一键部署与统一升级执行层（Web Deploy）

> 已存档：源码部署和 npm 升级已实现。现行文档见 [系统全景](../core/overview.md) 和 [版本升级](../requirements/版本升级.md)。

## 目标

1. 固定运行目录安装（`~/.cloudcli/runtime`，PM2 托管）在页面上点击即可完成源码构建、打包、独立暂存安装、原子切换、PM2 重启、目标提交健康校验与失败自动回滚。
2. 消除 `self-update.mjs` 与 `deploy.mjs` 两套升级生命周期嵌套和成功判定分裂，收敛为**一套升级流程、三种安装策略（`git-checkout` / `fixed-runtime` / `npm-global`）、多个触发入口（Web / CLI）**。

## 范围与非目标

- `fixed-runtime` 页面部署只服务「源仓库与运行实例同机」的私有部署；未配置源码的安装按 npm 升级条件判断。
- `fixed-runtime` 不自动拉取远端：直接构建并部署本地源仓库当前 HEAD。
- 不加多租户权限隔离：实例单账号，能登录即本人。
- 不引入插件框架：`git-checkout` 与 `fixed-runtime` 仅以普通策略函数区分准备、切换、回滚与清理阶段。

## npm 发布包升级和故障恢复

- Git、已配置源码的固定目录仍优先使用源码。其余安装只从官方 registry 获取 @azrael/cloudcli 的 latest 稳定版本，确认时绑定具体版本或提交，目标变化要求重新确认。GitHub 只提供说明和链接。
- 同机固定目录由 PM2 重启。可写的 POSIX npm 全局安装由 PM2 或 CLI 父进程通过 IPC 交接。npx、不可写或缺少可靠重启方式的环境显示手动命令，禁止提权。
- 在同一文件系统暂存安装指定版本，验证包身份、版本、入口和原生依赖，再保留旧目录并切换。连续三次验证运行版本和构建提交，失败换回旧目录并重启。验证通过前中断不得跳过恢复，验证通过后保存进程状态。
- 单独拆出进程、PM2、安装策略。锁定后才允许清理本任务构建目录，日志与状态写失败不能中断回滚。统一运行目录与包元数据校验。失败后允许重试。
- 验收覆盖锁冲突、写入失败、信号、目标漂移、npm 暂存与恢复、CLI 交接、手机和桌面弹窗。用本地模拟进程验证，不触发生产重启。风险为切换时短暂停机和旧包缺少执行器，首次需手动升级。

## 方案

### 1. 协议与后端升级计划（Update Planner）

- **维度拆分**（`shared/protocol/system-update.ts`）：
  - `installStrategy: 'git-checkout' | 'fixed-runtime' | null`（怎么安装）
  - `versionSource: 'upstream' | 'local-head' | null`（怎么取得目标版本）
  - `availableMode: 'pull' | 'rebuild' | 'deploy' | null`（对外动作标识，保持既有 API 与任务记录兼容）
  - `canStart: boolean`、`blockReason: SystemUpdateRefusal | null`、`statusError: string | null`：由后端统一裁决是否允许启动、阻断原因与源仓库校验错误详情，前端只负责展示，不再交叉推导。
- **状态与阻断规则**（`server/modules/system/system.service.ts`）：
  - `git-checkout`：比较本地 HEAD、上游 `@{u}` 与运行构建 `builtCommit`；工作区脏文件或历史分叉阻断启动。
  - `fixed-runtime`：校验 `CLOUDCLI_SOURCE_REPO` 的 `.git`、`package.json` 存在性与 JSON 合法性及 Git 可读性；缺失文件、`package.json` 损坏/非对象或 Git 读取失败时直接返回 `reason: 'repo-invalid'` 并附带具体 `statusError`（保留 `deployConfigured: true` 使常驻入口可见以提示修复）。只要 `builtCommit !== headCommit`（含升级、切回旧提交，以及运行构建缺少 `build-info.json` 即 `builtCommit === null` 的场景）就给出 `availableMode: 'deploy'`；源仓库未提交改动仅作琥珀色提示、不阻断部署，且在 `headCommit === builtCommit` 时按 `up-to-date` 裁决而非误判为 `dirty`。
  - **提交记录修正**：`fixed-runtime` 启动任务时 `fromCommit` 记录当前运行构建 `builtCommit ?? 'unknown'`，`targetCommit` 记录源仓库 `headCommit`。
- **执行器归属与目录派生共享**（`server/modules/system/system.module.ts`、`shared/processLock.js`、`package.json`）：
  - 将 `scripts/self-update.mjs`、`shared/networkHosts.js`、`shared/processLock.js` 纳入 `package.json` 的 `files` 发布白名单。
  - 将实例更新状态目录派生函数 `resolveUpdateDirectory(cloudcliHome, appRoot)` 收口到 `shared/processLock.js`，由 `system.module.ts` 与 `scripts/deploy.mjs` 共用，杜绝双端锁与状态路径漂移。
  - `launchUpdater` 始终调用**当前运行安装目录**（`appRoot/scripts/self-update.mjs`）的执行器，源仓库仅通过 `--repo` 提供待构建内容，杜绝跨版本升级协议失配。

### 2. 统一执行器与双策略（Update Runner）

- **单一后台进程**（`scripts/self-update.mjs`）：
  - 统一掌管 `update.lock` / `deploy.lock` 互斥、`state.json` 阶段写入、日志落盘、POSIX 进程组超时强杀（`COMMAND_TIMEOUT_MS`，杜绝外层超时后内层孤儿进程继续切换生产环境）、终止信号回滚保护、PM2 启动/重启、`/health` **连续 3 次目标 `commit` 校验**、失败回滚与成功后 `pm2 save`。
  - **终止信号保护**：在修改任何运行环境之前收到 `SIGINT`/`SIGTERM`/`SIGHUP`，立即终止在途子进程组并记为失败退出；一旦 `git-checkout` 开始修改检出目录/停止服务/替换产物，信号不再直接 `process.exit()` 跳过恢复，而是中止当前步骤并进入 `rollBack()` 恢复旧代码与服务（回滚及切换后健康检查期间屏蔽二次终止信号，确保服务不会停在半路）。
  - **`git-checkout` 策略**：`fetch` / `ff-only merge` → 依赖变更时硬链备份 `node_modules.old` 并停机安装 → 构建前后端 → 晋升 `dist` / `dist-server` → 失败或中断停机恢复 `*.old` 与原提交并重启服务，成功清理 `*.old`。
  - **`fixed-runtime` 策略**：清理死进程残留 `runtime-next-<pid>` → 校验 `ecosystem.config.cjs` 固定路径契约 →（CLI `--bump` 可选）→ 在源仓库执行 `pnpm build`（读取产物 `dist/build-info.json` 的实际 `targetCommit`）与 `pnpm pack` → 在 `runtime-next-<pid>` 执行两档源回退 `pnpm install --prod` 及 `better-sqlite3` / `node-pty` 原生兜底 → 原子切换 `runtime` ↔ `runtime-previous`（切换前开启终止信号保护直至校验或回滚结束）→ 失败自动恢复 `runtime-previous` 并重新校验健康，成功后更新全局 `cloudcli` CLI 软链并清理旧 tarball。
- **CLI 薄入口**（`scripts/deploy.mjs`）：
  - 保留 `pnpm run deploy [--bump]` 用法：前台预检 `deploy.lock` 后单次拉起 detached `scripts/self-update.mjs run` 写入 `~/.cloudcli/deploy.log`，前台仅 `tail -f` 跟读日志并透传退出码，不再维护第二套部署与浅健康检查逻辑。

### 3. 前端展示收敛

- `SidebarFooter`：在 `deployConfigured` 时保持常驻入口（有新构建或部署中高亮，已是最新中性展示版本号）。
- `SelfUpdateDialog`：完全消费后端 `installStrategy`、`canStart`、`blockReason`、`statusError`：
  - `repo-invalid`、`not-pm2` 等不可用状态明确展示红色错误原因与 `statusError`，不再误显示「已是最新」或暴露可点击的部署按钮；
  - `fixed-runtime` 在已是最新或含脏文件时保持源仓库视图（不退化为 Git 远端视图、不误报红色脏工作区阻断）；
  - 细分 `build`、`pack`、`stage-install`、`cutover`、`restart`、`rollback` 步骤进度文案。

## 用户一次性配置（生产实例）

1. `~/.pm2/ecosystem.config.cjs` 的 `cloudcli.env` 增加 `CLOUDCLI_SOURCE_REPO: '<源仓库绝对路径>'`。
2. 用新版跑一次 `pnpm run deploy`（将内置统一执行器写入固定运行目录并执行 `pm2 save`），此后即可直接在页面一键部署。

## 验证

- `server/modules/system/tests/system.service.test.ts`：覆盖双策略升级计划、`canStart`/`blockReason`、`fromCommit`/`targetCommit`（含 `builtCommit === null` 时允许部署并记录 `fromCommit: 'unknown'`）、脏工作区在 `headCommit === builtCommit` 时的 `up-to-date` 裁决、缺失文件/损坏 `package.json`/Git 异常的具体 `statusError` 透出。
- `server/modules/system/tests/keep-awake.routes.test.ts`：覆盖 `POST /api/system/update` 的 202（含 `mode: 'deploy'`）、409 拒绝码映射与 410 未启用保护。
- `server/modules/system/tests/self-update-script.test.ts`：覆盖 `git-checkout`（含停机安装依赖中途收到 `SIGTERM` 触发完整回滚重启服务）与真实 `fixed-runtime` 全链路（构建/打包/暂存安装/原子切换、`/health` 连续 3 次目标 commit 校验、目标 commit 不符或 503 时自动回滚 `runtime-previous`、子命令超时整组强杀无残留孙进程）。
- `src/modules/version-upgrade/tests/SelfUpdateDialog.test.tsx` 与 `src/modules/sidebar/tests/sidebarFooterDeployEntry.test.tsx`：覆盖无效仓库报错、非 PM2 禁用按钮、已是最新带脏文件不误拦及常驻入口三态。
- 全量门禁：`npm test`、`npm run test:client`、`npm run typecheck`、`npm run lint`、`npm run build`。

## 风险与回滚

- 首次升级前旧固定 runtime 尚无内置 `scripts/self-update.mjs`，需按既有流程跑一次 CLI `pnpm run deploy` 完成引导。
- 源仓库带未提交改动部署时构建产物指纹会带 `-dirty`（与 CLI 手动部署一致，弹窗有琥珀色提示）。
- 部署失败自动恢复 `runtime-previous` 并校验服务就绪；如需彻底关闭 Web 部署入口，移除 `CLOUDCLI_SOURCE_REPO` 环境变量即可。
