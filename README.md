# SpiritDive

在 **Windows + RTX 4060 Ti 16G** 单卡本地环境下搭建的全双工语音助手 × Agent 实验项目：由 **MiniCPM-o 4.5 Q4_K_M（`llama.cpp-omni` CUDA）** 负责实时听说与原生音色播报，由 **TypeSafe Jev Decisions API** 负责低延迟语义意图路由，由 **Pi Agent Harness（`ego-browser` + DeepSeek）** 负责网页搜索、浏览器操控与精确计算。

![界面截图](screenshot.png)

> **想从零搭起来并跑通前后端？** 请直接看完整分步教程：**[SETUP.md](SETUP.md)**（含仓库克隆、一键打补丁、CUDA 编译、模型权重目录、Python 环境、前后端配置与常见问题排查）。

---

## 一、阶段性总结

> 在 Windows + RTX 4060 Ti 16G 环境下，我们已经成功跑通了 **MiniCPM-o 4.5 Q4_K_M（`llama.cpp-omni`）全双工语音 + Jev 语义路由 + Pi Agent Harness（`ego-browser` / DeepSeek）** 的完整闭环，验证了预录原生垫话 WAV、追问与纠错语义分流（热连接约 300ms）、以及纯中文口语摘要播报都切实可行；但也暴露出单靠外围工程很难彻底根治的三类**模型与架构原生瓶颈**：
>
> 1. **8B Q4 全双工（1 秒 chunk）对 Prompt 服从度弱、接话与打断节奏粗粒度**：`listen_prob_scale` 与 `length_penalty` 容易在“过于保守不回复”和“受回声/采样影响无限自聊”之间摇摆，硬插 `force_listen` 等外部判定会吞掉正常接话时机；
> 2. **缺乏原生双通道 Tool Calling**：模型无法像 GPT Live 那样边说话边通过独立控制流输出结构化工具参数，必须依赖浏览器 ASR + Jev 外挂路由（适合管语义意图，但不适合管毫秒级打断节奏）；
> 3. **双工流式 TTS 不适合照稿逐字朗读**：强灌 `speak_text` 受制于每块约 1 秒的硬切块（`2 token / 9 bytes`），缺乏整句韵律上下文而容易出现错读和吞字，虽可通过 DeepSeek 输出极简纯中文口语摘要缓解，但仍难及专用整句 TTS。
>
> 综合来看，当前方案已达到本地 16G 开源全双工的可玩基线；下一步若要突破核心体验瓶颈，要么**继续拆分职能**（本地毫秒级 VAD 控打断 + Jev 控路由 + 专用整句 TTS 控播报），要么**等待原生全双工且带工具流的量化模型**（如未来支持 16G CUDA 量化的 `AmphionLive` / `Duopra`），或直接用云端 Realtime/Live API 搭配本地 Pi 执行框架。

---

## 二、已实现的功能

### 1. 双工语音对话（`/audio_duplex` & `/pi_voice`）
- **本地全双工推理**：RTX 4060 Ti 16G 上运行 `MiniCPM-o-4_5-Q4_K_M.gguf`（显存占用约 12GB，预留约 4GB 余量，prefill 约 3–5ms，LISTEN 约 85–120ms，T2W RTF 约 0.10–0.20）。
- **全新联动页面 `/pi_voice`**：全视口撑满（`100dvh`）双栏控制台——左侧为双工语音波形、浏览器中文 ASR（Web Speech API）、实时对话流与控制开关；右侧为 Pi Agent Harness 配置、快捷指令、SSE 实时执行日志与任务历史。
- **防无限自聊护栏**：默认参数收束为 `listen_prob_scale = 0.96`、`length_penalty = 1.05`，并内置前端自动收束（`triggerAutoYield`：普通闲聊超过 90 字且到句末，或硬上限 150 字时自动释放话筒，**豁免 Pi 结果原生播报**）。

### 2. Pi Agent Harness 联动（浏览器操控 + 计算）
- 通过本地网关 `/api/pi/run`（SSE 流式推送）直接拉起 `@earendil-works/pi-coding-agent`（`node cli.js -p --mode json --no-extensions --thinking off`），规避 Windows `cmd.exe` 引号转义问题。
- 默认使用 `deepseek / deepseek-flash`，支持三种模式：`browser`（`ego-browser` 网页搜索/打开/填写/保留标签页 + `bash`）、`calc`（纯计算/命令）、`full`（完整工具）。
- **防死循环安全阀**：单任务 **90 秒超时**、工具调用上限（语音触发 **18 次** / 手动 **25 次**），前端等待条提供 **`停止并恢复对话`** 按钮与 **95 秒自动解锁** 兜底。

