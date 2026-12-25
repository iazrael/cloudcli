# 文档索引

## 使用指南

- [使用指南（中文）](guide.zh-CN.md) 多代理编排、工作区 Bot、Slack 接入、定时任务、手机远程预览、配置与备份。
- [User Guide (EN)](guide.md) English edition of the CloudCLI user and configuration guide.

## 核心架构（活文档，只写已实现事实）

- [系统全景](core/overview.md) 进程拓扑、目录地图、数据与持久化、认证边界、构建与部署。
- [Provider 架构](core/providers.md) 六家引擎接入框架、能力矩阵、各引擎协议细节。
- [聊天链路](core/chat.md) 发送侧 run 旅程、断线恢复、时间线 store 与渲染契约。
- [前端架构](core/frontend.md) 状态分层、性能守则、i18n、PWA、多代理编排监管。

## 需求

- [Markdown 预览](requirements/Markdown预览.md) 文件预览中的文章信息和视频链接。
- [Bot 自动记忆](requirements/Bot自动记忆.md) 自动整理时保留和跳过哪些内容。
- [Bot 自动记忆筛选设计存档](archive/Bot自动记忆筛选_2026-12-24.md) 提取器的写入判断和验证方式。
- [定时任务](requirements/定时任务.md) Bot 创建独立会话任务时的身份继承规则。

## 设计（未完成方案，落地后移入 archive/）

- [Bot 主动跟进](design/Bot主动跟进.md) 工作台事项的自主复查、提醒、回复和无人值守验收。
- [Codex 编辑消息后驻留进程复用旧线程](design/Codex编辑消息后驻留进程复用旧线程.md) 编辑重发换线程后的驻留复用守卫收紧。
- [前端帧契约收口](design/前端帧契约收口.md) 前端时间线行的 `kind` 收窄谓词（2b）。

## 存档

[archive/](archive/) 收纳已落地或已退役的过程文档原稿（命名 `主题_YYYY-MM-DD.md`，头部注明归档原因与现行文档指引），机制事实以 `docs/core/` 四篇为准，不再逐篇列出。
