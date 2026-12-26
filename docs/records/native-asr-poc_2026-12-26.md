# 内置流式 ASR：原生交付与模型验证记录

> 记录：2026-12-26 · 基准：feat/native-streaming-asr / 6563e92c
> 对齐：[需求 #90](https://github.com/iazrael/cloudcli/issues/90)。以下是原生 PoC，不是生产环境、物理设备或整条聊天链路的放行结论。

## 环境和来源

- MacBook Pro（Mac14,7，Apple M2，8 核，16 GB），macOS 26.5.2，Node v26.13.1（arm64，ABI 147），识别线程 2。与方案示例中的 Mac mini M4 不同。
- npm 原生依赖 `sherpa-onnx-node@2.0.4`、`sherpa-onnx-darwin-arm64@2.0.4`，来自官方 npm registry，package.json 指向 sherpa-onnx 源码、声明 Apache-2.0、未发现安装生命周期脚本（只有 test）。从隔离 npm cache 取实际 tarball 计算 SHA-512，和仓库 lockfile 完全匹配：JS 包 15,399 bytes，arm64 原生包 10,822,267 bytes。该校验不等于第三方二进制源代码重建审计。
- 模型选官方 sherpa-onnx 文档列出的 [双语 streaming Zipformer，2023-02-20](https://k2-fsa.github.io/sherpa/onnx/pretrained_models/online-transducer/zipformer-transducer-models.html#csukuangfj-sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20-bilingual-chinese-english)，[模型发布仓](https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20)固定 revision `98590b7ed6443e77b714204da2757d75e1a642f4`，模型卡声明 Apache-2.0，int8 权重和 tokens 共 198,270,793 bytes。全部四文件大小与 SHA-256 完整匹配实现 manifest，不使用 latest/未知地址。权重与录音均不入 Git。
- 另从同 revision 的 `test_wavs` 取得 0–3.wav（4 段中英混合的真人音频），Git blob hashes 分别为 `6ef8fc2940e6b87d14ccd80274a50465ad978b35`、`22d84d23a4c3b7d4589aac0198e156becbda9f0e`、`1d4872e920721d5a4b46f12b2fe5b1f05e85e369`、`1ff8ff91ee07500aa5966687c5cdd041d3f9c785`，与仓库元数据一致。无人工逐字参考稿，不能给这四段计算 CER/WER。
- 没有录制用户麦克风或调用生产 Agent；30 条带参考文本的技术任务、中文、英文和中英混合语句用本机 macOS say 合成，ffmpeg 转 16 kHz 单声道 PCM16；每组 10 条，时长 10.109–20.127s，总长 406.269 秒。合成声音及特定语音合成器的口音、英文技术词发音不能代替真实用户说话，混合文本尤其受此影响。默认没有自动出网发送音频。

## arm64 安装及原生识别

实际原生 addon 加载及四条官方 WAV 解码均通过。直接 runner 的模型创建耗时 824ms；实时因子 RTF 0.060–0.071（小于 1 可实时处理），首次非空字幕在音频起点后 440–1400ms，结束排空 15–80ms，RSS 约 458–471MB（十进制）。

编译本仓的 `recognizer-worker.ts` 和 `model-manifest.ts`（NodeNext、ES2022），使用微型 fixture 包的 `npm pack --ignore-scripts`，在另一个空目录离线 `npm install --offline --ignore-scripts --omit=dev`。fixture 只含这两个 JS 文件，原生依赖作为可选依赖由本地 cache 安装，未依赖源码 node_modules 或全局模块。在干净环境，通过 `process.execPath`、绝对 worker 路径、`DYLD_LIBRARY_PATH` 指向已解析的依赖目录、Buffer IPC 实际加载成功并识别。**这是 native worker 打包路径 PoC，不是完整 @azrael/cloudcli tarball 启动验收。** 完整应用/PM2 冷启动和 Electron 打包另需验收。

基线 fixture JS sha256 `0f4285e196b4f8c1b4418c43300405f96041913ba0e083a005752b7b11e6ec90`。最终字幕事件补充后的 worker JS sha256 `a0ca3a7b9e29036cc4a793ae722820a76f60633fd37348427e8a85fdd5757d00` 另跑 30 次热识别复验。两版结束文本算法相同。

| 平台 | 原生包存在（npm optionalDependency） | 此次实际验收 |
| --- | --- | --- |
| darwin-arm64 | 是 | 真机明确上述 Node ABI 成功 |
| darwin-x64 | 是 | 未运行，不宣称已支持 |
| linux-x64 | 是 | 未运行，不宣称已支持 |
| linux-arm64 | 是 | 未运行，不宣称已支持 |
| win-x64 | 是 | 未运行，不宣称已支持 |
| Electron | Node/Electron ABI/N-API 与打包路径另查 | 未打包，未验收 |

## 30×冷 + 30×热的定量结果（固定 greedy 参数）

仅从固定素材逐帧传送 40ms PCM，等待实际 worker ACK；不人为等待真实音频时间。首次字幕估计以音频中首个 10ms RMS≥-40dBFS 的窗口为近似有效语音起点，以首次非空字幕对应的已提交音频时长减去该起点并加触发帧处理耗时。此方法保留首音，不剪除、不重置计时；但不是人工标注的语音起点，未测浏览器、真实采音、WSS 网络、设备调度或 Agent 接收延迟，也不能替代实际按键到字幕体验。冷/热测试使用相同 30 个样本，不将 60 次当成 60 个独立用户。

| 指标 | 冷 worker / P50、P95 | 常驻 worker / P50、P95 |
| --- | --- | --- |
| 创建并收到 ready | 636 / 1644 ms（30 次） | 同一 worker 启动一次，792 ms，不能当成 30 次 |
| 开一条流 | 0.93 / 2.64 ms | 1.11 / 35.84 ms |
| 首个非空字幕估计 | 757 / 2310 ms | 762 / 2319 ms |
| finish→最终文字 | 24.34 / 51.35 ms | 39.77 / 77.51 ms |
| RTF（含本地 worker IPC） | 0.053 / 0.205 | 0.121 / 0.203 |
| 每条录音最大帧处理时间 | 21.42 / 130.72 ms | 91.32 / 208.37 ms |

**结论：** 60/60 次实际原生识别结束，和直接官方 OnlineRecognizer API 用同一模型、分段、配置及尾部 padding 的基线输出逐字比较零差异（不是声明直接运行上游示例脚本）。但 1.8s 首字幕 P95 目标未达到；无浏览器/WSS 数据，不能宣布端到端延迟达标。最终字幕事件补充后的 worker 重新测试也是 P95 2338ms，结束 P95 126ms，RTF P95 0.156；机器当时同时跑其他隔离测试，所以不同轮次 RTF 不当作性能优化前后对比。

### 识别准确率

以 NFKC、大小写归一、去标点，英文按词 WER、中文及混合语句按 Unicode 字符 CER（混合英语词拆 Latin 字符以免将多字母词看成一个符号）。原始文字未做语义纠错。

| 语料（10 条/组） | 参考单位 | 插入 I / 删除 D / 替换 S | 直接 baseline | worker cold / warm | 额外劣化 |
| --- | ---: | --- | ---: | ---: | ---: |
| 英文 | 299 词 | 3 / 19 / 17 | 13.04% WER | 13.04% / 13.04% | 0 pp |
| 中文 | 534 字 | 112 / 0 / 14 | 23.60% CER | 23.60% / 23.60% | 0 pp |
| 混合 | 712 字符 | 105 / 80 / 85 | 37.92% CER | 37.92% / 37.92% | 0 pp |

混合组的 270 个编辑错误中，72/80 删除和 66/85 替换命中 ASCII 字符；另一显著现象是重复相邻汉字。例：Cloud CLI→CLOUD CLE、Web Socket→部分漏词；英文样本 en-00 首句“Please check”漏掉但后半段重复句识别回来，中文识别“简洁明确”为“简洁姐姐明确”。这些同样出现在直接基线，不能归因于 IPC，但对真实使用价值有直接影响。带技术词语料认可度仍不足；不得以零封装额外劣化冒充绝对好用。

### 解码方法及首音尝试

用相同 30 条素材、同一原生模型、直接 native API 进行受控参数比较。前置静音在实际音频喂入之前交给模型，没有裁首音；语音起点和后续帧耗时计算不改变，不把静音计为有效语音。4 路 modified_beam_search 的 300ms 前缀和 0ms 前缀也分别完整跑 30 条。以下属于模型精度对照，估计字幕耗时和 RTF 为直接 native API 调用，不含 worker IPC，机器并行跑隔离测试，不能用来宣称加速了端到端。

| 解码设置 | EN WER | ZH CER | mixed CER | 首字幕估计 P50/P95 | RTF P50/P95 |
| --- | ---: | ---: | ---: | --- | --- |
| greedy / 无额外静音 | 39/299 = 13.04% | 126/534 = 23.60% | 270/712 = 37.92% | 见上文 worker；非相同测试表面 | 同左 |
| greedy / 300ms | 27/299 = 9.03% | 115/534 = 21.54% | 320/712 = 44.94% | 代表性 9 条估计 465/787ms（不代表 30 条） | 未重测全量 |
| greedy / 600ms | 32/299 = 10.70% | 106/534 = 19.85% | 285/712 = 40.03% | 未重测 | 未重测 |
| greedy / 1000ms | 31/299 = 10.37% | 105/534 = 19.66% | 297/712 = 41.71% | 未重测 | 未重测 |
| modified_beam_search / 300ms | 26/299 = 8.70% | 126/534 = 23.60% | 306/712 = 42.98% | 468/766 ms | 0.115/0.168 |
| modified_beam_search / 0ms | 35/299 = 11.71% | 137/534 = 25.66% | 289/712 = 40.59% | 763/1123 ms | 0.137/0.192 |

首尾精确率是辅助量：以英文首末 3 词、中文/混合首末 5 字符（归一规则同上）全部匹配计为 1；分母各 10。无额外静音 greedy：英文首3/尾8，中文首4/尾3，混合首2/尾3；beam+300ms：英文首9/尾6，中文首6/尾1，混合首4/尾2；beam 无前置：英文首3/尾7，中文首3/尾2，混合首3/尾1。增加前置静音确实找回部分英语的开头（en-00 的 Please check），但其他中文/混合词和句尾恶化。**没有一个替代设置同时改善三组精度与首尾，不能以首字速度为由直接宣布优化达标。** 保留固定基线可复现实验，后续用包含真实自然口语技术词的语料再决定参数或新模型。不把这组试验称为新模型验收、也不偷偷调整 1.8s 目标。

### 并发回收

使用最终字幕事件补充后的打包 worker，官方 2.wav（约 4.7 秒）做 50 轮两路并发，每轮一条正常 finish，一条完整喂音后 cancel：100 条 stream 全完成，50/50 finish 有非空文字，50/50 cancel ACK，待回执 0，最后 child 正常被测试程序关闭。每累计 10 条测该子进程的 RSS（KiB）：477600、444048、217936、220000、219392、211968、203872、203024、213136、217632；没有单调增长趋势。这不是长时间浸泡测试，无法排除长录音/故障/GC 条件下的内存泄漏，也不包含浏览器麦克风和服务端回执状态清理。

### 其他模型

[官方模型索引](https://k2-fsa.github.io/sherpa/onnx/pretrained_models/)已列出 2025-06-30 的 Zipformer zh 及 xlarge 更新，标注中文而非中英双语；还列出旧版双语/三语 streaming Paraformer。更近的 [Sherpa Node multilingual Nemotron 示例](https://github.com/k2-fsa/sherpa-onnx/tree/master/nodejs-addon-examples)支持 2026 年发布的 Nemotron 3.5 ASR streaming 0.6B，原始[NVIDIA 模型卡](https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b)将英文标为高准确率组、中文为覆盖组，逐句 auto language 不等同句内 code-switch 可靠。其 [320ms int8 ONNX 转换版](https://huggingface.co/csukuangfj2/sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-320ms-int8-2026-06-11)约 685 MB，原模型授权 openmdw-1.1，不同于现有 Apache-2.0。以上是官方资料对照，不是新模型跑分；未下载安装或替换候选。若对真实中英口语识别有更高要求，应另开有许可、不同设备资源预算、相同音频的 A/B 评估。

## 复现

```sh
# 用 macOS 的语音合成器创建可公开复现的本地测试素材，非麦克风输入。
python3 scripts/dev/native-asr-corpus.py /tmp/native-asr-corpus
# 先安装/编译 worker，再由临时 fixture 的 npm pack 安装到隔离宿主。
# 以下参数分别指向已安装包根目录、完整校验的模型目录、上述语料和实际编译出的 worker.js。
env -i HOME=/tmp/native-asr-poc-home DYLD_LIBRARY_PATH=/path/to/installed/sherpa-onnx-darwin-arm64 \
  /absolute/path/to/node scripts/dev/native-asr-benchmark.mjs \
  /path/to/installed/package /path/to/verified/model /tmp/native-asr-corpus /path/to/installed/worker.js
```

测试 runner 输出 JSON 含每个本地合成音频的参考及实际文本供离线核查；应用本身不得记录这些内容。脚本 `scripts/dev/native-asr-model-compare.mjs` 可单独比较直接 native API 解码设置（参数 `all beam 300,0` 或 `all greedy 0,300,600,1000`），`native-asr-stress.mjs` 可使用一个固定 WAV 做 100 条 stream 的并发回收测试。还须补充真人普通话/英语/句内混合各 10 条（明确授权或许可、人工参考稿），真实网络、iPhone Safari/PWA、桌面 Safari/Chrome/Electron 的端到端，以及其余 native 平台。

补充固定运行目录验证：对完整 CloudCLI npm tarball 以 npm nested 策略、仅生产依赖、关闭 install scripts 安装，再以最终构建产物配同一份实际安装的嵌套依赖运行；空 HOME、无父进程 DYLD_LIBRARY_PATH、无外部 Agent 凭据。通过包内 LocalAsrService 导入校验官方模型并预热；官方 0.wav 产出 18 个中间事件及非空定稿。两条并发可用、第三条拒绝、100 次取消及禁用均符合预期。这验证发布包 ASR worker，不代表完整 Electron 分发包或真人浏览器验收。

## 追加：原生流式 ASR 模型对比

2026-12-26。Apple M2 8核、16GB；Node 26.13.1 arm64、sherpa-onnx-node 2.0.4；30条合成语音，共406.27秒；中、英、混合各10条。实际原生产 recognizer-worker IPC、16kHz PCM S16LE、40ms帧、2 CPU 线程、greedy_search、endpoint；原benchmark相同 normalization/参考文本。第一字幕估计基于10ms RMS≥0.01检测起点的虚拟音频时长+触发帧处理耗时，不含真实设备/网络；stop-final为 IPC finish 实际耗时。1000ms 仅为计算中的数字静音填充，不是真实等待。

| 模型/补帧 | 中文CER | 混合CER | 英文WER | 首字P50/P95(ms) | stop-final P50/P95(ms) | 相对近似语音结束final P50/P95(ms) | RTF P50/P95 | worker RSS P50/P95(MiB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Zipformer (500ms) | 23.60% | 37.92% | 13.04% | 750/2310 | 20/25 | 60/120 | 0.033/0.043 | 484/516 |
| X-ASR 160ms (500ms) | 1.87% | 5.76% | 1.67% | 812/1113 | 37/57 | 77/149 | 0.078/0.088 | 556/621 |
| X-ASR 480ms (500ms) | 1.31% | 7.58% | 2.34% | 1119/1139 | 18/30 | 58/118 | 0.038/0.048 | 543/608 |
| X-ASR 160ms (1000ms) | 0.75% | 5.06% | 1.67% | 812/1112 | 76/95 | 116/197 | 0.079/0.092 | 552/621 |
| X-ASR 480ms (1000ms) | 0.19% | 6.04% | 1.34% | 1118/1139 | 35/54 | 76/136 | 0.038/0.047 | 558/627 |

- 160ms：低中位首字延迟、混合词更准确；适合交互型输入。
- 480ms：更低计算开销、纯中文/英文略准；适合资源敏感场景。
- 官方单条公开参考混合语音（10.053 秒）验证：参考“昨天是 Monday，today is 礼拜二，the day after tomorrow 是星期三”；旧模型误判礼拜二为LIBR；160+1000ms误判为礼八二；480+1000ms完全正确。单条不是统计结论。
- 160/480 完整下载，官方 GitHub release digest 与本地 sha256一致；两款使用相同 OnlineRecognizer 配置成功加载。现实现通过内置 catalog 切换，禁止手动覆盖固定模型缓存。
- 合成语音样本不代表真实用户环境，尚未测物理iPhone/实际麦克风、背景噪声、口音及公网时延。

官方资料：https://k2-fsa.github.io/sherpa/onnx/x-asr/index.html

权重与合成 WAV/原始识别文本均不提交；固定版本、下载包及逐文件哈希位于 `server/modules/voice/sherpa-asr/model-manifest.ts`。


复测（macOS，已安装当前仓库依赖；使用隔离目录中的四个已校验文件，三次命令顺序跑以避免 CPU 互相干扰）：

```sh
npm run build:server
python3 scripts/dev/native-asr-corpus.py /tmp/asr-comparison-corpus
node scripts/dev/native-asr-benchmark.mjs . /path/to/verified/model /tmp/asr-comparison-corpus \
  dist-server/server/modules/voice/sherpa-asr/recognizer-worker.js warm-only \
  sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05
```

用 `...480ms...` 或旧 catalog ID 分别复测，模型目录随 ID 对应；脚本使用实际选择的补帧、原生 worker IPC、口语起终点的近似阈值和同样的误差规范。原模型 500ms 与新模型调整前的 500ms 数据用于公平控制变量，默认配置的新模型使用 1000ms。不会自动下载或访问真实会话。