### 3. TypeSafe Jev 语义路由（`gateway_modules/jev_router.py`）
- 使用 `https://api.typesafe.ai/v1/systemone`（`jev-latest`）的 `choice` 原语，携带最近对话上下文（含 Pi 查询结果摘要）将每轮语音分为 5 类：`chat` / `meta_complaint` / `browser_task` / `calc_task` / `followup_task`。
- **长连接保活优化**：将 `httpx.Limits.keepalive_expiry` 从默认 `5s` 调至 `120s`，空闲间隔后的响应从 ~920–1000ms 降至 **~265–450ms**。
- **追问与纠错权重提升**：`followup_task` 独立阈值调低至 `0.42`（`browser_task` / `calc_task` 为 `0.60`），并增加三类任务合计概率 `task_prob >= 0.68` 兜底，实测多轮追问与同音字/地名纠错（如“我说的是辽宁省沈阳市的天气”“那明天呢”）均能准确唤醒 Pi；抱怨/寒暄（如“他为什么不回复”“你好”）不会误触发。
- **规则回退与并发保护**：Jev 不可用或超时（`4s`）时自动回退本地关键词规则；引入 `routeSeq` 序号与去重逻辑，避免 `— end of turn —` 重复请求 Jev。

### 4. 原生音色播报与预录垫话（零额外 TTS 显存）
- **同一原生声音逐字播报**：在 `llama.cpp-omni` 的 `omni.cpp` / `server-omni.cpp` 中新增 `pending_speak_text`（teacher-forcing 强灌通道），Pi 执行完成后直接由 MiniCPM-o 4.5 同一音色念出结果，替代了机械感明显的浏览器 `window.speechSynthesis`。
- **预录原生垫话 WAV（0ms 隐藏 Jev 延迟）**：预先用 MiniCPM-o 4.5 自身音色录制并压紧停顿的两条短 WAV（`filler_1.wav`「嗯，我看一下。」`1.61s`、`filler_2.wav`「好的，稍等一下。」`1.64s`），在用户说完非寒暄句子后 0ms 立刻播放，后台**并行**执行 Jev 判断与本地播放暂存缓冲（`setPlaybackHold`）——闲聊无缝接回已生成的真实回复，任务则静默丢弃抢答内容并直接进 Pi（不重复说两遍“请稍等”）。
- **极简纯中文口语摘要**：在 `pi_bridge.py` 中强制要求 `【口语播报】` 输出 1–2 句、25–55 字纯中文口语（禁用 Markdown/网址/引号/符号，数字、温度、日期、百分比全转汉字口语），并在前端 `stripMarkdownForSpeech()` / `trimToSentence()` 中做兜底清洗与按句收口，降低双工硬切块 TTS 的误读率。

---

## 三、系统架构

```mermaid
flowchart LR
    U["用户麦克风 (16kHz)"] --> M["MiniCPM-o 4.5 Q4_K_M<br/>(llama.cpp-omni CUDA)"]
    U --> ASR["浏览器中文 ASR<br/>(Web Speech API)"]
    ASR -->|"interim/isFinal"| HOLD["本地播放暂存缓冲<br/>+ 预录原生垫话 WAV"]
    ASR -->|"文本 + 上下文"| JEV["TypeSafe Jev API<br/>(choice 路由 ~300ms)"]
    JEV -->|"chat / meta_complaint"| PLAY["放行 MiniCPM-o 原生回复"]
    JEV -->|"browser / calc / followup"| PI["Pi Agent Harness<br/>(DeepSeek + ego-browser)"]
    PI -->|"【口语播报】极简纯中文摘要"| TF["C++ speak_text<br/>(teacher-forcing 原生音色)"]
    M --> SPK["扬声器 / 耳机 (24kHz)"]
    TF --> SPK
    PLAY --> SPK
```

---

## 四、心路历程与踩坑记录

整个项目从零搭建到跑通并完成架构复盘，大致经历了这些阶段：

