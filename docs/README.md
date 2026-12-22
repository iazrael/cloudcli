# 文档索引

## 核心架构（活文档，只写已实现事实）

- [系统全景](core/overview.md) 进程拓扑、目录地图、数据与持久化、认证边界、构建与部署。
- [Provider 架构](core/providers.md) 六家引擎接入框架、能力矩阵、各引擎协议细节。
- [聊天链路](core/chat.md) 发送侧 run 旅程、断线恢复、时间线 store 与渲染契约。
- [前端架构](core/frontend.md) 状态分层、性能守则、i18n、PWA、多代理编排监管。

## 需求（活文档，用户可见行为与验收标准）

- [Claude 账号显示](requirements/Claude账号显示.md) 设置页与额度区的 Claude 账号身份展示。
- [Codex 会话标题](requirements/Codex会话标题.md) 自动命名行为与开关。
- [Codex 驻留停止](requirements/Codex驻留停止.md) 驻留进程的停止语义与文案。
- [全局编排任务](requirements/全局编排任务.md) 侧边栏入口、筛选和项目内任务处置、总控任务条。
- [图片预览](requirements/图片预览.md) 统一图片查看器与本地图片引用解析。
- [引用回复](requirements/引用回复.md) 消息引用与跨会话跳转。
- [输入框上下文用量](requirements/输入框上下文用量.md) 用量 chip、移动端状态行与分母口径。

## 设计（在途方案，落地后移入 archive/）

- [Codex 会话驻留](design/Codex会话驻留.md) 一个应用会话一个 app-server 进程的驻留模型；残余待真实账号验收项与后续清单。
- [Codex 子代理状态与主会话接续修复](design/Codex子代理状态与主会话接续修复.md) 主会话自动接续按用户决定先观察，不加补偿唤醒。
- [Codex 异步提问卡](design/Codex异步提问卡.md) 回合中途提问的卡片化；第三轮评审拍板项实施中。
- [Codex 编辑消息后驻留进程复用旧线程](design/Codex编辑消息后驻留进程复用旧线程.md) 编辑重发的线程归属修复，测试与实现进行中。
- [Codex 驻留缺陷修复](design/Codex驻留缺陷修复.md) 驻留缺陷与一次性进程接续，完整验证与独立评审进行中。
- [agy ACP 运行时](design/agyACP运行时.md) 提问+权限双桥接的 ACP 运行时；浏览器端到端验收待做。
- [前端帧契约收口](design/前端帧契约收口.md) 阶段 2a 已实施，2b 待实施。
- [消息契约收口](design/消息契约收口.md) 消息按 kind 收口；1c 消费侧按需迁移中。
- [后台任务看门狗](design/后台任务看门狗.md) 主会话后台 Bash 超时自动取消；待评审。
- [单目录专属 Bot 与 Markdown 分层记忆重构](design/单目录专属Bot与Markdown分层记忆重构.md) 工作区文件、记忆检索、后台整理与故障恢复。
- [多实例 Bot 工作流与可插拔记忆](design/多实例Bot工作流与可插拔记忆.md) 初版 Bot 会话、任务轮转和记忆适配器设计。
- [Bot 交互体验与受管 MCP 工具展示重构](design/Bot交互体验与受管MCP工具展示重构.md) 极速建 Bot 与就地建目录、对话式 L0 建档、L1 只读看板、交互权限对齐及全仓 4 套受管 MCP 工具可读展示与审批卡升级；Batch 1–4 已全部合入 `main`。

## 存档

[archive/](archive/) 收纳已落地或已退役的过程文档原稿（命名 `主题_YYYY-MM-DD.md`，头部注明归档原因与现行文档指引），机制事实以 `docs/core/` 四篇为准，不再逐篇列出。
