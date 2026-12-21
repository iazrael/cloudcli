# local-proxy 写请求转发
> 已存档：已落地并随 2.35.0 发布（2026-12-20 对照代码核实）；机制见 docs/core/overview.md「本机服务代理」。

状态：已实施（本文件为唯一进度记录处）

## 目标

经本机服务代理（`/api/local-proxy/p/<port>/…`）打开的 Web 应用能正常提交表单、调用写接口：POST / PUT / PATCH / DELETE 带请求体转发到本地服务。此前代理只放行 GET/HEAD，其余方法一律 405，远程测试 Web 应用时登录、保存、上传全部不可用。

## 范围

- `server/modules/local-proxy/local-proxy.routes.ts`：放开四个写方法；新增同源校验；写请求转发请求体与必要请求头；根绝对路径回退对写请求改用 307。
- `server/shared/utils.ts`：`forwardToLoopbackService` 增加 `bodyStream`，原样流式转发未解析的请求体。
- 不变：票据/会话 cookie 机制、目标固定 `127.0.0.1`、禁服务自身端口、丢弃 `cookie`/`authorization`、响应头改写。OPTIONS 等其他方法仍 405（同源请求不发预检）。WebSocket 升级不在本次范围。

## 方案

1. **请求体流式透传**：`/api/local-proxy` 挂载时前面没有 body parser（v1.37.11 起解析器按路由挂在鉴权之后），写请求到达时 `req` 仍是原始流，直接 `pipe` 给上游请求；转发 `content-type`、`content-length`、`transfer-encoding`、`content-encoding`、`x-requested-with`。JSON、表单、multipart、二进制一视同仁，不设额外大小上限（只有持会话 cookie 的请求能走到这一步）。
2. **写请求只认会话 cookie**：票据只在首个文档 GET 兑换，写请求不能消费票据，无 cookie 直接 401。
3. **同源校验（防 CSRF）**：会话 cookie 是 `SameSite=Lax`，跨站 POST 本来就不带它；但同站的其他主机（同一 tailnet 域下的其他机器、同一注册域下的其他子域）发起的 POST 会带上。写请求因此要求 `Sec-Fetch-Site: same-origin`；浏览器未发该头时退回比较 `Origin` 与 `X-Forwarded-Host`/`Host`；两者都缺则拒绝，返回 403 `LOCAL_PROXY_CROSS_SITE`。被代理页面本身在 cloudcli 同源下，它发起的写请求天然满足。
4. **对本地服务呈现同源**：已通过同源校验的写请求，把 `Origin` 改写为 `http://127.0.0.1:<port>`，代理前缀下的 `Referer` 改写为本地服务上的对应路径。Next.js server actions、Django、Rails 等按 Origin/Host 防 CSRF 的框架否则会拒绝所有经代理的提交。
5. **根绝对路径的写请求用 307**：页面里写死根路径的提交（`fetch('/submit', {method:'POST'})`）由 `localProxyAbsolutePathFallback` 按 Referer 送回代理前缀；浏览器跟随 302 会改成 GET 并丢弃请求体，写请求改发 307 保留方法和请求体。读请求仍是 302。

6. **页面自己的 `/api/...` 调用**：被代理应用的接口常挂在 `/api` 下，根绝对路径的 `fetch('/api/login')` 原先落到 cloudcli 自己的 API（401/404）。回退中间件改为挂在所有路由之前，`/api/*` 也按 Referer 送回代理，只放过 `/api/local-proxy` 自身。判定依据：只有地址落在代理前缀下的文档会发出这种 Referer——cloudcli 的 SPA 路由不在 `/api` 下，内嵌 PDF iframe 的地址是 `/api` 文件接口而非代理前缀，Service Worker 不拦截 `/api`。伪造 Referer 的非浏览器客户端只会把自己的请求送进代理，仍需代理会话 cookie。

## 验证

- `local-proxy.routes.test.ts`：同源 JSON POST 转发方法、路径、请求体、改写后的 Origin/Referer 且不泄露 cookie/authorization；PUT/PATCH/DELETE 转发 3 MB 二进制请求体逐字节一致；`same-site`/`cross-site`/Origin 不符/两者皆无 → 403 且不触达上游，Origin 匹配 Host 或 X-Forwarded-Host → 放行；写请求不消费票据（401 后该票据仍可用于文档 GET）；OPTIONS 仍 405；回退中间件对 POST 返回 307。新用例在改动前全部失败。
- 回退中间件：带代理页 Referer 的 `GET /api/users` → 302、`POST /api/login` → 307 进代理前缀；SPA 页 Referer 的 `/api` 调用与 `/api/local-proxy/*` 自身不改写。
- 真实浏览器（Chromium headless）：代理页内 `fetch('/api/hello')`、`fetch('/api/login', POST)`、相对路径 PUT、根路径静态资源、原生表单 `POST /api/form` 全部到达本地服务（跟随 307 后 `Sec-Fetch-Site` 仍为 same-origin）；同一浏览器里 cloudcli SPA 的 13 个 `/api` 请求无一被改写。
- 端到端：隔离 HOME/数据库/端口启动 `server/index.ts`，经真实挂载链路验证 JSON、multipart、根绝对路径表单（跟随 307）均完整到达本地服务，跨站 POST 403，GET 不受影响。

## 风险

- **已登录用户可向本机任意端口发写请求**：与既有"可读本机任意端口 GET"同一前提——代理的对象是用户自己机器上的服务，而登录用户本就能经 agent/终端在这台机器上执行命令，不构成新的提权面。
- **被代理页面与 cloudcli 同源**这一既有代价不变：其脚本本就能读 `localStorage` 中的 JWT，写方法放开不增加它的能力。
- 设置了 `Referrer-Policy: no-referrer`（或 `origin`）的页面，根绝对路径请求不带可识别的 Referer，仍落到 cloudcli（既有限制，读写、静态与 `/api` 一致）。
- 回退中间件现在先于 `/health`、`/mcp/execution` 等运行：带代理页 Referer 的这些路径同样送回本地服务——对被代理页面而言它们本就是它自己应用的路径。
