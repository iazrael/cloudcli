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
- [定时任务模型](requirements/定时任务模型.md) 新建会话类定时任务的模型与推理深度选择。
- [引用回复](requirements/引用回复.md) 消息引用与跨会话跳转。
- [输入框上下文用量](requirements/输入框上下文用量.md) 用量 chip、移动端状态行与分母口径。

## 设计（在途方案，落地后移入 archive/）

- [Codex 会话驻留](design/Codex会话驻留.md) 单应用会话常驻 `codex app-server` 进程模型。
- [Codex 子代理状态与主会话接续修复](design/Codex子代理状态与主会话接续修复.md) 子代理派发状态、后台任务登记与历史恢复。
- [Codex 编辑消息后驻留进程复用旧线程](design/Codex编辑消息后驻留进程复用旧线程.md) 编辑重发换线程后的驻留进程归属修复。
- [Codex 驻留缺陷修复](design/Codex驻留缺陷修复.md) 驻留生命周期与一次性进程接续修复。
- [agy ACP 运行时](design/agyACP运行时.md) 提问与权限双桥接的常驻 ACP 运行时。
- [前端帧契约收口](design/前端帧契约收口.md) 前端接收帧的编译期联合类型收口。
- [后台任务看门狗](design/后台任务看门狗.md) ZCode 后台 Bash 超时与卡死自动取消。
- [消息契约收口](design/消息契约收口.md) 消息按 `kind` 约束构造与消费侧迁移。

## 存档

[archive/](archive/) 收纳已落地或已退役的过程文档原稿（命名 `主题_YYYY-MM-DD.md`，头部注明归档原因与现行文档指引），机制事实以 `docs/core/` 四篇为准，不再逐篇列出。
