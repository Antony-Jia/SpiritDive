# SpiritDive 从零部署与启动教程（Windows + RTX 4060 Ti 16G）

这篇教程面向第一次拿到本仓库的人，从克隆代码、打补丁、编译 C++ 推理引擎、下权重、配前后端，到启动和排错，一步一步写全。

---

## 一、先看懂整体结构（前后端各自干嘛）

本机一共会跑 **3 个本地服务进程 + 2 个可选外部能力**：

```text
浏览器前端 (/pi_voice, /audio_duplex)
   │  HTTP / WebSocket / SSE
   ▼
[1] Gateway  (MiniCPM-o-Demo/gateway.py)          :8040
   ├── 托管前端静态页面 (static/pi-voice/*, static/audio-duplex/*)
   ├── /ws/duplex/*   → 转发给 Worker
   ├── /api/pi/route  → 调用 TypeSafe Jev Decisions API（语义路由）
   └── /api/pi/run    → 拉起本机 Node Pi CLI（SSE 流式推送执行过程）
   │
   ▼
[2] Worker   (MiniCPM-o-Demo/worker.py)           :22440
   ├── 管理双工会话、音频切块、录音保存 (data/sessions/)
   └── 队列化 speak_text（原生音色强灌播报）
   │
   ▼
[3] C++ Engine (llama-omni-server.exe, CUDA)      :19080
   ├── 加载 MiniCPM-o 4.5 Q4_K_M + audio + vision + tts + token2wav
   └── 提供 /v1/stream/{omni_init,prefill,decode,break}
```

| 层 | 所在目录 | 说明 |
| --- | --- | --- |
| 启动/文档/补丁 | `SpiritDive/` | `start_voice.ps1`、`stop_voice.ps1`、`patches/`、`.env` |
| 推理引擎 | `SpiritDive/llama.cpp-omni/` | 克隆自 `OpenBMB/llama.cpp-omni`（打补丁后编译出 `llama-omni-server.exe`） |
| 网关 + Worker + 前端 | `SpiritDive/MiniCPM-o-Demo/` | 克隆自 `OpenBMB/MiniCPM-o-Demo` 的 `Comni` 分支（打补丁并拷入新页面与后端模块） |
| 模型权重 | `SpiritDive/models/MiniCPM-o-4_5-gguf/` | ~8.45 GB，自行下载 |
| Python 环境 | `SpiritDive/.venv/` | Python 3.11，轻量依赖（**无需安装 PyTorch CUDA**） |
| 外部可选 | Jev API / Pi CLI / `ego-browser` | 不配也可以纯玩 `/audio_duplex` 双工语音对话 |

---

## 二、前置环境要求

- **系统**：Windows 10 / 11 x64
- **显卡**：NVIDIA 16GB 显存（如 RTX 4060 Ti 16G，实际占用约 12GB）
- **开发工具**：
  - Git
  - Visual Studio 2022（勾选「使用 C++ 的桌面开发」/ MSVC v143）
  - CMake（3.24+）
  - CUDA Toolkit（本机实测为 `v13.1`，`start_voice.ps1` 里也优先找这个路径；如果你装的是其他版本，改 `start_voice.ps1` 第 29–32 行）
  - Python 3.11（推荐用 `uv` 管理）
  - Node.js（仅使用 Pi Agent Harness 时需要）

---

## 三、第 1 步：克隆本仓库与两个依赖仓库

```powershell
git clone https://github.com/Antony-Jia/SpiritDive.git
cd SpiritDive

# 1. 克隆 C++ 推理引擎，并切换到已验证的基座 commit
git clone https://github.com/OpenBMB/llama.cpp-omni.git
git -C llama.cpp-omni checkout a64932ec615e1463158129feaf2f0752d0c07a2e

# 2. 克隆前后端 Demo 仓库（必须是 Comni 分支），并切换到已验证的基座 commit
git clone -b Comni https://github.com/OpenBMB/MiniCPM-o-Demo.git
git -C MiniCPM-o-Demo checkout 9af4308a93ca889ddf5c7c7bde1bcfbb6ff9b147
```

> 说明：如果不想回退 commit，也可以先试 `main` / `Comni` 最新版，但 `patches/` 是严格基于上面两个 commit 生成的，遇到冲突时切回对应 commit 即可。

---

## 四、第 2 步：一键打补丁并拷入新增代码

在 `SpiritDive/` 根目录下执行：

