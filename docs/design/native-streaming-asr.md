# 聊天语音输入：CloudCLI 内置流式 ASR

> 状态：实施中 · 基准：42cacf06e / 2026-12-27
> 对齐：[需求 #90](https://github.com/iazrael/cloudcli/issues/90)、[聊天链路](../core/chat.md)、[系统全景](../core/overview.md)。本期为设计，不代表已上线。

## 1. 手机上的一次使用

用户第一次在设置中启用本地识别，看到模型大小、语言、磁盘占用和下载进度。就绪后，在手机上按住麦克风说“帮我看一下这个项目的测试”，说出的文字随说话实时追加进输入框草稿，输入框沿用自身的升高与滚动；松手后这条听写内容变成当前会话的一条普通用户消息，输入框恢复录音前的草稿，Agent 像收到键入文字一样回答。轻点起录、再点结束，效果相同；长按上滑进入取消区后松手，或点取消，则一字不发并恢复原草稿。首次可见的无障碍提示是“结束即发送”，不是“听写到草稿”。

| 本期做 | 本期不做 |
|---|---|
| 手机/桌面采音；CloudCLI 内置本地 sherpa-asr；服务器收到定稿后提交 Agent；保留原有文字和附件草稿 | 独立 ASR 服务、额外端口/域名、Python、浏览器直连第三方、旧批量识别兜底 |
| 现有 Agent 文本事件与权限不变，已有手动 TTS 照常使用 | 自动分句、流式 TTS、自动朗读、全双工通话、后台监听，以及语音审批或中断正在运行的 Agent |

**为什么内置而不直接在主进程里推理：** 使用者只管 CloudCLI 和模型，不需要再维护语音服务；部署少了一层，但 native 模块仍可能加载失败、阻塞或崩溃。推理放在 CloudCLI 管理的子进程，失败只损失当前录音，不拖垮主站。此取舍主要降低部署复杂度，不预设一定比已有服务更快。

### 手机输入问题修复

输入区只在显示清空或全屏按钮时为它们留位置，文字与提及高亮使用同一列宽。语音用户消息收到同一条提示词的引擎回显时，回显缺少的附件引用沿用实时消息里的值。录音手势漏掉结束事件时，下一次主指针按下重新识别，仍可点停止发送。

验证覆盖空输入、带文字输入、引擎回显缺少附件以及长按后的补点停止。手机尺寸截图检查输入框换行。实际 iPhone 丢失触摸事件的原因需在真机确认。

### 评审补充：取消与恢复

取消先隔离该回合所有在途调用；收到子进程释放确认前仍占一个槽。取消确认丢失时暂停新准入，但不终止仍在工作的另一条流；存量回合结束后重建 worker。其他活跃回合的请求超时或进程退出，仍按整体故障退避恢复。安装取消需覆盖启用标记的原子写入阶段，手工操作优先于旧恢复计时器。原生诊断只记本地固定分类，不转发原始 stderr、音频或识别文本；启动恢复以一个事务提交所有回执更新。

验收包含双流缺失 ACK、真正无响应、启用标记写入中取消、重试与恢复计时器竞争、回执恢复中途失败。只测已声明平台，不保留旧 ASR。

### 评审补充：受理回执与用户消息可见性

- `confirmLaunch` 在同一条 SQL 内原子将 `status` 与 `code` 置为 `accepted`，并在读回执时兼容历史遗留的 `status='submitting' && run_id IS NOT NULL && code='accepted'` 行；网关收到受理确认后直接回发 `accepted` 回执，不再依赖第二次写库。
- 交互式语音回合受理后，由现有聊天通道（`run.writer.send`）发出 `local_voice_<runId>` 用户文本帧（若本轮携带已校验的上传附件，一并附带 `images` / `files` 引用供实时气泡即时展示），让前端在流式或等待审批期间立即可见，并在引擎回放或历史落盘后由现有时间线对账自然衔接、不重复。

### 语音设置

独立的语音输入卡以实际模型状态显示首次下载大小（仅未缓存时下载）、下载百分比和字节、预热、就绪、失败或不可用；未知总量仅显示已知字节和不确定进度，不提供伪百分比。主要动作随状态显示，模型版本、来源、离线导入路径和删除/停用恢复等辅助操作收进可展开详情，删除须确认。错误及未授权/忙碌提示保留，手动朗读设置完全独立。

### 手机语音操作

输入框右下角独立 40×40 麦克风主操作，与发送键同尺寸、紧邻发送键；移动端恢复单行工具栏，清空文字移到输入区右下角，与录音取消位置一致（空输入不显示），模型短名和推理缩写优先让出空间，保留完整可访问标签、用量、权限、发送菜单。待机青绿、录音停止键珊瑚红。连接、录音、定稿期间，实时字幕直接写进原输入框草稿（追加在原草稿之后，textarea 只读、不可聚焦、自动滚到最新一行），输入框升高与滚动沿用自身逻辑，不再单独铺字幕表面；输入框底部一行内联 mm:ss、青绿色真实电平波形与取消按钮（仅供无障碍与鼠标使用），红色录音反馈仅用于停止键。录音与定稿期间，实时字幕仅在当前输入框临时预览（原草稿⊕实时字幕），不覆盖持久化草稿仓库（刷新页面恢复原草稿）；提交成功、取消或提交状态未知时恢复原草稿，可恢复失败再将字幕持久化写回草稿供手动编辑。上滑取消按微信式流程：手指从按下点上移 72px 进入取消区，输入区整体被红色“松开手指，取消发送”覆盖层遮住，回落到 48px 以内恢复录音画面，在取消区内松手才真正取消；上滑不足或轻微晃动不触发取消，iOS 系统抢占指针（pointercancel／丢失捕获）只结束本次手势跟踪、不取消录音，录音继续、可点按麦克风结束；录音中手动文本不可编辑／发送，原草稿及附件保留，恢复编辑后不自动聚焦。录音时既有 PCM 帧计算 RMS，最多 10Hz 更新按钮外圈光晕（`.voice-halo`）和输入区波形的 CSS 变量（停止键内不再重复叠加 `.voice-bars` 小波形条），近期电平仅在当前回合内存保留、不额外上传、不触发整个聊天区渲染。错误后保留状态查询入口，不自动重发。浅／深色、键盘、触控、减少动效及安全区中的显示均维持原有提交和权限边界。

## 2. 边界与调用链

```mermaid
flowchart LR
  Phone["手机 / 浏览器：麦克风、字幕"] <-->|同源已鉴权 WSS| Turn["CloudCLI：语音回合协调器"]
  Turn <-->|有界 IPC| Worker["内部 Node 子进程：sherpa-asr"]
  Model["宿主缓存：校验后的模型"] --> Worker
  Turn -->|最终文本 / 回合 ID| Chat["与 chat.send 共用的交互提交服务"]
  Chat --> Agent["原有 Session / Bot / Provider"]
  Agent -->|既有 Chat 事件| Phone
```

- 前端采音、取消、呈现；不选择模型文件、不运行识别、不在收到 final 后再触发一次普通发送。
- 在 `server/modules/voice/` 增设回合协调服务和模型管理；子模块 `sherpa-asr` 的最小契约为能力探测、预热、开流、推帧、结束、取消、退出。worker 才能载入 native addon；宿主只处理轻量 I/O。子进程 IPC 无 HTTP/gRPC 监听。
- 当前 `server/modules/websocket/services/chat-websocket.service.ts` 的私有 `handleChatSend → resolveSendTarget → dispatchRun` 是交互入口。抽取一个供现有 WS 和语音共同调用的受权服务，继续使用 session 数据库行解析项目、引擎、Bot、运行权限、互斥和消息写入；通过模块 barrel 和组合根注入。不要模拟 WS socket、伪造 DOM 提交、另走定时任务入口或直接调用 provider。Agent 流和历史只经现有聊天通道，回合状态不是聊天记录的第二份真相。
- 录音绑定登录身份、已建立的 app session、项目、目标 Bot 和用户当前选择的合法运行选项；新对话先走已有会话创建路径，确认真实 sessionId 后再接受采音。同一项目的不同会话不可互换；最终提交复查身份、会话归属、归档/删除、权限与 Bot 状态。语音可携带当前草稿中已上传完成的附件（附件上传中或失败时禁用语音入口，受理成功后仅移除本次随语音发出的附件），不消耗或覆盖草稿文字，也不携带编辑锚点、审批答案、斜杠动作或隐式抢占参数。若现有交互正等授权/有问题卡，禁用此入口；既有忙碌策略在后端重新裁定，不擅自中断或悄悄排队。

## 3. 传输、状态及提交边界

```mermaid
sequenceDiagram
  participant B as 浏览器
  participant H as CloudCLI
  participant W as 识别子进程
  participant C as 现有聊天提交服务
  B->>H: start(clientRequestId, sessionId)
  H->>W: open(turnId, generation)
  H-->>B: ready(turnId, frameSpec)
  loop 说话或自然停顿
    B->>H: 二进制 PCM(seq)
    H->>W: audio(seq)
    W-->>H: segment / revision / text
    H-->>B: 仅更新临时字幕
  end
  B->>H: finish(lastSeq) 或 cancel
  alt 明确 finish 且完整收到最后一帧
    H->>W: drain + final
    H->>C: 唯一语音回合申请提交文本
    C-->>H: 已受理并关联 runId，或明确拒绝
    H-->>B: receipt
  else 取消、录音中断或帧不完整
    H->>W: abort
    H-->>B: 不发送
  end
```

**建议协议 v1（拟新增，不是现有 API）：**

1. 同源 `/ws/voice` 作为主站 WS 升级路径之一。沿用现有登录鉴权/预览域隔离；严格核对 Origin 和调度权限。浏览器不可设 Authorization 时用经 REST 认证签发的短时、单次、限用途票据；不在 URL、日志或错误中传长期 JWT。连接未验证不接收 PCM。全程 WSS（本机开发例外）。
2. 每物理连接仅一个活动回合。`start{v,clientRequestId,sessionId,options}`；服务端签发 `ready{turnId,codec:pcm_s16le,rate:16000,channels:1}`。前端从真实 AudioContext 采样率做有状态抗混叠重采样；二进制头含协议版本与单调 uint32 序号，随后小端单声道 PCM。每帧 40ms/640 样本，尾帧可短。模型前按采样值归一化为 Float32。禁止把 MediaRecorder blob 当 PCM，禁止每帧 JSON/base64。
3. `partial{turnId,segment,revision,text}` 替换该段旧字幕，`segmentFinal` 固化一个分句；自然静音端点不等于用户结束。`finish{turnId,lastSeq}` 此前先刷完采音、重采样尾帧。只有帧连续且 worker 完成终止冲刷后才有 `final`；空白/静音不发。重复 start/finish 以原身份查回同一回合或回执。乱序、断帧、重复帧不偷偷拼接，终止并报告。取消对已取消回合幂等。
4. 状态：连接中 → 就绪采音 → 结束定稿 → 待提交 → 已接收；另有取消、拒绝、失败、提交状态待核对。首个被服务端接收的结束意图决定 finish/cancel 竞争结果；反馈“已结束，正在发送”后取消不许伪装为撤销已发消息。采音中失联/系统打断/切换会话/失焦进入后台，关轨、关 stream、**不发**；已经收到明确 finish 后即使前端掉线，也只向该回合绑定的原会话尝试提交。重连先查回执与历史，不能据字幕重新提交。
5. **幂等不是在前端加布尔值。** 在 chat 所属持久存储里设短期提交回执，唯一键为受权身份与 turnId；另对同身份 clientRequestId 做开流幂等。需记录 sessionId、状态、既有消息/运行 ID、时间，不保存 PCM 或另存转写历史。用事务/CAS 争取唯一启动许可，并与普通用户消息受理记录关联；引擎拉起前持久化意图，原通道回报 runId。进程若在“可能已启动、结果未写回”窗口退出，先按稳定 ID 对账；无法证明时返回“状态待核对”，**绝不自动再次调用引擎**。终态重复 finish/status 只回原回执，过期 ID 不可当新 turn 接受。不对非幂等外部引擎声称端到端 exactly-once。
6. 已授权的只读状态查询允许同一身份检查本回合及原 session；迟到 IPC 必须同时匹配 turnId 和 worker generation。失败时如有可恢复字幕，字幕保留在输入框草稿中供手动编辑或发送，不自动重发。录音与定稿期间的实时字幕仅在当前输入框临时预览（原草稿⊕字幕），不写入持久化草稿仓库（定稿阶段刷新后恢复原草稿）；提交成功、取消或转入提交状态未知时恢复原草稿，可恢复失败再把字幕持久化写回草稿；回合跨会话存活时只写回原会话的存储草稿，不污染新会话输入框。聊天提交成功后的正式消息沿用项目现行保留规则。

## 4. 模型和 worker 运维

- 管理端默认未启用。无论普通安装或首次访问都不偷下权重；启用页显示固定模型版本、中英能力、下载源、许可证、压缩及解压后大小。按固定清单下载或导入同版本管理员本地文件，不接受普通客户端提供 URL/路径。校验官方 release、每个必需文件 SHA-256 和大小（权重及 tokens 等配套）；拒绝越界路径、链接、解压超限；临时目录完成后原子提升，失败保留前一可用模型。下载可取消，单飞，支持离线导入，磁盘配额/空间不足有明确提示。
- 建议在 CloudCLI 用户数据下设版本化模型缓存，与 npm runtime 分离。管理员可重试、停用、删除未使用模型；模型切换先预热验收，排空旧回合再切新回合。不得在 npm install/postinstall 中下载模型。固定依赖版本、发布许可与完整性记录，不依赖 latest 热更新。模型可从官方 streaming 中英双语 transducer/Zipformer 候选中选，经真实口语数据评估才锁定模型 ID、完整清单、大小、授权和精度；不把单语/非流式模型填作替代。
- 选择官方 [Node 原生安装](https://github.com/k2-fsa/sherpa/blob/master/docs/source/onnx/javascript-api/install.rst) 和 [OnlineRecognizer](https://github.com/k2-fsa/sherpa/blob/master/docs/source/onnx/javascript-api/examples/api_streaming_asr.rst)，不走 Python、wasm 服务或 `node-cpal`（麦克风在浏览器）。一个 worker 常驻一个 CPU recognizer；按回合 `createStream()`，逐帧 `acceptWaveform`、在 `isReady` 时 `decode`，用 `getResult` 发布修订。检测端点先累加最终分段再 reset；finish 按锁定模型官方示例决定尾部 padding，`inputFinished` 后排空再取最终结果，不能把最后一次 partial 直接当 final。关闭 stream、去引用；测试 RSS 趋势，不能依赖“看起来会 GC”。
- 子进程 IPC 避免音频 JSON 编解码，启用支持 Buffer 的序列化；固定入口和运行目录，以白名单环境启动，不向 worker 传引擎/API/Slack 凭证。启动/热身单飞；模型就绪前不收音，不能动辄丢第一句话；轻点切换不重复加载。UI 区分首次下载、预热、就绪、平台不可用、过载。
- 初值（均为可调测试预算）：单用户 1 路、单宿主 2 路、每回合 90s、空闲/未发首帧 10s、积压不超过 1s、finish 5s 超时、最多 2 个推理线程；WS/IPC 均设字节和队列的硬上限。供不上时返回忙碌或中止，不丢中间帧继续发残句。子进程崩溃取消所有未提交回合，指数退避，例 60s 内 3 次熔断，仅 ASR unavailable，允许管理员重试；主站/文字/TTS 不重启。

### 交付形式是“一个 CloudCLI”，不是“五个平台都已验证”

官方列出 darwin-arm64/x64、linux-arm64/x64、win32-x64。npm 原生包与具体 Node、操作系统、glibc/CPU、Electron ABI 的组合仍需测；不把 Linux/musl、Windows ARM 等未验证组合冒充支持。

| 消费入口 | 发版前验证 |
|---|---|
| npm tarball / 固定 runtime / PM2 | 隔离目录 `npm pack` 后 production-only 安装；打入已编译 worker、AudioWorklet、模型 manifest；动态加载 optional 原生依赖，缺少时主进程照常启动。通过当前安装路径解析 addon/lib；macOS/Linux 为子进程设置需要的动态库搜索路径，Windows 验证 DLL 可发现。禁止依赖源码目录、全局包、登录 shell 或管理员手动 export。 |
| Electron | 在打包产物验证 server 子进程的实际 Node/Electron 版本、loader 和代码签名；native addon 及动态库需要真实磁盘路径（按打包方式解包），不在 renderer 注入 Node。桌面麦克风授权、拒绝后重试单独验收。 |
| 平台未适配/无可用 addon | 说明平台/架构和处理办法，提供文字输入；手动 TTS 状态独立。不让安装失败、健康检查失败或降级暗中把麦克风送给其他服务。 |

## 5. 旧链路清理清单

以基准提交的调用者为起点；实施时再次全仓查找，而非只删一个路由。

| 现有位置 | 迁移动作 |
|---|---|
| `src/modules/chat/composer/{ChatComposer,VoiceInputButton}.tsx`，`hooks/{useVoiceInput,useChatComposerState}.ts`，`ChatInterface.tsx` | 替换 MediaRecorder 整段上传；删除麦克风听写→草稿和主发送按钮 `voiceStop({send:true})` 双入口、删除 `handleVoiceTranscript` 覆盖草稿的接线。录音字幕独立；pointer capture、长按松手、合成 click 去重、键盘/读屏点击、切页卸载释放 mic。 |
| `src/shared/api.ts` | 移除 `transcribeVoice`、`api.voice.transcribe`、浏览器直连 `/audio/transcriptions`；保留 `synthesizeVoice`、`api.voice.tts` 及 TTS 直连/代理与缓存语义。 |
| `server/modules/voice/{voice.routes,voice.service,voice.module}.ts`、`server/shared/types.ts` | 删除已认证 `POST /api/voice/transcribe`、transcribe service/表单生成、`parseAudioUpload` 和本模块音频 upload storage、STT 类型及 `x-voice-stt-model`；不保留转发或隐藏 fallback。保留 `POST /api/voice/tts`、TTS 的超时/错误处理、依赖其他上传功能的 multer/共享流量限制。 |
| `src/shared/voiceConfig.ts`、`settings/tabs/VoiceSettingsTab.tsx`、服务端 voice.module、各语言 settings 资源 | 删除 STT 模型输入、localStorage `voiceConfig.sttModel` 和服务端 `VOICE_STT_MODEL` 支持。升级时仅剔除 STT 字段，保留同对象 `baseUrl/apiKey/ttsModel/ttsVoice/ttsFormat` 与 `VOICE_API_BASE_URL/VOICE_API_KEY/VOICE_TIMEOUT_MS` 等 TTS 仍用项，不透传历史 STT key；重跑迁移无副作用。不把该 URL 自动视为 sherpa 下载/服务地址。 |
| `chat/hooks/useVoiceAvailable.ts` 同时门控 ChatComposer 和 `chat/transcript/MessageSpeakControl.tsx` | 把 ASR 的本地 worker/model 能力与原手动朗读可用性分开。原 `GET /api/voice/health` 的 configured 表示现有 TTS 后端配置，不以此判定 ASR ready；可新增版本化能力字段/新端点，不破坏 TTS 老客户端。 |
| `voice/tests/{voice.service,voice-upload-storage}.test.ts`、`shared/tests/voiceConfig.test.ts`、composerAttachmentUpload/composerFullscreen/slashCommandArguments 等 | 清除旧 STT 专属 mocks/断言，以协议、迁移和 UI 回归替代；保留 TTS 和其他上传真实断言。扫现行文档、示例 env、设置 schema、PWA 静态缓存及其他入口；历史 archive 不改写。 |

发布说明明确这是旧 ASR API 的 breaking change，不将它描述成兼容升级。缓存旧前端遇到 404/版本不匹配提示刷新；正常前端不再发旧请求，不用引入永久 tombstone 路由。用户可以只开手动朗读、本地 ASR 或两者都不开。

## 6. 实施顺序与验收闸门

| 批次 | 落点 / 完成条件 |
|---|---|
| A 原生可交付 PoC（先做） | 在隔离实例确认精确 npm/addon/模型版本、加载路径、许可及大小。真实中英录音→OnlineRecognizer，30 次冷/热启动，记录 RTF、RSS、字错率及吞尾；给出五个平台的实测/未测矩阵。任何平台未拿到可复现的包和 PCM 结果，就标不支持，不把风险推给使用者。 |
| B 宿主与流 | 新建 voice 内部服务/worker 与模型缓存；WS 组合根注册、共享消息类型、回合回执。覆盖缺模型、断网、坏包、缓存清理、进程退出、乱序与过载；无启用时普通聊天/TTS 不新增模型读取与启动成本。 |
| C 聊天闭环 | 从 chat.send 抽取共用受权入口与幂等接管点。用同一真实 session、权限、Bot、引擎选项跑键入和语音；对比历史、审批、忙碌、runId 与断线恢复；拒绝路径不得产生 run。逐个故障点验证无重复执行。 |
| D 前端与清理 | 接入浏览器工作线程采音/字幕/状态、设置、无障碍与双手势，切除上表全部 STT 调用者，更新升级说明与中英指南。实施完成后将事实并回 core/chat、core/overview、core/frontend 并归档本稿；不在设计分支提前改已实现事实。 |

**建议可测的放行标准（目标，不是现有跑分）：**

- 在明确配置的参考机（例如 Mac mini M4 CPU、本机预热模型、近网 RTT ≤50ms）上，至少 30 条 10–30s 自愿提供或许可明确的普通话、英语、中英技术词音频。首个可读字幕从有效语音起点算 P50 ≤1s、P95 ≤1.8s；明确结束到最终文字 P50 ≤0.8s、P95 ≤1.5s；定稿到既有聊天入口受理单独计时（P95 ≤300ms，不含引擎响应）。冷加载、下载、排队、推理和用户按键分别计时。对相同录音在同一模型官方 runner 对照，中/英分别用 CER、WER，封装不应额外劣化超过 1 个百分点；技术词、混合语言及句尾漏字另列人工记录，不拿单一数字替代可用性。
- AudioWorklet 以 44.1/48 kHz、短尾、长句/中间停顿、安静输入验证；真实 iPhone Safari/PWA、桌面 Chrome/Safari、Electron、真实 HTTPS 反代各走一遍。按住开始/松手即发、点按切换、取消/撤回手势、权限弹窗时提前松手、锁屏/来电/蓝牙麦克风变化、双击、两标签页/两身份、切 session 均测。预填草稿+附件，验证发送后仍原样存在；网络抓取证明只有本 CloudCLI 收到音频。
- 端到端：真实已安装 Agent 在隔离项目内接一个无副作用文本请求，证明一次录音对应一条用户消息/一个 run；再用可计数的测试引擎注入 finish 重复、最后帧缺失、ACK 丢失、worker 崩溃、提交前后重启、无权/忙碌、撤销和抢占竞争。百轮重复 finish 与恢复中启动次数 ≤1；允许明确失败或标记待核对，不允许以成功掩盖丢消息。
- 在目标 npm runtime、模拟 PM2 冷启动及打包后的 Electron 测原生加载，不动现有生产实例。100 次录音/取消和双人并发后活动流归零、无残留麦克风/子进程；稳定期 RSS 不持续单调爬升，记录峰值和预算；推理时非语音聊天仍可响应。未装 addon、模型损坏、管理员关闭、磁盘满，需各自证明文字聊天、旧手动 TTS 仍可用。
- 限日志为 turnId、能力/模型版本、错误码、序号范围、延迟和尺寸；不记音频、partial、最终文本或票据，不新增远程遥测。正常聊天历史除外。诊断数据用合成/授权样本，默认不自动点击授权、录音、下载或启动真实 Agent。

**回滚与进度缺口：** 本分支已实现原生识别、回合、文字提交与前端采音。性能以[原生识别实测](../records/native-asr-poc_2026-12-26.md)为准；未实测的平台与手机真机不得标记通过。本稿等待独立端到端验收后再归档。实现阶段先在独立实例关标志、仅上线可用性探测进行验证；发布切换后关闭 ASR 即回到纯文字，不复活旧接口。异常时由部署者显式切回上一版完整 npm runtime；保持数据库新增项向后兼容，旧版本忽略新回执，模型缓存独立可留，升级无效的旧 STT 模型名只需旧版重设。上一版手动 TTS 配置不应丢失。未经操作者授权不部署、不重启。

### 内置模型切换（本期）

- 保留现有 Zipformer 作为默认与回退；内置 [X-ASR](https://github.com/Gilgamesh-J/X-ASR) 160ms / 480ms INT8 版本（Apache-2.0，sherpa-onnx 官方 2026-06-05 release），不能输入任意模型 URL、文件路径或参数。使用锁定的 release 资产 SHA-256 与大小、四个识别文件的独立校验；只有已校验归档才能读取固定成员，工具仅输出成员内容不向磁盘解包，写入专用临时目录并限制各成员字节数与总时间。保留原版离线导入路径；新目录按内置模型 ID 与版本唯一标识。
- 管理员在语音设置选择模型后主动启用/切换或离线导入。已有活动流或安装任务时拒绝切换；下载/校验/预热期间停止新流准入，原 worker 与原启用标记保持，独立新 worker 预热成功且原子提交启用标记后才切换。取消/失败时旧模型恢复，新模型缓存可复用；删除非活跃模型不停止当前识别。重启仅尝试恢复最后成功启用的固定版本（不隐式下载），原有纯 revision marker 与目录识别为 Zipformer。
- UI 保持单一简洁卡片；安装中展示目标模型与实际下载总量、进度及取消，就绪展示真实活跃模型，失败明确旧模型是否继续可用。旧缓存无需迁移或重复下载，两款新模型采用 1000ms 尾静音（原模型 500ms），以减少实测句尾漏字。不改 WS / Agent / 手动 TTS；不因候选模型加入就自动升级原生包或修改默认模型。
- 验证：旧标记启动、已缓存切换、正在录音拒绝、失败/取消保留原模型、预热提交边界、重启恢复、离线导入，以及安装产物内的真实原生识别和手机/桌面设置交互。未经实测的设备/平台不宣称通过。

模型候选对比（同一台 M2、同一组 30 条合成中英技术语料、40ms PCM、2 CPU threads）：X-ASR 160ms / 480ms 的尾静音 1000ms 使混合语料 CER 分别为 5.06% / 6.04%，普通话 .75% / .19%，英语 WER 1.67% / 1.34%，定稿 P95 95ms / 54ms；原模型 500ms 尾静音的同源合成语料 CER 23.60% / 37.92%、英语 WER 13.04%。合成语料不是实际用户口语效果，仍需真机验证。开发 benchmark 可在末尾附上固定 catalog model ID，自动使用对应文件与补帧策略。

### PR 复审补充

采音准备与建连共用 15 秒上限，超时取消请求、释放麦克风，迟到的授权也立即停轨。聊天入口确认受理时按用户、回合和 runId 同步记录确认，重启恢复时只认匹配的确认记录。仅有启动许可的回合保留待核对提示，允许核对后关闭并开始新回合。测试覆盖准备挂起、迟到授权、回执恢复和错误 runId，禁止通过重发修复未知结果。

### 交互响应与稳定性优化

- **按钮稳定占位**：仅在安全上下文（HTTPS 或本机 localhost）下展示语音入口；非 HTTPS 页面不显示、不轮询。安全上下文中模型就绪后麦克风按钮常驻占位，断网（WS 未连或短时轮询失败）、AI 回复、提交或存在审批/提问卡期间保持占位并淡色禁用，不再卸载 DOM。
- **按下即录与连接并行**：
  - 麦克风授权后初始化 `AudioContext`（`resume` 1.5s、`addModule` 4s 独立超时，失败统一收敛为协议错误码、不透出浏览器原生英文异常），桌面端正常停录后停轨断连并保留运行中的上下文与已加载的 Worklet；切后台（`visibilitychange` 不可见或 `pagehide`，桌面端可见态 `window.blur` 不中断录音）、采集半初始化中止与任意零帧/零信号失败时关闭并丢弃缓存上下文；iOS/iPadOS 端起录前释放空闲提示音上下文且每回合停录后关闭 `AudioContext`，录音期间抑制提示音与会话名播报。
  - 本地 Worklet 采用预分配 `Float32Array` 滑动缓冲并统计 `nonZeroSamples`；启动采音后若 800ms 内未收到首帧 PCM 或连续约 1.5s 为全零采样，先在当前回合内原地重建一次 `AudioContext` + `AudioWorkletNode`，2s 仍无 PCM 帧再中止回合、丢弃缓存上下文并报 `capture_stalled`。`AudioContext` 瞬态 `suspended`/`interrupted` 先自动 `resume()` 并给予 1s 宽限恢复。
  - 获取麦克风流后立即启动本地 Worklet 采音、驱动电平波形并进入录音态，在服务端 `ready` 到达前将 PCM 帧保存在有界预缓冲（上限 300 帧 ≈ 12s，客户端 WS `bufferedAmount` 上限 512KB）内；同时并行执行 `prepareTarget`、`asrTicket` 与 `/ws/voice` 建连。`ready` 到达后按序补发缓冲帧，不丢首字；若在 `getUserMedia` 阶段取消，不申请票据并立即停轨。
  - 听写态下（`.voice-dictating`）输入框文本与高亮层以更高权重占满 100% 宽度，不再被非听写态 `calc(100% - 44px)` 同权重规则覆盖。
  - 回归测试覆盖 iOS 每回合关闭、切后台关闭共享上下文、2s 无帧快速报 `capture_stalled`、`audio_idle` 丢弃上下文、`dispose` 后不再写入假 `fail: connection`、Worklet 回调计数及听写态 `.voice-dictating` 挂载；iPhone 切后台恢复后的连续录音表现仍需真机验证。
- **收尾兜底与诊断细分**：
  - 点停止后若 2s 内未收到 Worklet `flushed` 事件但已有已采/已发音频帧，直接按已发出的 `lastSeq` 正常 `finish`，不再误报 `timeout` 丢弃已说内容；拆分超时码为 `connect_timeout` / `flush_timeout` / `audio_timeout`，拆分过载码为 `socket_overload` / `prebuffer_overload` / `frame_size_invalid`。
  - 前端关键节点（起录、mic 就绪、WS ready、补发、收尾、失败，仅含耗时/计数/状态/错误码，不含音频和字幕）写入诊断报告 `voiceTrace`，支持在「设置 -> 诊断」导出，并在「清除历史」及退出登录时同步清空。
  - 后端网关与 `WorkerHost` 的单流排队上限同步为 300 帧（12s），兼容预录突发补发与弱网抖动；将 `invalid_audio_frame` 中的排队过载与鉴权过期拆分为独立错误码 `audio_overload`、`authorization_expired`，并在网关失败路径输出不含音频/字幕/票据的脱敏诊断日志。

### 可选轻量标点恢复（本期）

- 内置固定官方 `sherpa-onnx` 中英标点模型 `sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12-int8`（Apache-2.0，压缩 61.7 MiB / 单文件 `model.int8.onnx` 72.0 MiB，复用 `model-cache.ts` 归档与文件 SHA-256 校验）。
- 管理员可在语音设置中随时开启或关闭（`POST /api/voice/asr/model/enable-punctuation` / `disable-punctuation`），持久化为 `~/.cloudcli/models/sherpa-asr/punctuation-enabled` 标记。标点任务的下载与候选 worker 预热与 `open()`、`command()`、`shutdown()` 共用互斥与 `candidate` 取消生命周期：切换期间拒绝新流准入、不中断既有存活 worker，待新 worker 预热通过后再原子写入/移除持久化标记并切换 `host`，预热失败不污染已持久化开关状态。
- worker 在每个 `endpoint` 分段（`segmentFinal`）和收尾尾段（`finish` 的 `tail`）对单段增量执行一次标点恢复（剥离流式 ASR 句末残留标点，但保留文件名、扩展名和版本号中的英文点号），收尾直接拼接已标点分段与尾段，不对整篇长文本做二次同步全量重推。
- **标点防截断校验（本次修复）**：实测 `sherpa-onnx-node@2.0.4`（当前 npm 最新版）的 CT-Transformer `OfflinePunctuation.addPunct` 在问号 `？` 后可能静默丢弃末尾句子（短至 12 字亦复现，如“你觉得哪个更好 你觉得呢 帮我改吧”→“你觉得哪个更好？你觉得呢？”）；因实时 `partial` 未跑标点，用户在停止前能看到最后一句，点“停止并发送”后在 `finish` 阶段丢失。修复方式：`punctuateSegment` 在返回前剥离空白与标点比对内容字符是否与输入一致；不一致时丢弃截断结果、回退返回原始 `raw`，并上报固定安全诊断码 `punctuation-text-mismatch`（由 `WorkerHost.diagnostic` 去重记录，不泄露文本）。范围限定在 `server/modules/voice/sherpa-asr/{recognizer-worker,worker-host}.ts` 与 `server/modules/voice/tests/native-worker-lifecycle.test.ts`，不升级依赖、不改协议或公共接口；回滚可直接还原这三处改动。风险：触发该上游缺陷的少数分段会退回 ASR 原始标点（X-ASR 自带稀疏标点），但不丢字。
