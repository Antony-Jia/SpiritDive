"""TypeSafe AI Jev Decisions API router for SpiritDive voice-to-Pi dispatch.

Reads `JEV_API_KEY` from the process environment or `.env` files (never logged or exposed),
calls `POST https://api.typesafe.ai/v1/systemone` with a persistent keep-alive client,
and classifies whether a spoken utterance should wake up the Pi Agent Harness.
"""

from __future__ import annotations

import logging
import os
import time
from typing import Any, Dict, Optional

import httpx

logger = logging.getLogger("gateway.jev_router")

_JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone"
_DEFAULT_MODEL = "jev-latest"
_DEFAULT_THRESHOLD = 0.60
_FOLLOWUP_THRESHOLD = 0.42
_TASK_PROB_SUM_THRESHOLD = 0.68
_DISPATCH_ROUTES = ("browser_task", "calc_task", "followup_task")

_ROUTE_CRITERIA = {
    "chat": "纯粹的打招呼、寒暄、确认收到、致谢或与上一轮查询无关的日常闲聊",
    "meta_complaint": "抱怨或询问语音助手本身为什么不回复、没声音、听不见、卡住了或状态异常",
    "browser_task": "需要联网搜索、打开或操作浏览器网页、填写表单、查询实时新闻/天气/资料",
    "calc_task": "需要精确数学计算、本地命令或文件读写操作",
    "followup_task": (
        "承接上一轮搜索/查询/计算任务的追问、补充、确认或纠错（如“那OpenAI呢”“再查一下价格”"
        "“我说的是辽宁省沈阳市”“是的辽宁省沈阳市”“换个关键词”）"
    ),
}

_ROUTE_INSTRUCTIONS = (
    "判断用户最新一句话是否需要唤醒后台电脑操控/联网搜索/计算代理 Pi。"
    "只要需要联网搜索、打开或操作网页、查实时信息、文件/命令操作、精确计算，"
    "或是在承接上一轮查询任务进行追问、补充条件、纠正同音字/地名/对象时，都应优先选对应任务（尤其是 followup_task）；"
    "只有与查询任务无关的打招呼、寒暄、致谢或闲聊才选 chat；"
    "抱怨或询问语音助手自身为什么不回复、没声音、卡住了选 meta_complaint。"
)


def _read_key_from_dotenv(path: str, var_name: str) -> Optional[str]:
    if not path or not os.path.isfile(path):
        return None
    try:
        with open(path, encoding="utf-8") as f:
            for raw in f:
                line = raw.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                if k.strip() == var_name:
                    val = v.strip().strip('"').strip("'")
                    if val:
                        return val
    except Exception as e:
        logger.warning("Failed reading .env at %s: %s", path, e)
    return None


def _load_jev_api_key() -> Optional[str]:
    for var in ("JEV_API_KEY", "TYPESAFE_API_KEY"):
        val = os.environ.get(var, "").strip()
        if val:
            return val
    base_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    candidates = [
        os.path.join(os.path.dirname(base_dir), ".env"),  # d:\Code\SpiritDive\.env
        os.path.join(base_dir, ".env"),                   # d:\Code\SpiritDive\MiniCPM-o-Demo\.env
    ]
    for path in candidates:
        for var in ("JEV_API_KEY", "TYPESAFE_API_KEY"):
            val = _read_key_from_dotenv(path, var)
            if val:
                return val
    return None


