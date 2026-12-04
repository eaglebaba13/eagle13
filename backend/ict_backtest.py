"""
EagleBABA 30-Day ICT Historical Backtester (BTCUSDT, GOLD, NIFTY50)
Implements:
- Binance /api/v3/klines (with data-api.binance.vision fallback) for BTCUSDT & PAXGUSDT (GOLD)
- Upstox V3 Historical Candle API for NIFTY50 (with synthetic NSE session fallback)
- IST Kill Zone gating, Liquidity Sweep -> Impulsive Displacement (>= 1.2x ATR14) -> 3-candle FVG (50% CE entry)
- NIFTY50 15-25 pt SL cap & lot size 25 floor, 75% Break-Even shift, ICT 50% Risk-Cut Governor
"""

from __future__ import annotations

import argparse
import json
import math
import os
import random
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote

import httpx

from ict_paper_engine import Candle, compute_atr_14, is_in_kill_zone

IST = timezone(timedelta(hours=5, minutes=30))


def _load_dotenv_if_present() -> None:
    for path in (".env", "/opt/eaglebaba-ict-paper/.env"):
        if not os.path.exists(path):
            continue
        try:
            with open(path, "r", encoding="utf-8") as fh:
                for line in fh:
                    line = line.strip()
                    if not line or line.startswith("#") or "=" not in line:
                        continue
                    k, v = line.split("=", 1)
                    k = k.strip()
                    v = v.strip().strip('"').strip("'")
                    if k and k not in os.environ:
                        os.environ[k] = v
        except OSError:
            pass


def fetch_binance_klines(symbol: str, interval: str, days: int) -> Tuple[List[Candle], str]:
    end_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
    start_ms = end_ms - days * 86_400_000
    endpoints = [
        ("https://api.binance.com/api/v3/klines", "Binance Spot (api.binance.com)"),
        ("https://data-api.binance.vision/api/v3/klines", "Binance Vision (data-api)"),
    ]

    for base_url, label in endpoints:
        candles: List[Candle] = []
        cursor = start_ms
        ok = True
        try:
            with httpx.Client(timeout=12.0) as client:
                while cursor < end_ms:
                    resp = client.get(
                        base_url,
                        params={
                            "symbol": symbol,
                            "interval": interval,
                            "startTime": cursor,
                            "endTime": end_ms,
                            "limit": 1000,
                        },
                    )
                    if resp.status_code != 200:
                        ok = False
                        break
                    batch = resp.json()
                    if not isinstance(batch, list) or not batch:
                        break
                    for row in batch:
                        candles.append(
                            Candle(
                                time_ms=int(row[0]),
                                open=float(row[1]),
                                high=float(row[2]),
                                low=float(row[3]),
                                close=float(row[4]),
                                volume=float(row[5]),
                                closed=True,
                            )
                        )
                    last_open = int(batch[-1][0])
                    if last_open <= cursor or len(batch) < 1000:
                        break
                    cursor = last_open + 1
            if ok and candles:
                return candles, label
        except Exception:
            continue
    return [], "Unavailable"


def generate_synthetic_nse_candles(days: int, step_minutes: int = 5) -> Tuple[List[Candle], str]:
    rng = random.Random(42)
    candles: List[Candle] = []
    end_dt = datetime.now(IST).replace(second=0, microsecond=0)
    start_dt = (end_dt - timedelta(days=days)).replace(hour=9, minute=15)
    price = 24200.0
    cur = start_dt

    while cur <= end_dt:
        if cur.weekday() < 5:
            mins = cur.hour * 60 + cur.minute
            if 9 * 60 + 15 <= mins <= 15 * 60 + 25:
                # Realistic intraday drift + occasional sweep/impulse
                shock = rng.gauss(0.0, 9.5)
                if rng.random() < 0.08:
                    shock *= 2.4
                o = price
                c = max(22000.0, o + shock)
                wick_up = abs(rng.gauss(0.0, 5.5))
                wick_dn = abs(rng.gauss(0.0, 5.5))
                h = max(o, c) + wick_up
                l = min(o, c) - wick_dn
                candles.append(
                    Candle(
                        time_ms=int(cur.timestamp() * 1000),
                        open=round(o, 2),
                        high=round(h, 2),
                        low=round(l, 2),
                        close=round(c, 2),
                        volume=float(rng.randint(1000, 15000)),
                        closed=True,
                    )
                )
                price = c
        cur += timedelta(minutes=step_minutes)
    return candles, "Synthetic NSE 5m (Fallback)"


