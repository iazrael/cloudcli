# 内置终端移动端体验重构与项目目录普通 Shell 启动（Issue #102）

- **状态**：阶段 A 已完成（阶段 B 待实施）
- **关联 Issue**：#102
- **分支 / 工作树**：`feat/mobile-shell`（`.worktrees/mobile-shell`）

## 一、目标与范围

1. **默认项目目录普通交互式 Shell（阶段 A）**：工作区内置终端（`Shell` 标签页）默认以当前项目或工作树真实目录作为 `cwd` 直接启动本机可信交互式 Shell，不自动启动或恢复 Agent Session，也不拼接 `cd` 命令。同项目切换聊天会话不打断、不重连、不清屏；切换项目/工作树严格隔离并按服务端身份重连仍存活的 PTY；用户手动 `cd` 后重连保留子进程当前工作目录；进程退出后进入明确结束态，不自动循环重启。保留 `ProviderLoginModal`、显式 `initialCommand` 与显式 Agent CLI 模式兼容。
2. **移动端交互体验与剪贴板安全收口（阶段 B）**：在不替换 `xterm.js` / `node-pty` / 现有鉴权 WebSocket 且零不必要外部依赖的前提下，重构免横滑双层快捷键、虚拟 `Ctrl`/`Alt` 与系统键盘及中文 IME 协同、手势互斥与字号持久化、按需软键盘与 `VisualViewport` 避让、回看离底锁与一键回底，以及绑定连接代际的安全纯文本粘贴（多行/控制字符预览确认、默认阻断 OSC 52 剪贴板读取）。

**非目标**：不引入 TermBeam 后端或网络/上传/分享/隧道/语音/Service Worker 功能，不改动聊天斜杠命令或独立插件。

## 二、阶段 A 方案设计（启动语义与 PTY 生命周期）

### 1. 显式三级启动模式与向后兼容

引入显式启动模式 `ShellLaunchMode = 'interactive' | 'command' | 'agent'`：

- `'interactive'`：工作区内置终端默认模式（`WorkspaceMain` -> `StandaloneShell` -> `Shell` 显式传入 `mode="interactive"`）。不携带聊天 `sessionId`、`hasSession` 或 `bypassPermissions`；不启用 Agent CLI 提示词扫描与 `claude_theme` 重启提示。
- `'command'`：显式命令与 Provider 登录弹窗（`ProviderLoginModal`）使用。保持 `bash -c` / `powershell.exe -Command` 执行、Codex CLI 路径改写、`isLoginShellCommand` 每次强制重建 PTY、`auth_url` 提取及退出码回调。允许空 `projectPath` 回退到服务端 `process.cwd()` 以兼容无项目上下文的登录弹窗。
- `'agent'`：启动或恢复指定 Provider CLI（未显式传 `mode` 的旧调用按既有 `isPlainShell` / `initialCommand` / `provider` 规则归一化为 `'command'` 或 `'agent'`，当 `isPlainShell=true` 且无 `initialCommand` 时归一化为 `'interactive'`）。

### 2. 服务端无歧义 PTY 身份、目录复核与代际防串写

- **认证主体提取**：`websocket-server.service.ts` 将 `AuthenticatedWebSocketRequest` 传入 `handleShellConnection(ws, dependencies.shell, incomingRequest)`（第三参数可选，兼容现有单测）。服务端从 `request.user` 提取稳定主体标识（`userId ?? id ?? username`，未注入请求对象时回退 `'local'`），绝不信任客户端自报身份。
- **重连前目录校验与 `realpath` 规范化**：无论新建还是重连，非空 `projectPath`（及 `'interactive'` / `'agent'` 模式的所有请求）必须先通过 `fs.statSync`（确认为目录）与 `fs.realpathSync` 规范化软链接路径；目录已删除或非法时直接返回 `{ type: 'error', message: 'Invalid project path' }`，并清理该键下可能残留的失效会话，绝不跳过目录检查直接重连。
- **无歧义 PTY Key**：
  - `interactive`：`${principalKey}::${realCwd}::interactive`（与聊天 `sessionId` 完全解耦）。
  - `command`：`${principalKey}::${realCwd}::command::${sha256(initialCommand)}`（消除原 16 字符 Base64 前缀截断碰撞）。
  - `agent`：`${principalKey}::${realCwd}::agent::${provider}::${sessionId ?? 'default'}`。
