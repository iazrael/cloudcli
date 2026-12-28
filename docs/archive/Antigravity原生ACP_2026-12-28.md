# Antigravity 原生 ACP
> 已存档：原生模型选择、账户状态和思考展示已落地。现行文档见 [Provider 架构](../core/providers.md#antigravity-原生模型和账户)

agy 1.6.4 的 session/new 提供 model 和当前模型的 thought_level，切换模型后档位会变。用隔离临时目录里的无提示词会话读取新聊天目录，逐个查询档位。真实聊天使用自己的配置，切换失败或发送前选择变化时停止。旁路提问和标题使用同样的模型 ID，移除旧后缀推断。仅支持提供 configOptions 的引擎。

思考文字走共用 thinking 消息，恢复历史时避免重复。账户仅复用正常握手证据，额度读取 usage --json。验证覆盖真实引擎、模拟协议、历史恢复、设置和模型选择。改动可随提交整体回退。
