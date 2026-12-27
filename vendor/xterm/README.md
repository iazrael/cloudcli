# @xterm/xterm 补丁版来源记录

`package.json` 的 `@xterm/xterm` 通过 npm 别名指向 registry 包 `npm:@azrael/xterm@^5.5.1`——这是
fork 构建产物的正式发布版，修复 iOS 中文输入法空格/中文标点被丢弃的问题。本目录 tarball 是
发布内容的 provenance 快照（与 npm dist 完整性互相印证），不是运行时依赖来源。

## npm 发布

- 包名：[`@azrael/xterm`](https://www.npmjs.com/package/@azrael/xterm)，版本 `5.5.1`（`latest`）
- 发布 commit：`0111d586a`（`Publish as @azrael/xterm`，fork 分支上的最后一个提交）
- npm dist integrity：`sha512-wclHiMq0fTEI1[...]qjGflstSdRYQA==`（完整值见
  `npm view @azrael/xterm@5.5.1 dist.integrity`），shasum `4ee085ae38c68fd0c0680798fa69ac8eb8ff912f`
- 发布命令：fork checkout 内 `npm publish --ignore-scripts --access public`
  （`--ignore-scripts` 跳过 `prepublishOnly` 全量构建，使用已构建的 `lib/`）

## 来源

- fork 仓库：<https://github.com/iazrael/xterm.js>
- 分支：`5.5.0-ios-ime`（基于上游 tag `5.5.0` = `9ba6c00a195c95fcf8292a2b9084d91450e5daae`）
- tarball 构建对应 commit：`a79c9dabf`（`Port xterm.js#5836: iOS Chinese IME punctuation/space keyup fallback`）
- 移植的上游补丁：xtermjs/xterm.js PR #5836（commit `d6635c52`，截至 2026-12 尚未合并）；
  PR #5614 有语义冲突（双发），明确不移植。
- 背景：xtermjs/xterm.js#5835 / #3070 / #4486，WebKit Bug 169209。

## sha256

```
40c0470629494232814b48d832a795746be6f5e0aaaf9ef8f2f8e6bb2d72e0e9  xterm-xterm-5.5.1.tgz
```

## 重建步骤

```bash
git clone git@github.com:iazrael/xterm.js.git ~/workspaces/xterm.js
cd ~/workspaces/xterm.js && git checkout 5.5.0-ios-ime
npx -y yarn@1.22.22 --ignore-scripts --frozen-lockfile   # node-pty 原生编译在 node 26 失败，可安全跳过
npx tsc -b ./src/browser                                  # 或 npm run build（含 addons，需 bin/install-addons.js）
npx webpack                                               # 产出 lib/xterm.js
npm pack --pack-destination vendor/xterm                  # 产出 xterm-xterm-5.5.1.tgz
```

测试（跳过依赖 node-pty 的 Terminal2 PTY 集成测试）：

```bash
NODE_PATH=$PWD/out node ./node_modules/.bin/mocha $(find out -name '*test.js' ! -name 'Terminal2.test.js' | sort)
```

## 安全

补丁 diff 与构建产物 `lib/xterm.js` 均经出网原语排查（fetch/XHR/axios/https.request/net/
dgram/WebSocket 客户端/URL 字面量/遥测），零命中。许可证 MIT，随 tarball 保留。
