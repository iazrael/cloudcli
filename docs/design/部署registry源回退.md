# 部署 registry 源回退

状态：已实施，待下次真实部署验证回退路径；2026-12-05 追加 Claude Agent SDK 精确钉版 0.3.335（待下次真实部署确认不再下载）

基准：main @ 80d0ce61，2026-11-09

## 目标

staging 安装（`pnpm install --prod`，每次部署全量解析 900+ 包元数据）在镜像源抽风时不再打死整个部署。2026-11-09 实测：npmmirror 对 `@opentelemetry/sdk-trace-base`、`file-selector`、`@cacheable/utils` 等包的元数据接口连续 500，重试耗尽后 `ERR_PNPM_FETCH_500`，部署卡死在安装阶段。

## 范围

只改 `scripts/deploy.mjs` 的 staging 安装步骤。不动仓库依赖管理方式、不动部署产物形态。

## 方案

staging 安装按顺序尝试，任一档成功即继续，全失败才报错退出：

1. **默认源直连**：剥掉全部代理环境变量（`http(s)_proxy`/`all_proxy`/`HTTP(S)_PROXY`/`ALL_PROXY`/`npm_config_proxy`/`npm_config_https_proxy`）后走默认源。默认源来自 `~/.npmrc`，2026-11-09 起是官方源 `registry.npmjs.org`——它经本机 TUN 直连实测可达（200/2.1s，免代理）；若日后换回 npmmirror，直连同样是镜像的唯一正确姿势：代理出口 IP 请求镜像实测吃 500。
2. **官方源走代理**：失败后显式注入 `npm_config_registry=https://registry.npmjs.org` 并继承代理重试一次，兜默认源不可用（镜像抽风/TUN 故障）的底（走代理实测 200、1.6s；2026-11-09 第一次部署即由此跑通）。

2026-11-09 晚间全局源切官方后的首次部署：第一档直连一次过，未触发回退。

## 为什么不做 staging 锁文件（决策记录）

直观方案是把 pnpm-lock.yaml 持久化后用 `--frozen-lockfile` 安装（锁住则完全不发元数据请求），但 fixture 实测否决：

- pnpm 对 `file:` tarball 依赖会在锁文件里记 integrity，且 frozen 安装强制校验；部署 tarball 每次构建内容必变，frozen 必挂（`/tmp` fixture：同路径换内容 tarball + 旧锁 frozen 直接报 integrity 错）。
- 绕过它要么每次手改锁文件里的 integrity 标量（跨 pnpm 版本脆），要么重构运行时布局（用仓库 package.json + 锁 frozen 装依赖、再解包 tarball，动 PM2 指向的目录结构）——超出本次目标。
- 仓库开发侧已是 npm 系（worktree `npm ci` + package-lock.json），再引入 pnpm 锁是双份真相会漂移。

若未来需要完全可复现部署（版本漂移成为实际痛点），正解是全仓统一 pnpm：单管理器、提交 pnpm-lock、部署真 frozen。那是独立的更大决策，不在本次范围。

## Claude Agent SDK 精确钉版（2026-12-05）

版本漂移首次成为实际痛点：每次部署都重新下载 186MB 的 `@anthropic-ai/claude-agent-sdk-darwin-arm64`。部署所用 pnpm store 里留着 0.3.329 / 0.3.330 / 0.3.332 / 0.3.334 / 0.3.335，即最近 5 次部署各解析到一个新版本。

原因有两层：`package.json` 声明的是范围 `^0.3.311`，staging 安装又没有锁文件，于是每次部署都取范围内最新版；该 SDK 一两天发一版，并把各平台二进制包钉在同版本号上，每个新版都意味着一个全新的 186MB 包。同时仓库 `package-lock.json` 钉在 0.3.322，线上实际运行的版本一直比开发测试用的新。

做法：`package.json` 改为精确版本 `0.3.335`，`package-lock.json` 同步到 0.3.335，开发与线上对齐。选 0.3.335 是因为它是线上当时在跑的版本，且 store 里已有其二进制，下次部署不必再下载。只钉这一个依赖，其余依赖仍按上文方式在范围内浮动；完全可复现部署仍以上一节的全仓统一 pnpm 为正解。

升级方式：需要时手动执行 `npm install --save-exact @anthropic-ai/claude-agent-sdk@<版本>`（同时改写 `package.json` 与锁文件），跑 typecheck 与 `npm test` 后随常规部署上线。

验证（2026-12-05）：

- 复刻部署的解析步骤（`pnpm pack`，再在与 `deploy.mjs` 写出的结构相同的临时目录里 `pnpm install --lockfile-only`）：改前 SDK 及其 8 个平台包全部解析到 0.3.336，改后全部为 0.3.335。
- `package-lock.json` 做 JSON 级比对，只有根声明和 SDK 的 9 个条目变化；0.3.335 的 darwin-arm64 完整性值与 store 中已缓存的一致。
- `npm ci --include=dev`、typecheck 通过。`npm test` 2799 通过、1 失败、2 跳过；失败的是 Antigravity 供应商的一条既有用例，在改动前的 main 上同样失败，与本次无关。
- staging 安装是否真的不再下载该包，留待下次真实部署确认。

## 验证

- `node --check scripts/deploy.mjs`。
- fixture 复刻两档尝试逻辑：死端口源 + 官方源，验证环境注入与重试收敛。
- 回退路径未在真实部署中触发过（当日 npmmirror 已恢复），留待下次故障观察 deploy.log。

## 风险

- 非网络类安装失败（如依赖解析出真错误）会跑满两档再退出，多花一次安装时间；可接受。
- 官方源走代理，速度慢于国内镜像；只在第一档失败后才走，正常部署零开销。