1. **选型与本地安装**：在 RTX 4060 Ti 16G 显卡下选择量化版 `MiniCPM-o 4.5 Q4_K_M`（ModelScope 下载约 8.45GB 全套权重：LLM、audio、vision、tts、token2wav）。
2. **Windows + CUDA 编译填坑**：
   - `OpenBMB/llama.cpp-omni` `main` 分支的目标名已从 `llama-server` 改为 `llama-omni-server`；
   - `LLAMA_OPENSSL=ON` 会实例化 `SSLServer`，与 `cpp_backend.py` 的明文 HTTP 不匹配，需 `-DLLAMA_OPENSSL=OFF`；
   - `llama-moe-slot.cpp` 在 MSVC 下缺少 `ssize_t` / `struct iovec`，手动补上 `_WIN32` 定义；
   - `server-omni.cpp` 补齐 `omni_init` 初始预填、`async` / `duplex_mode`、`/v1/stream/break` 与 `force_listen` 透传。
3. **联调崩溃与服务静态资源坑**：
   - 修复 Windows 下 `.js`/`.mjs` 默认 MIME 为 `text/plain` 导致 ES Module 全部加载失败的问题；
   - 修正访问路由为 `/audio_duplex`（下划线）；
   - 定位并修复 `server-omni.cpp` 中 `set_chunked_content_provider` 用 `[&]` 捕获已销毁局部变量的 `0xC0000005` 崩溃（`WinError 10054` / `10061`）；
   - 补上 `sink.done()` 解决无限循环输出 `data: [DONE]` 的 bug；
   - 修复健康检查徽章重复计数（`2/1` → `1/1`）。
4. **首轮双工节奏调优**：初始 `length_penalty=1.05` 说话截断太快 → 调到 `1.35 + listen_prob_scale=0.85` 又变成话痨不停 → 后来再不断在“偏保守沉默”与“无限自聊”之间踩坑收敛。
5. **联动 Pi 框架**：新建 `/pi_voice` 页面与 `pi_bridge.py`，绕开未启动的本地默认 provider `magpie`，切到 `deepseek / deepseek-flash`，实测能直接通过语音操控 `ego-browser` 查新闻、查天气、做精确计算。
6. **从机械合成音切回“同一原生声音”**：最初用浏览器 `window.speechSynthesis` 朗读结果，割裂感太强。于是在 C++ 层魔改了 teacher-forcing 的 `pending_speak_text` 通道，让 MiniCPM-o 自己说出“好的，我去使用工具查询一下，请稍等。”并在任务完成后用同一音色朗读结果。
7. **中文约束、截断与 UTF-8 拆分**：发现 `cpp_backend.py` 的 `_SYSTEM_PROMPTS[(True, "zh")]` 原先竟是英文硬编码导致模型总切回英文；同时 SSE `json` 拆分中文 UTF-8 字节导致报错/截断，修复为整段推送 + `error_handler_t::replace`，并将双工 TTS 分块收紧为 `max_tokens_per_chunk = 2` 或 `max_bytes_per_chunk = 9`。
8. **第二轮漏触发 → 关键词误触 46 次死循环**：放宽正则关键词加入了`为什么/什么/怎么`，结果我随口问了一句**“他为什么不回复”**，直接误触发 Pi 后台任务并陷入 **46 次工具调用死循环**，锁死 `piWaitLock` 导致语音彻底沉默。随后彻底收紧规则、加入 90s 超时 + 工具上限 + 手动停止按钮。
9. **抛弃正则，接入 Jev Decisions API**：意识到双工模型靠 System Prompt 无法稳定完成结构化 Tool Calling，接入 TypeSafe Jev `jev-latest` 的 `choice` 原语作为独立决策层。实测发现 `noul`（无 criteria）偏保守，而 `choice` 又快又准（连接池 `keepalive_expiry=120s` 后约 265–450ms）。
10. **解决“先说后判”竞态与旧 Prompt 反噬**：
    - 之前留在 MiniCPM-o 系统提示词里的“好的，我去使用工具查询一下并停下来等待”会让模型随机背出这句话后直接闭嘴等待；彻底移除后自然对话恢复正常；
    - 发现前端给模型硬发 `force_listen=true` 等 Jev 返回会吞掉正常接话帧 → 改为浏览器本地播放暂存缓冲（`setPlaybackHold`），不动模型的 `force_listen`；
    - 进一步发现浏览器表单记忆取消了自动派发勾选框，加上 `autocomplete="off"`。
