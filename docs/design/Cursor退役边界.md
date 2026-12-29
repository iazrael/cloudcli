# Cursor Agent 退役边界（可选专项）

状态：R0 仅固化当前合同；R1、R2 未批准，不随瘦身实施。

## 这次保什么

六个引擎照常注册、启动和恢复，不新增开关或运行时分层。Cursor Agent、Cursor 历史 reader、Electron 的「用 Cursor 编辑器打开」是三件事，不能一起删。应用会话索引与原生正文的对应关系见 [Provider 核心规范](../core/providers.md)。

门禁：`provider-capabilities.test.ts` 锁定六家的完整能力；`provider.routes.test.ts` 用重开的合成应用库、不同的 app/native ID，从 HTTP 消息入口读 Cursor 旧会话的两页，核对正文、归属、原文件和索引不变。`large-provider-results.test.ts` 已覆盖二进制引用、工具调用与结果配对；`shell-websocket.service.test.ts` 已覆盖 Cursor 原生 resume id。测试不需要安装 Cursor 或访问用户数据。这里的「旧会话」指升级前已持久化的记录；本批没有修改 schema，也不以新建夹具冒充历史版本迁移测试。

## 以后真要退役时

1. **R1 先隔离执行，不删数据。** 为「可执行引擎」和「可读取历史」分别建清单。在创建/恢复、重发、Agent/Git 直调、WS、内置终端的 Agent 模式、Bot/IM、定时任务以及模型、MCP/技能写入入口拒绝已退役引擎。旧会话只读；旧任务保留配置和归属并明确提示不可执行。不得回落 Claude 或替用户迁移。普通 Shell 和 Open in Cursor 不变。
2. **R1 验收再进 R2。** 首次启动、重启、重新索引和孤儿清理均不得误删旧行、读写真实 HOME 或触发旧任务；对五个保留引擎做前后同夹具对照。单独覆盖旧 Cursor 原生文件缺失或损坏的提示，不能将其当成成功的空历史。用 fake CLI/PTY 检查 Cursor 无自动调用，普通终端和编辑器入口仍可用。
3. **R2 再删执行实现。** 确认运行入口清零后，移除 Cursor 运行/登录/同步等专属实现，原生历史 reader 与测试保留；配置不覆写、数据库不迁移、原始文件不删除。回滚代码即可恢复执行；如要彻底不带 reader，须另定自愿归档方案。

是否启动 R1，以及应怎样向用户展示不可运行的旧会话与任务，仍需单独确认。
