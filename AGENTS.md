# 仓库开发指引

## 1. 开发工作流（Worktree）

所有代码改动都在 `.worktrees/` 下的独立工作树进行，**不要直接改主仓，也不要手跑 `git worktree add`**（统一走 `npm run worktree:*`，配置见 `nexus.config.json`）：

1. **新建**：`npm run worktree:new <branch>`（自动同步依赖并分配预览端口 `P`）。启动本仓开发服务使用 `SERVER_PORT=<P> VITE_PORT=<P+1> npm run dev`（忽略脚本打印的 `--port P --strictPort` 提示）。
2. **变基重验**：开发并验证完成后，在工作树内执行 `git rebase main`，在变基后的代码上再次验证。
3. **快进合入**：回到主仓单独执行 `npm run worktree:merge <branch>`（仅 fast-forward，并自动在主仓执行依赖同步与 `npm run build`；非零退出说明已合入但构建失败，需继续修复）。
4. **回收工作树**：合入成功后从主仓执行 `npm run worktree:rm <name>`（shell 不能停留在目标目录内；另可用 `worktree:ls` 查看、`worktree:isolate` 分离共享项）。

## 2. 模块代码规范

- **后端代码（`server/`）**：新建、修改、重构或评审时，必须加载并遵循 `.agents/skills/backend-module-standards/SKILL.md`（不适用于前端）。
- **前端代码（`src/`）**：新建、修改、重构或评审时，必须加载并遵循 `.agents/skills/frontend-module-standards/SKILL.md`（不适用于后端）。

## 3. 文档规范与核心架构同步

- **文档先行**：实现任务先写文档再改业务代码或测试。单独跟踪的请求写入 `docs/requirements/`，需要设计的写入 `docs/design/`（写明目标、范围、方案、验证和风险）；简单任务写最小说明，不凑流程。设计文档头部「状态」是唯一进度记录；文档先行不增加审批轮次。
- **交付与归档**：每次交付和发版前，按 [docs/README.md](docs/README.md#文档维护与归档规则) 将已完成内容同步进 `docs/core/`，并把原稿按模块合并进 `docs/archive/`。
- **核心架构同步**：改动下表路径时，必须同步更新对应中文架构文档（`scripts/hooks/check-doc-sync.mjs` 会在提交时拦截未同步变更）：

| 文档 | 覆盖范围 | 触发路径 |
| --- | --- | --- |
| `docs/core/overview.md` | 进程拓扑、数据与持久化、认证、构建与部署 | `server/index.ts`, `server/modules/database/{schema,migrations}.ts`, 构建产物布局、部署 |
| `docs/core/providers.md` | 引擎接入框架与能力矩阵 | `server/modules/providers/**`, `server/shared/{types,interfaces}.ts` |
| `docs/core/chat.md` | 聊天链路与前端时间线 store | `server/modules/websocket/**`, `src/modules/chat/**` |
| `docs/core/frontend.md` | 前端状态分层、性能守则、i18n、PWA | `src/shared/**`, 聊天渲染/性能代码 |
| `docs/core/bots.md` | 工作区 Bot、记忆系统、议程复查与 IM 通道 | `server/modules/bots/**`, `server/modules/im-channels/**`, `src/modules/bots/**` |
| `docs/core/scheduling.md` | 延时消息、定时任务与 Bot 继承 | `server/modules/scheduled-jobs/**`, `server/modules/scheduled-messages/**`, `src/modules/scheduled-jobs/**` |
| `docs/core/execution.md` | 多代理编排、工作树执行与异步任务接续 | `server/modules/execution/**`, `server/modules/task-continuations/**`, `src/modules/executions/**` |

同步原则：
- **只写架构，不写琐碎细节**：接口、协议、扩展点、能力或性能不变量变化时才更新，保持文档精炼。
- **不涉及架构的普通 bug fix 直接 `git commit --no-verify`**，不要为了过钩子硬凑文档。
- 上游的 6 篇英文文档 `docs/architecture/` 随上游合并维护，其中 04/05 已被本 fork 重构取代，以 `docs/core/chat.md` 为准。

## 4. 环境与安全红线

- **严禁重启或触发生产服务部署**：生产实例运行在独立的固定运行目录（PM2 应用名 `cloudcli`，端口 `3030`，详述见 [docs/core/overview.md](docs/core/overview.md)），与本地开发（默认 `3001` / `5173`）互不影响。检查运行状态使用 `pm2 status` / `pm2 logs cloudcli`。重启 PM2 会立刻切断在线连接，**agent 严禁执行 `pm2 restart`、`pnpm run deploy` 或调用 `/api/system/update` 等任何间接重启机制**（仅用户本人可操作）。
- **浏览器自动化跳过首次引导 Git 配置**：自动化验证遇到首启引导时**必须点击 Skip 跳过 Git 配置步骤**，防止改写宿主机 `git config --global`。若专门测试「写入全局 Git 配置」按钮，测试后必须点击「Restore global config」并用 `git config --global user.name` 复核已还原。

## 5. 按需加载的工作流

- **发版（「发布 / 发版本」）**：必须加载并严格按序执行 `.agents/skills/release/SKILL.md`。