class JevRouter:
    def __init__(
        self,
        *,
        model: str = _DEFAULT_MODEL,
        threshold: float = _DEFAULT_THRESHOLD,
        timeout_s: float = 4.0,
    ) -> None:
        self._model = model
        self._threshold = threshold
        self._timeout_s = timeout_s
        self._api_key: Optional[str] = _load_jev_api_key()
        self._client: Optional[httpx.AsyncClient] = None
        self._last_model_version: str = model

    def _refresh_key_if_missing(self) -> Optional[str]:
        if not self._api_key:
            self._api_key = _load_jev_api_key()
        return self._api_key

    def _get_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(
                timeout=self._timeout_s,
                limits=httpx.Limits(
                    max_connections=4,
                    max_keepalive_connections=2,
                    keepalive_expiry=120.0,
                ),
            )
        return self._client

    def get_status(self) -> Dict[str, Any]:
        available = bool(self._refresh_key_if_missing())
        return {
            "available": available,
            "provider": "typesafe-jev",
            "endpoint": _JEV_ENDPOINT,
            "model": self._last_model_version,
            "threshold": self._threshold,
            "followup_threshold": _FOLLOWUP_THRESHOLD,
            "task_prob_sum_threshold": _TASK_PROB_SUM_THRESHOLD,
        }

    async def classify(
        self,
        text: str,
        dialogue_context: str = "",
        *,
        threshold: Optional[float] = None,
    ) -> Dict[str, Any]:
        cleaned = (text or "").strip()
        if not cleaned:
            return {
                "available": bool(self._refresh_key_if_missing()),
                "route": "chat",
                "confidence": 1.0,
                "probabilities": {},
                "should_dispatch": False,
                "suggested_mode": "browser",
                "latency_ms": 0,
                "model": self._last_model_version,
                "fallback_needed": False,
            }

        key = self._refresh_key_if_missing()
        if not key:
            return {
                "available": False,
                "route": "unavailable",
                "confidence": 0.0,
                "probabilities": {},
                "should_dispatch": False,
                "suggested_mode": "browser",
                "latency_ms": 0,
                "model": self._model,
                "error": "未配置 JEV_API_KEY",
                "fallback_needed": True,
            }

        eff_threshold = self._threshold if threshold is None else float(threshold)
        ctx_trimmed = (dialogue_context or "").strip()[-700:]
        if ctx_trimmed:
            state = f"最近对话：\n{ctx_trimmed}\n\n用户最新一句话：{cleaned}"
        else:
            state = f"用户最新一句话：{cleaned}"

        payload = {
            "model": self._model,
            "state": state,
            "questions": {
                "route": {
                    "type": "choice",
                    "instructions": _ROUTE_INSTRUCTIONS,
                    "criteria": _ROUTE_CRITERIA,
                }
            },
        }

        t0 = time.monotonic()
        try:
            client = self._get_client()
            resp = await client.post(
                _JEV_ENDPOINT,
                headers={
                    "Authorization": f"Bearer {key}",
                    "Content-Type": "application/json",
                },
                json=payload,
            )
            latency_ms = int((time.monotonic() - t0) * 1000)
            if resp.status_code != 200:
                err_txt = resp.text[:300]
                logger.warning("Jev API error %s (%dms): %s", resp.status_code, latency_ms, err_txt)
                return {
                    "available": True,
                    "route": "error",
                    "confidence": 0.0,
                    "probabilities": {},
                    "should_dispatch": False,
                    "suggested_mode": "browser",
                    "latency_ms": latency_ms,
                    "model": self._model,
                    "error": f"HTTP {resp.status_code}",
                    "fallback_needed": True,
                }

            data = resp.json()
            model_used = data.get("model") or self._model
            self._last_model_version = model_used
            route_ans = (data.get("answers") or {}).get("route") or {}
            route = str(route_ans.get("choice") or "chat")
            confidence = float(route_ans.get("confidence") or 0.0)
            probs = route_ans.get("probabilities") or {}

            should_dispatch = (
                (route == "followup_task" and confidence >= _FOLLOWUP_THRESHOLD)
                or (route in ("browser_task", "calc_task") and confidence >= eff_threshold)
                or (
                    route in _DISPATCH_ROUTES
                    and (
                        float(probs.get("browser_task") or 0.0)
                        + float(probs.get("calc_task") or 0.0)
                        + float(probs.get("followup_task") or 0.0)
                    ) >= _TASK_PROB_SUM_THRESHOLD
                )
            )
            task_prob = round(
                float(probs.get("browser_task") or 0.0)
                + float(probs.get("calc_task") or 0.0)
                + float(probs.get("followup_task") or 0.0),
                4,
            )
            suggested_mode = "calc" if route == "calc_task" else "browser"

            logger.info(
                "Jev route='%s' conf=%.2f task_prob=%.2f dispatch=%s mode=%s latency=%dms text='%s'",
                route,
                confidence,
                task_prob,
                should_dispatch,
                suggested_mode,
                latency_ms,
                cleaned[:40],
            )
            return {
                "available": True,
                "model": model_used,
                "route": route,
                "confidence": round(confidence, 4),
                "task_prob": task_prob,
                "probabilities": probs,
                "should_dispatch": should_dispatch,
                "suggested_mode": suggested_mode,
                "threshold": _FOLLOWUP_THRESHOLD if route == "followup_task" else eff_threshold,
                "latency_ms": latency_ms,
                "fallback_needed": False,
            }
        except Exception as e:
            latency_ms = int((time.monotonic() - t0) * 1000)
            logger.warning("Jev classify exception (%dms): %s", latency_ms, e)
            return {
                "available": True,
                "route": "error",
                "confidence": 0.0,
                "probabilities": {},
                "should_dispatch": False,
                "suggested_mode": "browser",
                "latency_ms": latency_ms,
                "model": self._model,
                "error": str(e),
                "fallback_needed": True,
            }
