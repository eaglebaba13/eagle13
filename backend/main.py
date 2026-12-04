"""FastAPI service exposing /api/ict-paper/state and /api/ict-paper/stream."""

from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse

from ict_paper_engine import IctPaperEngine

engine = IctPaperEngine()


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
    allow_origins=["*"],
    allow_methods=["GET"],
    allow_headers=["*"],
)


@app.get("/health")
async def health():
    return {"status": "ok", "service": "ict-paper-engine"}


@app.get("/api/ict-paper/state")
async def get_state():
    return engine.get_state()


@app.get("/api/ict-paper/stream")
async def stream_state():
    queue: asyncio.Queue[str] = asyncio.Queue(maxsize=16)
    engine.listeners.append(queue)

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
            if queue in engine.listeners:
                engine.listeners.remove(queue)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
