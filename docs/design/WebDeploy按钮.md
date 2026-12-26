# 页面一键部署（Web Deploy）

> 状态：已批准 · 基准：adc05f5cc / 2026-12-26

## 目标

npm 运行时安装（生产固定运行目录）在页面上点一下就能完成原本需要 SSH 跑 `pnpm run deploy` 的发布：构建源仓库 → 打包 → 原子切换 → 重启 PM2 → 健康检查，失败自动回滚。

## 范围与非目标

- 只服务「源仓库与运行实例同机」的私有部署；`CLOUDCLI_SOURCE_REPO` 未配置的安装（含其他 fork、git 检出装）完全不可见、不可用。
- 不 pull：部署本地仓库 HEAD 现状。
- 不加权限隔离：实例单账号，能登录即本人。
- `scripts/deploy.mjs` 零改动；健康检查保持其现有浅探测。

## 方案（deploy = self-update 的第三种 mode）

复用 self-update 全部既有机制：同一协议、同一 `POST /api/system/update` 端点、同一 `state.json` job 槽位、同一 runner 脚本、同一对话框。只按 mode 分叉：

- **协议** `shared/protocol/system-update.ts`：`SystemUpdateMode` 加 `'deploy'`；`SystemUpdateUnsupportedReason` 加 `'not-configured'`/`'repo-invalid'`、删不再产生的 `'not-git'`；`SystemUpdateStatus` 加 `deployConfigured`、`repoVersion`。deploy 模式字段语义：`headCommit`=仓库 HEAD、`dirtyFiles`=仓库脏文件、`branch`=仓库分支、无 upstream/behind/ahead/fetch。
- **service**（system.service.ts）：npm 安装走 deploy 探测——repoRoot 未配置 → `not-configured`；缺 `.git`/`scripts/deploy.mjs`/`package.json` → `repo-invalid`（入口仍显示，让用户看到原因）；非 PM2 → `not-pm2`。`availableMode='deploy'` 仅当 `repoCommit !== builtCommit`（否则 up-to-date，横幅不骚扰）。拒绝 per-mode：dirty 仅拦 pull/rebuild；diverged 不适用；up-to-date/already-running 通用。job 写入 `targetCommit = 仓库 HEAD`。
- **module**（system.module.ts）：读 `CLOUDCLI_SOURCE_REPO` 注入 `repoRoot`；`runGit` 参数化 cwd；`launchUpdater` deploy 模式改 spawn `<repoRoot>/scripts/self-update.mjs` 并加传 `--repo`。
- **runner**（self-update.mjs 唯一新增分支，~40 行）：`deploy` 模式跳过自身 git/build/swap 与 deploy.lock 抢占，补 `PNPM_HOME`（默认 `~/Library/pnpm`）前插 PATH 后，经 `runShell` 执行 `node <repo>/scripts/deploy.mjs`（其 stdout 经 deploy.mjs 自带的 tail 中继流入 update.log），按 exit code 写既有 succeeded/failed。两阶段 launch/run、pid、死进程检测、update.lock 交接全复用。
- **入口（常驻）**：`SidebarFooter` 在 `deployConfigured` 时始终渲染一行（桌面/手机两套样式照抄现有 banner）：有新构建 → 蓝色「本地有新构建可部署」（`availableMode='deploy'` 自然汇入 `updateAvailable`，折叠 ✨ 零改动）；部署中 → 复用 updating 文案；已是最新 → 灰色「构建 vX.Y.Z · 已是最新」，仍可点开弹窗。`VersionUpgradeModal` 分支条件加 `deployConfigured` → 一律进 `SelfUpdateDialog`；fork 的 git 安装行为不变。
- **对话框**（SelfUpdateDialog）：mode 感知增量——deploy 标题/提示/按钮 label（`buttons.deploy`）、源仓库信息行（branch @ commit · v版本）、脏文件改 amber 提示（不拦截）、已是最新提示；拒绝码映射加两个新 key。
- **i18n**：`versionUpdate.*`（common.json）与 `version.*`（sidebar.json）增量 key，en / zh-CN / zh-TW 三份，其余语言回落 en。

## 用户一次性配置（功能上线后）

1. `~/.pm2/ecosystem.config.cjs` cloudcli `env` 加 `CLOUDCLI_SOURCE_REPO: '<仓库绝对路径>'`，`pm2 save`。
2. 之后侧栏常驻行 → 版本弹窗 → 「部署并重启」。

## 验证

- 扩展 `system.service.test.ts`（npm+配置/未配置/无效 status、dirty 放行、up-to-date 拒绝、job 字段）、routes 测试（202/409）、`SelfUpdateDialog.test.tsx`、`SidebarFooter` 三态、runner deploy 分支测试（fixture + stub deploy.mjs，断言 env/PNPM_HOME 注入与 outcome 写入）。
- `npm run typecheck`、`npm run lint`、`npm run test:client`、`npm test`、`npm run build`。
- dev 实例（无 SOURCE_REPO）浏览器回归：UI 无变化。
- 真实部署链路由用户首次点击验收（重启纪律：agent 永不触发）。

## 风险与回滚

- deploy.mjs 并发触发先截断自身 deploy.log（既有怪癖不改）；UI 双击由 already-running 拦截。
- 部署失败由 deploy.mjs 自带回滚（runtime-previous）；功能回滚 = 删掉 env 配置即整体不可见。
- 脏树部署打 `-dirty` 指纹（同手动跑），对话框有 amber 提示。

## 进度与缺口

- 已落地：全部改动（同 commit）。
- 已知缺口：服务器 spawn 环境无 pnpm 时任务失败并在对话框展示日志尾（旧运行时不受影响）。
