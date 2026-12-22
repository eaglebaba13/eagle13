import asyncio
import os
import unittest
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException

import main as backend_main


class MainSecurityTests(unittest.TestCase):
    def setUp(self) -> None:
        backend_main.engine.listeners.clear()

    def tearDown(self) -> None:
        backend_main.engine.listeners.clear()

    def test_cors_origins_strict_parsing(self):
        dev = backend_main.parse_cors_origins("", is_production=False)
        self.assertIn("https://eaglebaba.lwill.in", dev)
        self.assertNotIn("*", dev)

        prod = backend_main.parse_cors_origins("", is_production=True)
        self.assertEqual(prod, ["https://eaglebaba.lwill.in"])

        parsed = backend_main.parse_cors_origins(
            "https://eaglebaba.lwill.in/ , http://localhost:5173",
            is_production=True,
        )
        self.assertEqual(parsed, ["https://eaglebaba.lwill.in", "http://localhost:5173"])

        with self.assertRaises(RuntimeError):
            backend_main.parse_cors_origins("*", is_production=True)

        with self.assertRaises(RuntimeError):
            backend_main.parse_cors_origins("*, https://eaglebaba.lwill.in", is_production=True)

        filtered_dev = backend_main.parse_cors_origins("*, http://localhost:5173", is_production=False)
        self.assertEqual(filtered_dev, ["http://localhost:5173"])

    def test_max_sse_clients_parsing(self):
        self.assertEqual(backend_main.get_max_sse_clients(None), 50)
        self.assertEqual(backend_main.get_max_sse_clients(""), 50)
        self.assertEqual(backend_main.get_max_sse_clients("12"), 12)
        self.assertEqual(backend_main.get_max_sse_clients("0"), 50)
        self.assertEqual(backend_main.get_max_sse_clients("invalid"), 50)

    def test_screener_sync_fail_closed_auth(self):
        async def run():
            # Case A: missing/empty secret -> 503
            with patch.dict(os.environ, {"INTERNAL_BRIDGE_SECRET": ""}, clear=False):
                with self.assertRaises(HTTPException) as ctx:
                    await backend_main.sync_screener_trade({"tradeId": "t1", "symbol": "TCS"}, None)
                self.assertEqual(ctx.exception.status_code, 503)

            # Case B: secret set, header missing -> 401
            with patch.dict(os.environ, {"INTERNAL_BRIDGE_SECRET": "top-secret-key"}, clear=False):
                with self.assertRaises(HTTPException) as ctx:
                    await backend_main.sync_screener_trade({"tradeId": "t1", "symbol": "TCS"}, None)
                self.assertEqual(ctx.exception.status_code, 401)

                # Case C: wrong header -> 401
                with self.assertRaises(HTTPException) as ctx:
                    await backend_main.sync_screener_trade(
                        {"tradeId": "t1", "symbol": "TCS"},
                        "wrong-secret-key",
                    )
                self.assertEqual(ctx.exception.status_code, 401)

                # Case D: matching header -> proceeds normally
                with patch.object(
                    backend_main.engine,
                    "sync_screener_trade",
                    new=AsyncMock(return_value={"ok": True}),
                ):
                    res = await backend_main.sync_screener_trade(
                        {"tradeId": "t1", "symbol": "TCS"},
                        "top-secret-key",
                    )
                    self.assertEqual(res, {"ok": True})

        asyncio.run(run())

    def test_sse_client_cap_concurrency_and_cleanup(self):
        async def run():
            with patch.dict(os.environ, {"MAX_SSE_CLIENTS": "2"}, clear=False):
                # Fill concurrently with 4 requests -> only 2 succeed, 2 get 503
                results = await asyncio.gather(
                    backend_main.stream_state(),
                    backend_main.stream_state(),
                    backend_main.stream_state(),
                    backend_main.stream_state(),
                    return_exceptions=True,
                )
                ok_responses = [r for r in results if not isinstance(r, BaseException)]
                err_responses = [r for r in results if isinstance(r, HTTPException)]
                self.assertEqual(len(ok_responses), 2)
                self.assertEqual(len(err_responses), 2)
                self.assertTrue(all(e.status_code == 503 for e in err_responses))
                self.assertEqual(len(backend_main.engine.listeners), 2)

                # Read first chunk from one stream and close -> listener cleaned up
                gen = ok_responses[0].body_iterator
                first_chunk = await gen.__anext__()
                self.assertTrue(str(first_chunk).startswith("data: "))
                await gen.aclose()
                self.assertEqual(len(backend_main.engine.listeners), 1)

                # Capacity recovered -> 1 new client can connect
                recovered = await backend_main.stream_state()
                self.assertEqual(len(backend_main.engine.listeners), 2)
                await recovered.body_iterator.__anext__()
                await recovered.body_iterator.aclose()
                self.assertEqual(len(backend_main.engine.listeners), 1)

                await ok_responses[1].body_iterator.__anext__()
                await ok_responses[1].body_iterator.aclose()
                self.assertEqual(len(backend_main.engine.listeners), 0)

        asyncio.run(run())

    def test_sse_early_abort_before_first_iteration_releases_slot(self):
        async def run():
            with patch.dict(os.environ, {"MAX_SSE_CLIENTS": "1"}, clear=False):
                # 1. Early abort via body_iterator.aclose() BEFORE first __anext__()
                resp1 = await backend_main.stream_state()
                self.assertEqual(len(backend_main.engine.listeners), 1)
                with self.assertRaises(HTTPException) as cap_ctx:
                    await backend_main.stream_state()
                self.assertEqual(cap_ctx.exception.status_code, 503)

                await resp1.body_iterator.aclose()
                # Repeated close is idempotent
                await resp1.body_iterator.aclose()
                self.assertEqual(len(backend_main.engine.listeners), 0)

                # Subsequent client can now connect
                resp2 = await backend_main.stream_state()
                self.assertEqual(len(backend_main.engine.listeners), 1)

                # 2. Early abort via explicit resp.close() before first __anext__()
                await resp2.close()
                self.assertEqual(len(backend_main.engine.listeners), 0)

                # 3. ASGI abort / exception during __call__ releases ONLY this client's listener
                resp3 = await backend_main.stream_state()
                self.assertEqual(len(backend_main.engine.listeners), 1)

                async def failing_receive():
                    raise asyncio.CancelledError()

                async def failing_send(_msg):
                    raise RuntimeError("client disconnected")

                with self.assertRaises((asyncio.CancelledError, RuntimeError)):
                    await resp3({"type": "http", "method": "GET"}, failing_receive, failing_send)
                self.assertEqual(len(backend_main.engine.listeners), 0)

                # 4. Concurrent client isolation: closing one does NOT remove the other
            with patch.dict(os.environ, {"MAX_SSE_CLIENTS": "2"}, clear=False):
                c1 = await backend_main.stream_state()
                c2 = await backend_main.stream_state()
                self.assertEqual(len(backend_main.engine.listeners), 2)
                c2_queue = backend_main.engine.listeners[1]

                await c1.body_iterator.aclose()
                self.assertEqual(len(backend_main.engine.listeners), 1)
                self.assertIs(backend_main.engine.listeners[0], c2_queue)

                # Repeated close on c1 must NOT touch c2's listener
                await c1.body_iterator.aclose()
                self.assertEqual(len(backend_main.engine.listeners), 1)
                self.assertIs(backend_main.engine.listeners[0], c2_queue)

                await c2.close()
                self.assertEqual(len(backend_main.engine.listeners), 0)

        asyncio.run(run())

    def test_sse_generator_exception_releases_listener(self):
        async def run():
            with patch.dict(os.environ, {"MAX_SSE_CLIENTS": "1"}, clear=False):
                with patch.object(
                    backend_main.engine,
                    "get_state",
                    side_effect=RuntimeError("state boom"),
                ):
                    resp = await backend_main.stream_state()
                    self.assertEqual(len(backend_main.engine.listeners), 1)
                    with self.assertRaises(RuntimeError):
                        await resp.body_iterator.__anext__()
                    self.assertEqual(len(backend_main.engine.listeners), 0)

        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
