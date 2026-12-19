"""Pi Agent Harness bridge for SpiritDive voice control.

Runs `pi` (`@earendil-works/pi-coding-agent`) in non-interactive JSONL mode
(`--mode json`), streams structured events back to the browser over SSE,
keeps recent task history in memory, and supports clean task cancellation.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import shutil
import subprocess
import time
import uuid
from collections import deque
from dataclasses import dataclass, asdict
from typing import Any, AsyncIterator, Deque, Dict, List, Optional

logger = logging.getLogger("gateway.pi_bridge")

_DEFAULT_CWD = "D:/Code/SpiritDive"
_DEFAULT_PROVIDER = "deepseek"
_DEFAULT_MODEL = "deepseek-flash"
_MAX_TASK_SECONDS = 90
_MAX_TOOL_CALLS_VOICE = 18
_MAX_TOOL_CALLS_MANUAL = 25

_SPOKEN_SUMMARY_RULE = (
    "在回答最后另起一行附上【口语播报】，供本地中文语音模型直接逐字朗读，必须严格遵守：\n"
    "1. 只写 1 到 2 句极简纯中文口语，总长度控制在 25 到 55 个汉字以内；\n"
    "2. 严禁出现 markdown、星号、网址、括号、引号、破折号、斜杠、冒号或列表符号；\n"
    "3. 数字、小数、负数、百分比、温度、日期全部写成汉字口语（如：一点五、零下八度、百分之二十、十二月十九日、三千四百五十万六千）；\n"
    "4. 尽量避免英文单词与缩写，必要时改用中文说法或最简简称；\n"
    "5. 只用逗号和句号划分短句，表达清晰、自然、直白，方便逐字准确读出。\n"
    "格式示例：\n"
    "【口语播报】今天北京大晴天，最高一度，最低零下八度，出门记得穿厚一点。"
)

_MODE_SYSTEM_PROMPTS = {
    "browser": (
        "你正作为语音全双工系统的后台执行引擎（Pi Agent Harness）运行。"
        "用户指令可能来自语音识别转写（可能含少量同音字），请合理理解意图。\n"
        "遇到打开网页、搜索、读取网页内容或填写表单的任务时，优先使用 ego-browser："
        "先读取技能文件 C:/Users/Admin/.pi/agent/skills/ego-browser/SKILL.md 或按需执行 `ego-browser skill`，"
        "然后在 Windows 下把脚本写成 UTF-8 的 .mjs 文件并用 `ego-browser nodejs -e \"await import('file:///...')\"` 执行。\n"
        "重要：当用户要求“打开/搜索/查看”某个网页时，请把目标页面保留打开给用户看（调用 finish 时把需要保留的页签放进 keep，或直接保持当前页面打开）。\n"
        "对于简单计算、文件查询或本地命令，直接用 bash 完成。\n"
        "最后用简洁中文汇报操作结果。\n" + _SPOKEN_SUMMARY_RULE
    ),
    "full": (
        "你正作为语音全双工系统的后台执行引擎（Pi Agent Harness）运行。"
        "用户指令可能来自语音识别转写，请合理理解意图并安全地完成本地操作、计算或浏览器任务。"
        "浏览器任务优先使用 ego-browser。完成后用简洁中文汇报结果。\n" + _SPOKEN_SUMMARY_RULE
    ),
    "calc": (
        "你正作为语音全双工系统的后台助手运行。"
        "请简洁准确地用中文完成计算、信息整理或回答。"
        "必要时使用 bash 精确计算，不要执行破坏性操作。\n" + _SPOKEN_SUMMARY_RULE
    ),
}


def _find_node_and_pi_cli() -> tuple[Optional[str], Optional[str]]:
    """Locate node executable and pi's bundled cli.js to avoid cmd.exe quoting issues."""
    node_bin = shutil.which("node")
    candidates = [
        os.path.join(
            os.environ.get("APPDATA", ""),
            "npm",
            "node_modules",
            "@earendil-works",
            "pi-coding-agent",
            "dist",
            "bundle",
            "cli.js",
        ),
    ]
    for path in candidates:
        if path and os.path.exists(path):
            return node_bin, path
    return node_bin, None


