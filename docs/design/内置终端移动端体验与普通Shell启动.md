# 内置终端移动端体验重构与项目目录普通 Shell 启动（Issue #102）

- **状态**：阶段 A 与阶段 B 已完成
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
- **重连前目录校验、`realpath` 规范化、异常分级与尺寸同步**：无论新建还是重连，非空 `projectPath`（及 `'interactive'` / `'agent'` 模式的所有请求）必须先通过 `fs.statSync`（确认为目录）与 `fs.realpathSync` 规范化软链接路径；区分目录确实不存在（`ENOENT` / `ENOTDIR` / `ELOOP`）与权限异常（`EACCES` / `EPERM`）或临时 I/O 故障，仅在确认底层真实目录也不存在时回收当前认证主体下的孤儿 PTY（若仅历史软链别名被删而真实目录仍存活则仅移除失效别名），避免误杀存活 PTY；重连复用已有 PTY 时按客户端携带的校验后 `cols/rows` 立即执行 `pty.resize()`，避免手机接管桌面终端后尺寸停留在桌面列宽。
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

## 三、阶段 B 方案设计（TermBeam v1.25.5 交互移植与安全收口）

### 1. 移植来源、许可证与清理清单

- **上游来源**：`TermBeam v1.25.5`（commit `efd979abcebe20991686219940e6f1f9917f2726`，MIT License，`Copyright (c) 2025 TermBeam Contributors`）。所有移植/改编文件头部完整保留 MIT 版权声明、源文件路径与本地安全裁剪说明。
- **零新增外部依赖**：不引入 TermBeam 的 `@use-gesture/react`、`zustand`、`sonner`、`@dnd-kit/*` 或打包字体，`package.json` 保持零新增依赖。
- **彻底移除旧交互实现**：删除 `src/modules/shell/utils/mobileTerminalSelection.ts` 与 `src/modules/shell/TerminalShortcutsPanel.tsx`（及 `src/shared/types.ts` 中仅供旧模块使用的 `MobileTerminalSelectionManager`），确保全局仅有一套触摸手势与快捷键事件链路。

### 2. 模块映射与移动端体验改造

- **终端视图、触控手势与按需软键盘（`hooks/useShellTerminal.ts`、`utils/shellTouchScrollController.ts`、`utils/terminalStyles.ts`）**：
  - 移植自 TermBeam `hooks/useXTerm.ts` 与 `components/TerminalPane/TerminalPane.tsx`，将触摸手势、滚动状态机与 xterm `_core._renderService` 私有单元格尺寸访问独立拆入 `utils/shellTouchScrollController.ts`。
  - `.xterm-screen > * { pointer-events: none; }` 修复 `xterm.js #3613` 跨字符 `<span>` 断触；小屏触控设备使用无闪烁 DOM 渲染器、隐藏内置滚动条并按容器全宽计算列数。
  - **按需软键盘 + iOS 700ms 防闪退护栏**：触屏设备打开终端不自动 `focus()`；仅在画布内短距轻点（`< 10px`）或点击工具栏「键盘」按钮时聚焦 `.xterm-helper-textarea`，并在 700ms 护栏期内抑制程序化重聚焦与合成 `click`；退出 TUI 备用屏幕时若原已打开键盘则自动恢复隐藏 `textarea` 焦点（`xterm.js #789`）。
  - **完整接管触摸序列、0ms 离底锁定、备用屏幕滚轮合成与长按复制**：父容器捕获阶段全程阻断 `touchstart`/`touchmove`/`touchend`/`touchcancel` 向 xterm 内部冒泡（消除 `< 4px` 微移泄漏导致的旧坐标跳滚）；`normal` 缓冲执行 `0.96` 阻尼惯性滚动并在滚动发生时 0ms 同步更新离底锁与取消挂起 `autoScrollRaf`（仅对悬浮回底按钮 UI 做 80ms 节流，持续输出不强行跳底）；`alternate` 备用屏幕（`vim` / `less` / `tmux`）派发合成 `WheelEvent` 交由 xterm 转义；单指静止长按 `550ms` 呼出原生文本选择复制层。
  - **双指缩放与偏好持久化**：捕获阶段双指捏合实时缩放字号（范围 `8..32` px，50ms 节流，`preventDefault` 阻止整页缩放与误选区/误发键），通过 `src/shared/userSettings.ts` 的 `terminalFontSize` 持久化。
- **视口避让、软键盘顶栏折叠与 resize 合并（`hooks/useMobileKeyboard.ts`、`Shell.tsx`、`ShellHeader.tsx`、`WorkspaceHeader.tsx`）**：
  - 移植自 TermBeam `hooks/useMobileKeyboard.ts`（`VisualViewport` 高度差与横竖屏旋转 500ms 护栏）并监听 `<html data-keyboard-open>` 属性变化保持同步；结合容器底部与 `visualViewport.offsetTop + visualViewport.height` 的实际遮挡差值动态补偿底部内边距，兼容 `WorkspaceMain`（已收缩视口，零双重位移）与 `ProviderLoginModal`（固定全屏弹窗）。
  - `ShellHeader` 采用浅色/深色自适应紧凑语义样式（去除写死深灰底与高饱和红块）；移动端在 `Shell` 标签页弹起软键盘时自动折叠 `WorkspaceHeader` 与 `ShellHeader`，并将终端画布外边距收紧至 `px-1.5 py-0.5`，最大化软键盘上方的可视终端行数，收起软键盘后自动恢复。
  - `ResizeObserver`（跳过 0 宽高隐藏态与 `±1px` 抖动，120ms 防抖）、屏幕旋转（150ms）与键盘动画（弹起 320ms / 收起 32ms）统一合并 `fit()`，且仅在 `{ cols, rows }` 实际变化时向服务端发送 `resize`。
