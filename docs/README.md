# 文档索引

## 核心架构（活文档，只写已实现事实）

- [系统全景](core/overview.md) 进程拓扑、目录地图、数据与持久化、认证边界、构建与部署。
- [Provider 架构](core/providers.md) 六家引擎接入框架、能力矩阵、各引擎协议细节。
- [聊天链路](core/chat.md) 发送侧 run 旅程、断线恢复、时间线 store 与渲染契约。
- [前端架构](core/frontend.md) 状态分层、性能守则、i18n、PWA、多代理编排监管。

## 设计（未完成方案，落地后移入 archive/）

- [Codex 编辑消息后驻留进程复用旧线程](design/Codex编辑消息后驻留进程复用旧线程.md) 编辑重发换线程后的驻留复用守卫收紧。
- [前端帧契约收口](design/前端帧契约收口.md) 前端时间线行的 `kind` 收窄谓词（2b）。
- [Bot 记忆系统 P2：静默联想、自动归档与外部记忆解耦](design/Bot记忆系统P2静默联想与自动归档.md) 回合前按需静默联想、`MEMORY.md` 高低水位归档至 `.bot/knowledge/` 及 `BotExternalMemoryProvider` 作废闭环。

## 存档

[archive/](archive/) 收纳已落地或已退役的过程文档原稿（命名 `主题_YYYY-MM-DD.md`，头部注明归档原因与现行文档指引），机制事实以 `docs/core/` 四篇为准，不再逐篇列出。
