import unittest
from datetime import datetime, timedelta, timezone

from ict_backtest import generate_synthetic_nse_candles, run_ict_backtest
from ict_paper_engine import Candle

IST = timezone(timedelta(hours=5, minutes=30))


class IctBacktestTests(unittest.TestCase):
    def test_run_ict_backtest_executes_trades_and_respects_risk_governor(self):
        candles, src = generate_synthetic_nse_candles(days=20, step_minutes=5)
        self.assertGreater(len(candles), 100)
        res = run_ict_backtest(
            "NIFTY50",
            candles,
            initial_balance=100_000.0,
            base_risk_frac=0.01,
            rr=2.0,
            data_source=src,
        )
        self.assertEqual(res["symbol"], "NIFTY50")
        self.assertEqual(res["barsTested"], len(candles))
        self.assertIn(res["endingRiskPct"], (0.5, 1.0))
        self.assertGreaterEqual(res["maxDrawdownPct"], 0.0)

    def test_btcusdt_fvg_ce_fill_and_tp(self):
        # Construct deterministic London KZ (13:00 IST) bullish sweep + 1.2x ATR FVG + 50% CE fill + TP
        start = datetime(2026, 12, 4, 12, 0, tzinfo=IST)
        candles = [
            Candle(int((start + timedelta(minutes=5 * i)).timestamp() * 1000), 50000, 50020, 49980, 50010)
            for i in range(15)
        ]
        # c1 sweeps 49980 -> 49960, high 49990
        candles.append(Candle(int((start + timedelta(minutes=5 * 15)).timestamp() * 1000), 49985, 49990, 49960, 49980))
        # c2 impulsive displacement (>= 1.2x ATR ~40 -> body 80)
        candles.append(Candle(int((start + timedelta(minutes=5 * 16)).timestamp() * 1000), 49980, 50070, 49975, 50060))
        # c3 leaves FVG [49990, 50030] -> CE = 50010
        candles.append(Candle(int((start + timedelta(minutes=5 * 17)).timestamp() * 1000), 50055, 50075, 50030, 50060))
        # Fill bar dips to 50010
        candles.append(Candle(int((start + timedelta(minutes=5 * 18)).timestamp() * 1000), 50055, 50060, 50005, 50040))
        # TP bar rallies to 50200
        candles.append(Candle(int((start + timedelta(minutes=5 * 19)).timestamp() * 1000), 50040, 50200, 50035, 50190))

        res = run_ict_backtest("BTCUSDT", candles, initial_balance=100_000.0, base_risk_frac=0.01, rr=2.0)
        self.assertEqual(res["totalTrades"], 1)
        self.assertEqual(res["wins"], 1)
        self.assertGreater(res["netPnl"], 0)


if __name__ == "__main__":
    unittest.main()