- **旧连接代际隔离**：`input` 与 `resize` 消息处理前校验 `ptySessionsMap.get(ptySessionKey)?.ws === ws` 且 `pty === shellProcess`，阻止已被新连接顶替的旧 WebSocket 继续向 PTY 注入输入或改写尺寸。
- **原生交互式 Shell 启动**：`interactive` 模式直接 `pty.spawn(shellBin, shellArgs, { cwd: realCwd, ... })`：
  - POSIX（macOS / Linux）：优先验证 `process.env.SHELL`（非空绝对路径、常规可执行文件），失败按 `/bin/zsh` -> `/bin/bash` -> `/bin/sh` 顺序探测回退，参数 `['-i']`。
  - Windows：优先探测 `pwsh.exe` 回退 `powershell.exe`，参数 `['-NoLogo']`。
- **明确退出通知**：PTY `onExit` 时除输出退出提示行外，发送结构化帧 `{ type: 'exit', exitCode, signal }` 并清理注册表；前端收到 `exit` 帧后标记终端进程已退出，展示明确重开入口而不自动重连循环，同时保留终端缓冲区中已打印的输出供查看。

### 3. 前端工作区保活与会话解耦

- `WorkspaceMain.tsx`：记录当前项目下是否已打开过 `shell` 标签页，首次打开后采用 `block / hidden` 容器保活（以项目路径为 `key` 隔离不同项目/工作树），传入 `mode="interactive"` 与 `session={null}`，使同项目内切回聊天或切换聊天会话不卸载终端、不断开 WebSocket。
- `useShellRuntime.ts` & `useShellConnection.ts`：`interactive` 与 `command` 模式下忽略 `selectedSession` 变化；`useShellTerminal.ts` 在容器隐藏（宽高为 0）时跳过 `fit()` 与 `resize` 上报，重新激活（`isActive` 变为 `true`）时补做一次 `fit()` 同步尺寸。

## 三、验证与风险控制

- **阶段 A 自动化验证**：
  - 服务端单测 + 真实 `node-pty` 集成测试：含空格与中文目录名下启动 `interactive` 模式验证真实 `pwd`/`Get-Location` 输出且进程保持交互存活；模拟 `cd` 子目录后断线重连验证内核 `cwd` 保持、强制重启（`forceRestart`）恢复项目初始目录；同项目切换 10 个不同 `sessionId` 验证复用同一 PTY；不同用户主体、不同工作树目录、软链接真实路径及 `interactive`/`command`/`agent` 三模式互不串用；旧连接迟到 `input`/`resize` 被拒绝；目录删除后重连被拒绝；`exit` 结构化帧正常送达。
  - 前端单测：`interactive` 模式发送 `init` 帧不含聊天 `sessionId`、切换 `selectedSession` 不断连、收到 `exit` 帧进入已退出状态且不自动重连、现有 `ProviderLoginModal` / 主题 / 错误帧 / i18n 单测无回归。
  - 静态门禁：`npm test`、`npm run test:client`、`npm run typecheck`、`npm run lint`、`npm run build`，同步更新 `docs/core/chat.md`。
- **主要风险**：
  - `node-pty` 在受限环境或非标准 `SHELL` 环境变量下 spawn 失败：通过可执行文件 `fs.accessSync(..., fs.constants.X_OK)` 校验与多级标准路径回退兜底。
  - 隐藏容器中 `FitAddon.fit()` 计算出 0 列 0 行导致异常 `resize`：在前端 `fit` 入口检查容器 `clientWidth > 0 && clientHeight > 0`，服务端对 `cols` / `rows` 施加合理正整数边界（`1..500`）。
