# dev server 自动冒烟

> 已存档：已落地为 `scripts/dev/dev-smoke.mjs`（`npm run smoke:dev`），用法见脚本头注释。现行文档见 scripts/dev/dev-smoke.mjs。
>
> 状态：已落地 · 基准：2b64cea4 / 2026-12-23

## 目标

AI 会话在 dev server 上做验证时不再因 401 跳过测试：一条命令完成「起隔离环境的 dev server → 自动拿登录态 → 跑受保护端点冒烟 → 清理」。

## 背景（根因，已核实）

- dev server 未设 `DATABASE_PATH` 时默认连 `~/.cloudcli/auth.db`（`server/load-env.ts`），该库已有用户。
- register 只在空库放行：`server/modules/auth/auth.service.ts` 的 `register` 先查 `users.hasUsers()`，已有用户直接 403 `AUTH_USER_ALREADY_CONFIGURED`。
- 所以裸起的 dev server 既登不了也注册不了，受保护 API 全部 401。

## 方案

`scripts/dev/dev-smoke.mjs`（package.json 别名 `npm run smoke:dev`），不改任何认证代码，只用两个既有机制：`DATABASE_PATH` 环境变量（`server/load-env.ts` 支持覆盖默认库）和空库放行的 `/api/auth/register`。

1. 端口预检（默认 3730，`--port` 可改），占用则报错退出。
2. 以 `DATABASE_PATH=<mkdtemp>/auth.db`、`SERVER_PORT=<port>`、`HOST=127.0.0.1` spawn 真实 server（`node_modules/.bin/tsx`，参数同 `npm run server:dev`）。临时库为空 → 迁移自动建表。
3. 有界轮询 `/api/auth/status`（60 次 × 500ms）就绪；`needsSetup` 时 `POST /api/auth/register` 注册一次性用户，拿回 JWT。
4. 对受保护端点逐个 GET 断言 200：`/api/auth/user`、`/api/projects`、`/api/bots`、`/api/user/onboarding-status`、`/api/scheduled-jobs/settings`。
5. `--client` 模式额外起 vite（`VITE_PORT=port+1`），API 冒烟通过后打印可注入 `localStorage('auth-token')` 的 token 与页面地址，进程存活到 Ctrl-C，供浏览器 UI 测试。两个实现要点：
   - vite 读 stdin 做键盘快捷键，EOF 即退出；代理/CI 会话没有 TTY（stdin 是 /dev/null），所以 vite 的 stdin 用一根永不写入的管道保持打开。
   - `HOST=127.0.0.1` 归一成 `localhost` 后，node 在 darwin 上解析到 `::1`，vite 只绑 IPv6 回环。就绪探测必须同时试 `localhost` 与 `127.0.0.1` 两个地址族。
6. 退出时 SIGTERM 子进程（3s 后 SIGKILL 兜底）并删除临时目录；一次性密码每次随机生成，不落盘、不复用。

## 验证（2026-12-23 实测）

- 正常路径：`npm run smoke:dev` 全部 5 项检查 PASS，退出码 0。已通过。
- 失败路径：预占 3730 后运行，报 `API server port 3730 is already in use`，非零码退出且未起子进程。已通过。
- `--client` 模式：token 打印到 stdout；对照请求无 token → 401、带 token → 200（证明检查点测的是认证后路径）；UI `http://localhost:3731` 返回 200。已通过。
- 清理：SIGTERM 后 3730/3731 释放、临时库目录删除、无残留进程。已通过。

## 风险

- 冒烟 server 与其他环境共享引擎 CLI 发现等本机读取路径，但不共享数据库；临时目录随进程删除。
- `--client` 模式 token 打印到 stdout：对应的是一次性临时库，进程退出即失效，无泄露面。