def _build_pi_argv(
    prompt: str,
    provider: str,
    model: str,
    mode: str,
    thinking: str,
    session_id: Optional[str] = None,
) -> tuple[List[str], bool]:
    """Return (argv, uses_direct_node)."""
    node_bin, pi_cli = _find_node_and_pi_cli()
    if node_bin and pi_cli:
        argv = [node_bin, pi_cli]
        direct_node = True
    else:
        pi_bin = shutil.which("pi.cmd") or shutil.which("pi")
        if not pi_bin:
            raise FileNotFoundError("未找到 pi CLI（@earendil-works/pi-coding-agent）")
        argv = [pi_bin]
        direct_node = False

    argv += ["-p", "--mode", "json", "--no-extensions"]

    if session_id:
        argv += ["--session-id", session_id]
    else:
        argv += ["--no-session"]

    if provider and model:
        argv += ["--provider", provider, "--model", model]
    elif model:
        argv += ["--model", model]

    if thinking:
        argv += ["--thinking", thinking]

    if mode == "calc":
        argv += ["--tools", "bash"]
    elif mode == "browser":
        argv += ["--tools", "bash,read,write"]
    # mode == "full" keeps all default tools

    sys_prompt = _MODE_SYSTEM_PROMPTS.get(mode, _MODE_SYSTEM_PROMPTS["browser"])
    argv += ["--append-system-prompt", sys_prompt]

    # End option parsing so prompts starting with '-' are safe
    argv += ["--", prompt]
    return argv, direct_node


def _extract_tool_output(result: Any) -> str:
    if not isinstance(result, dict):
        return str(result)[:1000] if result is not None else ""
    content = result.get("content")
    if isinstance(content, list):
        texts = [
            item.get("text", "")
            for item in content
            if isinstance(item, dict) and item.get("type") == "text"
        ]
        if texts:
            return "\n".join(texts).strip()
    sc = result.get("structuredContent")
    if isinstance(sc, dict) and "output" in sc:
        return str(sc["output"]).strip()
    return json.dumps(result, ensure_ascii=False)[:1000]


@dataclass
class PiTaskRecord:
    task_id: str
    prompt: str
    source: str
    mode: str
    provider: str
    model: str
    cwd: str
    status: str  # running | done | error | stopped
    started_at: float
    duration_ms: int = 0
    summary: str = ""
    tool_count: int = 0
    error: str = ""