```powershell
powershell -ExecutionPolicy Bypass -File .\patches\apply_patches.ps1
```

脚本会自动完成 3 件事：
1. 应用 `patches/llama.cpp-omni/spiritdive.patch`（Windows MSVC 兼容、`pending_speak_text` 强灌通道、`2 token / 9 bytes` TTS 分块、`/v1/stream/break`、`force_listen`、`0xC0000005` 崩溃和 `sink.done()` 修复）
2. 应用 `patches/MiniCPM-o-Demo/spiritdive.patch`（中文双工系统提示词、MIME 类型修复、`/pi_voice` 与 `/api/pi/*` 路由、`setPlaybackHold` 本地缓冲、`speak_text` 队列等）
3. 拷入新增源码与预录原生垫话 WAV 到 `MiniCPM-o-Demo/`：
   - `gateway_modules/jev_router.py`
   - `gateway_modules/pi_bridge.py`
   - `static/pi-voice/{pi_voice.html,pi-voice.css,pi-voice-app.js}`
   - `static/pi-voice/fillers/filler_{1,2}.wav`

---

## 五、第 3 步：编译 C++ CUDA 推理引擎（`llama-omni-server.exe`）

```powershell
cd llama.cpp-omni

cmake -B build `
  -G "Visual Studio 17 2022" -A x64 `
  -DGGML_CUDA=ON `
  -DCMAKE_CUDA_ARCHITECTURES=89 `
  -DLLAMA_BUILD_TESTS=OFF `
  -DLLAMA_CURL=OFF `
  -DLLAMA_OPENSSL=OFF `
  -DCMAKE_BUILD_TYPE=Release

cmake --build build --config Release --target llama-omni-server -j
cd ..
```

两个关键参数别改错：
- **`-DCMAKE_CUDA_ARCHITECTURES=89`**：RTX 4060 Ti / 4090（Ada Lovelace）用 `89`；RTX 3090 / 3060 用 `86`；RTX 50 系列用 `120`。
- **`-DLLAMA_OPENSSL=OFF`**：必须关掉！否则 `server-omni.cpp` 会启 HTTPS 服务，而 `cpp_backend.py` 走的是本机明文 HTTP，会直接连不上。

编译成功后应能看到：
`llama.cpp-omni\build\bin\Release\llama-omni-server.exe`（以及同目录的 `ggml-cuda.dll`、`omni.dll` 等）。

---

## 六、第 4 步：准备 MiniCPM-o 4.5 GGUF 模型权重

从 ModelScope（推荐国内）或 Hugging Face 下载 `MiniCPM-o-4_5-gguf` 全套权重，放到 `SpiritDive\models\MiniCPM-o-4_5-gguf\`，确保目录结构如下：

```text
models/MiniCPM-o-4_5-gguf/
├── MiniCPM-o-4_5-Q4_K_M.gguf           (~4.8 GB)
├── audio/
│   └── MiniCPM-o-4_5-audio-F16.gguf    (~630 MB)
├── tts/
│   ├── MiniCPM-o-4_5-tts-F16.gguf      (~1.1 GB)
│   └── MiniCPM-o-4_5-projector-F16.gguf (~14 MB)
├── token2wav-gguf/
│   ├── encoder.gguf
│   ├── flow_extra.gguf
│   ├── flow_matching.gguf
│   ├── hifigan2.gguf
│   └── prompt_cache.gguf               (合计 ~875 MB)
└── vision/
    └── MiniCPM-o-4_5-vision-F16.gguf   (~1.0 GB)
```

> **重要**：哪怕只用纯语音，**`vision/MiniCPM-o-4_5-vision-F16.gguf` 也必须下载**，否则 `server-omni.cpp` 启动 `omni_init` 检查会失败。

---

## 七、第 5 步：创建 Python 虚拟环境（`.venv`）

本方案走 C++ 引擎推理，Python 层不需要装 PyTorch CUDA：

```powershell
# 在 SpiritDive/ 根目录下
uv venv .venv --python 3.11
uv pip install --python .venv\Scripts\python.exe `
  fastapi uvicorn httpx websockets python-multipart pydantic `
  numpy tqdm requests pyyaml soundfile librosa pillow onnxruntime scipy
