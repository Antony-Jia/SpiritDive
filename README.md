# SpiritDive

本地全双工语音助手实验：MiniCPM-o 4.5（llama.cpp-omni）负责听说，外部模型服务负责语义路由与网页查询。

![界面截图](screenshot.png)

## 组成

- `start_voice.bat` / `start_voice.ps1` — 一键启动 worker + gateway + C++ 推理引擎
- `stop_voice.ps1` — 停止全部服务
- `film/` — 项目复盘视频的生成脚本（edge-tts 配音、numpy 合成 BGM、ffmpeg 合成）

## 依赖（需自行准备，不在本仓库中）

- [MiniCPM-o-Demo](https://github.com/OpenBMB/MiniCPM-o-Demo) — clone 到 `MiniCPM-o-Demo/`，复制 `config.example.json` 为 `config.json` 并修改为本机路径
- [llama.cpp-omni](https://github.com/OpenBMB/llama.cpp-omni) — clone 到 `llama.cpp-omni/` 并按其文档构建
- `models/` — MiniCPM-o 4.5 GGUF 模型权重
- `.venv/` — Python 环境（edge-tts、numpy、scipy、Pillow）

## 配置

```bash
cp .env.example .env   # 填入 JEV_API_KEY
```
