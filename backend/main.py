"""FastAPI service exposing /api/ict-paper/state, /api/ict-paper/stream and /api/ict-paper/screener-sync."""

from __future__ import annotations

import asyncio
import hmac
import json
import os
from contextlib import asynccontextmanager
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse

from ict_paper_engine import IctPaperEngine

DEFAULT_DEV_CORS_ORIGINS = (
    "https://eaglebaba.lwill.in",
    "http://localhost:5173",
    "http://localhost:3000",
)
DEFAULT_MAX_SSE_CLIENTS = 50


def parse_cors_origins(
    raw: Optional[str] = None,
    *,
    is_production: Optional[bool] = None,
) -> List[str]:
    """Parse ICT_PAPER_CORS_ORIGINS strictly; never fall back to wildcard '*'."""
    env_raw = os.environ.get("ICT_PAPER_CORS_ORIGINS") if raw is None else raw
    prod = (
        is_production
        if is_production is not None
        else (os.environ.get("APP_ENV") or os.environ.get("NODE_ENV") or "").strip().lower() == "production"
    )
    if not env_raw or not env_raw.strip():
        return ["https://eaglebaba.lwill.in"] if prod else list(DEFAULT_DEV_CORS_ORIGINS)

    origins = [item.strip().rstrip("/") for item in env_raw.split(",") if item.strip()]
    if any(origin == "*" for origin in origins):
        if prod:
            raise RuntimeError("ICT_PAPER_CORS_ORIGINS must not contain wildcard '*' in production")
        origins = [origin for origin in origins if origin != "*"]

    if not origins:
        raise RuntimeError("ICT_PAPER_CORS_ORIGINS resolved to an empty allowlist")
    return origins


def get_max_sse_clients(raw: Optional[str] = None) -> int:
    env_raw = os.environ.get("MAX_SSE_CLIENTS") if raw is None else raw
    if not env_raw or not env_raw.strip():
        return DEFAULT_MAX_SSE_CLIENTS
    try:
        parsed = int(env_raw.strip())
        return parsed if parsed > 0 else DEFAULT_MAX_SSE_CLIENTS
    except ValueError:
        return DEFAULT_MAX_SSE_CLIENTS


engine = IctPaperEngine()
_sse_lock_by_loop: Dict[int, asyncio.Lock] = {}


def _get_sse_lock() -> asyncio.Lock:
    loop = asyncio.get_running_loop()
    loop_id = id(loop)
    lock = _sse_lock_by_loop.get(loop_id)
    if lock is None:
        lock = asyncio.Lock()
        _sse_lock_by_loop[loop_id] = lock
    return lock


async def _release_sse_listener(queue: asyncio.Queue[str]) -> None:
    """Idempotently remove only the exact listener queue instance."""
    async with _get_sse_lock():
        try:
            engine.listeners.remove(queue)
        except ValueError:
            pass


class _ManagedSSEIterator:
    """Async iterator wrapper guaranteeing listener cleanup even before first __anext__()."""

    def __init__(self, inner: Any, on_close: Any) -> None:
        self._inner = inner
        self._on_close = on_close
        self._closed = False

    def __aiter__(self) -> "_ManagedSSEIterator":
        return self

    async def __anext__(self) -> Any:
        try:
            return await self._inner.__anext__()
        except BaseException:
            await self.aclose()
            raise

    async def aclose(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            await self._inner.aclose()
        finally:
            await self._on_close()


class _ManagedSSEResponse(StreamingResponse):
    """StreamingResponse guaranteeing SSE listener cleanup on any ASGI exit or early abort."""

    def __init__(self, content: _ManagedSSEIterator, **kwargs: Any) -> None:
        super().__init__(content, **kwargs)
        self._managed_iterator = content

    async def close(self) -> None:
        await self._managed_iterator.aclose()

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            await self._managed_iterator.aclose()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    engine.start()
    try:
        yield
    finally:
        await engine.stop()


app = FastAPI(title="EagleBABA ICT Paper Trading Engine", version="1.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=parse_cors_origins(),
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization", "X-Internal-Bridge-Key"],
)


@app.get("/health")
async def health():
    return {"status": "ok", "service": "ict-paper-engine"}


@app.get("/api/ict-paper/state")
async def get_state():
    return engine.get_state()


@app.post("/api/ict-paper/screener-sync")
async def sync_screener_trade(
    payload: Dict[str, Any],
    x_internal_bridge_key: Optional[str] = Header(default=None, alias="X-Internal-Bridge-Key"),
):
    expected_secret = (os.environ.get("INTERNAL_BRIDGE_SECRET") or "").strip()
    if not expected_secret:
        raise HTTPException(
            status_code=503,
            detail="Internal bridge authentication is not configured",
        )
    if not x_internal_bridge_key or not hmac.compare_digest(x_internal_bridge_key, expected_secret):
        raise HTTPException(status_code=401, detail="Unauthorized internal bridge request")
    try:
        return await engine.sync_screener_trade(payload)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/ict-paper/stream")
async def stream_state():
    max_clients = get_max_sse_clients()
    queue: asyncio.Queue[str] = asyncio.Queue(maxsize=16)
    lock = _get_sse_lock()
    async with lock:
        if len(engine.listeners) >= max_clients:
            raise HTTPException(
                status_code=503,
                detail="Maximum concurrent SSE client limit reached",
            )
        engine.listeners.append(queue)

    async def release() -> None:
        await _release_sse_listener(queue)

    async def event_generator():
        try:
            yield f"data: {json.dumps(engine.get_state())}\n\n"
            while True:
                try:
                    payload = await asyncio.wait_for(queue.get(), timeout=3.0)
                    yield f"data: {payload}\n\n"
                except asyncio.TimeoutError:
                    yield f"data: {json.dumps(engine.get_state())}\n\n"
        finally:
            await release()

    try:
        managed_iter = _ManagedSSEIterator(event_generator(), release)
        return _ManagedSSEResponse(
            managed_iter,
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache, no-transform",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )
    except BaseException:
        await release()
        raise