class PiBridge:
    def __init__(self, max_history: int = 30) -> None:
        self._lock = asyncio.Lock()
        self._active_proc: Optional[asyncio.subprocess.Process] = None
        self._active_task_id: Optional[str] = None
        self._stopped_task_ids: set[str] = set()
        self._history: Deque[PiTaskRecord] = deque(maxlen=max_history)

    def get_status(self) -> Dict[str, Any]:
        node_bin, pi_cli = _find_node_and_pi_cli()
        pi_bin = pi_cli or shutil.which("pi.cmd") or shutil.which("pi")
        ego_bin = shutil.which("ego-browser")
        return {
            "available": bool(pi_bin),
            "pi_path": pi_bin,
            "direct_node": bool(node_bin and pi_cli),
            "ego_browser_available": bool(ego_bin),
            "ego_browser_path": ego_bin,
            "default_provider": _DEFAULT_PROVIDER,
            "default_model": _DEFAULT_MODEL,
            "default_cwd": _DEFAULT_CWD,
            "busy": self._active_proc is not None and self._active_proc.returncode is None,
            "active_task_id": self._active_task_id,
        }

    def get_history(self) -> List[Dict[str, Any]]:
        return [asdict(item) for item in reversed(self._history)]

    async def stop_active(self) -> Dict[str, Any]:
        proc = self._active_proc
        tid = self._active_task_id
        if proc is None or proc.returncode is not None:
            return {"stopped": False, "reason": "no active task"}
        if tid:
            self._stopped_task_ids.add(tid)
        try:
            if os.name == "nt":
                subprocess.run(
                    ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    check=False,
                )
            else:
                proc.terminate()
            try:
                await asyncio.wait_for(proc.wait(), timeout=3.0)
            except asyncio.TimeoutError:
                proc.kill()
        except Exception as e:
            logger.warning("Failed to stop pi task %s: %s", tid, e)
            return {"stopped": False, "reason": str(e)}
        return {"stopped": True, "task_id": tid}

    @staticmethod
    def _sse(event: str, data: Dict[str, Any]) -> str:
        return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"

    async def run_stream(
        self,
        prompt: str,
        *,
        source: str = "manual",
        mode: str = "browser",
        provider: str = _DEFAULT_PROVIDER,
        model: str = _DEFAULT_MODEL,
        cwd: str = _DEFAULT_CWD,
        thinking: str = "off",
        dialogue_context: str = "",
        keep_session: bool = False,
        session_id: Optional[str] = None,
    ) -> AsyncIterator[str]:
        prompt = (prompt or "").strip()
        if not prompt:
            yield self._sse("error", {"message": "指令不能为空"})
            return

        if mode not in _MODE_SYSTEM_PROMPTS:
            mode = "browser"

        effective_cwd = cwd.strip() if cwd and os.path.isdir(cwd.strip()) else _DEFAULT_CWD
        full_prompt = prompt
        if dialogue_context.strip():
            full_prompt = (
                f"以下是刚才的语音对话上下文（仅供参考，请重点执行最新指令）：\n"
                f"{dialogue_context.strip()}\n\n"
                f"当前需要执行的指令：\n{prompt}"
            )

        task_id = f"pi_{uuid.uuid4().hex[:8]}"
        t0 = time.monotonic()

        record = PiTaskRecord(
            task_id=task_id,
            prompt=prompt,
            source=source,
            mode=mode,
            provider=provider or "(default)",
            model=model or "(default)",
            cwd=effective_cwd,
            status="running",
            started_at=time.time(),
        )
        self._history.append(record)

        if self._lock.locked():
            record.status = "error"
            record.error = "已有任务正在执行，请等待完成或先点击停止。"
            yield self._sse("error", {"task_id": task_id, "message": record.error})
            return

        async with self._lock:
            try:
                argv, _ = _build_pi_argv(
                    prompt=full_prompt,
                    provider=provider.strip(),
                    model=model.strip(),
                    mode=mode,
                    thinking=thinking.strip() or "off",
                    session_id=session_id if keep_session else None,
                )
            except Exception as e:
                record.status = "error"
                record.error = str(e)
                yield self._sse("error", {"task_id": task_id, "message": str(e)})
                return

            yield self._sse(
                "meta",
                {
                    "task_id": task_id,
                    "prompt": prompt,
                    "source": source,
                    "mode": mode,
                    "provider": record.provider,
                    "model": record.model,
                    "cwd": effective_cwd,
                },
            )

            env = os.environ.copy()
            env.setdefault("NO_COLOR", "1")
            env.setdefault("PYTHONIOENCODING", "utf-8")

            try:
                proc = await asyncio.create_subprocess_exec(
                    *argv,
                    cwd=effective_cwd,
                    env=env,
                    stdin=asyncio.subprocess.DEVNULL,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                    limit=4 * 1024 * 1024,
                )
            except Exception as e:
                record.status = "error"
                record.error = f"启动 pi 失败: {e}"
                yield self._sse("error", {"task_id": task_id, "message": record.error})
                return

            self._active_proc = proc
            self._active_task_id = task_id

            collected_text: List[str] = []
            stderr_buf: List[str] = []
            max_tools = _MAX_TOOL_CALLS_MANUAL if source == "manual" else _MAX_TOOL_CALLS_VOICE
            deadline = t0 + _MAX_TASK_SECONDS
            guard_reason = ""

            async def _drain_stderr() -> None:
                assert proc.stderr is not None
                while True:
                    line = await proc.stderr.readline()
                    if not line:
                        break
                    txt = line.decode("utf-8", errors="replace").strip()
                    if txt:
                        stderr_buf.append(txt)

            stderr_task = asyncio.create_task(_drain_stderr())

            try:
                assert proc.stdout is not None
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        guard_reason = f"任务执行超时（超过 {_MAX_TASK_SECONDS} 秒），已自动停止以避免阻塞语音对话。"
                        await self.stop_active()
                        break
                    try:
                        raw = await asyncio.wait_for(
                            proc.stdout.readline(),
                            timeout=min(remaining, 15.0),
                        )
                    except asyncio.TimeoutError:
                        if time.monotonic() >= deadline:
                            guard_reason = f"任务执行超时（超过 {_MAX_TASK_SECONDS} 秒），已自动停止以避免阻塞语音对话。"
                            await self.stop_active()
                            break
                        continue
                    if not raw:
                        break
                    line = raw.decode("utf-8", errors="replace").strip()
                    if not line or not line.startswith("{"):
                        continue
                    try:
                        ev = json.loads(line)
                    except json.JSONDecodeError:
                        continue

                    ev_type = ev.get("type")
                    if ev_type == "message_update":
                        ame = ev.get("assistantMessageEvent") or {}
                        sub_type = ame.get("type")
                        if sub_type == "text_delta":
                            delta = ame.get("delta") or ""
                            if delta:
                                collected_text.append(delta)
                                yield self._sse(
                                    "text_delta",
                                    {"task_id": task_id, "delta": delta},
                                )
                        elif sub_type == "thinking_delta":
                            delta = ame.get("delta") or ""
                            if delta:
                                yield self._sse(
                                    "thinking_delta",
                                    {"task_id": task_id, "delta": delta},
                                )
                    elif ev_type == "tool_execution_start":
                        record.tool_count += 1
                        yield self._sse(
                            "tool_start",
                            {
                                "task_id": task_id,
                                "id": ev.get("toolCallId", ""),
                                "tool": ev.get("toolName", "tool"),
                                "args": ev.get("args") or {},
                            },
                        )
                        if record.tool_count >= max_tools:
                            guard_reason = f"工具调用次数达到上限（{max_tools} 次），已自动停止以避免死循环。"
                            await self.stop_active()
                            break
                    elif ev_type == "tool_execution_end":
                        out_txt = _extract_tool_output(ev.get("result"))
                        yield self._sse(
                            "tool_end",
                            {
                                "task_id": task_id,
                                "id": ev.get("toolCallId", ""),
                                "tool": ev.get("toolName", "tool"),
                                "is_error": bool(ev.get("isError")),
                                "output": out_txt[:2000],
                            },
                        )
                    elif ev_type == "message_end":
                        msg = ev.get("message") or {}
                        if msg.get("role") == "assistant" and not collected_text:
                            for block in msg.get("content") or []:
                                if isinstance(block, dict) and block.get("type") == "text":
                                    t = block.get("text") or ""
                                    if t:
                                        collected_text.append(t)
                                        yield self._sse(
                                            "text_delta",
                                            {"task_id": task_id, "delta": t},
                                        )

                rc = await proc.wait()
                await stderr_task

                record.duration_ms = int((time.monotonic() - t0) * 1000)
                final_text = "".join(collected_text).strip()
                record.summary = final_text[:500]

                if guard_reason:
                    self._stopped_task_ids.discard(task_id)
                    record.status = "error"
                    record.error = guard_reason
                    yield self._sse(
                        "error",
                        {
                            "task_id": task_id,
                            "message": guard_reason,
                            "duration_ms": record.duration_ms,
                            "tool_count": record.tool_count,
                        },
                    )
                elif task_id in self._stopped_task_ids:
                    self._stopped_task_ids.discard(task_id)
                    record.status = "stopped"
                    yield self._sse(
                        "done",
                        {
                            "task_id": task_id,
                            "status": "stopped",
                            "duration_ms": record.duration_ms,
                            "summary": final_text or "任务已手动停止。",
                            "tool_count": record.tool_count,
                        },
                    )
                elif rc == 0:
                    record.status = "done"
                    yield self._sse(
                        "done",
                        {
                            "task_id": task_id,
                            "status": "done",
                            "duration_ms": record.duration_ms,
                            "summary": final_text,
                            "tool_count": record.tool_count,
                        },
                    )
                else:
                    record.status = "error"
                    err_msg = "\n".join(stderr_buf[-5:]) or final_text or f"pi exited with code {rc}"
                    record.error = err_msg[:1000]
                    yield self._sse(
                        "error",
                        {
                            "task_id": task_id,
                            "message": record.error,
                            "duration_ms": record.duration_ms,
                        },
                    )
            except asyncio.CancelledError:
                await self.stop_active()
                record.status = "stopped"
                record.duration_ms = int((time.monotonic() - t0) * 1000)
                raise
            except Exception as e:
                record.status = "error"
                record.duration_ms = int((time.monotonic() - t0) * 1000)
                record.error = str(e)
                logger.exception("pi_bridge run error")
                yield self._sse(
                    "error",
                    {
                        "task_id": task_id,
                        "message": str(e),
                        "duration_ms": record.duration_ms,
                    },
                )
            finally:
                if not stderr_task.done():
                    stderr_task.cancel()
                self._active_proc = None
                self._active_task_id = None
