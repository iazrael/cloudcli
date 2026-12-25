# Antigravity 自动中文标题

> 状态：已实现（2026-12-25）

## 目标

Antigravity（`agy`）原生在 `conversation_summaries.db` 中自动写入的会话标题多为英文，影响中文阅读。本方案为 Antigravity 封装独立的 `generateTitle` 接口与后台标题调度服务，固定调用 `gemini-helium-low` 始终生成简洁中文标题，并在开启时阻止同步器用引擎原生英文标题覆写本地标题。

## 范围

- 后端 `server/modules/providers/`：
  - 新增 `list/antigravity/antigravity-session-title.ts`：封装 `generateAntigravitySessionTitle`，走 `runEphemeralAgentPrompt` 的 `antigravity-oneshot` 无工具临时会话通道，使用 `gemini-helium-low` 生成简洁中文单行标题。
  - 改动 `server/modules/database/{schema,migrations,repositories/sessions.db}.ts`：`sessions` 表新增可空列 `auto_title_status`（`NULL` / `'generated'` / `'failed'` / `'legacy'`），持久化单次生成结果，重启不丢状态；迁移时存量已有非占位符标题的 `antigravity` 会话标为 `'legacy'`。
  - 新增 `services/antigravity-session-title.service.ts`：对外提供 `generateTitle`、`enqueue`、`getSettings`、`updateSettings`，进程内串行排队、同目标合并去重、30s 总截止时间、写库后发 `metadataOnly` 广播；每会话最多尝试一次（首轮中断/重启未触发时，后续首个正常回合补跑一次），失败直接持久化 `'failed'` 不重试，并尝试读取 agy 原生标题立即回填。
  - 改动 `list/antigravity/antigravity-runtime.provider.ts`：正常用户回合成功后异步入队，不阻塞主聊天；`unattended` / `suppressNotifications` 临时回合不入队，杜绝递归。
  - 改动 `list/antigravity/antigravity-session-synchronizer.provider.ts`：当 Antigravity 自生成标题开关开启、模型可用且会话状态不是 `'failed'` 时，将 `conversation_summaries.db` 的 `title` 标记为 `generated: false`（仅无名/占位名时兜底，不覆写已有标题）；关闭开关、模型下线或生成失败后恢复跟随引擎原生标题。
  - 改动 `provider.routes.ts`：提供 `GET/PUT /api/providers/antigravity/session-titles/settings`（默认开启，持久化于 `app_config`）。
  - 改动 `server/shared/types.ts`：新增跨文件共享类型 `AntigravitySessionTitleTarget`。
- 文档：`docs/core/providers.md` 同步架构说明。
- 不含前端页面开关或手动重生成按钮。

## 方案

1. **标题生成（`antigravity-session-title.ts`）**：
   - 固定使用 `model: 'gemini-helium-low'`、`effort: 'low'`（即使 `agy models` 回退到内置目录，带后缀 id 也能经 `resolveAntigravityModelArgs` 原样透传）。
   - 复用 `runEphemeralAgentPrompt({ provider: 'antigravity', ... })`：`disableMcp: true`、`unattended: true`、`residentBetweenTurns: false`、`suppressNotifications: true`，自动屏蔽侧边栏索引并在结束后清理临时原生会话。
   - 提示词要求始终输出简洁中文单行标题（不超 36 字、无 Markdown/引号/前缀/结尾标点），严格返回 `{"title":"..."}` JSON，将用户输入视为纯数据；解析时做 JSON 提取、去污染校验和截断。
2. **后台调度（`antigravity-session-title.service.ts`）**：
   - `CONFIG_KEY = 'antigravity_session_titles_enabled'`，缺省为 `true`。
   - 资格检查：开关开启、未超截止时间、会话存在且 `provider === 'antigravity'`、`provider_session_id` 匹配、未归档、未手动锁名（`name_locked = 0`）、非分支会话（`forked_from_session_id IS NULL`）、非 Bot 会话（`bot_id IS NULL`）。
   - 使用 `sessionsDb.applyAutomaticSessionName` 条件更新本地名称，成功后通过 `broadcastSessionUpserted(sessionId, { metadataOnly: true })` 通知前端。
   - 失败仅记 `[AntigravityTitle]` 警告日志，保留首句/原名，不中断主聊天。
3. **防覆盖与模型下线降级（`antigravity-session-synchronizer.provider.ts`）**：
   - 仅当开关开启、当前账号动态模型目录未确认下线 `gemini-helium-low`、且该原生会话未发生标题生成失败时，`deriveSessionName` 返回 `{ name: title, generated: false }`，防止 agy 英文标题覆盖本地中文标题；用户手动改名锁（`name_locked = 1`）语义不变。
   - 若 `agy models` 动态目录不含 `gemini-helium-low`（跳过内置 fallback 误判），调度服务直接跳过标题生成，同步器恢复 `generated: true`，不再压制或覆盖 agy 自动生成的标题；若某会话在生成时调用失败，该会话同样放行 agy 原生标题。

## 验证

- 新增单元测试：`antigravity-session-title.service.test.ts`（覆盖 `generateTitle`、中文解析与消毒、串行与去重、资格过滤、开关关闭中止、模型下线与单次失败放行原生标题、同步器防覆盖、路由读写）。
- 更新/复跑已有测试：`antigravity.test.ts`、`provider.routes.test.ts`。
- 执行 `npm run typecheck`、`npm run lint`、`npm run build`。

## 风险与回滚

- **额外请求与清理**：每次新会话首轮会额外触发一次 `gemini-helium-low` 临时请求；已复用 `ephemeral-structured-prompt` 的防索引标记与磁盘清理逻辑，若失败或超时自动保留首句标题并放行 agy 原生标题。
- **模型下线降级**：当账号动态目录不再提供 `gemini-helium-low` 时，自动跳过生成并恢复跟随 agy 原生标题；也可随时通过 `PUT /api/providers/antigravity/session-titles/settings` 手动关闭。
