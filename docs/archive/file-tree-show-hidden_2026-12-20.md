# 文件树「显示隐藏与忽略文件」开关（按项目记住）
> 已存档：已落地并随 2.35.0 发布（2026-12-20 对照代码核实）；此为过程原稿，界面细节不进核心文档。

状态：已实施（按项目记住；待合入 main）
基准：feat/file-tree-show-hidden-per-project @ 2026-12-17

## 目标

文件管理器（File Tree）的显示隐藏/忽略文件开关按项目记住：激活后把被 gitignore/内置忽略名单挡住的文件与目录一并加载出来，用于临时排查。记忆存在浏览器本地，切换项目时恢复该项目的选择，刷新页面后仍保留；每个项目默认关闭。

## 范围

- 服务端 `POST /api/file-tree/projects/:projectId/directories` 增加 `showHidden` 可选布尔。
- 服务端目录列举在 `showHidden` 时跳过 ignore 规则（`.git/info/exclude`、各级 `.gitignore`）与 fallback 内置忽略名单。
- 前端 File Tree 工具栏切换按钮：切换后重读根目录与当前已展开目录，收起目录标记 stale 在下次展开时按新模式重读。
- 开关选择按项目保存在浏览器 localStorage；服务端不存任何偏好，跨浏览器/设备不同步。

不改动：

- 搜索（`searchFiles`）继续遵循 ignore 规则，索引上限 20 万文件不变；
- 工作区浏览器（`browseWorkspace`，建项目选目录用）保持原过滤；
- 写入/删除等操作的边界校验不变（隐藏模式只是显示层变化）。

## 方案

- 常驻排除（任何模式都不显示）：`.git`、`.svn`、`.hg` 三个 VCS 内部目录——纯版本控制元数据，无浏览价值且可能巨大。`node_modules`、`dist` 等其余目录在隐藏模式下放行。
- 单目录 5000 条上限（`MAXIMUM_DIRECTORY_ENTRIES`）与 `truncated` 标记保持不变；目录懒加载不变，因此激活开关只影响已展开目录的条目数，不会触发全项目扫描。
- 图标约定：眼睛语义只属于隐藏开关——未显示时是斜线眼（EyeOff，ghost 底），显示中是睁眼（Eye，实心底）；紧凑视图让出 Eye 改用 Rows3，避免"眼睛=显示隐藏"的误读（用户实机反馈混淆后定案）。
- 记忆结构：单 key `cloudcli-file-tree-show-hidden` 存启用该开关的项目 id 数组，解析容错（非法 JSON/非字符串元素丢弃后按空集处理），与侧栏 `cloudcli-expanded-projects` 同款。默认关闭，因此只需记"开"的项目。
- 项目切换竞态：`useLazyFileTree` 的 showHidden 翻转 effect 加守卫——`projectId` 与 `showHidden` 同一次渲染都变化时只走项目重载 effect（它用包含新模式的 fetchDirectories 读根目录），翻转 effect 跳过，避免在项目重载之上再叠一次多余的根目录重读、并中止刚发出的项目重载请求。

## 验证

- 服务端测试：隐藏模式显示 gitignored 文件、fallback 忽略目录与 node_modules；`.git` 仍不显示；路由透传 `showHidden`。
- 前端测试：切换开关后根目录与已展开目录按新参数重读；开关按项目隔离（A 开、B 关互不影响）；组件重挂载后从 localStorage 恢复该项目选择；非法存储容错按空集处理；项目切换伴随开关变化时不再触发翻转重读。
- `npm run typecheck`、lint、build、相关测试套件全绿。

## 风险

- 隐藏模式下大目录（如 node_modules）条目变多，受 5000 条/目录上限兜底。
- 搜索结果与树显示不一致（搜索仍隐藏 ignored 文件），属已知边界。
- 记忆仅存浏览器本地，换浏览器/设备后各项目回到默认关闭。