```

（如果想跑 `film/` 复盘视频生成脚本，再额外装 `edge-tts`。）

---

## 八、第 6 步：配置前后端与外部工具

### 1. 创建 `MiniCPM-o-Demo/config.json`

把下面路径改成你自己的实际绝对路径（**注意用正斜杠 `/`**）：

```json
{
    "backend": "cpp",
    "model": {
        "model_path": "D:/Code/SpiritDive/models/MiniCPM-o-4_5-gguf",
        "pt_path": null,
        "attn_implementation": "auto"
    },
    "audio": {
        "ref_audio_path": "assets/ref_audio/ref_minicpm_signature.wav",
        "playback_delay_ms": 350,
        "chat_vocoder": "token2wav"
    },
    "service": {
        "gateway_port": 8040,
        "worker_base_port": 22440,
        "num_workers": 1,
        "max_queue_size": 1000,
        "request_timeout": 300.0,
        "compile": false,
        "data_dir": "data",
        "eta_chat_s": 15.0,
        "eta_streaming_s": 20.0,
        "eta_half_duplex_s": 180.0,
        "eta_audio_duplex_s": 120.0,
        "eta_omni_duplex_s": 90.0,
        "eta_duplex_s": 90.0,
        "eta_ema_alpha": 0.3,
        "eta_ema_min_samples": 3
    },
    "duplex": {
        "pause_timeout": 60.0
    },
    "cpp_backend": {
        "llamacpp_root": "D:/Code/SpiritDive/llama.cpp-omni",
        "model_dir": "D:/Code/SpiritDive/models/MiniCPM-o-4_5-gguf",
        "llm_model": "MiniCPM-o-4_5-Q4_K_M.gguf",
        "cpp_server_port": 19080,
        "ctx_size": 8192,
        "n_gpu_layers": 99
    }
}
```

### 2. 配置 `.env`（启用 Jev 语义路由）

```powershell
Copy-Item .env.example .env
```

打开 `.env` 填入你在 <https://console.typesafe.ai> 申请的 Key：

```env
JEV_API_KEY=你的真实Key
```

不填也可以启动——前端会自动显示「Jev 未配置（规则回退）」。

### 3. 配置 Pi Agent Harness（启用网页搜索 / 操控 / 计算）

如果你要用 `/pi_voice` 右侧的执行台：
1. 全局安装 Pi：`npm install -g @earendil-works/pi-coding-agent`（并按其文档配置一个可用 provider，例如本机用到的 `deepseek / deepseek-flash`）。
2. 打开 `MiniCPM-o-Demo/gateway_modules/pi_bridge.py` 检查顶部默认项：
   - `_DEFAULT_CWD`（改成你的工作目录）
   - `_DEFAULT_PROVIDER` / `_DEFAULT_MODEL`（默认 `deepseek` / `deepseek-flash`）
3. 如需浏览器操控，安装并配置好 `ego-browser`（确保在 `PATH` 中，或有对应 skill 文件）。

---

## 九、第 7 步：启动、验证与停止

### 一键启动（推荐）

```powershell
powershell -ExecutionPolicy Bypass -File .\start_voice.ps1 -Http -Lang zh
```

也可以直接运行 `start_voice.bat -Http -Lang zh`。首次加载模型约需 20–90 秒，日志输出在 `MiniCPM-o-Demo\tmp\`：
- `worker_0.log` / `worker_0.err.log`（含 C++ 引擎日志）
- `gateway.log` / `gateway.err.log`

### 启动后快速自检

打开浏览器或用 PowerShell 检查：

```powershell
Invoke-RestMethod http://127.0.0.1:19080/health          # C++ 引擎: status = ok
Invoke-RestMethod http://127.0.0.1:8040/status           # 网关+Worker: idle_workers = 1
Invoke-RestMethod http://127.0.0.1:8040/api/pi/status    # Pi 与 ego-browser 是否可用
Invoke-RestMethod http://127.0.0.1:8040/api/pi/router_status  # Jev 是否就绪
```

### 访问页面

- **语音双工 × Pi × Jev 控制台**：`http://localhost:8040/pi_voice`
- **原生纯语音双工页**：`http://localhost:8040/audio_duplex`（注意是下划线，不是短横线）
- **首页入口**：`http://localhost:8040/`

> 建议使用 Chrome / Edge（需要支持 Web Speech API 中文 `zh-CN` 识别），并通过 `localhost` 访问（浏览器允许 `http://localhost` 调用麦克风）。

### 停止全部服务

```powershell
powershell -ExecutionPolicy Bypass -File .\stop_voice.ps1
```

### 开发调试：只重启前后端某一个进程