11. **尝试用“垫话”隐藏 Jev 延迟**：确认不能靠 Prompt 赌模型每次先说垫话，改为用 MiniCPM-o 原生音色预录两条短 WAV（`filler_1.wav` / `filler_2.wav`），说话后 0ms 播放并与 Jev 并行执行。
12. **追问权重调优 & 口语播报减误读**：将 `followup_task` 独立阈值调至 `0.42` + 三类任务合计概率 `>= 0.68`，修复 `— end of turn —` 重复请求 Jev 的问题；同时要求 DeepSeek 输出极简纯中文口语摘要，把数字/符号/温度全部转成汉字口语，尽量减轻双工 TTS 硬切块带来的误读。
13. **阶段性复盘与认清边界**：明确了全双工 Prompt 服从度低、1s chunk 打断节奏粗粒度、无原生双通道 Tool Calling、双工 TTS 不适合照稿朗读这些属于**模型训练与架构层面的本质差异**，决定先阶段性止步，不再硬拧 C++ 胶水，等待更合适的新模型量化版出现。

---

## 五、遇到的核心问题一览

| 问题现象 | 根因 | 当前处理 / 结论 |
| --- | --- | --- |
| 偶尔不回复 / 说话截断 / 无限自聊 | 1s chunk 粒度下，`listen_prob_scale` 同时影响开口和闭口，`length_penalty` 压制 `<|turn_eos|>`；外放回声也会刺激自聊 | 回调至 `0.96` / `1.05` + 前端自动收束护栏 + 建议戴耳机 |
| 模型不太遵守 System Prompt | 双工微调权重侧重轮次感，4-bit 量化与短 `n_keep` 削弱指令遵循 | 不再用 Prompt 控制工具唤醒或固定开场垫话，改由代码 + Jev + 预录 WAV 确定触发 |
| “比如通好的，我去使用工具查询一下”拼句 | MiniCPM-o 先于 ASR/Jev 抢答，切入等待模式时未丢弃旧音频 | 新增 `setPlaybackHold` 本地缓冲 + 预录原生垫话 WAV + 派发前清空残余气泡 |
| 误触“他为什么不回复”导致语音锁死 | 正则包含泛疑问词 + Pi 无超时与调用上限（跑了 46 次工具） | 替换成 Jev 语义路由 + Pi 90s 超时 + 工具次数上限 + 手动解除按钮 |
| 第二轮追问/纠错漏唤醒 Pi | 单项阈值 `0.65` 偏高，概率在 `followup` 与 `browser` 间分散 | `followup_task` 门槛降至 `0.42` + 任务合计概率 `>= 0.68` + 回写 Pi 结果上下文 |
| 朗读 Pi 结果有错别字、误读、怪断句 | 双工 TTS 每块固定 ~1s，强灌通道按 `2 token / 9 bytes` 硬切，缺乏整句韵律上下文 | DeepSeek 生成纯中文无数字/符号极简口语摘要缓解；**彻底解决需改用独立整句 TTS** |

---

## 六、候选替代方案调研（截至 2026-12，基于本机条件核实）

| 方案 | 原生工具调用 | 中文 | 16G 显存 / 量化可行性 | Windows 支持 | 结论 |
| --- | :---: | :---: | :--- | :--- | :--- |
| **MiniCPM-o 4.5 Q4 + Jev + Pi（当前）** | 外挂 Jev | ✅ | ✅ 约 12GB（留 4GB 余量） | ✅ 原生 Windows CUDA | 目前 16G Windows 最稳方案 |
| **AmphionLive** | ✅ 80ms 全双工 + 官方 `--host pi` | ✅（10 语种） | **9B-FP8 峰值 22.83 GiB（16G 装不下）**；4B BF16 约 18–20GB；4-bit 目前仅 MLX（Mac）；仅 `0.6B`/`1.7B` 可试 | 需 **WSL 2** | **最值得关注，等 16G CUDA 量化版** |
| **Duopra 9B**（MiniCPM 衍生） | ✅ 私有工具流 + 自定义 JSON Schema | ✅（官方基准为英文） | ❌ 官方无 GGUF / AWQ / FP8 / 4-bit，BF16 约 18–20GB | 无现成 Windows `llama.cpp` 适配 | 路线很对，但当前 16G 跑不起来且英文 FDB v3 Pass@1 约 47.7%–49.3% |
| **Realtime-Venus-Audio / Gander** | ✅ `<delegate>` 异步委派 | ✅ | ❌ 无开箱即用的 4-bit 多模态 GGUF | 需 Linux/WSL | 同上，先观望 |
| **NemotronLabs VoiceChat 11B** | ✅ 独立 Function Call 流 | ❌ 仅英文 | FP16 约 24–32GB | 需专用 fork | 排除（无中文） |
| **云端 Realtime / Live API + 本地 Pi** | ✅ 原生双通道协议 | ✅ | 不占本地显存 | ✅ | 想要 GPT Live 级体感的直接路径 |

