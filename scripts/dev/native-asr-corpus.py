#!/usr/bin/env python3
"""Generate locally synthetic 16 kHz speech fixtures (macOS + ffmpeg, no mic)."""
import json
import pathlib
import subprocess
import tempfile
import sys

ROOT = pathlib.Path(sys.argv[1]).resolve()
ROOT.mkdir(parents=True, exist_ok=True)
EN = [
    "Please check this project for regression errors and verify the test results before opening a pull request. Do not change the existing deployment configuration.",
    "We need to improve the mobile voice input experience. When I release the microphone button, the recognized text should be submitted automatically to the current conversation.",
    "The network connection may disappear while the user is speaking. In this situation, the application must discard the audio stream without sending any partial text.",
    "Please examine the database migration and the new message receipt system to ensure that repeated requests cannot create more than one assistant run per turn.",
    "We should check the source code for security vulnerabilities, including unauthorized access to voice transcripts, accidental microphone recording, and leakage of environment variables.",
    "I would like to compare two implementation approaches. The first uses a local recognition worker and the second sends the recording to a remote transcription provider.",
    "The speech model must remain disabled until the administrator explicitly enables it. After the files are verified, the worker should initialize without affecting the main application.",
    "When the temperature of the device increases, the application should continue showing live subtitles while responding to both text messages and standard navigation commands.",
    "Run the automated acceptance suite in a separate temporary directory. Measure the memory consumption, the response latency, and any failure in the chat submission pipeline.",
    "Add an independent review of the new implementation before merging the branch. Please include precise reproduction steps and evidence for every problem contained in the report.",
]
ZH = [
    "帮我检查一下这个项目的代码，确认本次修改有没有影响到现有聊天功能。请先运行自动化测试，再给我一个简洁明确的结论。",
    "我希望手机上的语音输入使用起来更加自然。按住麦克风就开始识别，松开手以后直接把识别结果发给当前会话，不要再点一次发送。",
    "如果录音的时候突然断开网络连接，系统应该丢弃没有完成的音频，明确显示发生了什么，而不是自动把残缺的识别文本提交出去。",
    "检查一下数据库的升级逻辑，还有新的消息回执系统。无论用户发出多少次重复请求，每一段录音都只能创建一次对应的模型运行。",
    "请审查一下提交的代码是否存在安全隐患，尤其注意访问权限、音频隐私、模型下载文件的完整性和工作进程继承的环境变量。",
    "我们对比一下两种方案，第一种直接在本地完成实时语音识别，第二种需要把录音发送给另外一个服务。看看哪个更适合当前的项目。",
    "第一次运行的时候不要自动下载模型，用户在设置里面明确启用之后，再检查磁盘空间、下载完整的模型文件，然后启动语音识别。",
    "当设备运算压力比较大的时候，应用应该继续正常处理文字聊天和其他界面操作。如果识别跟不上录音速度，就明确提示用户。",
    "麻烦在独立的测试目录里跑一下完整的验收流程，统计模型的运行速度、内存占用和网络中断后的表现，最后把测试结果写成文档。",
    "在把分支合并到主干之前，找另外一个审核人员进行独立的代码审查。需要给出问题的严重程度、复现的方法和具体的修复建议。",
]
MIX = [
    "请审查 Cloud CLI 这个项目的新 pull request，重点检查 Web Socket 连接在断网恢复的时候是否会出现重复提交的问题。然后跑一下完整测试。",
    "我希望使用 Sherpa ONNX 模型完成 streaming speech recognition，不必额外部署一个 Python server。先在本地验证一下原生加载的速度。",
    "检查一下 JavaScript 的 Audio Worklet 模块，它会把浏览器的录音转换成十六千赫兹的 P C M 数据，然后通过 Web Socket 发送给服务器。",
    "这次的改动需要支持 Mac O S 和 Linux，但不能让 Electron 或者 Windows 的打包流程出现问题。请在隔离目录运行 npm pack 准备测试。",
    "如果 native worker 崩溃，主进程应该能够继续处理普通的 chat message 和 TTS 请求。请检查后台日志有没有输出用户的音频或者 token。",
    "用一个测试 Agent 检查 finish 和 cancel 的竞争情况。无论重复发送多少次 finish，都只允许产生一个 run ID，不能重复调用 provider。",
    "把这个功能加到 Cloud CLI 的 settings 页面，允许用户选择启用，下载过程中显示 progress。模型就绪之后才能让麦克风按钮开始工作。",
    "请检查 SQLite 的 transaction，还有 session ID 与 user ID 之间的关联，确保用户不能通过 Web Socket 把一段录音发送到其他人的会话。",
    "在 iPhone Safari 的 P W A 中测试录音权限，还要比较 desktop Chrome 和 Electron 的效果。切换 session 之后必须释放麦克风。",
    "这次 review 应该确认模型安装的 SHA 二五六校验，并验证 GitHub 上的固定版本没有变化。以后升级模型时不能悄悄替换成 latest。",
]
manifest = []
for language, texts, voices, rate in [
    ("en", EN, ["Samantha", "Daniel"], 130),
    ("zh", ZH, ["Tingting", "Tingting"], 130),
    ("mix", MIX, ["Tingting", "Tingting"], 130),
]:
    for n, reference in enumerate(texts):
        stem = f"{language}-{n:02d}"
        wav = ROOT / (stem + ".wav")
        # Some installed voices ignore the speaking-rate option. Repeat only
        # too-short utterances to hit the actual audio-duration requirement.
        with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
            for attempt in range(2):
                aiff = pathlib.Path(tmp) / f"{attempt}.aiff"
                subprocess.run(["/usr/bin/say", "-v", voices[n % len(voices)], "-r", str(rate), "-o", str(aiff), reference], check=True)
                subprocess.run(["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", str(aiff), "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", str(wav)], check=True)
                duration = float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(wav)]))
                if 10 <= duration <= 30:
                    break
                if duration >= 10 or attempt:
                    raise RuntimeError(f"{wav.name}: expected 10–30s; got {duration:.3f}s")
                reference = f"{reference} {reference}"
        manifest.append({"wav": wav.name, "language": language, "reference": reference, "duration": duration})
        print(f"{wav.name}: {duration:.2f}s", flush=True)
(ROOT / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2))