- **只改了前端 HTML/CSS/JS**（`static/pi-voice/*` 或 `static/duplex/*`）：**不用重启任何服务**，浏览器按 **`Ctrl+Shift+R`** 强刷即可。
- **只改了 `gateway.py` / `pi_bridge.py` / `jev_router.py`**：只重启 `gateway.py`，不用重载显存里的模型：
  ```powershell
  cd MiniCPM-o-Demo
  ..\.venv\Scripts\python.exe gateway.py --port 8040 --workers localhost:22440 --lang zh --http
  ```
- **改了 `cpp_backend.py` 或 `worker.py`**：需要重启 `worker.py`（会自动重启 `llama-omni-server.exe`）。
- **改了 `llama.cpp-omni/` 里的 C++ 代码**：先停服务，再执行 `cmake --build build --config Release --target llama-omni-server -j`，然后重启 `worker.py`。

---

## 十、`/pi_voice` 页面开关说明

- **开始通话 / 强制听我说 / 结束通话**：开启/控制双工通话；觉得模型说话停不下来时可点「强制听我说」。
- **Delay (ms)**（默认 `350`）：播放缓冲延迟，太小容易卡顿/断音。
- **Length Penalty**（默认 `1.05`，建议 `1.0~1.12`）：控制回答长度，调太高容易停不下来。
- **同步识别我说的话（浏览器中文 ASR）**：因为 MiniCPM-o 双工流不输出用户文本，靠浏览器并行转写后喂给 Jev 和 Pi。
- **每轮对话结束后自动派发给 Pi**：总开关，关闭后不会自动调 Pi。
- **使用 Jev 语义路由判断是否唤醒 Pi**：开启后由 Jev（`jev-latest`）带上下文判断 `闲聊 / 状态反馈 / 浏览器任务 / 计算任务 / 追问任务`，不可用时自动回退关键词规则。
- **判断期间先播原生垫话**：非寒暄长句说完后 0ms 先播 `filler_1.wav` / `filler_2.wav`，并行等 Jev 返回以掩盖延迟、避免抢答。
- **用同一语音模型播报 Pi 结果**：等待 Pi 期间静音锁定，完成后用 MiniCPM-o 4.5 原生声音念出 `【口语播报】`。

---

## 十一、常见问题排查

| 现象 | 原因 | 解决方法 |
| --- | --- | --- |
| 打开页面一直 `Connecting...` 或卡片空白 | Windows 默认把 `.js` 映射成 `text/plain` 或浏览器缓存旧 JS | 确认 `gateway.py` 已打补丁（含 `mimetypes.add_type`），然后浏览器按 **`Ctrl+Shift+R`** |
| `/audio-duplex/` 404 | 路由拼写错误 | 使用下划线路径：`http://localhost:8040/audio_duplex` |
| `WinError 10054` / `10061` 崩溃 | 未打 `llama.cpp-omni` 补丁，或 `LLAMA_OPENSSL` 未关闭 | 确认已运行 `apply_patches.ps1` 并用 `-DLLAMA_OPENSSL=OFF` 重新编译 |
| `start_voice.ps1` 找不到 CUDA DLL | CUDA 版本不是 `v13.1` | 修改 `start_voice.ps1` 第 29–32 行指向本机 CUDA `bin` 目录 |
| `omni_init` 失败 | 缺少 `vision/` 权重或 `config.json` 路径错误 | 补齐 `models/MiniCPM-o-4_5-gguf/vision/`，确认 `config.json` 用正斜杠 `/` |
| Pi 执行报 `ECONNREFUSED 127.0.0.1:3425` | 默认连了本机未启动的 `magpie` provider | 在右侧把 Provider/Model 改成你已配置可用的（例如 `deepseek` / `deepseek-flash`） |
| 模型自言自语 / 无限说话 | 扬声器外放回声进麦克风，或 `Length Penalty` 太高 | **戴耳机**测试，确认 `Length Penalty` 在 `1.05` 左右 |
| `nvidia-smi` 命令找不到 | 未加入 PATH | 可在 `C:\Windows\System32\DriverStore\FileRepository\nv_dispsi.inf_*\nvidia-smi.exe` 找到 |
| 麦克风权限被拒 | 非 `localhost` / 非 HTTPS 访问 | 用 `http://localhost:8040/...` 打开（不要用局域网 IP 跑 HTTP） |
| 改了 `config.json` 端口没生效 | 没重启对应进程 | 跑 `.\stop_voice.ps1` 后重新启动 |
