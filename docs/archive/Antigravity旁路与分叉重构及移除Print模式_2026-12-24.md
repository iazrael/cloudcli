# Antigravity 旁路与分叉重构及移除 Print 模式
> 已存档：功能已落地。现行文档见 [Provider 架构](../core/providers.md)
> 状态：已落地 · 基准：6e3ee0f8 / 2026-12-24

## 目标与范围

1. **重构 Antigravity 旁路（`/btw`）**：移除 `plan` 模式和“见 `tool_call` 即 `client.close()` 强杀进程”的做法，改为独立 `strict` 配置子目录 + `session/request_permission` 只读白名单放行 + `_meta.antigravity.systemPrompt.append` + 模型同步 + 优雅退出。
2. **优化 Antigravity 分叉（`forkSession`）**：前置源会话存在性校验、轻量化启动（`--include-default-customizations=false`）、`session/close` + 关闭 `stdin` 优雅退出后再读原生 SQLite 截取 `cloudcli-fork.jsonl`。
3. **移除 Antigravity Print 模式运行时**：删除 `antigravity-runtime.provider.ts` 中的 print 执行分支、`CLOUDCLI_ANTIGRAVITY_ACP` 开关与纯 print 单测，并将 E2E 集成测试迁移到 ACP；保留 `AntigravitySessionsProvider.normalizeMessage` 以维持 `IProviderSessions` 契约和跨引擎行身份一致性测试。

## 实测依据（`agy 1.6.4` 探针）

- `request-review + default` 下工作区 `write_file` 会直接自动放行、不触发 `session/request_permission`；`toolPermission: "strict"` 会把所有工具（含 `read_file`、`write_file`、`run_command`）都拦截到 `session/request_permission`。
- `agy acp --cli_dir_name cloudcli-side-question` 读取 `<dataRoot>/cloudcli-side-question/settings.json`，同时共享主目录 `conversations/*.db`，无需修改用户主 `settings.json`。
- `session/fork` 接受 `_meta.antigravity.systemPrompt.append`，返回 `modes`/`models`，且不重放历史通知。
- `session/close` 后关闭 `stdin` 可让 `agy acp` 在 ~600ms 内退出码 0 正常退出。

## 方案

- **`antigravity-acp-client.ts`**：新增 `shutdown(timeoutMs = 3_000)`，关闭 `stdin` 等待自然退出，超时才兜底 `close()`（`SIGTERM` → `SIGKILL`）。
- **`antigravity-acp-session-manager.ts`**：导出 `checkResumeSource`、`SIDE_QUESTION_CLI_DIR_NAME = 'cloudcli-side-question'` 和 `ensureSideQuestionSettingsPinned(cwd)`（原子写入 `<dataRoot>/cloudcli-side-question/settings.json`，锁定 `toolPermission: 'strict'` 并合并 `trustedWorkspaces`）。
- **`antigravity-fork.provider.ts`**：
  - `withFork`：前置 `checkResumeSource`；支持 `session/cancel`（中断时）→ `session/close` → `client.shutdown()`；支持 `afterExit` 钩子在子进程退出后再执行后置操作并保留失败回滚；影子会话清理命中时调用 `broadcastSessionRemoved`。
  - `antigravityFork.forkSession`：启动参数带 `--include-default-customizations=false`，退出后读 `conversations/<id>.db` 写 `cloudcli-fork.jsonl`。
  - `askAntigravitySideQuestion`：启动参数带 `--cli_dir_name cloudcli-side-question --sandbox --include-default-customizations=false`；通过 `session/fork` 的 `_meta.antigravity.systemPrompt.append` 注入旁路边界；保持 `default` 模式；按 `request.model` 匹配 `availableModels` 调 `session/set_model`；`session/request_permission` 仅对只读白名单（`read_file`、`view_file`、`view_file_outline`、`view_code_item`、`find_by_name`、`grep_search`、`list_dir`、`code_search`）回 `selected`（`allow_once`），其余一律 `selected`（`reject_once`，兜底 `cancel`）；跨工具调用分段插入 `SIDE_QUESTION_ANSWER_SEPARATOR`。
- **`antigravity-runtime.provider.ts`**：移除 print 执行路径、`CLOUDCLI_ANTIGRAVITY_ACP` 及 print 专属状态/依赖，`run()` 与 `abort()` 统一走 ACP。

## 验证与风险

- 单元与集成测试：`antigravity*.test.ts`（含迁移至 ACP 的 `antigravity-chat-e2e.test.ts`）、`row-identity-conformance.test.ts`、`provider-capabilities.test.ts`、`ephemeral-structured-prompt.test.ts`（229/229 通过）。
- 真机烟测：本机 `agy 1.6.4` 实测分叉、旁路只读放行 + 写入拒绝且正常完成 + 临时库回收 + 用户 `settings.json` 未变更，全部通过。
- 质量门禁：`npm run typecheck`、`npm run lint`、`npm run build` 均通过。
- 风险与回滚：移除 `CLOUDCLI_ANTIGRAVITY_ACP=0` 后不可回退 print 模式；未在只读白名单内的新增只读工具会被安全拒绝。回滚可直接 `git revert`。