- **紧凑无色块快捷键栏与修饰键/IME 编码（`ShellTouchBar.tsx`、`utils/shellKeyEncoding.ts`）**：
  - 移植自 TermBeam `components/TouchBar/TouchBar.tsx`、`defaultKeys.ts` 与 `components/CustomKeysModal/keyCombo.ts`，彻底剔除 `SpeechRecognition` 语音识别与图片上传。
  - 采用低噪扁平单色键帽（仅激活黏滞 `Ctrl`/`Alt` 时主色高亮，使用正常行高避免 `PgUp`/`PgDn` 下伸字母裁切，`320px ~ 430px` 零横向溢出）：
    - 软键盘收起时（8 列紧凑双排，`34px` 行高）：第一行 `Esc`、`Tab`、`Ctrl`、`Alt`、`←`、`↓`、`↑`、`→`；第二行 `复制`、`粘贴`、`^C`、`⇧Tab`、`↵`（双列宽）、`键盘`、`⋯`（展开第三行 `^D`、`^Z`、`^L`、`Home`、`End`、`PgUp`、`PgDn` 与工具栏折叠）。
    - 软键盘弹起时（自动收为 10 列单排核心键，`32px` 行高）：`Esc`、`Tab`、`Ctrl`、`Alt`、`^C`、`←`、`↓`、`↑`、`→`、`收起键盘`，省去与系统软键盘重复的回车键与次级行高。
  - `Ctrl` / `Alt` 激活态同时作用于虚拟键与下一次系统键盘输入；监听 `.xterm-helper-textarea` 的 `compositionstart` / `compositionend`，中文 IME 组合输入期间不拦截、不篡改字符；切换终端、断线、取消或失焦时自动复位修饰键。
- **复制弹层与安全纯文本粘贴网关（`modals/ShellCopyOverlay.tsx`、`modals/ShellPasteModal.tsx`、`hooks/useShellInputGateway.ts`）**：
  - 剔除 TermBeam「选中文本自动写剪贴板」与「粘贴图片自动上传」。
  - `oscClipboardProvider.readText` 恒返回 `''`，彻底封堵 OSC 52 程序输出读取系统剪贴板；`oscClipboardProvider.writeText` 仅限 `command`（登录/显式命令）模式触发显式用户授权条（`interactive` 与 `agent` 模式均拒绝）。
  - 统一输入与粘贴网关在异步开始前捕获 `{ projectKey, mode, socket, generation }` 快照并对粘贴及主动用户操作绑定 `isActive` 可见状态；终端切入隐藏态、切换目录、关闭、重连或断线立即失焦、递增代际作废异步粘贴并关闭待确认弹窗，同时保留隐藏态 xterm 自动终端协议应答（如 `CPR` 光标坐标、`OSC 10/11` 颜色查询应答）透传至存活 PTY。单行无 `Tab`/控制字符纯文本直接粘贴；含换行、`Tab` 或其他控制字符的文本弹出 `ShellPasteModal` 展示转义高亮预览，确认后按 `terminal.modes.bracketedPasteMode` 包裹 `\x1b[200~...\x1b[201~`（迭代清洗内嵌闭合标记防逃逸，且不追加 Enter）；剪贴板权限拒绝或不支持时自动降级为模态框内原生粘贴文本框。

## 四、验证与风险控制

- **阶段 A 自动化验证**：
  - 服务端单测 + 真实 `node-pty` 集成测试：含空格与中文目录名下启动 `interactive` 模式验证真实 `pwd`/`Get-Location` 输出且进程保持交互存活；模拟 `cd` 子目录后断线重连验证内核 `cwd` 保持、强制重启（`forceRestart`）恢复项目初始目录；同项目切换 10 个不同 `sessionId` 验证复用同一 PTY；不同用户主体、不同工作树目录、软链接真实路径及 `interactive`/`command`/`agent` 三模式互不串用；旧连接迟到 `input`/`resize` 被拒绝；目录删除后重连被拒绝；`exit` 结构化帧正常送达。
  - 前端单测：`interactive` 模式发送 `init` 帧不含聊天 `sessionId`、切换 `selectedSession` 不断连、收到 `exit` 帧进入已退出状态且不自动重连、现有 `ProviderLoginModal` / 主题 / 错误帧 / i18n 单测无回归。
  - 静态门禁：`npm test`、`npm run test:client`、`npm run typecheck`、`npm run lint`、`npm run build`，同步更新 `docs/core/chat.md`。
- **主要风险**：
  - `node-pty` 在受限环境或非标准 `SHELL` 环境变量下 spawn 失败：通过可执行文件 `fs.accessSync(..., fs.constants.X_OK)` 校验与多级标准路径回退兜底。
  - 隐藏容器中 `FitAddon.fit()` 计算出 0 列 0 行导致异常 `resize`：在前端 `fit` 入口检查容器 `clientWidth > 0 && clientHeight > 0`，服务端对 `cols` / `rows` 施加合理正整数边界（`1..500`）。
