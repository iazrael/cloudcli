> 状态：实施中 · 基准：af000ebc6 / 2026-12-27

# oxlint 存量 warning 清理

## 目标

把全仓 oxlint 存量 warning 清到 0，不改变任何运行时行为（除警告本身指向的缺陷修复）。分阶段推进，每阶段独立验证、独立提交。

## 范围

`npx oxlint src/ server/` 的全部 warning（当前约 364 个，数字以实跑为准）。`shared/`、`electron/`、`plugins/`、`scripts/` 不在 lint 覆盖范围内，本次不动。

## 方案

### 阶段一：自动修（已完成）

`npm run lint:fix` 多轮收敛后手工补齐，覆盖三类纯风格规则：

- `tailwind/classnames-order`：类名重排，fixer 全清。
- `import/no-duplicates`：合并重复 import，fixer 全清。副作用 import（`import '@/modules/i18n'`）被并入同模块的具名 import 且位置不变，ESM 下模块求值仍只发生一次，语义不变。
- `importx/order`：fixer 分多轮收敛后剩 13 处，其中 11 处为零风险手工修（`import type` 悬置在语句后、纯排序，编译期擦除或 import 提升保证语义不变）；剩 2 处是 server 路由测试故意把 import 放在 `process.env.HOME` 重定向之后（tsx 按源码位置转 require），**不能挪**，转阶段二用带理由的行级 disable 处理。

验证基线：oxlint 计数从 364 降到 211，0 error；diff 中核对过全部被删副作用 import 的模块在文件内仍有 import。

### 阶段二：机械半自动修（已完成）

- `eslint/no-unused-vars`（17 个 / 12 文件）：8 个未用 import/type 删除、7 个未用解构参数移除或 `_` 前缀、2 个死变量删除。删前逐个确认非刻意保留（`src/shared/types.ts` 的 5 个类型走 `export type {} from` 直连重导出，import 内的名字是纯冗余）。
- `importx(order)` 剩 2：HOME 重定向路由测试加 `eslint-disable-next-line importx/order` + 理由（tsx 按源码位置转 require，第二段 import 必须留在 `process.env.HOME` 重定向之后）。
- `no-unsafe-optional-chaining`（5 个）：zcode-provider-config 两处把 `readObjectRecord(...)?.x` 提取一次再用 `Array.isArray` 守卫（顺带少算一次）；3 处测试改为先 `assert.ok` 存在性再取值，失败时断言信息更明确。
- `no-async-promise-executor`（1 个）：agent.routes.ts 的 cloneGitHubRepo 改为同步 executor + async IIFE，原 executor 内已有完整 try/catch 走 reject，行为等价。

### 阶段三：React Compiler 语义类（需逐个判断，行为敏感）

按风险从低到高：

1. `react-hooks/exhaustive-deps`：补依赖或给出理由的定向抑制。风险是 effect 触发频率变化，需逐个确认。
2. `react/only-export-components`：非组件导出迁出组件文件。低风险但改动文件公开面（import 路径变化）。
3. `react(refs)`：渲染期读写 `ref.current`。多为 latest-ref 模式，改成 useEffect 内写入或专用 hook；涉及并发渲染语义。
4. `react(set-state-in-effect)`：effect 内直接 setState。改法是渲染期推导或事件驱动更新；量大（约 89 个），逐模块推进。
5. 零星：`immutability`、`purity`、`preserve-manual-memoization`、`static-components`、server 侧 `no-unsafe-optional-chaining`、`no-async-promise-executor`。

每类单独提交，修一类验证一类。

## 验证

每阶段：`npx oxlint src/ server/` 计数下降且无新增 error；`npm run typecheck`；`npm run build`；`npm run test`（server）与 `npm run test:client`。

## 风险与回滚

- 单分支单提交序列，回滚即 revert 对应提交。
- 阶段三改动行为语义，每个提交只覆盖一个规则类别，出问题可定位。

## 进度与缺口

- 阶段一：已完成（364 → 211）。
- 阶段二：已完成（211 → 186）。
- 阶段三：待用户按类（3a–3e）确认后实施；详细逐类影响说明见交付记录。
- 已知缺口：`bot-workspace-watcher.test.ts` 在全量并发下偶发超时（main 上同样复现），与本次清理无关，建议单独放宽等待窗口。