def fetch_nifty_candles(days: int, interval: str) -> Tuple[List[Candle], str]:
    token = (os.environ.get("UPSTOX_ACCESS_TOKEN") or os.environ.get("UPSTOX_ANALYTICS_TOKEN") or "").strip()
    step_mins = int(interval.rstrip("m")) if interval.endswith("m") else 5
    if token:
        to_date = datetime.now(IST).strftime("%Y-%m-%d")
        from_date = (datetime.now(IST) - timedelta(days=days)).strftime("%Y-%m-%d")
        inst_key = quote("NSE_INDEX|Nifty 50", safe="")
        url = f"https://api.upstox.com/v3/historical-candle/{inst_key}/minutes/{step_mins}/{to_date}/{from_date}"
        try:
            with httpx.Client(timeout=15.0) as client:
                resp = client.get(url, headers={"Authorization": f"Bearer {token}", "Accept": "application/json"})
            if resp.status_code == 200:
                raw = resp.json().get("data", {}).get("candles", [])
                parsed: List[Candle] = []
                for row in raw:
                    ts = int(datetime.fromisoformat(row[0]).timestamp() * 1000)
                    parsed.append(
                        Candle(
                            time_ms=ts,
                            open=float(row[1]),
                            high=float(row[2]),
                            low=float(row[3]),
                            close=float(row[4]),
                            volume=float(row[5]),
                            closed=True,
                        )
                    )
                parsed.sort(key=lambda c: c.time_ms)
                if parsed:
                    return parsed, "Upstox V3 Historical"
        except Exception:
            pass
    return generate_synthetic_nse_candles(days, step_mins)


@dataclass
class _SimPosition:
    direction: str  # LONG / SHORT (for NIFTY50 option buying, LONG premium)
    entry: float
    sl: float
    initial_sl: float
    tp: float
    qty: float
    be_moved: bool = False
    is_nifty_option: bool = False
    delta_signed: float = 0.50
    index_entry: float = 0.0


@dataclass
class _PendingFvg:
    direction: str  # BULL / BEAR
    ce_entry: float
    structural_sl: float
    atr: float
    expiry_bar: int


