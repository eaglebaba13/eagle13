import asyncio
import os
import tempfile
import unittest
from datetime import datetime, timezone, timedelta
from pathlib import Path
from unittest.mock import patch

from ict_paper_engine import (
    Candle,
    IctPaperEngine,
    TelegramNotifier,
    WhatsAppGroupNotifier,
    detect_ict_fvg_setup,
    is_in_kill_zone,
    is_nse_market_open,
    resolve_telegram_chat_ids,
)

IST = timezone(timedelta(hours=5, minutes=30))


class IctPaperEngineTests(unittest.TestCase):
    def test_kill_zones(self):
        self.assertTrue(is_in_kill_zone("NIFTY50", datetime(2026, 12, 4, 10, 0, tzinfo=IST))[0])
        self.assertFalse(is_in_kill_zone("NIFTY50", datetime(2026, 12, 4, 12, 0, tzinfo=IST))[0])
        self.assertTrue(is_in_kill_zone("GOLD", datetime(2026, 12, 4, 13, 0, tzinfo=IST))[0])
        self.assertTrue(is_in_kill_zone("BTCUSDT", datetime(2026, 12, 4, 18, 30, tzinfo=IST))[0])
        self.assertFalse(is_in_kill_zone("BTCUSDT", datetime(2026, 12, 4, 16, 0, tzinfo=IST))[0])

    def test_fvg_detection_and_nifty_sl_cap(self):
        base = 1_700_000_000_000
        candles = [
            Candle(base + i * 300_000, 24100, 24115, 24095, 24108)
            for i in range(9)
        ]
        # c1 sweeps low 24095 -> 24090, high 24102
        candles.append(Candle(base + 9 * 300_000, 24098, 24102, 24090, 24100))
        # c2 impulsive bullish displacement
        candles.append(Candle(base + 10 * 300_000, 24100, 24118, 24098, 24116))
        # c3 low 24106 > c1.high 24102 -> FVG [24102, 24106]
        candles.append(Candle(base + 11 * 300_000, 24114, 24120, 24106, 24112))

        setup = detect_ict_fvg_setup("NIFTY50", candles, candles, 24108.0, "NSE Morning")
        self.assertIsNotNone(setup)
        assert setup is not None
        self.assertEqual(setup["option_type"], "CE")
        self.assertEqual(setup["strike"], 24100)
        self.assertGreaterEqual(setup["index_sl_points"], 15.0)
        self.assertLessEqual(setup["index_sl_points"], 25.0)

    def test_nifty_option_buying_sizing_be_and_persistence(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = str(Path(tmp) / "ict_opt.db")
            eng = IctPaperEngine(db_path=db, initial_balance=100_000.0)
            base = 1_700_000_000_000
            kz_dt = datetime(2026, 12, 4, 10, 0, tzinfo=IST)

            # Seed 11 5m-aligned bars, then sweep + bullish FVG
            async def scenario():
                for i in range(9):
                    c = Candle(base + i * 300_000, 24100, 24115, 24095, 24108)
                    eng.candles_5m["NIFTY50"].append(c)
                    eng.candles_1m["NIFTY50"].append(c)
                c1 = Candle(base + 9 * 300_000, 24098, 24102, 24090, 24100)
                c2 = Candle(base + 10 * 300_000, 24100, 24118, 24098, 24116)
                c3 = Candle(base + 11 * 300_000, 24114, 24120, 24106, 24112)
                for c in (c1, c2):
                    eng.candles_5m["NIFTY50"].append(c)
                    eng.candles_1m["NIFTY50"].append(c)

                await eng.process_tick("NIFTY50", 24108.0, c3, now=kz_dt, option_ltp=120.0, option_delta=0.50)
                state = eng.get_state()
                self.assertEqual(len(state["trades"]), 1)
                t = state["trades"][0]
                self.assertEqual(t["optionType"], "CE")
                self.assertEqual(t["strike"], 24100)
                self.assertEqual(t["optionEntry"], 120.0)
                self.assertEqual(t["lotSize"], 25)
                self.assertGreaterEqual(t["lots"], 1)
                # 75% target distance triggers Break-Even
                be_ltp = t["optionEntry"] + 0.80 * (t["optionTp"] - t["optionEntry"])
                await eng.process_tick("NIFTY50", 24130.0, None, now=kz_dt, option_ltp=be_ltp)
                self.assertTrue(eng.get_state()["trades"][0]["be_moved"])
                self.assertEqual(eng.get_state()["trades"][0]["sl_price"], 120.0)

            asyncio.run(scenario())

    def test_50pct_risk_cut_and_be_shift_with_sqlite(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = str(Path(tmp) / "ict_test.db")
            eng = IctPaperEngine(db_path=db, initial_balance=100_000.0)
            self.assertEqual(eng.current_risk_pct, 1.0)

            # Loss cuts risk to 0.5%
            eng.apply_risk_governor(-1000.0)
            self.assertTrue(eng.risk_cut_active)
            self.assertEqual(eng.current_risk_pct, 0.5)

            # Recovering < 50% keeps 0.5%
            eng.apply_risk_governor(400.0)
            self.assertEqual(eng.current_risk_pct, 0.5)

            # Recovering >= 50% restores 1.0%
            eng.apply_risk_governor(150.0)
            self.assertFalse(eng.risk_cut_active)
            self.assertEqual(eng.current_risk_pct, 1.0)

            # 5 consecutive wins cuts risk to 0.5%
            for _ in range(5):
                eng.apply_risk_governor(200.0)
            self.assertGreaterEqual(eng.consecutive_wins, 5)
            self.assertEqual(eng.current_risk_pct, 0.5)

            # Persistence check
            eng2 = IctPaperEngine(db_path=db, initial_balance=100_000.0)
            state = eng2.get_state()
            self.assertEqual(state["realizedBalance"], 100_000.0)
            self.assertIn("NIFTY50", state["perAsset"])
            self.assertIn("GOLD", state["perAsset"])
            self.assertIn("BTCUSDT", state["perAsset"])

            # Async tick smoke check
            asyncio.run(eng.process_tick("BTCUSDT", 95000.0))
            self.assertEqual(eng.get_state()["perAsset"]["BTCUSDT"]["price"], 95000.0)

    def test_telegram_multi_chat_dedup_and_isolation(self):
        with patch.dict(
            os.environ,
            {
                "TELEGRAM_BOT_TOKEN": "dummy-token",
                "TELEGRAM_CHAT_ID": "1369665798",
                "TELEGRAM_BROADCAST_CHAT_ID": "-1003009556641",
                "TELEGRAM_CHAT_IDS": "1369665798, , -1003009556641, 1369665798",
                "TELEGRAM_ENABLED": "true",
            },
            clear=False,
        ):
            ids = resolve_telegram_chat_ids()
            self.assertEqual(ids, ["1369665798", "-1003009556641"])

            delivered: list[str] = []

            class FakeClientAllOk:
                async def __aenter__(self):
                    return self

                async def __aexit__(self, *args):
                    return False

                async def post(self, _url, json):
                    delivered.append(json["chat_id"])

            notifier = TelegramNotifier()
            with patch("ict_paper_engine.httpx.AsyncClient", return_value=FakeClientAllOk()):
                asyncio.run(notifier.send("test alert"))

            self.assertEqual(delivered, ["1369665798", "-1003009556641"])

            delivered_after_failure: list[str] = []

            class FakeClientPartialFailure:
                async def __aenter__(self):
                    return self

                async def __aexit__(self, *args):
                    return False

                async def post(self, _url, json):
                    if json["chat_id"] == "1369665798":
                        raise RuntimeError("transient error")
                    delivered_after_failure.append(json["chat_id"])

            with patch("ict_paper_engine.httpx.AsyncClient", return_value=FakeClientPartialFailure()):
                asyncio.run(notifier.send("test alert"))

            # First chat failure must not block delivery to the second chat
            self.assertEqual(delivered_after_failure, ["-1003009556641"])

    def test_nifty_blocked_outside_nse_hours_and_when_market_closed(self):
        self.assertTrue(is_nse_market_open(datetime(2026, 12, 4, 9, 15, tzinfo=IST)))
        self.assertTrue(is_nse_market_open(datetime(2026, 12, 4, 15, 30, tzinfo=IST)))
        self.assertFalse(is_nse_market_open(datetime(2026, 12, 4, 15, 31, tzinfo=IST)))
        self.assertFalse(is_nse_market_open(datetime(2026, 12, 5, 10, 0, tzinfo=IST)))  # Saturday

        with tempfile.TemporaryDirectory() as tmp:
            db = str(Path(tmp) / "ict_closed.db")
            eng = IctPaperEngine(db_path=db, initial_balance=100_000.0)
            base = 1_700_000_000_000
            after_hours = datetime(2026, 12, 4, 16, 0, tzinfo=IST)
            open_hours = datetime(2026, 12, 4, 10, 0, tzinfo=IST)
            sent_alerts: list[str] = []

            async def fake_send(msg: str) -> None:
                sent_alerts.append(msg)

            async def scenario():
                for i in range(9):
                    c = Candle(base + i * 300_000, 24100, 24115, 24095, 24108)
                    eng.candles_5m["NIFTY50"].append(c)
                    eng.candles_1m["NIFTY50"].append(c)
                c1 = Candle(base + 9 * 300_000, 24098, 24102, 24090, 24100)
                c2 = Candle(base + 10 * 300_000, 24100, 24118, 24098, 24116)
                c3 = Candle(base + 11 * 300_000, 24114, 24120, 24106, 24112)
                for c in (c1, c2):
                    eng.candles_5m["NIFTY50"].append(c)
                    eng.candles_1m["NIFTY50"].append(c)

                with patch.object(eng.notifier, "send", side_effect=fake_send):
                    # 1. Outside 09:15-15:30 IST: no trade should open
                    await eng.process_tick("NIFTY50", 24108.0, c3, now=after_hours, option_ltp=120.0, option_delta=0.50)
                    self.assertEqual(len(eng.get_state()["trades"]), 0)
                    self.assertEqual(sent_alerts, [])

                    # 2. feedStatus == MARKET_CLOSED even with open timestamp: no trade should open
                    eng.feed_status["NIFTY50"] = "MARKET_CLOSED"
                    await eng.process_tick("NIFTY50", 24108.0, c3, now=open_hours, option_ltp=120.0, option_delta=0.50)
                    self.assertEqual(len(eng.get_state()["trades"]), 0)
                    self.assertEqual(sent_alerts, [])

                    # 3. Open during NSE hours, then verify BE SHIFT is blocked after close & when MARKET_CLOSED
                    eng.feed_status["NIFTY50"] = "LIVE_UPSTOX"
                    await eng.process_tick("NIFTY50", 24108.0, c3, now=open_hours, option_ltp=120.0, option_delta=0.50)
                    self.assertEqual(len(eng.get_state()["trades"]), 1)
                    t = eng.get_state()["trades"][0]
                    be_ltp = t["optionEntry"] + 0.80 * (t["optionTp"] - t["optionEntry"])
                    sent_alerts.clear()

                    await eng.process_tick("NIFTY50", 24130.0, None, now=after_hours, option_ltp=be_ltp)
                    self.assertFalse(eng.get_state()["trades"][0]["be_moved"])
                    self.assertEqual(sent_alerts, [])

                    eng.feed_status["NIFTY50"] = "MARKET_CLOSED"
                    await eng.process_tick("NIFTY50", 24130.0, None, now=open_hours, option_ltp=be_ltp)
                    self.assertFalse(eng.get_state()["trades"][0]["be_moved"])
                    self.assertEqual(sent_alerts, [])

            asyncio.run(scenario())

    def test_whatsapp_group_delivery_and_telegram_isolation(self):
        with patch.dict(
            os.environ,
            {
                "TELEGRAM_BOT_TOKEN": "dummy-token",
                "TELEGRAM_CHAT_ID": "1369665798",
                "TELEGRAM_BROADCAST_CHAT_ID": "-1003009556641",
                "TELEGRAM_ENABLED": "true",
                "WHATSAPP_GROUP_ENABLED": "true",
                "WHATSAPP_GROUP_WEBHOOK_URL": "https://example.invalid/whatsapp/send",
                "WHATSAPP_GROUP_JID": "120363000000000000@g.us",
            },
            clear=False,
        ):
            wa_payloads: list[dict] = []

            class FakeWaClient:
                async def __aenter__(self):
                    return self

                async def __aexit__(self, *args):
                    return False

                async def post(self, url, json):
                    wa_payloads.append({"url": url, "json": json})

            wa_notifier = WhatsAppGroupNotifier()
            with patch("ict_paper_engine.httpx.AsyncClient", return_value=FakeWaClient()):
                asyncio.run(wa_notifier.send("ICT alert payload"))

            self.assertEqual(
                wa_payloads,
                [
                    {
                        "url": "https://example.invalid/whatsapp/send",
                        "json": {
                            "groupJid": "120363000000000000@g.us",
                            "message": "ICT alert payload",
                        },
                    }
                ],
            )

            # Failure isolation: WhatsApp error must not raise or block Telegram delivery
            tg_delivered: list[str] = []

            class FakeIsolationClient:
                async def __aenter__(self):
                    return self

                async def __aexit__(self, *args):
                    return False

                async def post(self, url, json):
                    if "whatsapp" in url:
                        raise TimeoutError("whatsapp webhook timeout")
                    tg_delivered.append(json["chat_id"])

            tg_notifier = TelegramNotifier()

            async def dispatch_both():
                await wa_notifier.send("ICT alert payload")
                await tg_notifier.send("ICT alert payload")

            with patch("ict_paper_engine.httpx.AsyncClient", return_value=FakeIsolationClient()):
                asyncio.run(dispatch_both())

            self.assertEqual(tg_delivered, ["1369665798", "-1003009556641"])


if __name__ == "__main__":
    unittest.main()
