# 编排 MCP 诊断日志与防开发服覆盖

> 状态：已实施，待合入 main · 基准：c4c657a4 / 2026-12-20

## 目标

排查并降低 `agy acp` 会话中 `cloudcli-execution` MCP 工具（如 `task_merge`）偶发报 `tool task_merge is not enabled for server cloudcli-execution` 的风险，同时防止工作树开发服启动时静默覆盖全局受管 MCP 配置。

## 范围

本次改动（`fix/execution-mcp-diagnostics`）：

1. **补最小诊断日志（不记录任何 token/凭据）**：
   - `server/modules/execution/execution.routes.ts`：在 `/mcp/execution` 的 `403` / `401` / `503` 拒绝路径记录原因、HTTP 状态码、JSON-RPC `method`、`sessionId` 前缀、`peer`/`hostname` 等；
   - `server/modules/execution/execution-mcp-forward.ts`：在转发非 `2xx` 或网络/超时异常时向 `stderr`（`console.error`，绝不写 `stdout`）记录 `method`、`status`、耗时、`sessionId` 前缀与脱敏后的错误摘要。
2. **防开发服启动覆盖全局受管 MCP 配置**：
   - `server/index.ts`：在启动时对账 `cloudcli-browser`、`cloudcli-scheduled-tasks`、`cloudcli-execution` 三家受管 MCP 前增加守卫：默认仅 `installMode === 'npm'`（打包生产运行时）执行启动对账；`git` 开发模式默认跳过并打印 `console.info`。支持 `CLOUDCLI_SYNC_MANAGED_MCP=true|1` 强制开启、`false|0` 强制关闭。
   - 不改变 Settings UI 手动开关时的注册/注销行为，不修改三个模块各自的对外签名。
3. **`agy acp` 会话级动态 `mcpServers` 探针验证**（仅实测记录，本次不切换生产下发通道）。

不在本次范围：

- 不把 `cloudcli-execution` 从全局受管 stdio 桥迁移到会话级动态 `mcpServers`（属跨模块方案变更，留待后续拍板）。
- 不改动 `antigravity-acp-session-manager.ts` 运行时逻辑。

## `agy acp` 动态 `mcpServers` 探针结论（2026-12-20 实测）

环境：`agy 1.6.1`，隔离临时目录 + 临时 stdio MCP server（仅提供 `probe_echo` 工具，通过 `env: [{ name: 'PROBE_MARKER', value: 'hello-acp' }]` 注入，未写入 `~/.gemini/config/mcp_config.json`）。

| 阶段 | 结果 |
| --- | --- |
| `session/new` 传入 `mcpServers` | 立即拉起子进程并注入 env，完成握手并调用 `tools/list` |
| `session/prompt` 调用 `probe_echo` | 成功执行工具调用，`stopReason: end_turn`，回复 `"PONG:ok"` |
| `session/load` 传入 `mcpServers` | 立即拉起子进程并注入 env，完成握手并调用 `tools/list` |

额外协议观察：

- `agy 1.6.1` 连接 MCP Server 时会先发送 `server/discover`（`io.modelcontextprotocol/protocolVersion: 2026-07-28`）。
  - 若 server 不响应，`agy` 会等待约 **5 秒**后发送 `notifications/cancelled (reason: context deadline exceeded)`；
  - 若 server 返回 `-32601 Method not found`（实测当前 `/mcp/execution` 18ms 内返回 `-32601`），`agy` 会立刻回退到 `initialize`（`2025-11-25`）→ `notifications/initialized` → `tools/list`。

## 方案

1. `execution.routes.ts`：
   - 新增局部函数 `readJsonRpcMethod(body)` 安全提取 `req.body?.method`，以及 `formatSessionPrefix(sessionId)`（最多保留前 12 个字符）。
   - `403` 拒绝时打 `console.warn('[ExecutionMCP] 拒绝请求', { reason, status: 403, peer, hostname, hasOrigin, method })`。
   - `401`/`503` 拒绝时区分 `reason`：`caller_not_resolved`（缺少或无效令牌、编排关闭、会话不合法）与 `session_not_busy`（总控会话身份合法但 `isSessionBusy` 返回 `false`），打印 `console.warn('[ExecutionMCP] 拒绝请求', { reason, status, method, sessionPrefix, hasAuthHeader, hasExternalToken, hasManagedToken })`。
2. `execution-mcp-forward.ts`：
   - 缺失 `CLOUDCLI_EXECUTION_MANAGED_TOKEN` 时打 `console.error` 到 stderr 并抛出。
   - 非 `2xx` 响应和 `fetch` 异常路径均向 `stderr` 打印 `[ExecutionMCPBridge] 转发失败`，仅含 `method`、`status`、`elapsedMs`、`sessionPrefix` 和错误文本（不含 `options.token`）。
3. `server/index.ts`：
   - 新增局部函数 `shouldSyncManagedMcpOnStartup(installMode, rawFlag)`：
     - `rawFlag` 为 `true` / `1` → `true`；
     - `rawFlag` 为 `false` / `0` → `false`；
     - 其余（未设置）→ `installMode === 'npm'`。
   - 在启动时三处受管 MCP 对账外包该判断；跳过时打印一条 `console.info`。

## 验证

- 单测：
  - `server/modules/execution/tests/execution.routes.test.ts`：覆盖 `401`/`503`/`403` 及 `session_not_busy` 拒绝日志字段与零令牌泄漏。
  - `server/modules/execution/tests/execution-mcp-forward.test.ts`：覆盖非 `2xx`、网络异常、缺 token 时写入 stderr 且不泄漏 token、不污染返回值。
- 构建与静态检查：`npm run typecheck`、`npm run lint`、`npm run build`（合并前及合并后）。
- 启动守卫：`tsx` 快速断言 `shouldSyncManagedMcpOnStartup` 各分支行为（若保持为 `server/index.ts` 内局部函数，则通过子进程/代码审阅核对，不引入额外生产导出）。

## 风险与回滚

- 风险 1：日志量增加。仅在异常/拒绝路径打印单行摘要，正常 `200` 路径零日志。
- 风险 2：用户若从 `git` 源码目录直接当唯一主力实例运行，启动时不会再自动对账全局受管 MCP。可通过设置 `CLOUDCLI_SYNC_MANAGED_MCP=true` 或在 Settings UI 手动切换一次开关恢复。
- 回滚：回退本分支提交即可，无数据库或配置格式变更。