def run_ict_backtest(
    symbol: str,
    candles: List[Candle],
    initial_balance: float = 100_000.0,
    base_risk_frac: float = 0.01,
    rr: float = 2.0,
    data_source: str = "Historical",
) -> Dict[str, Any]:
    equity = initial_balance
    peak_equity = initial_balance
    max_dd_pct = 0.0

    current_risk = base_risk_frac
    risk_cut_active = False
    loss_to_recover = 0.0
    recovered_amount = 0.0
    consecutive_wins = 0

    wins = 0
    losses = 0
    be_exits = 0
    total_trades = 0

    pos: Optional[_SimPosition] = None
    pending: Optional[_PendingFvg] = None

    for i in range(16, len(candles)):
        bar = candles[i]
        dt_ist = datetime.fromtimestamp(bar.time_ms / 1000.0, tz=IST)

        # 1. Manage open position
        if pos is not None:
            if pos.is_nifty_option:
                # Map underlying bar high/low to option premium range via signed delta
                opt_high = max(0.5, pos.entry + ((bar.high - pos.index_entry) if pos.delta_signed > 0 else (pos.index_entry - bar.low)) * abs(pos.delta_signed))
                opt_low = max(0.5, pos.entry + ((bar.low - pos.index_entry) if pos.delta_signed > 0 else (pos.index_entry - bar.high)) * abs(pos.delta_signed))
                eval_high, eval_low = opt_high, opt_low
            else:
                eval_high, eval_low = bar.high, bar.low

            is_long = pos.direction == "LONG"
            target_dist = abs(pos.tp - pos.entry)
            fav_peak = (eval_high - pos.entry) if is_long else (pos.entry - eval_low)

            if not pos.be_moved and target_dist > 0 and fav_peak >= 0.75 * target_dist:
                pos.be_moved = True
                pos.sl = pos.entry

            hit_sl = (eval_low <= pos.sl) if is_long else (eval_high >= pos.sl)
            hit_tp = (eval_high >= pos.tp) if is_long else (eval_low <= pos.tp)

            if hit_sl or hit_tp:
                # Conservative: SL evaluated first if both touched in same bar
                exit_px = pos.sl if hit_sl else pos.tp
                diff = (exit_px - pos.entry) if is_long else (pos.entry - exit_px)
                pnl = round(diff * pos.qty, 2)
                equity = round(equity + pnl, 2)
                total_trades += 1

                if hit_sl and pos.be_moved and abs(pnl) < 1e-6:
                    be_exits += 1
                elif pnl > 0:
                    wins += 1
                else:
                    losses += 1

                # ICT 50% Risk-Cut Governor
                if pnl < 0:
                    consecutive_wins = 0
                    risk_cut_active = True
                    current_risk = base_risk_frac * 0.5
                    loss_to_recover += abs(pnl)
                elif pnl > 0:
                    consecutive_wins += 1
                    if risk_cut_active:
                        if loss_to_recover > 0:
                            recovered_amount += pnl
                            if recovered_amount >= 0.5 * loss_to_recover:
                                risk_cut_active = False
                                current_risk = base_risk_frac
                                loss_to_recover = 0.0
                                recovered_amount = 0.0
                        elif consecutive_wins == 1:
                            risk_cut_active = False
                            current_risk = base_risk_frac
                    if consecutive_wins >= 5:
                        risk_cut_active = True
                        current_risk = base_risk_frac * 0.5

                peak_equity = max(peak_equity, equity)
                dd = ((peak_equity - equity) / peak_equity) * 100.0 if peak_equity > 0 else 0.0
                max_dd_pct = max(max_dd_pct, dd)
                pos = None
                continue

        # 2. Check pending FVG 50% CE fill
        if pos is None and pending is not None:
            if i > pending.expiry_bar:
                pending = None
            elif bar.low <= pending.ce_entry <= bar.high:
                if symbol == "NIFTY50":
                    raw_sl = abs(pending.ce_entry - pending.structural_sl)
                    idx_sl = min(25.0, max(15.0, max(raw_sl, 1.5 * pending.atr)))
                    delta = 0.50
                    opt_sl_pts = round(idx_sl * delta, 2)
                    opt_entry = max(50.0, round(pending.atr * 4.5, 2))
                    opt_sl = round(max(1.0, opt_entry - opt_sl_pts), 2)
                    opt_tp = round(opt_entry + opt_sl_pts * rr, 2)
                    lots = math.floor((equity * current_risk) / (max(0.01, opt_sl_pts) * 25.0))
                    if lots >= 1:
                        pos = _SimPosition(
                            direction="LONG",
                            entry=opt_entry,
                            sl=opt_sl,
                            initial_sl=opt_sl,
                            tp=opt_tp,
                            qty=float(lots * 25),
                            is_nifty_option=True,
                            delta_signed=0.50 if pending.direction == "BULL" else -0.50,
                            index_entry=pending.ce_entry,
                        )
                else:
                    sl_dist = max(abs(pending.ce_entry - pending.structural_sl), 0.5 * pending.atr)
                    if sl_dist > 0:
                        qty = (equity * current_risk) / sl_dist
                        sl_px = pending.ce_entry - sl_dist if pending.direction == "BULL" else pending.ce_entry + sl_dist
                        tp_px = pending.ce_entry + sl_dist * rr if pending.direction == "BULL" else pending.ce_entry - sl_dist * rr
                        pos = _SimPosition(
                            direction="LONG" if pending.direction == "BULL" else "SHORT",
                            entry=pending.ce_entry,
                            sl=sl_px,
                            initial_sl=sl_px,
                            tp=tp_px,
                            qty=qty,
                        )
                pending = None
                continue

        # 3. Scan for new Kill Zone Sweep + Impulsive Displacement (>= 1.2x ATR14) + 3-candle FVG
        in_kz, _ = is_in_kill_zone(symbol, dt_ist)
        if pos is None and pending is None and in_kz:
            atr = compute_atr_14(candles[i - 15 : i + 1])
            recent = candles[i - 12 : i - 2]
            c1, c2, c3 = candles[i - 2], candles[i - 1], candles[i]
            prior_high = max(b.high for b in recent)
            prior_low = min(b.low for b in recent)
            c2_body = abs(c2.close - c2.open)

            if atr > 0 and c2_body >= 1.2 * atr:
                # Bullish FVG
                if min(c1.low, c2.low) <= prior_low and c1.high < c3.low and c2.close > c2.open:
                    ce_entry = round((c1.high + c3.low) / 2.0, 2)
                    pending = _PendingFvg("BULL", ce_entry, min(c1.low, c2.low), atr, i + 6)
                # Bearish FVG
                elif max(c1.high, c2.high) >= prior_high and c1.low > c3.high and c2.close < c2.open:
                    ce_entry = round((c3.high + c1.low) / 2.0, 2)
                    pending = _PendingFvg("BEAR", ce_entry, max(c1.high, c2.high), atr, i + 6)

    net_pnl = round(equity - initial_balance, 2)
    return_pct = round((net_pnl / initial_balance) * 100.0, 2) if initial_balance > 0 else 0.0
    scored = wins + losses
    win_rate = round((wins / scored) * 100.0, 1) if scored > 0 else 0.0

    return {
        "symbol": symbol,
        "dataSource": data_source,
        "barsTested": len(candles),
        "rr": rr,
        "totalTrades": total_trades,
        "wins": wins,
        "losses": losses,
        "beExits": be_exits,
        "winRatePct": win_rate,
        "netPnl": net_pnl,
        "returnPct": return_pct,
        "maxDrawdownPct": round(max_dd_pct, 2),
        "endingRiskPct": round(current_risk * 100.0, 2),
        "endingBalance": equity,
    }


def main() -> None:
    _load_dotenv_if_present()
    parser = argparse.ArgumentParser(description="EagleBABA 30-Day ICT Backtester")
    parser.add_argument("--days", type=int, default=30)
    parser.add_argument("--interval", type=str, default="5m")
    parser.add_argument("--balance", type=float, default=100_000.0)
    parser.add_argument("--risk", type=float, default=0.01)
    parser.add_argument("--rr", type=float, default=2.0)
    args = parser.parse_args()

    btc_candles, btc_src = fetch_binance_klines("BTCUSDT", args.interval, args.days)
    gold_candles, gold_src = fetch_binance_klines("PAXGUSDT", args.interval, args.days)
    nifty_candles, nifty_src = fetch_nifty_candles(args.days, args.interval)

    results = [
        run_ict_backtest("BTCUSDT", btc_candles, args.balance, args.risk, args.rr, btc_src),
        run_ict_backtest("GOLD", gold_candles, args.balance, args.risk, args.rr, gold_src),
        run_ict_backtest("NIFTY50", nifty_candles, args.balance, args.risk, args.rr, nifty_src),
    ]
    print(json.dumps({"days": args.days, "interval": args.interval, "rr": args.rr, "results": results}, indent=2))


if __name__ == "__main__":
    main()
