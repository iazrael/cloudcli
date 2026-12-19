# 受管 MCP 稳定 Node 路径

> 状态：已落地 · 基准：e3a0aad2 / 2026-12-19

## 目标

防止 `brew upgrade node` 等升级行为导致已持久化写入各引擎配置文件的受管 MCP（`cloudcli-scheduled-tasks`、`cloudcli-browser`）因旧版本 Cellar 路径失效而启动报 `ENOENT`。

## 背景与根因

`scheduled-jobs-settings.service.ts` 与 `browser-use.service.ts` 在注册受管 stdio MCP 时，直接将 `process.execPath` 写入各引擎的配置文件。在 macOS Homebrew 环境下，Node 会把 `/opt/homebrew/bin/node` 解析为带版本号的真实路径（如 `/opt/homebrew/Cellar/node/26.5.1/bin/node`）。Node 升级后旧版本目录被删除，引擎拉起 MCP 时立即 `ENOENT` 失败；同时若线上 PM2 进程尚未重启，其进程内 `process.execPath` 仍指向已删除的旧路径，重新同步也无法自愈。

## 范围

- `server/shared/utils.ts`（及 `server/shared/index.ts`）：新增 `resolveStableNodeExecPath(execPath?, pathExists?)`。
- `server/modules/scheduled-jobs/services/scheduled-jobs-settings.service.ts`：`getMcpCommand()` 改用 `resolveStableNodeExecPath()`。
- `server/modules/browser-use/browser-use.service.ts`：`getMcpCommand()` 改用 `resolveStableNodeExecPath()`。
- 单元测试：覆盖 `resolveStableNodeExecPath` 各路径形态，及受管 MCP 注册命令验证。
- 不修改临时子进程 spawn（`task-continuation-worker-manager`、Codex runtime 等），它们随当前进程启动而不持久化到外部配置。

## 方案

`resolveStableNodeExecPath` 在写盘前将带版本号的包管理器路径还原为无版本号稳定软链：

1. Homebrew Cellar（`<prefix>/Cellar/<formula>/<ver>/bin/node`）：
   - `formula === 'node'`：依次探测 `<prefix>/bin/node`、`<prefix>/opt/node/bin/node`。
   - 版本化 formula（如 `node@22`）：探测 `<prefix>/opt/<formula>/bin/node`，避免跨主版本漂移。
2. Volta（`<voltaHome>/tools/image/node/<ver>/bin/node`）：探测 `<voltaHome>/bin/node`。
3. 探测存在则返回稳定路径；未匹配或候选路径不存在时回退原 `execPath`。

## 验证

- 单元测试覆盖：Apple Silicon / Intel / Linuxbrew 主 `node` 与 `node@22`、Volta、候选缺失回退、普通路径与 Windows 路径透传，以及 `scheduled-jobs` 注册使用稳定路径。
- 在 worktree 内运行 `npm test`（定向 + 全量相关）、`npm run typecheck`、`npm run lint`、`npm run build`。
- rebase `main` 后复测并通过 `npm run worktree:merge` 合并。

## 风险

- 若某台机器上 `<prefix>/bin/node` 指向与当前 PM2 进程不同的 Node 主版本，受管 MCP 进程会运行在当前系统激活的 Node 版本上；MCP 桥脚本仅依赖标准内置 API（`node:fs`、`fetch`、`process`），无原生插件依赖，跨次/小版本兼容风险极低。
- 对当前已在运行的线上 PM2 实例，本次代码修复需在部署生效后才作用于线上；线上即时恢复仍需用户执行 `pm2 restart cloudcli`。
