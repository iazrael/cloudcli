# 文档索引

## 使用指南

- [使用指南（中文）](guide.zh-CN.md) 多代理编排、工作区 Bot、Slack / 微信接入、定时任务、手机远程预览、配置与备份。
- [User Guide (EN)](guide.md) English edition of the CloudCLI user and configuration guide.

## 核心架构（活文档，只写已实现事实）

- [系统全景](core/overview.md) 进程拓扑、目录地图、数据与持久化、认证边界、构建与部署。
- [Provider 架构](core/providers.md) 六家引擎接入框架、能力矩阵、各引擎协议细节。
- [聊天链路](core/chat.md) 发送侧 run 旅程、断线恢复、时间线 store 与渲染契约。
- [前端架构](core/frontend.md) 状态分层、性能守则、i18n、PWA、文件树与编辑器。
- [工作区 Bot、记忆与 IM 通道](core/bots.md) 多实例 Bot 控制面、工作区记忆与双向对账、工作台议程复查、后台整理与 IM 适配。
- [统一任务执行与异步接续](core/execution.md) `/mcp/execution` 多代理编排、工作树生命周期、回调发件箱与 Codex 异步任务接续。

## 需求

- [版本升级](requirements/版本升级.md) 安装方式、升级来源、重启和失败恢复。

- [Markdown 预览](requirements/Markdown预览.md) 文件预览中的文章信息和视频链接。
- [Bot 自动记忆](requirements/Bot自动记忆.md) 自动整理时保留和跳过哪些内容。
- [定时任务](requirements/定时任务.md) Bot 创建独立会话任务时的身份继承规则。

## 设计（未完成方案，落地后移入 archive/）

- [聊天语音输入：内置流式 ASR](design/native-streaming-asr.md)：手机采音、宿主识别与 Agent 单次提交。
- [延时消息进任务中心](design/延时消息进任务中心.md)：延时消息按会话归属显示进任务中心与工作区定时任务列表，带数字角标。


## 存档（按模块合并）

- [Web 部署与 npm 升级](archive/WebDeploy按钮_2026-12-26.md) 升级执行器和安装策略设计。
- [DEV 环境隔离与临时会话清理](archive/DEV环境隔离与临时会话清理_2026-12-27.md) git 开发环境数据与引擎目录默认隔离、Antigravity 孤儿回收与临时会话同步竞态修复。

- [Bot 整理计数写入失败](archive/Bot整理计数写入失败_2026-12-26.md) 保留本轮提取失败次数和消息游标。
- [Bot 整理异常重试](archive/Bot整理异常重试_2026-12-26.md) 提取与其他异常分别限次、梦境解析与文本截断。
- [发版评审修正](archive/发版评审修正_2026-12-26.md) 旧会话重试、微信连接与日志、侧栏来源图标。

原 185 篇已落地设计/归档原稿已按功能模块合并至 [archive/](archive/) 下 16 篇汇总文档（现行机制以 `docs/core/` 六篇为准）：

- [Bot与记忆](archive/Bot与记忆_2026-12-25.md)
- [Bot记忆梦境整理](archive/Bot记忆梦境整理_2026-12-26.md)
- [Bot动态记录与设置重构](archive/Bot动态记录与设置重构_2026-12-26.md)
- [Bot-IM通道](archive/Bot-IM通道_2026-12-25.md)
- [多代理编排与异步任务](archive/多代理编排与异步任务_2026-12-25.md)
- [定时任务](archive/定时任务_2026-12-25.md)
- [引擎-Antigravity](archive/引擎-Antigravity_2026-12-25.md)
- [引擎-Codex](archive/引擎-Codex_2026-12-25.md)
- [引擎-Claude](archive/引擎-Claude_2026-12-25.md)
- [引擎-ZCode](archive/引擎-ZCode_2026-12-25.md)
- [引擎-OpenCode与通用能力](archive/引擎-OpenCode与通用能力_2026-12-25.md)
- [聊天链路与协议](archive/聊天链路与协议_2026-12-25.md)
- [聊天界面与输入](archive/聊天界面与输入_2026-12-25.md)
- [工作区-文件编辑器与预览](archive/工作区-文件编辑器与预览_2026-12-25.md)
- [通知与权限](archive/通知与权限_2026-12-25.md)
- [侧栏-Git-插件-PWA与移动端](archive/侧栏-Git-插件-PWA与移动端_2026-12-25.md)
- [启动与部署就绪](archive/启动与部署就绪_2026-12-27.md) 记录 HTTP 启动顺序和部署健康检查方案。
- [平台运维-安全与开发工具](archive/平台运维-安全与开发工具_2026-12-25.md)
- [上游同步记录](archive/上游同步记录_2026-12-25.md)

## 验证记录

- [内置流式 ASR 原生验证记录](records/native-asr-poc_2026-12-26.md)：固定模型与原生包、参考录音、冷暖启动和平台限制。
