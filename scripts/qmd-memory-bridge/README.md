# QMD Memory Bridge（独立 HTTP 桥接工具）

从 CloudCLI 主仓 `server/modules/bots/` 剥离的独立只读桥接服务。它将本机 `tobi/qmd` HTTP daemon（默认 `http://127.0.0.1:8181`）适配为 CloudCLI 通用的外部知识库 HTTP 契约：

- `GET /health`：返回桥接服务状态与目标 QMD 参数
- `POST /recall`：入参 `{ botId, projectPath, query, tiers, categories, limit, nowMs }`，返回 `{ hits }`
- `POST /read`：入参 `{ uri, projectPath, fromLine, maxLines, maxChars }`，返回文档切片（缺失返回 `404`，非法或越界 `qmd://` URI 返回 `400`/`403`）

本目录与 CloudCLI `server/` 零耦合，主仓不导入此目录中的任何文件。

## 启动方式

```bash
CLOUDCLI_BOT_QMD_URL=http://127.0.0.1:8181 \
CLOUDCLI_BOT_QMD_COLLECTIONS=ingest-kb,shared-runbooks \
CLOUDCLI_BOT_QMD_SEARCH_MODE=lex \
CLOUDCLI_BOT_QMD_TIMEOUT_MS=600 \
CLOUDCLI_BOT_QMD_SCORE_DISCOUNT=0.85 \
BRIDGE_PORT=8182 \
npx tsx scripts/qmd-memory-bridge/server.ts
```

可选环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `BRIDGE_HOST` | `127.0.0.1` | 桥接服务监听地址（建议仅绑定回环） |
| `BRIDGE_PORT` | `8182` | 桥接服务监听端口 |
| `BRIDGE_API_KEY` | 空 | 可选，要求请求携带 `Authorization: Bearer <key>` |
| `CLOUDCLI_BOT_QMD_API_KEY` | 空 | 可选，转发到上游 QMD daemon 的 Bearer 密钥 |

## 从旧版内置 QMD 迁移

CloudCLI 主仓已不再内置解析 `CLOUDCLI_BOT_QMD_*`（启动时若检测到该变量会打印一次性废弃提示日志）。迁移步骤：

1. 用上面的命令（或 PM2 / launchd）独立运行本桥接服务。
2. 在 CloudCLI 服务端环境变量中移除 `CLOUDCLI_BOT_QMD_*`，改为配置：

```bash
CLOUDCLI_BOT_EXTERNAL_MEMORY_URL=http://127.0.0.1:8182
CLOUDCLI_BOT_EXTERNAL_MEMORY_TIMEOUT_MS=600
# 如桥接启用了 BRIDGE_API_KEY：
CLOUDCLI_BOT_EXTERNAL_MEMORY_API_KEY=<same-key>
```

## 运行测试

```bash
npx tsx --test scripts/qmd-memory-bridge/qmd-memory-bridge.test.ts
```
