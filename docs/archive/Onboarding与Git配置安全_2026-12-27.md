# Onboarding 与 Git 配置安全
> 已存档：功能已落地。现行文档见 [Git操作](../requirements/Git操作.md)。

## 目标

首次运行向导（Onboarding）和设置页保存 Git 身份时，不再默认改写宿主机的全局 git 配置；需要写全局时先记录原值并可一键还原。杜绝浏览器验证实例走一遍向导就污染 `~/.gitconfig` 的事故再次发生（2026-12-26 当天 `Dev Check` / `Layout Check` 两次覆盖全局身份即由此而来）。

## 范围

- `server/modules/user/`（service、routes、module 装配）
- `src/modules/onboarding/`（Git 步骤可跳过）
- `src/modules/settings/tabs/git-settings/`（显式"写入全局/还原"操作）
- `src/shared/api.ts`、i18n（en / zh-CN 及已有同 key 的语言）
- 根 `AGENTS.md`：浏览器验证纪律一条

不改：`users` 表结构、`GET /api/user/git-config` 的既有字段（只增不改）、设置页其余部分。

## 方案

### 1. 保存身份只进应用库（默认）

`updateGitConfig`（service）删除 `applyGlobalGitConfig` 调用：身份仍校验、仍存 `users.git_name/git_email`，但不再执行 `git config --global`。设置页"保存配置"同样只落库。

`getGitConfig` 的空值自动回填（从系统全局配置只读拷入 DB）保持不变。

### 2. 写全局变成显式动作（仅限实例 Owner），写前自动记录

新增 service 方法与路由（均走已认证的 `/api/user` 挂载，且校验请求者为实例首个注册账户 Owner，非 Owner 返回 `403 GIT_GLOBAL_OWNER_REQUIRED`）：

- `POST /api/user/git-config/apply-global`：要求 DB 里已有身份（否则 400）。先 `readSystemGitConfig()` 读当前全局值，连同时间存进 userPreferences 键 `gitGlobalConfigBackup`，再执行 `git config --global user.name/user.email` 写入 DB 身份。
- `POST /api/user/git-config/restore-global`：读备份；无备份返回 404（`NO_GIT_GLOBAL_BACKUP`）。按备份逐键精确还原全局配置：非空值写回全局，备份中为 `null` 的键执行 `git config --global --unset-all`（忽略键本来就不存在的退出码 5），确保原机单项配置或完全未配置场景也能恢复原状，最后清除备份。
- `GET /api/user/git-config` 响应增加 `canManageGlobal: boolean` 与 `globalBackup: { gitName, gitEmail, savedAt } | null`，供前端展示与还原按钮可用性。

备份放 userPreferences（JSON），不加表、不出迁移；该键会出现在 `GET /api/user/preferences` 里，内容本就是非敏感的提交身份，可接受。

### 3. Onboarding Git 步骤可跳过

步骤 0 页脚在"下一步"旁加"跳过"按钮：不调用任何接口，直接进入第二步（Agent 连接）。跳过后 DB 无身份时 `getGitConfig` 会在打开设置页时用系统值回填，行为不变。

### 4. 设置页呈现

Git 设置卡描述改为"仅保存在应用内"；对 `canManageGlobal` 账户新增：

- "写入全局 git 配置"（次要按钮）：若表单存在尚未点击"保存配置"的改动，先调用 `updateGitConfig` 校验并落库，再调 `apply-global`，防止将旧身份写入全局并覆盖未保存输入；失败时显式展示错误告警。
- 备份存在时显示原值与时间，并提供"还原全局配置"按钮（调 `restore-global`）。

### 5. 验证纪律（AGENTS.md）

浏览器自动化验证本应用时：onboarding 一律跳过 Git 步骤；如确需测试"写入全局"，测毕必须点"还原全局配置"并用 `git config --global` 核对还原结果。

## 取舍

- **备份放 preferences 而非新表**：避免 schema/migration 和 core 文档联动；键值非敏感。
- **宿主机全局配置仅限实例 Owner 操作，逐键支持 `--unset-all` 还原**：`~/.gitconfig` 是宿主机进程级共享资源，与本地语音模型管理对齐，仅允许首个注册账户修改；还原时对 `null` 键执行 `--unset-all` 并放行退出码 5（键本就不存在），兼容原本仅设单项或全新机器未配置全局身份的场景。
- **扩展 `applyGlobalGitConfig` 签名支持 `string | null`**：保持单依赖入口，装配清晰。

## 验证

- `server/modules/user/tests/user.service.test.ts`：改写"保存身份并调用 Git 适配器"用例为"保存身份不触碰全局"；新增 apply-global（先记录后写入、缺身份 400）与 restore-global（写回原值并清备份、无备份 404）。
- 前端：typecheck / lint / `test:client` / `build:client`；onboarding 现有测试跑通，补跳过路径断言。
- 隔离 dev 实例（独立 `DATABASE_PATH`）全流程走一遍：跳过 Git → 完成向导 → 核对 `git config --global` 未变；设置页 apply-global → 核对全局被改且备份可查 → restore-global → 核对全局恢复原值。

## 风险与回滚

- 已有用户更新到该版本后，设置页"保存"不再同步全局——这是本次目的（默认不写全局），需要同步全局的用户走显式按钮。
- 还原功能依赖备份存在；备份只存最近一次 apply-global 前的值，连续两次 apply 后只能还原到第二次之前的值（可接受，界面展示 savedAt 说明）。
- 回滚 = revert 提交即可，无数据迁移。