---

## 七、仓库组成

- `start_voice.bat` / `start_voice.ps1` — 一键启动 worker + gateway + C++ 推理引擎
- `stop_voice.ps1` — 停止全部服务
- `.env.example` — 环境变量模板（需复制为 `.env` 并填入 `JEV_API_KEY`）
- `film/` — 项目复盘视频的生成脚本（edge-tts 配音、numpy 合成 BGM、ffmpeg 合成）

### 本地依赖仓库中的改动（已导出到 `patches/`）

第三方仓库本身被 `.gitignore` 忽略，所有必要的改动与新增源码都已导出到 `patches/` 目录，方便复现：

| 目录 / 文件 | 基于 Commit | 说明 |
| --- | --- | --- |
| `patches/llama.cpp-omni/spiritdive.patch` | `a64932ec615e1463158129feaf2f0752d0c07a2e` | 修改 `src/llama-moe-slot.cpp`、`tools/omni/omni.{h,cpp}`、`tools/server/server-omni.cpp`：Windows MSVC 兼容、`pending_speak_text` 强灌通道、`2 token / 9 bytes` TTS 分块、`/v1/stream/break`、`force_listen`、`0xC0000005` 崩溃与 `sink.done()` 修复 |
| `patches/MiniCPM-o-Demo/spiritdive.patch` | `9af4308a93ca889ddf5c7c7bde1bcfbb6ff9b147`（`Comni`） | 修改 `core/processors/cpp_backend.py`、`worker.py`、`gateway.py`、`gateway_modules/app_registry.py`、`static/duplex/lib/duplex-session.js`、`static/audio-duplex/*`、`static/index.html` |
| `patches/MiniCPM-o-Demo/files/` | 新增文件 | `gateway_modules/{pi_bridge,jev_router}.py`、`static/pi-voice/{pi_voice.html,pi-voice.css,pi-voice-app.js}` 与预录原生垫话 `static/pi-voice/fillers/filler_{1,2}.wav` |
| `patches/apply_patches.ps1` | — | 一键将上述 patch 与新增文件应用到新克隆的两个仓库中 |

一键应用补丁：

```powershell
powershell -ExecutionPolicy Bypass -File .\patches\apply_patches.ps1
```

---

## 八、依赖与快速开始

### 依赖（需自行准备，不在本仓库中）

- [MiniCPM-o-Demo](https://github.com/OpenBMB/MiniCPM-o-Demo)（`Comni` 分支）— clone 到 `MiniCPM-o-Demo/`，复制 `config.example.json` 为 `config.json` 并修改为本机路径
- [llama.cpp-omni](https://github.com/OpenBMB/llama.cpp-omni) — clone 到 `llama.cpp-omni/`，以 `-DGGML_CUDA=ON -DLLAMA_OPENSSL=OFF` 构建 `llama-omni-server`
- `models/` — MiniCPM-o 4.5 GGUF 模型权重（`Q4_K_M` LLM + audio + vision + tts + token2wav）
- `.venv/` — Python 3.11 环境（FastAPI / uvicorn / httpx / websockets / soundfile / numpy / edge-tts / Pillow 等）
- Pi Agent Harness（`@earendil-works/pi-coding-agent`）及可选的 `ego-browser` 与 DeepSeek API 配置

### 配置与启动

```bash
cp .env.example .env   # 填入 JEV_API_KEY（https://console.typesafe.ai）
```

启动服务（Windows）：

```powershell
# 双击 start_voice.bat，或：
powershell -ExecutionPolicy Bypass -File .\start_voice.ps1 -Http -Lang zh
```

打开：
- 语音双工 × Pi × Jev 控制台：`http://localhost:8040/pi_voice`
- 原生纯语音双工页：`http://localhost:8040/audio_duplex`

停止服务：

```powershell
powershell -ExecutionPolicy Bypass -File .\stop_voice.ps1
```
