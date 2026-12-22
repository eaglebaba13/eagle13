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
    NIFTY_LOT_SIZE,
    PaperTrade,
    TelegramNotifier,
    WhatsAppGroupNotifier,
    classify_amd_phase,
    compute_charge_breakdown,
    compute_effective_exit_at_ist,
    compute_estimated_charges,
    compute_hold_minutes,
    detect_crt_setup,
    detect_ict_fvg_setup,
    detect_ifvg_setup,
    format_dual_alert,
    html_to_whatsapp_text,
    is_after_no_entry_after,
    is_in_kill_zone,
    is_in_silver_bullet_window,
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
                self.assertEqual(t["lotSize"], 65)
                self.assertEqual(NIFTY_LOT_SIZE, 65)
                self.assertGreaterEqual(t["lots"], 1)
                # 75% target distance on the next bar triggers Break-Even
                be_ltp = t["optionEntry"] + 0.80 * (t["optionTp"] - t["optionEntry"])
                c4 = Candle(c3.time_ms + 60_000, 24112, 24132, 24110, 24130)
                await eng.process_tick("NIFTY50", 24130.0, c4, now=kz_dt + timedelta(minutes=1), option_ltp=be_ltp)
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

    def test_multi_model_ict_detectors_model11_silver_bullet_unicorn_and_model12_13(self):
        base = 1_700_000_000_000

        # 1. Model 11 (Sweep + MSS) WITHOUT an FVG (c3.low <= c1.high so no FVG)
        m11_bars = [
            Candle(base + i * 300_000, 95000, 95080, 94950, 95020)
            for i in range(9)
        ]
        # Sweep prior_low (94950 -> 94900), then MSS closes above swing_high (95080) without FVG
        m11_bars.append(Candle(base + 9 * 300_000, 94980, 95040, 94900, 95010))
        m11_bars.append(Candle(base + 10 * 300_000, 95010, 95070, 94960, 95030))
        m11_bars.append(Candle(base + 11 * 300_000, 95020, 95140, 95000, 95120))  # c3.low 95000 <= c1.high 95040 (no FVG)
        m11_setup = detect_ict_fvg_setup("BTCUSDT", m11_bars, m11_bars, 95120.0, "NY Kill Zone")
        self.assertIsNotNone(m11_setup)
        assert m11_setup is not None
        self.assertEqual(m11_setup["model"], "ICT Model 11 (Sweep + MSS)")
        self.assertEqual(m11_setup["direction"], "LONG")

        # NIFTY50 Model 11 PE variant (bearish sweep high -> MSS close below swing_low, no FVG)
        n11_bars = [
            Candle(base + i * 300_000, 24100, 24120, 24080, 24105)
            for i in range(9)
        ]
        n11_bars.append(Candle(base + 9 * 300_000, 24105, 24140, 24090, 24110))
        n11_bars.append(Candle(base + 10 * 300_000, 24110, 24125, 24085, 24095))
        n11_bars.append(Candle(base + 11 * 300_000, 24100, 24110, 24060, 24070))  # c3.high 24110 >= c1.low 24090 (no FVG)
        n11_setup = detect_ict_fvg_setup("NIFTY50", n11_bars, n11_bars, 24070.0, "NSE Morning")
        self.assertIsNotNone(n11_setup)
        assert n11_setup is not None
        self.assertEqual(n11_setup["model"], "ICT Model 11 (Sweep + MSS PE)")
        self.assertEqual(n11_setup["option_type"], "PE")
        self.assertGreaterEqual(n11_setup["index_sl_points"], 15.0)
        self.assertLessEqual(n11_setup["index_sl_points"], 25.0)

        # 2. Silver Bullet (Time-Window FVG) vs Model 12/13 outside SB window
        sb_bars = [
            Candle(base + i * 300_000, 24100, 24115, 24095, 24108)
            for i in range(9)
        ]
        sb_bars.append(Candle(base + 9 * 300_000, 24098, 24102, 24090, 24100))
        sb_bars.append(Candle(base + 10 * 300_000, 24100, 24118, 24098, 24116))
        sb_bars.append(Candle(base + 11 * 300_000, 24114, 24120, 24106, 24112))

        nifty_sb_dt = datetime(2026, 12, 4, 10, 30, tzinfo=IST)
        nifty_non_sb_dt = datetime(2026, 12, 4, 9, 30, tzinfo=IST)
        self.assertTrue(is_in_silver_bullet_window("NIFTY50", nifty_sb_dt)[0])
        self.assertFalse(is_in_silver_bullet_window("NIFTY50", nifty_non_sb_dt)[0])
        self.assertTrue(is_in_silver_bullet_window("GOLD", datetime(2026, 12, 4, 14, 0, tzinfo=IST))[0])
        self.assertTrue(is_in_silver_bullet_window("BTCUSDT", datetime(2026, 12, 4, 20, 0, tzinfo=IST))[0])

        sb_setup = detect_ict_fvg_setup("NIFTY50", sb_bars, sb_bars, 24108.0, "NSE Morning", now=nifty_sb_dt)
        self.assertIsNotNone(sb_setup)
        assert sb_setup is not None
        self.assertEqual(sb_setup["model"], "ICT Silver Bullet (Time-Window FVG CE)")
        self.assertEqual(sb_setup["option_type"], "CE")

        m12_setup = detect_ict_fvg_setup("NIFTY50", sb_bars, sb_bars, 24108.0, "NSE Morning", now=nifty_non_sb_dt)
        self.assertIsNotNone(m12_setup)
        assert m12_setup is not None
        self.assertEqual(m12_setup["model"], "ICT Model 12 (Sweep + FVG CE)")

        # 3. ICT Unicorn (Breaker + FVG overlapping after sweep)
        uni_bars = [
            Candle(base + i * 300_000, 24100, 24115, 24095, 24108)
            for i in range(8)
        ]
        # Bearish breaker block [24096, 24110], then sweep low 24088, impulsive break > 24110, FVG [24102, 24106] overlaps breaker
        uni_bars.append(Candle(base + 8 * 300_000, 24108, 24110, 24096, 24098))   # breaker (bearish)
        uni_bars.append(Candle(base + 9 * 300_000, 24098, 24102, 24088, 24100))   # c1 sweeps low 24095
        uni_bars.append(Candle(base + 10 * 300_000, 24100, 24122, 24098, 24120))  # c2 breaks breaker.high 24110
        uni_bars.append(Candle(base + 11 * 300_000, 24118, 24125, 24106, 24115))  # c3.low 24106 > c1.high 24102 -> FVG [24102, 24106]
        uni_setup = detect_ict_fvg_setup("NIFTY50", uni_bars, uni_bars, 24115.0, "NSE Morning")
        self.assertIsNotNone(uni_setup)
        assert uni_setup is not None
        self.assertEqual(uni_setup["model"], "ICT Unicorn (Breaker + FVG CE)")
        self.assertEqual(uni_setup["option_type"], "CE")
        self.assertGreaterEqual(uni_setup["index_sl_points"], 15.0)
        self.assertLessEqual(uni_setup["index_sl_points"], 25.0)

    def test_ifvg_crt_amd_confluences_and_nifty_sl_cap(self):
        base = 1_700_000_000_000

        # 1. IFVG: wick-only rejection does NOT invert; full body close DOES invert
        wick_only = [
            Candle(base + 0 * 300_000, 24110, 24112, 24100, 24102),
            Candle(base + 1 * 300_000, 24102, 24103, 24085, 24088),
            Candle(base + 2 * 300_000, 24088, 24090, 24080, 24084),
            Candle(base + 3 * 300_000, 24085, 24095, 24082, 24092),
            Candle(base + 4 * 300_000, 24092, 24106, 24090, 24098),  # closes inside
        ]
        self.assertIsNone(detect_ifvg_setup("NIFTY50", wick_only, 24098.0, "NSE Morning"))

        body_close = wick_only[:-1] + [Candle(base + 4 * 300_000, 24094, 24108, 24093, 24105)]
        ifvg_res = detect_ifvg_setup("NIFTY50", body_close, 24105.0, "NSE Morning")
        self.assertIsNotNone(ifvg_res)
        assert ifvg_res is not None
        self.assertEqual(ifvg_res["setup_tag"], "ICT_IFVG")
        self.assertEqual(ifvg_res["option_type"], "CE")
        self.assertGreaterEqual(ifvg_res["index_sl_points"], 15.0)
        self.assertLessEqual(ifvg_res["index_sl_points"], 25.0)

        # 2. CRT: sweep beyond reference low + close back inside range
        crt_bars = [
            Candle(base + i * 300_000, 24010, 24060, 24000, 24040)
            for i in range(6)
        ] + [
            Candle(base + 6 * 300_000, 24015, 24020, 23992, 24004),
            Candle(base + 7 * 300_000, 24004, 24018, 24001, 24014),
        ]
        crt_status, crt_setup = detect_crt_setup("NIFTY50", crt_bars, 24014.0, "NSE Morning")
        self.assertEqual(crt_status, "BULLISH_CRT_SWEEP")
        self.assertIsNotNone(crt_setup)
        assert crt_setup is not None
        self.assertEqual(crt_setup["setup_tag"], "ICT_CRT")

        # 3. AMD: Accumulation vs Distribution
        accum_bars = [Candle(base + i * 300_000, 24000, 24015, 23995, 24008) for i in range(8)]
        self.assertEqual(classify_amd_phase(accum_bars)[0], "ACCUMULATION")

        dist_bars = accum_bars[:-1] + [Candle(base + 7 * 300_000, 24012, 24040, 24010, 24035)]
        self.assertEqual(classify_amd_phase(dist_bars)[0], "DISTRIBUTION")

    def test_whatsapp_formatting_dedup_and_zero_spot_guard(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = str(Path(tmp) / "ict_fmt.db")
            eng = IctPaperEngine(db_path=db, initial_balance=100_000.0)
            kz_dt = datetime(2026, 12, 4, 10, 0, tzinfo=IST)

            # Zero spot must never open a NIFTY50 trade
            asyncio.run(eng.process_tick("NIFTY50", 0.0, None, now=kz_dt))
            self.assertEqual(len(eng.get_state()["trades"]), 0)

            # Dual formatter: Telegram keeps <b>, WhatsApp converts to * and strips HTML
            sample = eng.trades
            from ict_paper_engine import PaperTrade
            t = PaperTrade(
                id="ict-NIFTY50-dedup1",
                symbol="NIFTY50",
                model="ICT Model 12 (Sweep + FVG CE)",
                direction="LONG",
                entry_price=120.0,
                sl_price=110.0,
                initial_sl_price=110.0,
                tp_price=140.0,
                risk_pct=1.0,
                risk_amount=650.0,
                quantity=65.0,
                status="OPEN",
                be_moved=False,
                exit_price=None,
                exit_reason=None,
                pnl=0.0,
                kill_zone="NSE Morning",
                rationale="Test",
                opened_at=kz_dt.isoformat(),
                closed_at=None,
                option_symbol="NIFTY 25750 CE",
                option_type="CE",
                strike=25750,
                delta=0.50,
                index_sl_points=20.0,
                lots=1,
                lot_size=65,
                index_entry_price=25748.0,
                setup_tag="ICT_IFVG",
            )
            tg, wa = format_dual_alert("NEW_OPTION", t, spot_price=25748.0)
            self.assertIn("<b>", tg)
            self.assertNotIn("<b>", wa)
            self.assertNotIn("</b>", wa)
            self.assertIn("*[ICT PAPER] NEW OPTION SIGNAL [ICT_IFVG]*", wa)
            self.assertIn("1L (65 qty @ 65/lot)", wa)
            self.assertIn("Live Spot: 25748.00", wa)
            self.assertEqual(html_to_whatsapp_text("<b>Hello</b>"), "*Hello*")

            # Strict alert deduplication: second call with same event+trade_id is suppressed
            alerts_buf: list[tuple[str, str]] = []
            eng._enqueue_alert(alerts_buf, "NEW_OPTION", t, spot_price=25748.0)
            eng._enqueue_alert(alerts_buf, "NEW_OPTION", t, spot_price=25748.0)
            self.assertEqual(len(alerts_buf), 1)

    def test_real_option_ltp_fetch_and_unavailable_gate(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = str(Path(tmp) / "ict_oc.db")
            eng = IctPaperEngine(db_path=db, initial_balance=100_000.0)
            base = 1_700_000_000_000
            kz_dt = datetime(2026, 12, 4, 10, 0, tzinfo=IST)

            async def scenario():
                for i in range(9):
                    c = Candle(base + i * 300_000, 25750, 25765, 25745, 25758)
                    eng.candles_5m["NIFTY50"].append(c)
                    eng.candles_1m["NIFTY50"].append(c)
                c1 = Candle(base + 9 * 300_000, 25748, 25752, 25740, 25750)
                c2 = Candle(base + 10 * 300_000, 25750, 25768, 25748, 25766)
                c3 = Candle(base + 11 * 300_000, 25764, 25770, 25756, 25762)
                for c in (c1, c2):
                    eng.candles_5m["NIFTY50"].append(c)
                    eng.candles_1m["NIFTY50"].append(c)

                # 1. Unavailable option LTP -> gated with OPTION_LTP_UNAVAILABLE (no synthetic 120.0 trade!)
                async def fake_none(_strike, _opt_type):
                    return None

                with patch.object(eng, "fetch_live_nifty_option_quote", side_effect=fake_none):
                    await eng.process_tick("NIFTY50", 25758.0, c3, now=kz_dt)
                self.assertEqual(len(eng.get_state()["trades"]), 0)
                self.assertEqual(eng.get_state()["perAsset"]["NIFTY50"]["lastGatedReason"], "OPTION_LTP_UNAVAILABLE")

                # 2. Live option quote -> uses actual LTP, expiry tag, real Delta, and lot_size=65
                async def fake_live(strike, opt_type):
                    return {
                        "ltp": 176.15,
                        "delta": 0.503,
                        "expiry": "2026-12-22",
                        "expiry_tag": "22DEC",
                        "spot": 25758.0,
                        "option_symbol": f"NIFTY 22DEC {strike} {opt_type}",
                    }

                with patch.object(eng, "fetch_live_nifty_option_quote", side_effect=fake_live):
                    await eng.process_tick("NIFTY50", 25758.0, c3, now=kz_dt)

                trades = eng.get_state()["trades"]
                self.assertEqual(len(trades), 1)
                t = trades[0]
                self.assertEqual(t["optionSymbol"], "NIFTY 22DEC 25750 CE")
                self.assertEqual(t["optionEntry"], 176.15)
                self.assertAlmostEqual(t["delta"], 0.503, places=3)
                self.assertEqual(t["lotSize"], 65)
                expected_sl_pts = round(t["indexSlPoints"] * 0.503, 2)
                self.assertEqual(t["optionSl"], round(max(0.5, 176.15 - expected_sl_pts), 2))
                self.assertEqual(t["optionTp"], round(176.15 + expected_sl_pts * 2.0, 2))

            asyncio.run(scenario())

    def test_screener_sync_is_isolated_from_ict_equity_and_risk_governor(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = str(Path(tmp) / "ict_screener_isolation.db")
            eng = IctPaperEngine(db_path=db, initial_balance=100_000.0)

            async def scenario():
                res_open = await eng.sync_screener_trade(
                    {
                        "tradeId": "scr1m-CESC-S-1001",
                        "symbol": "CESC",
                        "bucket": "F&O",
                        "direction": "BEARISH_REVERSAL",
                        "entryPrice": 127.4,
                        "slPrice": 128.4,
                        "tp1Price": 125.9,
                        "tp2Price": 124.9,
                        "status": "OPEN",
                        "beMoved": False,
                        "livePrice": 126.8,
                        "trailMode": "1M_EMA_5_15",
                    }
                )
                self.assertTrue(res_open["ok"])
                self.assertEqual(res_open["trade"]["strategy"], "SCREENER_1M")
                self.assertEqual(res_open["trade"]["direction"], "SHORT")
                self.assertEqual(res_open["trade"]["tp1Price"], 125.9)

                # Closing Screener trade at TP2_HIT must NOT mutate ICT realized_balance or risk governor
                res_close = await eng.sync_screener_trade(
                    {
                        "tradeId": "scr1m-CESC-S-1001",
                        "symbol": "CESC",
                        "bucket": "F&O",
                        "direction": "SHORT",
                        "entryPrice": 127.4,
                        "slPrice": 127.4,
                        "tp1Price": 125.9,
                        "tp2Price": 124.9,
                        "status": "CLOSED",
                        "beMoved": True,
                        "exitPrice": 124.9,
                        "exitReason": "TP2_HIT",
                        "trailMode": "1M_EMA_5_15",
                    }
                )
                self.assertTrue(res_close["ok"])
                state = eng.get_state()
                self.assertEqual(state["realizedBalance"], 100_000.0)
                self.assertEqual(state["floatingPnl"], 0.0)
                self.assertEqual(state["currentRiskPct"], 1.0)
                self.assertEqual(state["consecutiveWins"], 0)
                self.assertEqual(len(state["equityHistory"]), 1)
                self.assertEqual(state["trades"][0]["strategy"], "SCREENER_1M")
                self.assertEqual(state["trades"][0]["exit_reason"], "TP2_HIT")

            asyncio.run(scenario())

    def test_estimated_holding_charges_and_max_hold_session_exit(self):
        # 1. Charges default cleanly to 0 bps unless configured, and compute transparently for BTCUSDT/GOLD
        ch_zero, lbl_zero = compute_estimated_charges("BTCUSDT", 50_000.0, 0.1, 240, fee_bps=0.0, rollover_bps_8h=0.0)
        self.assertEqual(ch_zero, 0.0)
        self.assertIn("0 bps cfg", lbl_zero)

        # Notional = 50,000 * 0.2 = 10,000; 5 bps/side => 10 bps = 10.0; 2 bps/8h over 480m (8h) = 2.0 => 12.00
        ch_cfg, lbl_cfg = compute_estimated_charges("GOLD", 2500.0, 4.0, 480, fee_bps=5.0, rollover_bps_8h=2.0)
        self.assertAlmostEqual(ch_cfg, 12.0, places=2)
        self.assertIn("5.0bps/side", lbl_cfg)

        # 2. Max-hold TIME_EXIT & NSE SESSION_EXIT policy
        with tempfile.TemporaryDirectory() as tmp:
            db = str(Path(tmp) / "ict_max_hold.db")
            eng = IctPaperEngine(
                db_path=db,
                initial_balance=100_000.0,
                max_hold_minutes=240,
                notional_fee_bps=5.0,
                rollover_bps_8h=2.0,
            )
            t_open_btc = datetime(2026, 12, 16, 10, 0, tzinfo=IST)
            t_open_nse = datetime(2026, 12, 16, 14, 45, tzinfo=IST)
            btc_trade = PaperTrade(
                id="ict-BTCUSDT-stale1",
                symbol="BTCUSDT",
                model="ICT Model 12",
                direction="LONG",
                entry_price=50000.0,
                sl_price=49500.0,
                initial_sl_price=49500.0,
                tp_price=51000.0,
                risk_pct=1.0,
                risk_amount=1000.0,
                quantity=0.2,
                status="OPEN",
                be_moved=False,
                exit_price=None,
                exit_reason=None,
                pnl=100.0,
                kill_zone="London Kill Zone (12:30-15:30 IST)",
                rationale="Liquidity sweep low + FVG entry",
                opened_at=t_open_btc.isoformat(),
                closed_at=None,
                strategy="ICT",
            )
            eng.prices["BTCUSDT"] = 50200.0  # +40.0 gross pnl on 0.2 qty
            eng.trades.append(btc_trade)

            async def run_policy():
                await eng.sync_screener_trade(
                    {
                        "tradeId": "scr1m-CESC-B-2001",
                        "symbol": "CESC",
                        "bucket": "F&O",
                        "direction": "BULLISH_REVERSAL",
                        "entryPrice": 127.0,
                        "slPrice": 125.0,
                        "tp1Price": 130.0,
                        "tp2Price": 132.0,
                        "status": "OPEN",
                        "beMoved": False,
                        "livePrice": 128.5,
                        "openedAt": t_open_nse.isoformat(),
                    }
                )
                # At 15:26 IST: BTCUSDT has been open 326m (>240m => TIME_EXIT); CESC NSE F&O hits >=15:25 IST (SESSION_EXIT)
                check_dt = datetime(2026, 12, 16, 15, 26, tzinfo=IST)
                closed_cnt = await eng.enforce_max_hold_policy(now=check_dt)
                self.assertEqual(closed_cnt, 2)

                state = eng.get_state()
                by_id = {tr["id"]: tr for tr in state["trades"]}
                self.assertEqual(by_id["ict-BTCUSDT-stale1"]["status"], "CLOSED")
                self.assertEqual(by_id["ict-BTCUSDT-stale1"]["exit_reason"], "TIME_EXIT")
                self.assertEqual(by_id["ict-BTCUSDT-stale1"]["grossPnl"], 40.0)
                self.assertGreater(by_id["ict-BTCUSDT-stale1"]["estimatedCharges"], 0.0)
                self.assertAlmostEqual(
                    by_id["ict-BTCUSDT-stale1"]["netPnl"],
                    round(40.0 - by_id["ict-BTCUSDT-stale1"]["estimatedCharges"], 2),
                    places=2,
                )
                self.assertEqual(by_id["ict-BTCUSDT-stale1"]["holdMinutes"], 326)

                self.assertEqual(by_id["scr1m-CESC-B-2001"]["status"], "CLOSED")
                self.assertEqual(by_id["scr1m-CESC-B-2001"]["exit_reason"], "SESSION_EXIT")
                # Screener exit must NOT affect ICT realizedBalance (100000 + 40.0 BTCUSDT = 100040.0)
                self.assertEqual(state["realizedBalance"], 100_040.0)

            asyncio.run(run_policy())

    def test_ifvg_confirmation_gating_reentry_cooldown_and_default_btc_gold_charges(self):
        base = 1_700_000_000_000
        # 1a. Weak single-bar IFVG without MSS/CRT or outside Kill Zone is gated
        choppy_ifvg = [
            Candle(base + 0 * 300_000, 90120, 90150, 90090, 90105),  # high=90150 sets recent_swing_high > last.close
            Candle(base + 1 * 300_000, 90105, 90130, 90080, 90090),
            Candle(base + 2 * 300_000, 90090, 90100, 90040, 90055),
            Candle(base + 3 * 300_000, 90055, 90070, 90030, 90045),  # bearish FVG [90070, 90080]
            Candle(base + 4 * 300_000, 90075, 90115, 90070, 90110),  # closes > 90080, but BELOW swing high 90130 (no MSS/CRT)
        ]
        self.assertIsNone(detect_ifvg_setup("BTCUSDT", choppy_ifvg, 90110.0, "London Kill Zone"))
        self.assertIsNone(detect_ifvg_setup("BTCUSDT", choppy_ifvg, 90110.0, "Outside London/NY Kill Zones"))

        # 1b. Full displacement close breaking swing high + buffered structural SL (>=0.15% on BTC)
        confirmed_ifvg = choppy_ifvg[:-1] + [Candle(base + 4 * 300_000, 90075, 90145, 90072, 90140)]
        res = detect_ifvg_setup("BTCUSDT", confirmed_ifvg, 90140.0, "London Kill Zone")
        self.assertIsNotNone(res)
        assert res is not None
        self.assertEqual(res["setup_tag"], "ICT_IFVG")
        self.assertGreaterEqual(res["entry_price"] - res["sl_price"], round(90140.0 * 0.0015, 2) - 0.1)

        # 2. Per-(symbol, model, direction) 15-minute cooldown prevents rapid stacked SL losses
        with tempfile.TemporaryDirectory() as tmp:
            db = str(Path(tmp) / "ict_cooldown.db")
            eng = IctPaperEngine(db_path=db, initial_balance=100_000.0, reentry_cooldown_minutes=15)
            for i in range(9):
                c = Candle(base + i * 300_000, 95000, 95080, 94950, 95020)
                eng.candles_5m["BTCUSDT"].append(c)
                eng.candles_1m["BTCUSDT"].append(c)
            c1 = Candle(base + 9 * 300_000, 94980, 95040, 94900, 95010)
            c2 = Candle(base + 10 * 300_000, 95010, 95070, 94960, 95030)
            c3 = Candle(base + 11 * 300_000, 95020, 95140, 95000, 95120)
            for c in (c1, c2):
                eng.candles_5m["BTCUSDT"].append(c)
                eng.candles_1m["BTCUSDT"].append(c)

            # Seed an SL_HIT closed trade on (BTCUSDT, ICT Model 11 (Sweep + MSS), LONG) at 13:00 IST
            eng.trades.append(
                PaperTrade(
                    id="ict-BTCUSDT-prev-sl",
                    symbol="BTCUSDT",
                    model="ICT Model 11 (Sweep + MSS)",
                    direction="LONG",
                    entry_price=95000.0,
                    sl_price=94800.0,
                    initial_sl_price=94800.0,
                    tp_price=95500.0,
                    risk_pct=1.0,
                    risk_amount=1000.0,
                    quantity=0.5,
                    status="CLOSED",
                    be_moved=False,
                    exit_price=94800.0,
                    exit_reason="SL_HIT",
                    pnl=-100.0,
                    kill_zone="London Kill Zone (12:30-15:30 IST)",
                    rationale="Prior SL_HIT",
                    opened_at=datetime(2026, 12, 16, 12, 50, tzinfo=IST).isoformat(),
                    closed_at=datetime(2026, 12, 16, 13, 0, tzinfo=IST).isoformat(),
                    strategy="ICT",
                )
            )

            async def run_cd():
                # 5 minutes after SL_HIT (within 15m cooldown) -> blocked
                await eng.process_tick("BTCUSDT", 95120.0, c3, now=datetime(2026, 12, 16, 13, 5, tzinfo=IST))
                state_blocked = eng.get_state()
                self.assertEqual(len(state_blocked["trades"]), 1)
                self.assertTrue(str(state_blocked["perAsset"]["BTCUSDT"]["lastGatedReason"]).startswith("COOLDOWN_"))

                # Verify default estimated charges & Net P&L = Gross - Est. Charges on BTCUSDT trade
                prev_row = state_blocked["trades"][0]
                self.assertGreater(prev_row["estimatedCharges"], 0.0)
                self.assertEqual(prev_row["grossPnl"], -100.0)
                self.assertAlmostEqual(
                    prev_row["netPnl"],
                    round(prev_row["grossPnl"] - prev_row["estimatedCharges"], 2),
                    places=2,
                )
                self.assertIn("Est. paper assumption", prev_row["chargesLabel"])

                # 16 minutes after SL_HIT -> cooldown elapsed, new entry permitted
                await eng.process_tick("BTCUSDT", 95120.0, c3, now=datetime(2026, 12, 16, 13, 16, tzinfo=IST))
                self.assertEqual(len(eng.get_state()["trades"]), 2)

            asyncio.run(run_cd())

    def test_screener_sync_blocks_raw_index_sizes_risk_charges_and_dispatches_alerts(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = str(Path(tmp) / "ict_scr_hardened.db")
            eng = IctPaperEngine(db_path=db, initial_balance=100_000.0)
            tg_sent: list[str] = []
            wa_sent: list[str] = []

            async def fake_tg(msg: str) -> None:
                tg_sent.append(msg)

            async def fake_wa(msg: str) -> None:
                wa_sent.append(msg)

            async def scenario():
                with patch.object(eng.notifier, "send", side_effect=fake_tg), patch.object(
                    eng.whatsapp_notifier, "send", side_effect=fake_wa
                ):
                    # 1. Raw INDEX spot trade (SENSEX) must be blocked
                    blocked = await eng.sync_screener_trade(
                        {
                            "tradeId": "scr1m-SENSEX-L-1",
                            "symbol": "SENSEX",
                            "bucket": "INDEX",
                            "direction": "BULLISH_REVERSAL",
                            "entryPrice": 83226.98,
                            "slPrice": 83100.0,
                            "tp1Price": 83417.0,
                            "tp2Price": 83544.0,
                            "status": "OPEN",
                        }
                    )
                    self.assertFalse(blocked["ok"])
                    self.assertTrue(blocked["skipped"])
                    self.assertEqual(blocked["reason"], "RAW_INDEX_SPOT_BLOCKED")
                    self.assertEqual(len(eng.get_state()["trades"]), 0)

                    # 2. Eligible F&O stock opens with risk_pct > 0, sized qty, Indian F&O charges, and 1x alert dispatch
                    opened = await eng.sync_screener_trade(
                        {
                            "tradeId": "scr1m-CESC-S-900",
                            "symbol": "CESC",
                            "bucket": "F&O",
                            "direction": "BEARISH_REVERSAL",
                            "entryPrice": 127.4,
                            "slPrice": 128.4,
                            "tp1Price": 125.9,
                            "tp2Price": 124.9,
                            "status": "OPEN",
                            "livePrice": 127.0,
                        }
                    )
                    self.assertTrue(opened["ok"])
                    tr = opened["trade"]
                    self.assertEqual(tr["risk_pct"], 1.0)
                    self.assertGreater(tr["quantity"], 1.0)
                    self.assertGreater(tr["estimatedCharges"], 0.0)
                    self.assertIn("NSE per-order schedule", tr["chargesLabel"])
                    self.assertAlmostEqual(
                        tr["netPnl"],
                        round(tr["grossPnl"] - tr["estimatedCharges"], 2),
                        places=2,
                    )
                    self.assertEqual(len(tg_sent), 1)
                    self.assertEqual(len(wa_sent), 1)
                    self.assertIn("[SCREENER 1M PAPER]", tg_sent[0])

                    # Subsequent OPEN livePrice update does not duplicate alert
                    await eng.sync_screener_trade(
                        {
                            "tradeId": "scr1m-CESC-S-900",
                            "symbol": "CESC",
                            "bucket": "F&O",
                            "direction": "SHORT",
                            "entryPrice": 127.4,
                            "slPrice": 128.4,
                            "tp1Price": 125.9,
                            "tp2Price": 124.9,
                            "status": "OPEN",
                            "livePrice": 126.4,
                        }
                    )
                    self.assertEqual(len(tg_sent), 1)
                    self.assertEqual(len(wa_sent), 1)

            asyncio.run(scenario())

    def test_no_entry_candle_exit_conservative_sl_tiebreak_and_cutoffs(self):
        # 1. exitAt = min(entryTime + maxHoldMinutes, squareOffTime)
        t_late = datetime(2026, 12, 22, 14, 0, tzinfo=IST)
        eff = compute_effective_exit_at_ist(t_late, 240, "15:25", is_nse_session=True)
        self.assertEqual((eff.hour, eff.minute), (15, 25))
        t_early = datetime(2026, 12, 22, 9, 30, tzinfo=IST)
        eff_early = compute_effective_exit_at_ist(t_early, 240, "15:25", is_nse_session=True)
        self.assertEqual((eff_early.hour, eff_early.minute), (13, 30))
        self.assertTrue(is_after_no_entry_after(datetime(2026, 12, 22, 15, 1, tzinfo=IST), "15:00"))
        self.assertFalse(is_after_no_entry_after(datetime(2026, 12, 22, 14, 59, tzinfo=IST), "15:00"))

        # 2. Per-order NSE charge breakdown includes brokerage, STT, exch, SEBI, GST, stamp
        bd = compute_charge_breakdown("NIFTY50", 100.0, 120.0, 65.0, direction="LONG")
        self.assertEqual(bd["brokerage"], 40.0)
        self.assertGreater(bd["stt"], 0.0)
        self.assertGreater(bd["exchangeCharges"], 0.0)
        self.assertGreater(bd["sebi"], 0.0)
        self.assertGreater(bd["gst"], 0.0)
        self.assertGreater(bd["stamp"], 0.0)
        self.assertIn("STT", bd["formula"])
        self.assertIn("GST", bd["formula"])

        # 3. Same-candle exit forbidden & SL/TP same-bar tie resolves conservatively to SL
        with tempfile.TemporaryDirectory() as tmp:
            db = str(Path(tmp) / "ict_bar_rules.db")
            eng = IctPaperEngine(db_path=db, initial_balance=100_000.0, no_entry_after_ist="15:00", square_off_time_ist="15:25")
            base_ms = 1_700_000_000_000
            eng._bar_counter["BTCUSDT"] = 5
            eng._last_bar_time_ms["BTCUSDT"] = base_ms
            eng.trades.append(
                PaperTrade(
                    id="ict-BTCUSDT-tie",
                    symbol="BTCUSDT",
                    model="ICT Model 12",
                    direction="LONG",
                    entry_price=50000.0,
                    sl_price=49500.0,
                    initial_sl_price=49500.0,
                    tp_price=51000.0,
                    risk_pct=1.0,
                    risk_amount=1000.0,
                    quantity=0.2,
                    status="OPEN",
                    be_moved=False,
                    exit_price=None,
                    exit_reason=None,
                    pnl=0.0,
                    kill_zone="London Kill Zone (12:30-15:30 IST)",
                    rationale="Test entry bar guard + SL tie-break",
                    opened_at=datetime(2026, 12, 22, 13, 0, tzinfo=IST).isoformat(),
                    closed_at=None,
                    strategy="ICT",
                    entry_bar_index=5,
                    entry_bar_time_ms=base_ms,
                    risk_reason="BASE_1PCT",
                    kz_enforced=True,
                )
            )

            async def run_sim():
                # Same entry bar hits both SL (49400) and TP (51200) -> MUST NOT exit on entry bar!
                c_same = Candle(base_ms, 50000, 51200, 49400, 50100)
                await eng.process_tick("BTCUSDT", 50100.0, c_same, now=datetime(2026, 12, 22, 13, 0, 30, tzinfo=IST))
                self.assertEqual(eng.trades[0].status, "OPEN")

                # Next bar touches BOTH SL and TP -> MUST resolve conservatively to SL_HIT!
                c_next = Candle(base_ms + 60_000, 50100, 51200, 49400, 50200)
                await eng.process_tick("BTCUSDT", 50200.0, c_next, now=datetime(2026, 12, 22, 13, 1, tzinfo=IST))
                self.assertEqual(eng.trades[0].status, "CLOSED")
                self.assertEqual(eng.trades[0].exit_reason, "SL_HIT")
                self.assertEqual(eng.trades[0].exit_price, 49500.0)
                self.assertGreater(eng.trades[0].exit_bar_index, eng.trades[0].entry_bar_index)

                # Verify invariants on get_state()
                st = eng.get_state()
                self.assertAlmostEqual(
                    st["equity"],
                    round(st["startCapital"] + (st["inScope"]["realizedPnl"] + st["outOfScope"]["realizedPnl"]) + (st["inScope"]["floatingPnl"] + st["outOfScope"]["floatingPnl"]), 2),
                    places=2,
                )
                self.assertEqual(st["noEntryAfterIst"], "15:00")
                self.assertEqual(st["squareOffTimeIst"], "15:25")

            asyncio.run(run_sim())


if __name__ == "__main__":
    unittest.main()
