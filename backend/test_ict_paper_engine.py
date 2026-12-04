import asyncio
import tempfile
import unittest
from datetime import datetime, timezone, timedelta
from pathlib import Path

from ict_paper_engine import (
    Candle,
    IctPaperEngine,
    detect_ict_fvg_setup,
    is_in_kill_zone,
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
        self.assertEqual(setup["direction"], "LONG")
        sl_dist = abs(setup["entry_price"] - setup["sl_price"])
        self.assertGreaterEqual(sl_dist, 15.0)
        self.assertLessEqual(sl_dist, 25.0)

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


if __name__ == "__main__":
    unittest.main()
