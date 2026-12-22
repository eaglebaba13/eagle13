"""
EagleBABA ICT Algorithmic Paper-Trading Engine (NIFTY50, GOLD, BTCUSDT)
Implements ICT Price Action Models 11, 12 & 13 with:
- Multi-asset live feeds (Binance WS for BTCUSDT & PAXGUSDT/GOLD, Upstox REST/feed for NIFTY50)
- IST Kill Zone gating
- Liquidity Sweep -> Impulsive Displacement -> 3-candle FVG (5m -> 1m refinement)
- Strict 15-25 pt max SL cap on NIFTY50
- Auto Break-Even at 75% of target distance
- ICT 50% Risk-Cut Rule (1.0% -> 0.5%, restored after 50% loss recovery)
- SQLite persistence (data/ict_paper.db) & Telegram alerts (@EagleBABA_AI_BOT)

Research & paper-trading only — NEVER places real broker orders.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import re
import sqlite3
import time
import uuid
from dataclasses import dataclass, asdict
from datetime import datetime, timezone, timedelta
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

import httpx
import websockets

logger = logging.getLogger("eaglebaba.ict_paper")

IST = timezone(timedelta(hours=5, minutes=30))
ASSETS = ("NIFTY50", "GOLD", "BTCUSDT")
NIFTY_LOT_SIZE = 65
NIFTY_STALE_MAX_SEC = 120.0
DEFAULT_MAX_HOLD_MINUTES = 240
DEFAULT_NO_ENTRY_AFTER_IST = "15:00"
DEFAULT_SQUARE_OFF_TIME_IST = "15:25"
DEFAULT_REENTRY_COOLDOWN_MINUTES = 15
DEFAULT_NOTIONAL_FEE_BPS = 4.0
DEFAULT_HOLDING_ROLLOVER_BPS_8H = 1.0
DEFAULT_INDIAN_FNO_FEE_BPS = 5.0
RAW_INDEX_SYMBOLS = {"SENSEX", "NIFTY50", "NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"}
OUT_OF_SCOPE_PREFIXES = ("BTC", "ETH", "GOLD", "XAU", "SILVER", "XAG", "PAXG")


def parse_hhmm_ist(value: str, fallback: tuple[int, int] = (15, 25)) -> tuple[int, int]:
    raw = (value or "").strip()
    m = re.fullmatch(r"(\d{1,2}):(\d{2})", raw)
    if not m:
        return fallback
    hh, mm = int(m.group(1)), int(m.group(2))
    if 0 <= hh <= 23 and 0 <= mm <= 59:
        return hh, mm
    return fallback


def is_after_no_entry_after(dt: datetime, no_entry_after_ist: str = DEFAULT_NO_ENTRY_AFTER_IST) -> bool:
    ist_dt = _as_ist(dt)
    hh, mm = parse_hhmm_ist(no_entry_after_ist, (15, 0))
    return (ist_dt.hour * 60 + ist_dt.minute) >= (hh * 60 + mm)


def compute_effective_exit_at_ist(
    opened_at: datetime,
    max_hold_minutes: int,
    square_off_time_ist: str = DEFAULT_SQUARE_OFF_TIME_IST,
    is_nse_session: bool = True,
) -> datetime:
    """exitAt = min(entryTime + maxHoldMinutes, squareOffTime) for NSE intraday sessions."""
    start_dt = _as_ist(opened_at)
    hold_deadline = start_dt + timedelta(minutes=max(1, int(max_hold_minutes)))
    if not is_nse_session:
        return hold_deadline
    sq_h, sq_m = parse_hhmm_ist(square_off_time_ist, (15, 25))
    sq_dt = start_dt.replace(hour=sq_h, minute=sq_m, second=0, microsecond=0)
    if start_dt >= sq_dt:
        return start_dt
    return min(hold_deadline, sq_dt)


def is_symbol_in_gtf_scope(symbol: str, bucket: Optional[str] = None) -> bool:
    b = (bucket or "").strip().upper()
    if b in ("BTC", "GOLD", "SILVER", "CRYPTO", "COMMODITY"):
        return False
    s = (symbol or "").strip().upper()
    if not s:
        return False
    return not any(s.startswith(p) for p in OUT_OF_SCOPE_PREFIXES)


def _env_float(name: str, default: float) -> float:
    raw = (os.environ.get(name) or "").strip()
    if not raw:
        return default
    try:
        val = float(raw)
        return val if math.isfinite(val) and val >= 0.0 else default
    except ValueError:
        return default


def _env_int(name: str, default: int) -> int:
    raw = (os.environ.get(name) or "").strip()
    if not raw:
        return default
    try:
        val = int(raw)
        return val if val > 0 else default
    except ValueError:
        return default


def compute_hold_minutes(
    opened_at: str,
    closed_at: Optional[str] = None,
    reference_now: Optional[datetime] = None,
) -> int:
    try:
        start_dt = _as_ist(datetime.fromisoformat(opened_at))
    except Exception:
        return 0
    if closed_at:
        try:
            end_dt = _as_ist(datetime.fromisoformat(closed_at))
        except Exception:
            end_dt = _as_ist(reference_now)
    else:
        end_dt = _as_ist(reference_now)
    return max(0, int((end_dt - start_dt).total_seconds() // 60))


def compute_charge_breakdown(
    symbol: str,
    entry_price: float,
    exit_price: Optional[float],
    quantity: float,
    direction: str = "LONG",
    hold_minutes: int = 0,
    fee_bps: Optional[float] = None,
    rollover_bps_8h: Optional[float] = None,
) -> Dict[str, Any]:
    """
    Transparent per-order charge schedule:
    - Indian F&O / Options: Brokerage (₹20/order x 2), STT (0.0625% sell side),
      Exchange txn (0.0495% turnover), SEBI (₹10/cr turnover),
      GST (18% on brokerage+exch+SEBI), Stamp duty (0.003% buy side).
    - Crypto / Gold: notional taker fee bps/side x 2 + rollover bps/8h.
    Never mutates raw gross P&L math.
    """
    qty = max(0.0, float(quantity))
    ep = max(0.0, float(entry_price))
    xp = max(0.0, float(exit_price if exit_price is not None and exit_price > 0 else entry_price))
    is_long = str(direction).upper() != "SHORT"
    buy_val = (ep if is_long else xp) * qty
    sell_val = (xp if is_long else ep) * qty
    turnover = buy_val + sell_val

    if qty <= 0.0 or turnover <= 0.0:
        return {
            "total": 0.0,
            "brokerage": 0.0,
            "stt": 0.0,
            "exchangeCharges": 0.0,
            "sebi": 0.0,
            "gst": 0.0,
            "stamp": 0.0,
            "rollover": 0.0,
            "formula": "No notional turnover",
            "label": "0.00 (no turnover)",
        }

    if symbol not in ("BTCUSDT", "GOLD"):
        brokerage = round(40.0, 2)  # ₹20 buy + ₹20 sell
        stt = round(sell_val * 0.000625, 2)  # 0.0625% on sell side
        exchange_charges = round(turnover * 0.000495, 2)  # 0.0495% on turnover
        sebi = round(turnover * 0.000001, 2)  # ₹10 per crore
        gst = round((brokerage + exchange_charges + sebi) * 0.18, 2)  # 18% GST
        stamp = round(buy_val * 0.00003, 2)  # 0.003% on buy side
        total = round(brokerage + stt + exchange_charges + sebi + gst + stamp, 2)
        formula = (
            f"Brokerage ₹{brokerage:.2f} (₹20×2) + STT ₹{stt:.2f} (0.0625% sell) + "
            f"Exch ₹{exchange_charges:.2f} (0.0495% turnover) + SEBI ₹{sebi:.2f} (₹10/cr) + "
            f"GST ₹{gst:.2f} (18% on brok+exch+SEBI) + Stamp ₹{stamp:.2f} (0.003% buy)"
        )
        return {
            "total": total,
            "brokerage": brokerage,
            "stt": stt,
            "exchangeCharges": exchange_charges,
            "sebi": sebi,
            "gst": gst,
            "stamp": stamp,
            "rollover": 0.0,
            "formula": formula,
            "label": "NSE per-order schedule (est.)",
        }

    f_bps = fee_bps if fee_bps is not None else _env_float("PAPER_NOTIONAL_FEE_BPS", DEFAULT_NOTIONAL_FEE_BPS)
    r_bps = rollover_bps_8h if rollover_bps_8h is not None else _env_float("PAPER_HOLDING_ROLLOVER_BPS_8H", DEFAULT_HOLDING_ROLLOVER_BPS_8H)
    if f_bps <= 0.0 and r_bps <= 0.0:
        return {
            "total": 0.0,
            "brokerage": 0.0,
            "stt": 0.0,
            "exchangeCharges": 0.0,
            "sebi": 0.0,
            "gst": 0.0,
            "stamp": 0.0,
            "rollover": 0.0,
            "formula": "0.00 (0 bps cfg)",
            "label": "0.00 (0 bps cfg)",
        }
    brokerage = round(turnover * (max(0.0, f_bps) / 10_000.0), 2)
    rollover = round((ep * qty) * (max(0.0, float(hold_minutes)) / 480.0) * (max(0.0, r_bps) / 10_000.0), 2)
    total = round(brokerage + rollover, 2)
    formula = f"Brokerage/Fee ₹{brokerage:.2f} ({f_bps:.1f}bps/side × turnover) + Rollover ₹{rollover:.2f} ({r_bps:.1f}bps/8h × {hold_minutes}m)"
    return {
        "total": total,
        "brokerage": brokerage,
        "stt": 0.0,
        "exchangeCharges": 0.0,
        "sebi": 0.0,
        "gst": 0.0,
        "stamp": 0.0,
        "rollover": rollover,
        "formula": formula,
        "label": f"Est. paper assumption ({f_bps:.1f}bps/side + {r_bps:.1f}bps/8h)",
    }


def compute_estimated_charges(
    symbol: str,
    entry_price: float,
    quantity: float,
    hold_minutes: int,
    fee_bps: Optional[float] = None,
    rollover_bps_8h: Optional[float] = None,
    exit_price: Optional[float] = None,
    direction: str = "LONG",
) -> tuple[float, str]:
    bd = compute_charge_breakdown(
        symbol=symbol,
        entry_price=entry_price,
        exit_price=exit_price,
        quantity=quantity,
        direction=direction,
        hold_minutes=hold_minutes,
        fee_bps=fee_bps,
        rollover_bps_8h=rollover_bps_8h,
    )
    return float(bd["total"]), str(bd["label"])


def now_ist() -> datetime:
    return datetime.now(IST)


def _as_ist(dt: Optional[datetime] = None) -> datetime:
    if dt is None:
        return now_ist()
    if dt.tzinfo is None:
        return dt.replace(tzinfo=IST)
    return dt.astimezone(IST)


def is_nse_market_open(dt: Optional[datetime] = None) -> bool:
    ist_dt = _as_ist(dt)
    mins = ist_dt.hour * 60 + ist_dt.minute
    return ist_dt.weekday() < 5 and (9 * 60 + 15 <= mins <= 15 * 60 + 30)


def is_in_silver_bullet_window(symbol: str, dt: Optional[datetime] = None) -> tuple[bool, str]:
    ist_dt = _as_ist(dt)
    mins = ist_dt.hour * 60 + ist_dt.minute
    if symbol == "NIFTY50":
        if not is_nse_market_open(ist_dt):
            return False, ""
        if 10 * 60 <= mins <= 11 * 60:
            return True, "NIFTY Morning Silver Bullet (10:00-11:00 IST)"
        if 14 * 60 + 30 <= mins <= 15 * 60 + 30:
            return True, "NIFTY Afternoon Silver Bullet (14:30-15:30 IST)"
        return False, ""

    if 13 * 60 + 30 <= mins <= 14 * 60 + 30:
        return True, "London Silver Bullet (13:30-14:30 IST)"
    if 19 * 60 + 30 <= mins <= 20 * 60 + 30:
        return True, "NY AM Silver Bullet (19:30-20:30 IST)"
    return False, ""


def is_in_kill_zone(symbol: str, dt: Optional[datetime] = None) -> tuple[bool, str]:
    dt = _as_ist(dt)
    mins = dt.hour * 60 + dt.minute
    wd = dt.weekday()  # 0=Mon .. 6=Sun

    if symbol == "NIFTY50":
        if wd >= 5:
            return False, "NSE Weekend Closed"
        if not is_nse_market_open(dt):
            return False, "NSE Market Closed"
        if 9 * 60 + 15 <= mins <= 11 * 60 + 30:
            return True, "NSE Morning Kill Zone (09:15-11:30 IST)"
        if 13 * 60 + 30 <= mins <= 15 * 60:
            return True, "NSE Afternoon Kill Zone (13:30-15:00 IST)"
        return False, "Outside NSE Kill Zones"

    # GOLD & BTCUSDT: London (12:30-15:30 IST) & NY (17:30-20:30 IST)
    if 12 * 60 + 30 <= mins <= 15 * 60 + 30:
        return True, "London Kill Zone (12:30-15:30 IST)"
    if 17 * 60 + 30 <= mins <= 20 * 60 + 30:
        return True, "New York Kill Zone (17:30-20:30 IST)"
    return False, "Outside London/NY Kill Zones"


@dataclass
class Candle:
    time_ms: int
    open: float
    high: float
    low: float
    close: float
    volume: float = 0.0
    closed: bool = True


@dataclass
class PaperTrade:
    id: str
    symbol: str
    model: str  # Model 11 / 12 / 13
    direction: str  # LONG / SHORT
    entry_price: float
    sl_price: float
    initial_sl_price: float
    tp_price: float
    risk_pct: float
    risk_amount: float
    quantity: float
    status: str  # OPEN / CLOSED
    be_moved: bool
    exit_price: Optional[float]
    exit_reason: Optional[str]
    pnl: float
    kill_zone: str
    rationale: str
    opened_at: str
    closed_at: Optional[str]
    # NIFTY50 Option Buying metadata (None for GOLD / BTCUSDT)
    option_symbol: Optional[str] = None
    option_type: Optional[str] = None
    strike: Optional[int] = None
    delta: Optional[float] = None
    index_atr: Optional[float] = None
    index_sl_points: Optional[float] = None
    option_entry: Optional[float] = None
    option_sl: Optional[float] = None
    option_tp: Optional[float] = None
    lots: Optional[int] = None
    lot_size: Optional[int] = None
    index_entry_price: Optional[float] = None
    setup_tag: Optional[str] = None
    amd_phase: Optional[str] = None
    crt_status: Optional[str] = None
    ifvg_active: bool = False
    strategy: str = "ICT"
    bucket: Optional[str] = None
    tp1_price: Optional[float] = None
    trail_mode: Optional[str] = None
    entry_bar_index: Optional[int] = None
    exit_bar_index: Optional[int] = None
    entry_bar_time_ms: Optional[int] = None
    exit_bar_time_ms: Optional[int] = None
    risk_reason: Optional[str] = None
    kz_enforced: bool = True

    def to_dict(
        self,
        fee_bps: Optional[float] = None,
        rollover_bps_8h: Optional[float] = None,
        reference_now: Optional[datetime] = None,
    ) -> Dict[str, Any]:
        hold_minutes = compute_hold_minutes(self.opened_at, self.closed_at, reference_now)
        gross_pnl = round(float(self.pnl), 2)
        charge_breakdown = compute_charge_breakdown(
            self.symbol,
            self.entry_price,
            self.exit_price,
            self.quantity,
            direction=self.direction,
            hold_minutes=hold_minutes,
            fee_bps=fee_bps,
            rollover_bps_8h=rollover_bps_8h,
        )
        est_charges = float(charge_breakdown["total"])
        charges_label = str(charge_breakdown["label"])
        net_pnl = round(gross_pnl - est_charges, 2)
        d = asdict(self)
        d.update(
            {
                "optionSymbol": self.option_symbol,
                "optionType": self.option_type,
                "indexAtr": self.index_atr,
                "indexSlPoints": self.index_sl_points,
                "optionEntry": self.option_entry,
                "optionSl": self.option_sl,
                "optionTp": self.option_tp,
                "lotSize": self.lot_size,
                "setupTag": self.setup_tag,
                "amdPhase": self.amd_phase,
                "crtStatus": self.crt_status,
                "ifvgActive": self.ifvg_active,
                "tp1Price": self.tp1_price,
                "trailMode": self.trail_mode,
                "entryBarIndex": self.entry_bar_index,
                "exitBarIndex": self.exit_bar_index,
                "entryBarTimeMs": self.entry_bar_time_ms,
                "exitBarTimeMs": self.exit_bar_time_ms,
                "riskReason": self.risk_reason,
                "kzEnforced": self.kz_enforced,
                "kzLabel": "KZ: enforced" if self.kz_enforced else "KZ: bypassed",
                "inScope": is_symbol_in_gtf_scope(self.symbol, self.bucket),
                "holdMinutes": hold_minutes,
                "grossPnl": gross_pnl,
                "estimatedCharges": est_charges,
                "netPnl": net_pnl,
                "chargesLabel": charges_label,
                "chargeBreakdown": charge_breakdown,
            }
        )
        return d


def compute_atr_14(candles: List[Candle]) -> float:
    if len(candles) < 2:
        return 10.0
    trs: List[float] = []
    window = candles[-15:]
    for i in range(1, len(window)):
        h, l, prev_c = window[i].high, window[i].low, window[i - 1].close
        trs.append(max(h - l, abs(h - prev_c), abs(l - prev_c)))
    return round(sum(trs) / len(trs), 2) if trs else 10.0


def select_nifty_option_strike(spot: float, is_bullish: bool) -> tuple[int, str]:
    atm = int(round(spot / 50.0) * 50)
    if is_bullish:
        strike = atm if spot >= atm else atm - 50
        return strike, "CE"
    strike = atm if spot <= atm else atm + 50
    return strike, "PE"


def _structural_sl_buffer(symbol: str, current_price: float, bars: List[Candle]) -> float:
    atr_14 = compute_atr_14(bars)
    if symbol == "NIFTY50":
        return round(max(2.0, 0.25 * atr_14), 2)
    return round(max(current_price * 0.0012, 0.5 * atr_14), 2)


def _build_setup_result(
    symbol: str,
    model_base: str,
    is_bullish: bool,
    current_price: float,
    raw_sl_price: float,
    bars: List[Candle],
    kill_zone: str,
    rationale: str,
) -> Optional[Dict[str, Any]]:
    sl_dist = abs(current_price - raw_sl_price)
    if sl_dist <= 0:
        return None
    if symbol == "NIFTY50":
        atr_14 = compute_atr_14(bars)
        index_sl_points = round(min(25.0, max(15.0, max(sl_dist, 1.5 * atr_14))), 2)
        strike, opt_type = select_nifty_option_strike(current_price, is_bullish)
        model_name = f"{model_base[:-1]} {opt_type})" if model_base.endswith(")") else f"{model_base} {opt_type}"
        return {
            "symbol": symbol,
            "model": model_name,
            "direction": "LONG",
            "entry_price": round(current_price, 2),
            "sl_price": round(current_price - index_sl_points if is_bullish else current_price + index_sl_points, 2),
            "tp_price": round(current_price + index_sl_points * 2.0 if is_bullish else current_price - index_sl_points * 2.0, 2),
            "index_atr": atr_14,
            "index_sl_points": index_sl_points,
            "strike": strike,
            "option_type": opt_type,
            "option_symbol": f"NIFTY {strike} {opt_type}",
            "kill_zone": kill_zone,
            "rationale": f"{rationale} -> Buy {strike} {opt_type}",
        }
    atr_14 = compute_atr_14(bars)
    min_sl_dist = max(current_price * 0.0015, 0.75 * atr_14)
    effective_sl = raw_sl_price
    if sl_dist < min_sl_dist:
        sl_dist = round(min_sl_dist, 2)
        effective_sl = round(current_price - sl_dist if is_bullish else current_price + sl_dist, 2)
    tp_price = round(current_price + sl_dist * 2.5 if is_bullish else current_price - sl_dist * 2.5, 2)
    return {
        "symbol": symbol,
        "model": model_base,
        "direction": "LONG" if is_bullish else "SHORT",
        "entry_price": round(current_price, 2),
        "sl_price": effective_sl,
        "tp_price": tp_price,
        "kill_zone": kill_zone,
        "rationale": rationale,
    }


def detect_unicorn_setup(
    symbol: str,
    bars: List[Candle],
    current_price: float,
    kill_zone: str,
    prior_high: float,
    prior_low: float,
) -> Optional[Dict[str, Any]]:
    """ICT Unicorn: Breaker Block overlapping an active FVG zone after a liquidity sweep."""
    if len(bars) < 12:
        return None
    breaker, c1, c2, c3 = bars[-4], bars[-3], bars[-2], bars[-1]
    c2_body = abs(c2.close - c2.open)
    c2_range = max(1e-9, c2.high - c2.low)
    if c2_body < 0.45 * c2_range or c2_body <= 0:
        return None

    # Bullish Unicorn: bearish breaker broken upward + bullish FVG overlapping [breaker.low, breaker.high]
    swept_low = min(c1.low, c2.low) <= prior_low
    bull_fvg = c1.high < c3.low and c2.close > c2.open
    if swept_low and bull_fvg and breaker.close < breaker.open and c2.close > breaker.high and current_price >= c1.high:
        fvg_low, fvg_high = c1.high, c3.low
        if max(breaker.low, fvg_low) <= min(breaker.high, fvg_high):
            sl_price = round(min(c1.low, c2.low, breaker.low) - _structural_sl_buffer(symbol, current_price, bars), 2)
            return _build_setup_result(
                symbol,
                "ICT Unicorn (Breaker + FVG)",
                True,
                current_price,
                sl_price,
                bars,
                kill_zone,
                f"Swept low {prior_low:.2f} -> Bullish Breaker [{breaker.low:.2f}, {breaker.high:.2f}] + FVG [{fvg_low:.2f}, {fvg_high:.2f}]",
            )

    # Bearish Unicorn: bullish breaker broken downward + bearish FVG overlapping [breaker.low, breaker.high]
    swept_high = max(c1.high, c2.high) >= prior_high
    bear_fvg = c1.low > c3.high and c2.close < c2.open
    if swept_high and bear_fvg and breaker.close > breaker.open and c2.close < breaker.low and current_price <= c1.low:
        fvg_low, fvg_high = c3.high, c1.low
        if max(breaker.low, fvg_low) <= min(breaker.high, fvg_high):
            sl_price = round(max(c1.high, c2.high, breaker.high) + _structural_sl_buffer(symbol, current_price, bars), 2)
            return _build_setup_result(
                symbol,
                "ICT Unicorn (Breaker + FVG)",
                False,
                current_price,
                sl_price,
                bars,
                kill_zone,
                f"Swept high {prior_high:.2f} -> Bearish Breaker [{breaker.low:.2f}, {breaker.high:.2f}] + FVG [{fvg_low:.2f}, {fvg_high:.2f}]",
            )
    return None


def detect_model11_mss_setup(
    symbol: str,
    bars: List[Candle],
    current_price: float,
    kill_zone: str,
    prior_high: float,
    prior_low: float,
) -> Optional[Dict[str, Any]]:
    """ICT Model 11 (Sweep + MSS): Liquidity sweep followed by opposing Market Structure Shift close, without requiring FVG."""
    if len(bars) < 12:
        return None
    sweep_bars = bars[-4:-1]
    mss = bars[-1]
    mss_body = abs(mss.close - mss.open)
    mss_range = max(1e-9, mss.high - mss.low)
    if mss_body < 0.45 * mss_range or mss_body <= 0:
        return None

    # Bullish Sweep + MSS: sweep prior_low then close above displacement swing high
    swing_high = max(b.high for b in sweep_bars)
    if min(b.low for b in sweep_bars) <= prior_low and mss.close > mss.open and mss.close > swing_high:
        sl_price = round(min(min(b.low for b in sweep_bars), mss.low) - _structural_sl_buffer(symbol, current_price, bars), 2)
        return _build_setup_result(
            symbol,
            "ICT Model 11 (Sweep + MSS)",
            True,
            current_price,
            sl_price,
            bars,
            kill_zone,
            f"Swept low {prior_low:.2f} -> Bullish MSS close {mss.close:.2f} > {swing_high:.2f}",
        )

    # Bearish Sweep + MSS: sweep prior_high then close below displacement swing low
    swing_low = min(b.low for b in sweep_bars)
    if max(b.high for b in sweep_bars) >= prior_high and mss.close < mss.open and mss.close < swing_low:
        sl_price = round(max(max(b.high for b in sweep_bars), mss.high) + _structural_sl_buffer(symbol, current_price, bars), 2)
        return _build_setup_result(
            symbol,
            "ICT Model 11 (Sweep + MSS)",
            False,
            current_price,
            sl_price,
            bars,
            kill_zone,
            f"Swept high {prior_high:.2f} -> Bearish MSS close {mss.close:.2f} < {swing_low:.2f}",
        )
    return None


def classify_amd_phase(bars: List[Candle]) -> tuple[str, Optional[float], Optional[float]]:
    """Power of 3 (AMD): ACCUMULATION | MANIPULATION | DISTRIBUTION."""
    if len(bars) < 8:
        return "ACCUMULATION", None, None
    opening = bars[: min(5, len(bars) - 3)]
    range_high = max(b.high for b in opening)
    range_low = min(b.low for b in opening)
    span = max(1e-6, range_high - range_low)
    recent = bars[-3:]
    last = bars[-1]
    last_body = abs(last.close - last.open)
    last_range = max(1e-6, last.high - last.low)
    if (last.close > range_high + 0.35 * span or last.close < range_low - 0.35 * span) and last_body >= 0.45 * last_range:
        return "DISTRIBUTION", round(range_high, 2), round(range_low, 2)
    if any(b.high > range_high for b in recent) or any(b.low < range_low for b in recent):
        return "MANIPULATION", round(range_high, 2), round(range_low, 2)
    return "ACCUMULATION", round(range_high, 2), round(range_low, 2)


def detect_ifvg_setup(
    symbol: str,
    bars: List[Candle],
    current_price: float,
    kill_zone: str,
    crt_status: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """
    IFVG: Prior 3-candle FVG invalidated by a full candle body close beyond the gap,
    requiring active Kill Zone + displacement body (>=45% range) + directional structure/MSS or CRT sweep confirmation.
    """
    if len(bars) < 5 or current_price <= 0:
        return None
    kz_lower = (kill_zone or "").lower()
    if kz_lower.startswith("outside") or kz_lower.endswith("closed"):
        return None
    last = bars[-1]
    last_body = abs(last.close - last.open)
    last_range = max(1e-9, last.high - last.low)
    if last_body < 0.45 * last_range or last_body <= 0:
        return None

    is_bull_body = last.close > last.open
    is_bear_body = last.close < last.open
    swing_bars = bars[-4:-1]
    recent_swing_high = max(b.high for b in swing_bars)
    recent_swing_low = min(b.low for b in swing_bars)
    sl_buf = _structural_sl_buffer(symbol, current_price, bars)

    for i in range(len(bars) - 2, 1, -1):
        c1, c2, c3 = bars[i - 2], bars[i - 1], bars[i]
        # Prior Bullish FVG [c1.high, c3.low] inverted by full bearish body close < c1.high
        if c1.high < c3.low and c2.close > c2.open:
            if is_bear_body and last.close < c1.high and last.open >= c1.high:
                bear_confirmed = (
                    crt_status == "BEARISH_CRT_SWEEP"
                    or last.close < recent_swing_low
                )
                if not bear_confirmed:
                    continue
                cluster_high = max(last.high, max(b.high for b in bars[-4:]))
                sl_price = round(cluster_high + sl_buf, 2)
                res = _build_setup_result(
                    symbol,
                    "ICT IFVG (Body Inversion)",
                    False,
                    current_price,
                    sl_price,
                    bars,
                    kill_zone,
                    f"Prior Bullish FVG [{c1.high:.2f}, {c3.low:.2f}] inverted by full bearish displacement close {last.close:.2f} (MSS/CRT confirmed)",
                )
                if res:
                    res["setup_tag"] = "ICT_IFVG"
                    res["ifvg_active"] = True
                return res
        # Prior Bearish FVG [c3.high, c1.low] inverted by full bullish body close > c1.low
        if c1.low > c3.high and c2.close < c2.open:
            if is_bull_body and last.close > c1.low and last.open <= c1.low:
                bull_confirmed = (
                    crt_status == "BULLISH_CRT_SWEEP"
                    or last.close > recent_swing_high
                )
                if not bull_confirmed:
                    continue
                cluster_low = min(last.low, min(b.low for b in bars[-4:]))
                sl_price = round(cluster_low - sl_buf, 2)
                res = _build_setup_result(
                    symbol,
                    "ICT IFVG (Body Inversion)",
                    True,
                    current_price,
                    sl_price,
                    bars,
                    kill_zone,
                    f"Prior Bearish FVG [{c3.high:.2f}, {c1.low:.2f}] inverted by full bullish displacement close {last.close:.2f} (MSS/CRT confirmed)",
                )
                if res:
                    res["setup_tag"] = "ICT_IFVG"
                    res["ifvg_active"] = True
                return res
    return None


def detect_crt_setup(
    symbol: str,
    bars: List[Candle],
    current_price: float,
    kill_zone: str,
) -> tuple[str, Optional[Dict[str, Any]]]:
    """CRT (Candle Range Theory): Synthesizes HTF reference candle and detects sweep + close back inside."""
    if len(bars) < 6 or current_price <= 0:
        return "INSIDE_RANGE", None
    ref_bars = bars[:-2]
    crt_high = max(b.high for b in ref_bars[-6:])
    crt_low = min(b.low for b in ref_bars[-6:])
    prev, last = bars[-2], bars[-1]

    if max(prev.high, last.high) > crt_high and crt_low <= last.close <= crt_high:
        sl_price = round(max(prev.high, last.high) + _structural_sl_buffer(symbol, current_price, bars), 2)
        res = _build_setup_result(
            symbol,
            "ICT CRT (Range Purge)",
            False,
            current_price,
            sl_price,
            bars,
            kill_zone,
            f"Purged CRT_HIGH {crt_high:.2f} -> closed back inside @ {last.close:.2f} targeting {crt_low:.2f}",
        )
        if res:
            res["setup_tag"] = "ICT_CRT"
            res["crt_status"] = "BEARISH_CRT_SWEEP"
        return "BEARISH_CRT_SWEEP", res

    if min(prev.low, last.low) < crt_low and crt_low <= last.close <= crt_high:
        sl_price = round(min(prev.low, last.low) - _structural_sl_buffer(symbol, current_price, bars), 2)
        res = _build_setup_result(
            symbol,
            "ICT CRT (Range Purge)",
            True,
            current_price,
            sl_price,
            bars,
            kill_zone,
            f"Purged CRT_LOW {crt_low:.2f} -> closed back inside @ {last.close:.2f} targeting {crt_high:.2f}",
        )
        if res:
            res["setup_tag"] = "ICT_CRT"
            res["crt_status"] = "BULLISH_CRT_SWEEP"
        return "BULLISH_CRT_SWEEP", res

    return "INSIDE_RANGE", None


def detect_ict_fvg_setup(
    symbol: str,
    candles_1m: List[Candle],
    candles_5m: List[Candle],
    current_price: float,
    kill_zone: str,
    now: Optional[datetime] = None,
) -> Optional[Dict[str, Any]]:
    """
    Modular multi-model ICT detector:
    - ICT Unicorn (Breaker + FVG)
    - ICT Silver Bullet (Time-Window FVG)
    - ICT Model 12 / 13 (Sweep + FVG)
    - ICT Model 11 (Sweep + MSS)
    Enforces 15-25 pt max SL cap on NIFTY50 across all models.
    """
    bars = candles_5m if len(candles_5m) >= 12 else candles_1m
    if len(bars) < 12 or current_price <= 0:
        return None

    recent = bars[-12:-3]
    c1, c2, c3 = bars[-3], bars[-2], bars[-1]

    prior_high = max(b.high for b in recent)
    prior_low = min(b.low for b in recent)
    recent_range = max(b.high for b in bars[-6:]) - min(b.low for b in bars[-6:])

    # Chop / sideways compression filter
    min_range = 10.0 if symbol == "NIFTY50" else max(0.5, current_price * 0.0005)
    if recent_range < min_range:
        return None

    # 1. ICT Unicorn (Breaker + FVG)
    unicorn = detect_unicorn_setup(symbol, bars, current_price, kill_zone, prior_high, prior_low)
    if unicorn:
        return unicorn

    c2_body = abs(c2.close - c2.open)
    c2_range = max(1e-9, c2.high - c2.low)
    impulsive = c2_body >= 0.45 * c2_range and c2_body > 0

    in_sb, sb_label = is_in_silver_bullet_window(symbol, now) if now is not None else (False, "")

    if impulsive:
        # 2 & 3. Bullish FVG: Silver Bullet (when in SB window) or Model 12 (Sweep + FVG)
        swept_low = min(c1.low, c2.low) <= prior_low
        bull_fvg = c1.high < c3.low and c2.close > c2.open
        if swept_low and bull_fvg and current_price >= c1.high:
            sl_price = round(min(c1.low, c2.low) - _structural_sl_buffer(symbol, current_price, bars), 2)
            model_name = "ICT Silver Bullet (Time-Window FVG)" if in_sb else "ICT Model 12 (Sweep + FVG)"
            kz_tag = sb_label if in_sb else kill_zone
            return _build_setup_result(
                symbol,
                model_name,
                True,
                current_price,
                sl_price,
                bars,
                kz_tag,
                f"Swept low {prior_low:.2f} -> impulsive displacement -> Bullish FVG [{c1.high:.2f}, {c3.low:.2f}]",
            )

        # 2 & 3. Bearish FVG: Silver Bullet (when in SB window) or Model 13 (Sweep + FVG)
        swept_high = max(c1.high, c2.high) >= prior_high
        bear_fvg = c1.low > c3.high and c2.close < c2.open
        if swept_high and bear_fvg and current_price <= c1.low:
            sl_price = round(max(c1.high, c2.high) + _structural_sl_buffer(symbol, current_price, bars), 2)
            model_name = "ICT Silver Bullet (Time-Window FVG)" if in_sb else "ICT Model 13 (Sweep + FVG)"
            kz_tag = sb_label if in_sb else kill_zone
            return _build_setup_result(
                symbol,
                model_name,
                False,
                current_price,
                sl_price,
                bars,
                kz_tag,
                f"Swept high {prior_high:.2f} -> impulsive displacement -> Bearish FVG [{c3.high:.2f}, {c1.low:.2f}]",
            )

    # 4. ICT Model 11 (Sweep + MSS) / CRT / confirmed IFVG
    amd_phase, _, _ = classify_amd_phase(bars)
    crt_status, crt_setup = detect_crt_setup(symbol, bars, current_price, kill_zone)
    ifvg_setup = detect_ifvg_setup(symbol, bars, current_price, kill_zone, crt_status=crt_status)
    m11_setup = detect_model11_mss_setup(symbol, bars, current_price, kill_zone, prior_high, prior_low)

    chosen = m11_setup or crt_setup or (
        ifvg_setup if (amd_phase != "ACCUMULATION" or crt_status != "INSIDE_RANGE" or recent_range >= 1.5 * min_range) else None
    )
    if chosen:
        chosen.setdefault("setup_tag", "ICT_AMD")
        chosen["amd_phase"] = amd_phase
        chosen.setdefault("crt_status", crt_status)
        chosen.setdefault("ifvg_active", bool(ifvg_setup))
    return chosen


def resolve_telegram_chat_ids() -> List[str]:
    """Collect deduplicated target chat IDs from TELEGRAM_CHAT_ID, TELEGRAM_BROADCAST_CHAT_ID, and TELEGRAM_CHAT_IDS."""
    raw_sources = [
        os.environ.get("TELEGRAM_CHAT_ID", ""),
        os.environ.get("TELEGRAM_BROADCAST_CHAT_ID", ""),
        os.environ.get("TELEGRAM_CHAT_IDS", ""),
    ]
    seen: set[str] = set()
    result: List[str] = []
    for source in raw_sources:
        for part in source.split(","):
            cid = part.strip()
            if cid and cid not in seen:
                seen.add(cid)
                result.append(cid)
    return result


def html_to_whatsapp_text(html_text: str) -> str:
    """Convert Telegram HTML formatting to clean WhatsApp markdown without raw HTML tags."""
    text = re.sub(r"<\s*b\s*>(.*?)<\s*/\s*b\s*>", r"*\1*", html_text, flags=re.IGNORECASE | re.DOTALL)
    text = re.sub(r"<[^>]+>", "", text)
    return text.strip()


def format_dual_alert(
    event_type: str,
    trade: PaperTrade,
    spot_price: float = 0.0,
    next_risk_pct: Optional[float] = None,
) -> tuple[str, str]:
    """Return (telegram_html, whatsapp_markdown) for a paper-trade lifecycle event."""
    ts_ist = now_ist().strftime("%Y-%m-%d %H:%M:%S IST")
    setup_label = f" [{trade.setup_tag}]" if trade.setup_tag else ""
    instrument = trade.option_symbol or f"{trade.symbol} {trade.direction}"

    if trade.option_symbol:
        lots = trade.lots or 1
        lot_sz = trade.lot_size or NIFTY_LOT_SIZE
        qty_label = f"{lots}L ({int(trade.quantity)} qty @ {lot_sz}/lot)"
        px_prefix = "₹"
    else:
        qty_label = f"{trade.quantity}"
        px_prefix = ""

    spot_str = f"{spot_price:.2f}" if spot_price > 0 else (f"{trade.index_entry_price:.2f}" if trade.index_entry_price else "N/A")

    if event_type in ("NEW_OPTION", "NEW_FVG"):
        header = f"NEW OPTION SIGNAL{setup_label}" if event_type == "NEW_OPTION" else f"NEW ICT FVG{setup_label}"
        tg = (
            f"⚡ <b>[ICT PAPER] {header}</b>\n"
            f"Instrument: <b>{instrument}</b> | Qty: {qty_label}\n"
            f"Model: {trade.model}\n"
            f"Live Spot: {spot_str} | Entry: {px_prefix}{trade.entry_price:.2f}\n"
            f"SL: {px_prefix}{trade.sl_price:.2f} | TP: {px_prefix}{trade.tp_price:.2f} | Risk: {trade.risk_pct:.2f}%\n"
            f"Time: {ts_ist}"
        )
    elif event_type == "NEW_SCREENER_1M":
        tp1_str = f"{trade.tp1_price:.2f}" if trade.tp1_price is not None else "—"
        tg = (
            f"📊 <b>[SCREENER 1M PAPER] {trade.symbol} {trade.direction}</b>\n"
            f"Bucket: {trade.bucket or trade.kill_zone} | Qty: {qty_label}\n"
            f"Entry: {trade.entry_price:.2f} | SL: {trade.sl_price:.2f}\n"
            f"TP1 (1.5R): {tp1_str} | TP2 (2.5R): {trade.tp_price:.2f}\n"
            f"Risk: {trade.risk_pct:.2f}% | Time: {ts_ist}"
        )
    elif event_type == "BE_SHIFT":
        tg = (
            f"🛡️ <b>[ICT PAPER] BE SHIFT{setup_label}</b>\n"
            f"Instrument: <b>{instrument}</b> | Qty: {qty_label}\n"
            f"Model: {trade.model}\n"
            f"Live Spot: {spot_str} | Entry/BE SL: {px_prefix}{trade.entry_price:.2f}\n"
            f"TP: {px_prefix}{trade.tp_price:.2f} | Risk: {trade.risk_pct:.2f}%\n"
            f"Time: {ts_ist}"
        )
    else:
        icon = "✅" if trade.pnl >= 0 else "❌"
        risk_out = next_risk_pct if next_risk_pct is not None else trade.risk_pct
        tg = (
            f"{icon} <b>[ICT PAPER] {event_type}{setup_label}</b>\n"
            f"Instrument: <b>{instrument}</b> | Qty: {qty_label}\n"
            f"Model: {trade.model}\n"
            f"Exit: {px_prefix}{(trade.exit_price or trade.entry_price):.2f} | PnL: {trade.pnl:+.2f}\n"
            f"Next Risk: {risk_out:.2f}% | Time: {ts_ist}"
        )

    return tg, html_to_whatsapp_text(tg)


class TelegramNotifier:
    def __init__(self) -> None:
        self.token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
        self.chat_ids = resolve_telegram_chat_ids()
        self.enabled = os.environ.get("TELEGRAM_ENABLED", "true").lower() in ("1", "true", "yes")

    async def send(self, text: str) -> None:
        if not self.enabled or not self.token or not self.chat_ids:
            return
        url = f"https://api.telegram.org/bot{self.token}/sendMessage"
        try:
            async with httpx.AsyncClient(timeout=8.0) as client:
                for chat_id in self.chat_ids:
                    try:
                        await client.post(url, json={"chat_id": chat_id, "text": text, "parse_mode": "HTML"})
                    except Exception as exc:
                        logger.warning("Telegram alert dispatch failed for a target chat: %s", type(exc).__name__)
        except Exception as exc:
            logger.warning("Telegram client initialization failed: %s", type(exc).__name__)


class WhatsAppGroupNotifier:
    def __init__(self) -> None:
        self.enabled = os.environ.get("WHATSAPP_GROUP_ENABLED", "false").lower() in ("1", "true", "yes")
        self.webhook_url = os.environ.get("WHATSAPP_GROUP_WEBHOOK_URL", "").strip()
        self.group_jid = os.environ.get("WHATSAPP_GROUP_JID", "").strip()

    async def send(self, text: str) -> None:
        if not self.enabled or not self.webhook_url or not self.group_jid:
            return
        try:
            async with httpx.AsyncClient(timeout=5.0) as client:
                await client.post(
                    self.webhook_url,
                    json={"groupJid": self.group_jid, "message": text},
                )
        except Exception as exc:
            logger.warning("WhatsApp group alert dispatch failed: %s", type(exc).__name__)


class GoldFeedAdapter:
    """Adapter slot for XAU/MCX data; defaults to 24/7 Binance PAXGUSDT spot-gold proxy."""

    WS_URL = "wss://stream.binance.com:9443/ws/paxgusdt@kline_1m"
    SYMBOL = "GOLD"


class IctPaperEngine:
    def __init__(
        self,
        db_path: Optional[str] = None,
        initial_balance: float = 100_000.0,
        max_hold_minutes: Optional[int] = None,
        notional_fee_bps: Optional[float] = None,
        rollover_bps_8h: Optional[float] = None,
        reentry_cooldown_minutes: Optional[int] = None,
        no_entry_after_ist: Optional[str] = None,
        square_off_time_ist: Optional[str] = None,
    ) -> None:
        self.db_path = db_path or os.environ.get("ICT_PAPER_DB_PATH", "data/ict_paper.db")
        Path(self.db_path).parent.mkdir(parents=True, exist_ok=True)
        self.initial_balance = initial_balance
        self.realized_balance = initial_balance
        self.base_risk_pct = 1.0
        self.current_risk_pct = 1.0
        self.risk_cut_active = False
        self.loss_to_recover = 0.0
        self.recovered_amount = 0.0
        self.consecutive_wins = 0
        self.max_hold_minutes = max_hold_minutes if max_hold_minutes is not None else _env_int("PAPER_MAX_HOLD_MINUTES", DEFAULT_MAX_HOLD_MINUTES)
        self.no_entry_after_ist = (no_entry_after_ist or os.environ.get("PAPER_NO_ENTRY_AFTER_IST") or DEFAULT_NO_ENTRY_AFTER_IST).strip()
        self.square_off_time_ist = (square_off_time_ist or os.environ.get("PAPER_SQUARE_OFF_TIME_IST") or DEFAULT_SQUARE_OFF_TIME_IST).strip()
        self.notional_fee_bps = notional_fee_bps if notional_fee_bps is not None else _env_float("PAPER_NOTIONAL_FEE_BPS", DEFAULT_NOTIONAL_FEE_BPS)
        self.rollover_bps_8h = rollover_bps_8h if rollover_bps_8h is not None else _env_float("PAPER_HOLDING_ROLLOVER_BPS_8H", DEFAULT_HOLDING_ROLLOVER_BPS_8H)
        self.reentry_cooldown_minutes = (
            reentry_cooldown_minutes
            if reentry_cooldown_minutes is not None
            else _env_int("PAPER_REENTRY_COOLDOWN_MINUTES", DEFAULT_REENTRY_COOLDOWN_MINUTES)
        )

        self.candles_1m: Dict[str, List[Candle]] = {s: [] for s in ASSETS}
        self.candles_5m: Dict[str, List[Candle]] = {s: [] for s in ASSETS}
        self._bar_counter: Dict[str, int] = {s: 0 for s in ASSETS}
        self._last_bar_time_ms: Dict[str, Optional[int]] = {s: None for s in ASSETS}
        self.prices: Dict[str, float] = {s: 0.0 for s in ASSETS}
        self.last_price_at: Dict[str, float] = {}
        self.feed_status: Dict[str, str] = {s: "INITIALIZING" for s in ASSETS}
        self.last_gated_reason: Dict[str, Optional[str]] = {s: None for s in ASSETS}
        self._nearest_expiry_cache: tuple[float, Optional[str]] = (0.0, None)
        self._option_chain_cache: tuple[float, str, List[Dict[str, Any]]] = (0.0, "", [])
        self.trades: List[PaperTrade] = []
        self.equity_history: List[Dict[str, Any]] = []
        self.listeners: List[asyncio.Queue[str]] = []
        self.notifier = TelegramNotifier()
        self.whatsapp_notifier = WhatsAppGroupNotifier()
        self._sent_alert_keys: set[str] = set()
        self._lock = asyncio.Lock()
        self._running = False
        self._tasks: List[asyncio.Task[Any]] = []

        self._init_db()
        self._load_state()

    def _conn(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_db(self) -> None:
        with self._conn() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS account_state (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    initial_balance REAL NOT NULL,
                    realized_balance REAL NOT NULL,
                    current_risk_pct REAL NOT NULL,
                    risk_cut_active INTEGER NOT NULL,
                    loss_to_recover REAL NOT NULL,
                    recovered_amount REAL NOT NULL,
                    consecutive_wins INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS trades (
                    id TEXT PRIMARY KEY,
                    symbol TEXT NOT NULL,
                    model TEXT NOT NULL,
                    direction TEXT NOT NULL,
                    entry_price REAL NOT NULL,
                    sl_price REAL NOT NULL,
                    initial_sl_price REAL NOT NULL,
                    tp_price REAL NOT NULL,
                    risk_pct REAL NOT NULL,
                    risk_amount REAL NOT NULL,
                    quantity REAL NOT NULL,
                    status TEXT NOT NULL,
                    be_moved INTEGER NOT NULL,
                    exit_price REAL,
                    exit_reason TEXT,
                    pnl REAL NOT NULL,
                    kill_zone TEXT NOT NULL,
                    rationale TEXT NOT NULL,
                    opened_at TEXT NOT NULL,
                    closed_at TEXT,
                    option_symbol TEXT,
                    option_type TEXT,
                    strike INTEGER,
                    delta REAL,
                    index_atr REAL,
                    index_sl_points REAL,
                    option_entry REAL,
                    option_sl REAL,
                    option_tp REAL,
                    lots INTEGER,
                    lot_size INTEGER,
                    index_entry_price REAL,
                    setup_tag TEXT,
                    amd_phase TEXT,
                    crt_status TEXT,
                    ifvg_active INTEGER,
                    strategy TEXT,
                    bucket TEXT,
                    tp1_price REAL,
                    trail_mode TEXT,
                    entry_bar_index INTEGER,
                    exit_bar_index INTEGER,
                    entry_bar_time_ms INTEGER,
                    exit_bar_time_ms INTEGER,
                    risk_reason TEXT,
                    kz_enforced INTEGER
                );
                CREATE TABLE IF NOT EXISTS equity_history (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT,
                    timestamp TEXT NOT NULL,
                    equity REAL NOT NULL,
                    realized_balance REAL NOT NULL
                );
                """
            )
            for col_def in (
                "option_symbol TEXT",
                "option_type TEXT",
                "strike INTEGER",
                "delta REAL",
                "index_atr REAL",
                "index_sl_points REAL",
                "option_entry REAL",
                "option_sl REAL",
                "option_tp REAL",
                "lots INTEGER",
                "lot_size INTEGER",
                "index_entry_price REAL",
                "setup_tag TEXT",
                "amd_phase TEXT",
                "crt_status TEXT",
                "ifvg_active INTEGER",
                "strategy TEXT",
                "bucket TEXT",
                "tp1_price REAL",
                "trail_mode TEXT",
                "entry_bar_index INTEGER",
                "exit_bar_index INTEGER",
                "entry_bar_time_ms INTEGER",
                "exit_bar_time_ms INTEGER",
                "risk_reason TEXT",
                "kz_enforced INTEGER",
            ):
                try:
                    conn.execute(f"ALTER TABLE trades ADD COLUMN {col_def}")
                except sqlite3.OperationalError:
                    pass

    def _load_state(self) -> None:
        with self._conn() as conn:
            row = conn.execute("SELECT * FROM account_state WHERE id = 1").fetchone()
            if row:
                self.initial_balance = float(row["initial_balance"])
                self.realized_balance = float(row["realized_balance"])
                self.current_risk_pct = float(row["current_risk_pct"])
                self.risk_cut_active = bool(row["risk_cut_active"])
                self.loss_to_recover = float(row["loss_to_recover"])
                self.recovered_amount = float(row["recovered_amount"])
                self.consecutive_wins = int(row["consecutive_wins"])
            else:
                self._save_account_locked(conn)
                conn.execute(
                    "INSERT INTO equity_history (timestamp, equity, realized_balance) VALUES (?, ?, ?)",
                    (now_ist().isoformat(), self.realized_balance, self.realized_balance),
                )

            trade_rows = conn.execute("SELECT * FROM trades ORDER BY opened_at DESC LIMIT 200").fetchall()
            self.trades = [
                PaperTrade(
                    id=r["id"],
                    symbol=r["symbol"],
                    model=r["model"],
                    direction=r["direction"],
                    entry_price=float(r["entry_price"]),
                    sl_price=float(r["sl_price"]),
                    initial_sl_price=float(r["initial_sl_price"]),
                    tp_price=float(r["tp_price"]),
                    risk_pct=float(r["risk_pct"]),
                    risk_amount=float(r["risk_amount"]),
                    quantity=float(r["quantity"]),
                    status=r["status"],
                    be_moved=bool(r["be_moved"]),
                    exit_price=float(r["exit_price"]) if r["exit_price"] is not None else None,
                    exit_reason=r["exit_reason"],
                    pnl=float(r["pnl"]),
                    kill_zone=r["kill_zone"],
                    rationale=r["rationale"],
                    opened_at=r["opened_at"],
                    closed_at=r["closed_at"],
                    option_symbol=r["option_symbol"],
                    option_type=r["option_type"],
                    strike=int(r["strike"]) if r["strike"] is not None else None,
                    delta=float(r["delta"]) if r["delta"] is not None else None,
                    index_atr=float(r["index_atr"]) if r["index_atr"] is not None else None,
                    index_sl_points=float(r["index_sl_points"]) if r["index_sl_points"] is not None else None,
                    option_entry=float(r["option_entry"]) if r["option_entry"] is not None else None,
                    option_sl=float(r["option_sl"]) if r["option_sl"] is not None else None,
                    option_tp=float(r["option_tp"]) if r["option_tp"] is not None else None,
                    lots=int(r["lots"]) if r["lots"] is not None else None,
                    lot_size=int(r["lot_size"]) if r["lot_size"] is not None else None,
                    index_entry_price=float(r["index_entry_price"]) if r["index_entry_price"] is not None else None,
                    setup_tag=r["setup_tag"] if "setup_tag" in r.keys() else None,
                    amd_phase=r["amd_phase"] if "amd_phase" in r.keys() else None,
                    crt_status=r["crt_status"] if "crt_status" in r.keys() else None,
                    ifvg_active=bool(r["ifvg_active"]) if "ifvg_active" in r.keys() and r["ifvg_active"] is not None else False,
                    strategy=(r["strategy"] if "strategy" in r.keys() and r["strategy"] else "ICT"),
                    bucket=r["bucket"] if "bucket" in r.keys() else None,
                    tp1_price=float(r["tp1_price"]) if "tp1_price" in r.keys() and r["tp1_price"] is not None else None,
                    trail_mode=r["trail_mode"] if "trail_mode" in r.keys() else None,
                    entry_bar_index=int(r["entry_bar_index"]) if "entry_bar_index" in r.keys() and r["entry_bar_index"] is not None else None,
                    exit_bar_index=int(r["exit_bar_index"]) if "exit_bar_index" in r.keys() and r["exit_bar_index"] is not None else None,
                    entry_bar_time_ms=int(r["entry_bar_time_ms"]) if "entry_bar_time_ms" in r.keys() and r["entry_bar_time_ms"] is not None else None,
                    exit_bar_time_ms=int(r["exit_bar_time_ms"]) if "exit_bar_time_ms" in r.keys() and r["exit_bar_time_ms"] is not None else None,
                    risk_reason=r["risk_reason"] if "risk_reason" in r.keys() else None,
                    kz_enforced=bool(r["kz_enforced"]) if "kz_enforced" in r.keys() and r["kz_enforced"] is not None else True,
                )
                for r in trade_rows
            ]
            eq_rows = conn.execute(
                "SELECT timestamp, equity, realized_balance FROM equity_history ORDER BY seq DESC LIMIT 240"
            ).fetchall()
            self.equity_history = [
                {"timestamp": r["timestamp"], "equity": float(r["equity"]), "realizedBalance": float(r["realized_balance"])}
                for r in reversed(eq_rows)
            ]

    def _save_account_locked(self, conn: sqlite3.Connection) -> None:
        conn.execute(
            """
            INSERT INTO account_state (id, initial_balance, realized_balance, current_risk_pct, risk_cut_active, loss_to_recover, recovered_amount, consecutive_wins)
            VALUES (1, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              realized_balance=excluded.realized_balance,
              current_risk_pct=excluded.current_risk_pct,
              risk_cut_active=excluded.risk_cut_active,
              loss_to_recover=excluded.loss_to_recover,
              recovered_amount=excluded.recovered_amount,
              consecutive_wins=excluded.consecutive_wins
            """,
            (
                self.initial_balance,
                self.realized_balance,
                self.current_risk_pct,
                int(self.risk_cut_active),
                self.loss_to_recover,
                self.recovered_amount,
                self.consecutive_wins,
            ),
        )

    def _upsert_trade(self, t: PaperTrade) -> None:
        with self._conn() as conn:
            conn.execute(
                """
                INSERT INTO trades (id, symbol, model, direction, entry_price, sl_price, initial_sl_price, tp_price, risk_pct, risk_amount, quantity, status, be_moved, exit_price, exit_reason, pnl, kill_zone, rationale, opened_at, closed_at, option_symbol, option_type, strike, delta, index_atr, index_sl_points, option_entry, option_sl, option_tp, lots, lot_size, index_entry_price, setup_tag, amd_phase, crt_status, ifvg_active, strategy, bucket, tp1_price, trail_mode, entry_bar_index, exit_bar_index, entry_bar_time_ms, exit_bar_time_ms, risk_reason, kz_enforced)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                  sl_price=excluded.sl_price,
                  option_sl=excluded.option_sl,
                  status=excluded.status,
                  be_moved=excluded.be_moved,
                  exit_price=excluded.exit_price,
                  exit_reason=excluded.exit_reason,
                  pnl=excluded.pnl,
                  closed_at=excluded.closed_at,
                  rationale=excluded.rationale,
                  tp1_price=excluded.tp1_price,
                  trail_mode=excluded.trail_mode,
                  exit_bar_index=excluded.exit_bar_index,
                  exit_bar_time_ms=excluded.exit_bar_time_ms,
                  risk_reason=excluded.risk_reason,
                  kz_enforced=excluded.kz_enforced
                """,
                (
                    t.id, t.symbol, t.model, t.direction, t.entry_price, t.sl_price,
                    t.initial_sl_price, t.tp_price, t.risk_pct, t.risk_amount, t.quantity,
                    t.status, int(t.be_moved), t.exit_price, t.exit_reason, t.pnl,
                    t.kill_zone, t.rationale, t.opened_at, t.closed_at,
                    t.option_symbol, t.option_type, t.strike, t.delta, t.index_atr,
                    t.index_sl_points, t.option_entry, t.option_sl, t.option_tp,
                    t.lots, t.lot_size, t.index_entry_price,
                    t.setup_tag, t.amd_phase, t.crt_status, int(t.ifvg_active),
                    t.strategy, t.bucket, t.tp1_price, t.trail_mode,
                    t.entry_bar_index, t.exit_bar_index, t.entry_bar_time_ms, t.exit_bar_time_ms,
                    t.risk_reason, int(t.kz_enforced),
                ),
            )
            if t.strategy == "ICT":
                self._save_account_locked(conn)
                if t.status == "CLOSED":
                    eq = self.realized_balance + self.floating_pnl()
                    point = {"timestamp": t.closed_at or now_ist().isoformat(), "equity": round(eq, 2), "realizedBalance": round(self.realized_balance, 2)}
                    conn.execute(
                        "INSERT INTO equity_history (timestamp, equity, realized_balance) VALUES (?, ?, ?)",
                        (point["timestamp"], point["equity"], point["realizedBalance"]),
                    )
                    self.equity_history = (self.equity_history + [point])[-240:]

    def floating_pnl(self) -> float:
        total = 0.0
        for t in self.trades:
            if t.status != "OPEN" or t.strategy != "ICT":
                continue
            if t.symbol == "NIFTY50" and t.option_entry is not None:
                total += t.pnl
            else:
                px = self.prices.get(t.symbol) or t.entry_price
                diff = (px - t.entry_price) if t.direction == "LONG" else (t.entry_price - px)
                total += diff * t.quantity
        return round(total, 2)

    def apply_risk_governor(self, pnl: float) -> None:
        """
        ICT 50% Risk-Cut Rule:
        - Start at 1.0%.
        - After full SL (pnl < 0) or 5 consecutive wins -> cut risk to 0.5%.
        - Restore 1.0% only after recovering 50% of the loss.
        """
        if pnl < 0:
            self.consecutive_wins = 0
            self.risk_cut_active = True
            self.current_risk_pct = 0.5
            self.loss_to_recover += abs(pnl)
        elif pnl > 0:
            self.consecutive_wins += 1
            if self.risk_cut_active:
                if self.loss_to_recover > 0:
                    self.recovered_amount += pnl
                    if self.recovered_amount >= 0.5 * self.loss_to_recover:
                        self.risk_cut_active = False
                        self.current_risk_pct = self.base_risk_pct
                        self.loss_to_recover = 0.0
                        self.recovered_amount = 0.0
                elif self.consecutive_wins == 1:
                    self.risk_cut_active = False
                    self.current_risk_pct = self.base_risk_pct
            if self.consecutive_wins >= 5:
                self.risk_cut_active = True
                self.current_risk_pct = 0.5

    def _enqueue_alert(
        self,
        alerts: List[tuple[str, str]],
        event_type: str,
        trade: PaperTrade,
        spot_price: float = 0.0,
        next_risk_pct: Optional[float] = None,
    ) -> None:
        dedup_key = f"{event_type}:{trade.id}"
        if dedup_key in self._sent_alert_keys:
            return
        self._sent_alert_keys.add(dedup_key)
        if len(self._sent_alert_keys) > 2000:
            self._sent_alert_keys.clear()
        alerts.append(format_dual_alert(event_type, trade, spot_price, next_risk_pct))

    def _evaluate_max_hold_reason(self, trade: PaperTrade, tick_dt: datetime) -> Optional[str]:
        if trade.status != "OPEN":
            return None
        ist_dt = _as_ist(tick_dt)
        is_nse_session_trade = trade.symbol == "NIFTY50" or (trade.bucket or "").upper() in ("INDEX", "F&O")
        try:
            opened_dt = _as_ist(datetime.fromisoformat(trade.opened_at))
        except Exception:
            opened_dt = ist_dt
        deadline = compute_effective_exit_at_ist(
            opened_dt,
            self.max_hold_minutes,
            self.square_off_time_ist,
            is_nse_session=is_nse_session_trade,
        )
        if ist_dt >= deadline:
            sq_h, sq_m = parse_hhmm_ist(self.square_off_time_ist, (15, 25))
            if is_nse_session_trade and ist_dt.weekday() < 5 and (ist_dt.hour * 60 + ist_dt.minute) >= (sq_h * 60 + sq_m):
                return "SESSION_EXIT"
            return "TIME_EXIT"
        return None

    def _close_trade_by_policy_locked(
        self,
        idx: int,
        reason: str,
        tick_dt: datetime,
        alerts: List[tuple[str, str]],
        override_mark_price: Optional[float] = None,
    ) -> None:
        t = self.trades[idx]
        is_long = t.direction == "LONG"
        if override_mark_price is not None:
            exit_px = round(float(override_mark_price), 4)
            diff = (exit_px - t.entry_price) if is_long else (t.entry_price - exit_px)
            pnl = round(diff * t.quantity, 2)
        elif t.symbol in ("GOLD", "BTCUSDT") and self.prices.get(t.symbol, 0.0) > 0:
            exit_px = round(float(self.prices[t.symbol]), 4)
            diff = (exit_px - t.entry_price) if is_long else (t.entry_price - exit_px)
            pnl = round(diff * t.quantity, 2)
        else:
            qty = max(1.0, float(t.quantity or 1.0))
            unit_move = (t.pnl / qty) if is_long else (-t.pnl / qty)
            exit_px = round(max(0.05, t.entry_price + unit_move), 4)
            pnl = round(t.pnl, 2)

        hold_mins = compute_hold_minutes(t.opened_at, None, tick_dt)
        t.status = "CLOSED"
        t.exit_price = exit_px
        t.exit_reason = reason
        t.pnl = pnl
        t.closed_at = _as_ist(tick_dt).isoformat()
        if reason not in t.rationale:
            t.rationale = f"{t.rationale} | Auto-closed ({reason} @ {hold_mins}m)"
        if t.strategy == "ICT":
            self.realized_balance = round(self.realized_balance + pnl, 2)
            self.apply_risk_governor(pnl)
            self._enqueue_alert(
                alerts,
                reason,
                t,
                spot_price=self.prices.get(t.symbol, 0.0),
                next_risk_pct=self.current_risk_pct,
            )
        self._upsert_trade(t)
        self.trades[idx] = t

    async def enforce_max_hold_policy(self, now: Optional[datetime] = None) -> int:
        """Close any stale OPEN trades exceeding max_hold_minutes or NSE 15:25 IST session close."""
        tick_dt = _as_ist(now)
        alerts: List[tuple[str, str]] = []
        closed_count = 0
        async with self._lock:
            for idx, t in enumerate(self.trades):
                if t.status != "OPEN":
                    continue
                reason = self._evaluate_max_hold_reason(t, tick_dt)
                if reason:
                    self._close_trade_by_policy_locked(idx, reason, tick_dt, alerts)
                    closed_count += 1
        for tg_msg, wa_msg in alerts:
            await self.notifier.send(tg_msg)
            await self.whatsapp_notifier.send(wa_msg)
        if closed_count > 0:
            await self._broadcast()
        return closed_count

    async def _run_max_hold_watchdog(self) -> None:
        while self._running:
            try:
                await asyncio.sleep(60.0)
                if self._running:
                    await self.enforce_max_hold_policy()
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.warning("Max-hold watchdog iteration error: %s", type(exc).__name__)

    def _cooldown_remaining_minutes(
        self,
        symbol: str,
        model: str,
        direction: str,
        tick_dt: datetime,
    ) -> int:
        if self.reentry_cooldown_minutes <= 0:
            return 0
        now_ist_dt = _as_ist(tick_dt)
        for t in self.trades:
            if t.strategy != "ICT" or t.symbol != symbol or t.direction != direction or t.model != model:
                continue
            ref_iso = t.closed_at or t.opened_at
            try:
                ref_dt = _as_ist(datetime.fromisoformat(ref_iso))
            except Exception:
                continue
            elapsed_mins = (now_ist_dt - ref_dt).total_seconds() / 60.0
            if 0.0 <= elapsed_mins < float(self.reentry_cooldown_minutes):
                return max(1, math.ceil(float(self.reentry_cooldown_minutes) - elapsed_mins))
        return 0

    async def process_tick(
        self,
        symbol: str,
        price: float,
        candle: Optional[Candle] = None,
        now: Optional[datetime] = None,
        option_ltp: Optional[float] = None,
        option_delta: Optional[float] = None,
    ) -> None:
        alerts: List[tuple[str, str]] = []
        tick_dt = _as_ist(now)
        if symbol == "NIFTY50" and (
            price <= 0
            or self.feed_status.get("NIFTY50") == "MARKET_CLOSED"
            or not is_nse_market_open(tick_dt)
        ):
            return
        async with self._lock:
            self.prices[symbol] = price
            self.last_price_at[symbol] = time.time()
            current_bar_time_ms: Optional[int] = candle.time_ms if candle is not None else None
            if candle is not None:
                if self._last_bar_time_ms.get(symbol) != candle.time_ms:
                    self._bar_counter[symbol] = self._bar_counter.get(symbol, 0) + 1
                    self._last_bar_time_ms[symbol] = candle.time_ms
                c1 = self.candles_1m[symbol]
                if c1 and c1[-1].time_ms == candle.time_ms:
                    c1[-1] = candle
                else:
                    c1.append(candle)
                    if len(c1) > 120:
                        del c1[:-120]
                # Aggregate 5m bucket
                bucket_5m = (candle.time_ms // 300_000) * 300_000
                c5 = self.candles_5m[symbol]
                if c5 and c5[-1].time_ms == bucket_5m:
                    prev5 = c5[-1]
                    c5[-1] = Candle(
                        time_ms=bucket_5m,
                        open=prev5.open,
                        high=max(prev5.high, candle.high),
                        low=min(prev5.low, candle.low),
                        close=candle.close,
                        volume=prev5.volume + candle.volume,
                        closed=candle.closed and (candle.time_ms % 300_000 >= 240_000),
                    )
                else:
                    c5.append(Candle(bucket_5m, candle.open, candle.high, candle.low, candle.close, candle.volume, False))
                    if len(c5) > 60:
                        del c5[:-60]
            current_bar_index = self._bar_counter.get(symbol, 0)

            # 1. Manage OPEN trades for symbol (ICT strategy lane only)
            for idx, t in enumerate(self.trades):
                if t.symbol != symbol or t.status != "OPEN" or t.strategy != "ICT":
                    continue
                if t.symbol == "NIFTY50" and t.option_entry is not None:
                    if option_ltp is not None:
                        eval_px = float(option_ltp)
                    else:
                        signed_delta = abs(t.delta or 0.50) * (1.0 if t.option_type == "CE" else -1.0)
                        base_spot = t.index_entry_price if t.index_entry_price is not None else price
                        eval_px = max(0.5, round(t.option_entry + (price - base_spot) * signed_delta, 2))
                    bar_low = eval_px
                    bar_high = eval_px
                else:
                    eval_px = price
                    bar_low = min(eval_px, candle.low) if candle is not None else eval_px
                    bar_high = max(eval_px, candle.high) if candle is not None else eval_px

                is_long = t.direction == "LONG"
                target_dist = abs(t.tp_price - t.entry_price)
                fav_move = (eval_px - t.entry_price) if is_long else (t.entry_price - eval_px)

                # Rule 1: Never exit on the entry candle (entryBarIndex < exitBarIndex).
                same_entry_bar = (
                    (t.entry_bar_index is not None and current_bar_index <= t.entry_bar_index)
                    or (
                        t.entry_bar_time_ms is not None
                        and current_bar_time_ms is not None
                        and current_bar_time_ms <= t.entry_bar_time_ms
                    )
                )
                if same_entry_bar:
                    t.pnl = round(fav_move * t.quantity, 2)
                    continue

                # Break-even at 75% target distance
                if not t.be_moved and target_dist > 0 and fav_move >= 0.75 * target_dist:
                    t.be_moved = True
                    t.sl_price = t.entry_price
                    if t.option_sl is not None and t.option_entry is not None:
                        t.option_sl = t.option_entry
                    self._upsert_trade(t)
                    self._enqueue_alert(alerts, "BE_SHIFT", t, spot_price=price)

                hit_tp = bar_high >= t.tp_price if is_long else bar_low <= t.tp_price
                hit_sl = bar_low <= t.sl_price if is_long else bar_high >= t.sl_price

                # Conservative tie-break: if SL and TP both touch on the same bar, resolve to SL.
                if hit_sl or hit_tp:
                    resolved_sl = bool(hit_sl)
                    exit_px = t.sl_price if resolved_sl else t.tp_price
                    diff = (exit_px - t.entry_price) if is_long else (t.entry_price - exit_px)
                    pnl = round(diff * t.quantity, 2)
                    t.status = "CLOSED"
                    t.exit_price = exit_px
                    t.exit_reason = ("BE_EXIT" if t.be_moved else "SL_HIT") if resolved_sl else "TP_HIT"
                    t.exit_bar_index = current_bar_index
                    t.exit_bar_time_ms = current_bar_time_ms
                    t.pnl = pnl
                    t.closed_at = tick_dt.isoformat()
                    self.realized_balance = round(self.realized_balance + pnl, 2)
                    self.apply_risk_governor(pnl)
                    self._upsert_trade(t)
                    self.trades[idx] = t
                    self._enqueue_alert(
                        alerts,
                        t.exit_reason,
                        t,
                        spot_price=price,
                        next_risk_pct=self.current_risk_pct,
                    )
                else:
                    t.pnl = round(fav_move * t.quantity, 2)
                    policy_reason = self._evaluate_max_hold_reason(t, tick_dt)
                    if policy_reason:
                        t.exit_bar_index = current_bar_index
                        t.exit_bar_time_ms = current_bar_time_ms
                        self._close_trade_by_policy_locked(
                            idx,
                            policy_reason,
                            tick_dt,
                            alerts,
                            override_mark_price=eval_px,
                        )

            # 2. Check new FVG setup if no open ICT trade on symbol & in Kill Zone
            has_open = any(t.symbol == symbol and t.status == "OPEN" and t.strategy == "ICT" for t in self.trades)
            in_kz, kz_label = is_in_kill_zone(symbol, tick_dt)
            in_sb, sb_label = is_in_silver_bullet_window(symbol, tick_dt)
            blocked_by_cutoff = (
                symbol == "NIFTY50"
                and is_after_no_entry_after(tick_dt, self.no_entry_after_ist)
            )
            if blocked_by_cutoff and not has_open:
                self.last_gated_reason[symbol] = "NO_ENTRY_AFTER_CUTOFF"
            spot_is_fresh = (
                symbol != "NIFTY50"
                or (
                    price > 0
                    and (now is not None or (time.time() - self.last_price_at.get("NIFTY50", 0.0) <= NIFTY_STALE_MAX_SEC))
                )
            )
            if not has_open and not blocked_by_cutoff and (in_kz or in_sb) and spot_is_fresh:
                kz_enforced_flag = bool(in_kz)
                entry_risk_reason = "GOVERNOR_CUT" if self.risk_cut_active and abs(self.current_risk_pct - 0.5) < 0.01 else ("BASE_1PCT" if abs(self.current_risk_pct - 1.0) < 0.01 else None)
                setup = detect_ict_fvg_setup(
                    symbol,
                    self.candles_1m[symbol],
                    self.candles_5m[symbol],
                    price,
                    kz_label if in_kz else sb_label,
                    now=tick_dt,
                )
                if setup:
                    cooldown_rem = self._cooldown_remaining_minutes(
                        symbol,
                        str(setup["model"]),
                        str(setup["direction"]),
                        tick_dt,
                    )
                    if cooldown_rem > 0:
                        self.last_gated_reason[symbol] = f"COOLDOWN_{cooldown_rem}M"
                        setup = None
                if setup:
                    risk_amt = round(self.realized_balance * (self.current_risk_pct / 100.0), 2)
                    trade: Optional[PaperTrade] = None

                    if symbol == "NIFTY50":
                        live_quote: Optional[Dict[str, Any]] = None
                        if option_ltp is not None and option_ltp > 0:
                            opt_entry = round(float(option_ltp), 2)
                            delta = abs(float(option_delta)) if option_delta is not None else 0.50
                            opt_symbol = setup["option_symbol"]
                        else:
                            live_quote = await self.fetch_live_nifty_option_quote(setup["strike"], setup["option_type"])
                            if not live_quote or float(live_quote.get("ltp") or 0) <= 0:
                                self.last_gated_reason["NIFTY50"] = "OPTION_LTP_UNAVAILABLE"
                                opt_entry = 0.0
                            else:
                                self.last_gated_reason["NIFTY50"] = None
                                opt_entry = round(float(live_quote["ltp"]), 2)
                                delta = abs(float(live_quote.get("delta") or (option_delta if option_delta is not None else 0.50)))
                                opt_symbol = str(live_quote.get("option_symbol") or setup["option_symbol"])

                        if opt_entry > 0:
                            opt_sl_pts = round(setup["index_sl_points"] * delta, 2)
                            opt_sl = round(max(0.5, opt_entry - opt_sl_pts), 2)
                            opt_tp = round(opt_entry + (opt_sl_pts * 2.0), 2)
                            lot_size = NIFTY_LOT_SIZE
                            lots = math.floor((self.realized_balance * (self.current_risk_pct / 100.0)) / (max(0.01, opt_sl_pts) * lot_size))
                            if lots >= 1:
                                trade = PaperTrade(
                                    id=f"ict-{symbol}-{uuid.uuid4().hex[:8]}",
                                    symbol=symbol,
                                    model=setup["model"],
                                    direction="LONG",
                                    entry_price=opt_entry,
                                    sl_price=opt_sl,
                                    initial_sl_price=opt_sl,
                                    tp_price=opt_tp,
                                    risk_pct=self.current_risk_pct,
                                    risk_amount=round(lots * lot_size * opt_sl_pts, 2),
                                    quantity=float(lots * lot_size),
                                    status="OPEN",
                                    be_moved=False,
                                    exit_price=None,
                                    exit_reason=None,
                                    pnl=0.0,
                                    kill_zone=kz_label,
                                    rationale=setup["rationale"],
                                    opened_at=(now or now_ist()).isoformat(),
                                    closed_at=None,
                                    option_symbol=opt_symbol,
                                    option_type=setup["option_type"],
                                    strike=setup["strike"],
                                    delta=round(delta, 3),
                                    index_atr=setup["index_atr"],
                                    index_sl_points=setup["index_sl_points"],
                                    option_entry=opt_entry,
                                    option_sl=opt_sl,
                                    option_tp=opt_tp,
                                    lots=lots,
                                    lot_size=lot_size,
                                    index_entry_price=setup["entry_price"],
                                    setup_tag=setup.get("setup_tag"),
                                    amd_phase=setup.get("amd_phase"),
                                    crt_status=setup.get("crt_status"),
                                    ifvg_active=bool(setup.get("ifvg_active", False)),
                                    entry_bar_index=current_bar_index,
                                    entry_bar_time_ms=current_bar_time_ms,
                                    risk_reason=entry_risk_reason,
                                    kz_enforced=kz_enforced_flag,
                                )
                                self._enqueue_alert(alerts, "NEW_OPTION", trade, spot_price=price)
                    else:
                        sl_dist = max(0.01, abs(setup["entry_price"] - setup["sl_price"]))
                        qty = round(risk_amt / sl_dist, 4)
                        trade = PaperTrade(
                            id=f"ict-{symbol}-{uuid.uuid4().hex[:8]}",
                            symbol=symbol,
                            model=setup["model"],
                            direction=setup["direction"],
                            entry_price=setup["entry_price"],
                            sl_price=setup["sl_price"],
                            initial_sl_price=setup["sl_price"],
                            tp_price=setup["tp_price"],
                            risk_pct=self.current_risk_pct,
                            risk_amount=risk_amt,
                            quantity=qty,
                            status="OPEN",
                            be_moved=False,
                            exit_price=None,
                            exit_reason=None,
                            pnl=0.0,
                            kill_zone=kz_label,
                            rationale=setup["rationale"],
                            opened_at=(now or now_ist()).isoformat(),
                            closed_at=None,
                            setup_tag=setup.get("setup_tag"),
                            amd_phase=setup.get("amd_phase"),
                            crt_status=setup.get("crt_status"),
                            ifvg_active=bool(setup.get("ifvg_active", False)),
                            entry_bar_index=current_bar_index,
                            entry_bar_time_ms=current_bar_time_ms,
                            risk_reason=entry_risk_reason,
                            kz_enforced=kz_enforced_flag,
                        )
                        self._enqueue_alert(alerts, "NEW_FVG", trade, spot_price=price)

                    if trade is not None:
                        self.trades.insert(0, trade)
                        self.trades = self.trades[:200]
                        self._upsert_trade(trade)

        for tg_msg, wa_msg in alerts:
            await self.notifier.send(tg_msg)
            await self.whatsapp_notifier.send(wa_msg)
        await self._broadcast()

    async def sync_screener_trade(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """Upsert an isolated Screener 1m confirmed paper trade without touching ICT virtual equity."""
        trade_id = str(payload.get("tradeId") or "").strip()
        symbol = str(payload.get("symbol") or "").strip().upper()
        if not trade_id or not symbol:
            raise ValueError("tradeId and symbol are required")

        bucket = str(payload.get("bucket") or "").strip() or None
        if (bucket or "").upper() == "INDEX" or symbol in RAW_INDEX_SYMBOLS:
            return {"ok": False, "skipped": True, "reason": "RAW_INDEX_SPOT_BLOCKED"}

        dir_raw = str(payload.get("direction") or "").strip().upper()
        direction = "LONG" if dir_raw in ("LONG", "BULLISH", "BULLISH_REVERSAL", "CONFIRMED_BUY", "BUY") else "SHORT"
        entry_price = round(float(payload.get("entryPrice") or 0.0), 4)
        initial_sl = round(float(payload.get("initialSlPrice") or payload.get("slPrice") or entry_price), 4)
        active_sl = round(float(payload.get("slPrice") or initial_sl), 4)
        tp1_price = round(float(payload.get("tp1Price") or 0.0), 4) if payload.get("tp1Price") is not None else None
        tp2_price = round(float(payload.get("tp2Price") or payload.get("tpPrice") or entry_price), 4)
        status_raw = str(payload.get("status") or "OPEN").strip().upper()
        status = "CLOSED" if status_raw == "CLOSED" else "OPEN"
        be_moved = bool(payload.get("beMoved") or payload.get("beTrailActive") or False)
        exit_price = round(float(payload["exitPrice"]), 4) if payload.get("exitPrice") is not None else None
        exit_reason = str(payload["exitReason"]) if payload.get("exitReason") else None
        live_px = float(payload["livePrice"]) if payload.get("livePrice") is not None else (exit_price if exit_price is not None else entry_price)

        trail_mode = str(payload.get("trailMode") or "1M_EMA_5_15").strip()
        opened_at = str(payload.get("openedAt") or now_ist().isoformat())
        closed_at = str(payload.get("closedAt") or now_ist().isoformat()) if status == "CLOSED" else None
        rationale = str(
            payload.get("rationale")
            or f"Screener 1m EMA (5/15/50) confirmed [{bucket or 'MULTI'}] · TP1={tp1_price or '—'} · TP2={tp2_price}"
        )

        alerts: List[tuple[str, str]] = []
        async with self._lock:
            existing_idx = next(
                (i for i, item in enumerate(self.trades) if item.id == trade_id and item.strategy == "SCREENER_1M"),
                None,
            )
            if existing_idx is not None:
                prev = self.trades[existing_idx]
                opened_at = prev.opened_at
                initial_sl = prev.initial_sl_price
                qty = prev.quantity
                risk_pct = prev.risk_pct if prev.risk_pct > 0 else round(self.current_risk_pct, 2)
                risk_amount = prev.risk_amount
                if payload.get("pnl") is not None:
                    pnl = round(float(payload["pnl"]), 2)
                else:
                    ref_px = exit_price if (status == "CLOSED" and exit_price is not None) else live_px
                    diff = (ref_px - prev.entry_price) if direction == "LONG" else (prev.entry_price - ref_px)
                    pnl = round(diff * qty, 2)
                trade = PaperTrade(
                    id=prev.id,
                    symbol=symbol,
                    model="SCREENER 1M EMA",
                    direction=direction,
                    entry_price=prev.entry_price,
                    sl_price=active_sl,
                    initial_sl_price=initial_sl,
                    tp_price=tp2_price,
                    risk_pct=risk_pct,
                    risk_amount=risk_amount,
                    quantity=qty,
                    status=status,
                    be_moved=be_moved or prev.be_moved,
                    exit_price=exit_price,
                    exit_reason=exit_reason,
                    pnl=pnl,
                    kill_zone=bucket or prev.kill_zone,
                    rationale=rationale,
                    opened_at=opened_at,
                    closed_at=closed_at,
                    setup_tag="SCREENER_1M",
                    strategy="SCREENER_1M",
                    bucket=bucket or prev.bucket,
                    tp1_price=tp1_price if tp1_price is not None else prev.tp1_price,
                    trail_mode=trail_mode,
                )
                self.trades[existing_idx] = trade
            else:
                risk_pct = round(float(payload.get("riskPct") or self.current_risk_pct), 2)
                sl_dist = max(abs(entry_price - initial_sl), entry_price * 0.001, 0.01)
                risk_budget = max(100.0, round(self.realized_balance * (risk_pct / 100.0), 2))
                if (bucket or "").upper() in ("F&O", "EQUITY", ""):
                    qty = float(max(1, math.floor(risk_budget / sl_dist)))
                else:
                    qty = round(max(0.0001, risk_budget / sl_dist), 4)
                risk_amount = round(sl_dist * qty, 2)
                if payload.get("pnl") is not None:
                    pnl = round(float(payload["pnl"]), 2)
                else:
                    ref_px = exit_price if (status == "CLOSED" and exit_price is not None) else live_px
                    diff = (ref_px - entry_price) if direction == "LONG" else (entry_price - ref_px)
                    pnl = round(diff * qty, 2)
                trade = PaperTrade(
                    id=trade_id,
                    symbol=symbol,
                    model="SCREENER 1M EMA",
                    direction=direction,
                    entry_price=entry_price,
                    sl_price=active_sl,
                    initial_sl_price=initial_sl,
                    tp_price=tp2_price,
                    risk_pct=risk_pct,
                    risk_amount=risk_amount,
                    quantity=qty,
                    status=status,
                    be_moved=be_moved,
                    exit_price=exit_price,
                    exit_reason=exit_reason,
                    pnl=pnl,
                    kill_zone=bucket or "INTRADAY",
                    rationale=rationale,
                    opened_at=opened_at,
                    closed_at=closed_at,
                    setup_tag="SCREENER_1M",
                    strategy="SCREENER_1M",
                    bucket=bucket,
                    tp1_price=tp1_price,
                    trail_mode=trail_mode,
                    risk_reason=("GOVERNOR_CUT" if abs(risk_pct - 0.5) < 0.01 and self.risk_cut_active else ("BASE_1PCT" if abs(risk_pct - 1.0) < 0.01 else None)),
                    kz_enforced=False,
                )
                self.trades.insert(0, trade)
                self.trades = self.trades[:200]
                if status == "OPEN":
                    self._enqueue_alert(alerts, "NEW_SCREENER_1M", trade, spot_price=entry_price)
            self._upsert_trade(trade)

        for tg_msg, wa_msg in alerts:
            await self.notifier.send(tg_msg)
            await self.whatsapp_notifier.send(wa_msg)
        await self._broadcast()
        return {"ok": True, "trade": trade.to_dict()}

    def get_state(self) -> Dict[str, Any]:
        dt = now_ist()
        per_asset: Dict[str, Any] = {}
        for sym in ASSETS:
            sym_trades = [t for t in self.trades if t.symbol == sym and t.strategy == "ICT"]
            closed = [t for t in sym_trades if t.status == "CLOSED"]
            wins = sum(1 for t in closed if t.pnl > 0)
            losses = sum(1 for t in closed if t.pnl < 0)
            in_kz, kz_label = is_in_kill_zone(sym, dt)
            bars_5m = self.candles_5m.get(sym, [])
            bars_1m = self.candles_1m.get(sym, [])
            active_bars = bars_5m if len(bars_5m) >= 8 else bars_1m
            amd_phase, _, _ = classify_amd_phase(active_bars)
            crt_status, _ = detect_crt_setup(sym, active_bars, self.prices.get(sym, 0.0), kz_label)
            ifvg_active = detect_ifvg_setup(sym, active_bars, self.prices.get(sym, 0.0), kz_label) is not None
            per_asset[sym] = {
                "symbol": sym,
                "price": self.prices.get(sym, 0.0),
                "feedStatus": self.feed_status.get(sym, "IDLE"),
                "inKillZone": in_kz,
                "killZoneLabel": kz_label,
                "amdPhase": amd_phase,
                "crtStatus": crt_status,
                "ifvgActive": ifvg_active,
                "lastGatedReason": self.last_gated_reason.get(sym),
                "openTrades": sum(1 for t in sym_trades if t.status == "OPEN"),
                "closedTrades": len(closed),
                "wins": wins,
                "losses": losses,
                "winRatePct": round((wins / (wins + losses)) * 100, 1) if (wins + losses) > 0 else 0.0,
                "realizedPnl": round(sum(t.pnl for t in closed), 2),
                "floatingPnl": round(sum(t.pnl for t in sym_trades if t.status == "OPEN"), 2),
            }

        closed_all = [t for t in self.trades if t.status == "CLOSED" and t.strategy == "ICT"]
        wins_all = sum(1 for t in closed_all if t.pnl > 0)
        losses_all = sum(1 for t in closed_all if t.pnl < 0)

        in_scope_trades = [t for t in self.trades if t.strategy == "ICT" and is_symbol_in_gtf_scope(t.symbol, t.bucket)]
        in_scope_closed = [t for t in in_scope_trades if t.status == "CLOSED"]
        in_scope_wins = sum(1 for t in in_scope_closed if t.pnl > 0)
        in_scope_losses = sum(1 for t in in_scope_closed if t.pnl < 0)
        in_scope_realized = round(sum(t.pnl for t in in_scope_closed), 2)
        in_scope_floating = round(sum(t.pnl for t in in_scope_trades if t.status == "OPEN"), 2)
        in_scope_equity = round(self.initial_balance + in_scope_realized + in_scope_floating, 2)

        out_scope_trades = [t for t in self.trades if t.strategy == "ICT" and not is_symbol_in_gtf_scope(t.symbol, t.bucket)]
        out_scope_closed = [t for t in out_scope_trades if t.status == "CLOSED"]
        out_scope_wins = sum(1 for t in out_scope_closed if t.pnl > 0)
        out_scope_losses = sum(1 for t in out_scope_closed if t.pnl < 0)
        out_scope_realized = round(sum(t.pnl for t in out_scope_closed), 2)
        out_scope_floating = round(sum(t.pnl for t in out_scope_trades if t.status == "OPEN"), 2)

        return {
            "startCapital": round(self.initial_balance, 2),
            "initialBalance": round(self.initial_balance, 2),
            "realizedBalance": round(self.realized_balance, 2),
            "floatingPnl": self.floating_pnl(),
            "equity": round(self.realized_balance + self.floating_pnl(), 2),
            "inScope": {
                "startCapital": round(self.initial_balance, 2),
                "realizedPnl": in_scope_realized,
                "floatingPnl": in_scope_floating,
                "equity": in_scope_equity,
                "openTrades": sum(1 for t in in_scope_trades if t.status == "OPEN"),
                "closedTrades": len(in_scope_closed),
                "wins": in_scope_wins,
                "losses": in_scope_losses,
                "winRatePct": round((in_scope_wins / len(in_scope_closed)) * 100, 1) if len(in_scope_closed) > 0 else 0.0,
            },
            "outOfScope": {
                "realizedPnl": out_scope_realized,
                "floatingPnl": out_scope_floating,
                "openTrades": sum(1 for t in out_scope_trades if t.status == "OPEN"),
                "closedTrades": len(out_scope_closed),
                "wins": out_scope_wins,
                "losses": out_scope_losses,
                "winRatePct": round((out_scope_wins / len(out_scope_closed)) * 100, 1) if len(out_scope_closed) > 0 else 0.0,
            },
            "currentRiskPct": self.current_risk_pct,
            "riskCutActive": self.risk_cut_active,
            "lossToRecover": round(self.loss_to_recover, 2),
            "recoveredAmount": round(self.recovered_amount, 2),
            "consecutiveWins": self.consecutive_wins,
            "winRatePct": round((wins_all / (wins_all + losses_all)) * 100, 1) if (wins_all + losses_all) > 0 else 0.0,
            "maxHoldMinutes": self.max_hold_minutes,
            "noEntryAfterIst": self.no_entry_after_ist,
            "squareOffTimeIst": self.square_off_time_ist,
            "notionalFeeBps": self.notional_fee_bps,
            "rolloverBps8h": self.rollover_bps_8h,
            "trades": [
                t.to_dict(
                    fee_bps=self.notional_fee_bps,
                    rollover_bps_8h=self.rollover_bps_8h,
                    reference_now=dt,
                )
                for t in self.trades
            ],
            "equityHistory": self.equity_history,
            "perAsset": per_asset,
            "updatedAt": dt.isoformat(),
        }

    async def _broadcast(self) -> None:
        if not self.listeners:
            return
        payload = json.dumps(self.get_state())
        stale: List[asyncio.Queue[str]] = []
        for q in self.listeners:
            try:
                if q.full():
                    q.get_nowait()
                q.put_nowait(payload)
            except Exception:
                stale.append(q)
        for q in stale:
            if q in self.listeners:
                self.listeners.remove(q)

    async def _run_binance_ws(self, symbol: str, ws_url: str) -> None:
        backoff = 1.0
        while self._running:
            try:
                self.feed_status[symbol] = "CONNECTING"
                async with websockets.connect(ws_url, ping_interval=20, ping_timeout=20) as ws:
                    self.feed_status[symbol] = "LIVE_WS"
                    backoff = 1.0
                    async for raw in ws:
                        if not self._running:
                            break
                        msg = json.loads(raw)
                        k = msg.get("k")
                        if not k:
                            continue
                        candle = Candle(
                            time_ms=int(k["t"]),
                            open=float(k["o"]),
                            high=float(k["h"]),
                            low=float(k["l"]),
                            close=float(k["c"]),
                            volume=float(k["v"]),
                            closed=bool(k["x"]),
                        )
                        await self.process_tick(symbol, candle.close, candle)
            except asyncio.CancelledError:
                break
            except Exception as exc:
                self.feed_status[symbol] = f"RECONNECTING ({type(exc).__name__})"
                await asyncio.sleep(backoff)
                backoff = min(30.0, backoff * 2.0)

    def _resolve_upstox_tokens(self) -> List[str]:
        candidates = [
            (os.environ.get("UPSTOX_ANALYTICS_TOKEN") or "").strip(),
            (os.environ.get("UPSTOX_ACCESS_TOKEN") or "").strip(),
        ]
        token_file = os.environ.get("UPSTOX_TOKEN_FILE", "").strip()
        if token_file and Path(token_file).exists():
            try:
                data = json.loads(Path(token_file).read_text(encoding="utf-8"))
                tok = str(data.get("access_token") or data.get("token") or "").strip()
                if tok:
                    candidates.append(tok)
            except Exception:
                pass
        seen: set[str] = set()
        out: List[str] = []
        for t in candidates:
            if t and t not in seen:
                seen.add(t)
                out.append(t)
        return out

    def _resolve_upstox_token(self) -> str:
        tokens = self._resolve_upstox_tokens()
        return tokens[0] if tokens else ""

    @staticmethod
    def _format_expiry_tag(expiry_iso: str) -> str:
        try:
            dt = datetime.strptime(expiry_iso[:10], "%Y-%m-%d")
            return dt.strftime("%d%b%y").upper()
        except Exception:
            return expiry_iso[:10]

    async def fetch_live_nifty_option_quote(
        self,
        strike: int,
        option_type: str,
    ) -> Optional[Dict[str, Any]]:
        """Fetch real live option LTP, nearest expiry date, and real Delta from Upstox Option Chain."""
        tokens = self._resolve_upstox_tokens()
        if not tokens:
            return None

        now_s = time.time()
        for token in tokens:
            headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
            try:
                async with httpx.AsyncClient(timeout=8.0) as client:
                    exp_cached_at, expiry = self._nearest_expiry_cache
                    if not expiry or (now_s - exp_cached_at > 300.0):
                        c_resp = await client.get(
                            "https://api.upstox.com/v2/option/contract?instrument_key=NSE_INDEX|Nifty%2050",
                            headers=headers,
                        )
                        if c_resp.status_code == 401:
                            continue
                        if c_resp.status_code != 200:
                            continue
                        exps = sorted(
                            {
                                str(c.get("expiry"))
                                for c in (c_resp.json().get("data") or [])
                                if c.get("expiry")
                            }
                        )
                        if not exps:
                            continue
                        expiry = exps[0]
                        self._nearest_expiry_cache = (now_s, expiry)

                    oc_cached_at, oc_expiry, oc_rows = self._option_chain_cache
                    if not oc_rows or oc_expiry != expiry or (now_s - oc_cached_at > 10.0):
                        oc_resp = await client.get(
                            f"https://api.upstox.com/v2/option/chain?instrument_key=NSE_INDEX|Nifty%2050&expiry_date={expiry}",
                            headers=headers,
                        )
                        if oc_resp.status_code == 401:
                            continue
                        if oc_resp.status_code != 200:
                            continue
                        oc_rows = oc_resp.json().get("data") or []
                        self._option_chain_cache = (now_s, expiry, oc_rows)

                for row in oc_rows:
                    if int(round(float(row.get("strike_price") or 0))) != int(strike):
                        continue
                    leg_key = "call_options" if option_type.upper() == "CE" else "put_options"
                    leg = row.get(leg_key) or {}
                    ltp = float((leg.get("market_data") or {}).get("ltp") or 0.0)
                    delta = float((leg.get("option_greeks") or {}).get("delta") or 0.50)
                    spot = float(row.get("underlying_spot_price") or 0.0)
                    if ltp <= 0:
                        return None
                    exp_tag = self._format_expiry_tag(expiry)
                    return {
                        "ltp": round(ltp, 2),
                        "delta": round(abs(delta), 3),
                        "expiry": expiry,
                        "expiry_tag": exp_tag,
                        "spot": round(spot, 2),
                        "option_symbol": f"NIFTY {exp_tag} {int(strike)} {option_type.upper()}",
                    }
            except Exception:
                continue
        return None

    async def _fetch_nifty_5m_upstox(self, token: str) -> List[Candle]:
        url = "https://api.upstox.com/v3/historical-candle/intraday/NSE_INDEX|Nifty%2050/minutes/5"
        try:
            async with httpx.AsyncClient(timeout=8.0) as client:
                resp = await client.get(url, headers={"Authorization": f"Bearer {token}", "Accept": "application/json"})
            if resp.status_code != 200:
                return []
            raw = (resp.json().get("data") or {}).get("candles") or []
            out: List[Candle] = []
            for row in raw:
                if not isinstance(row, list) or len(row) < 5:
                    continue
                ts_ms = int(datetime.fromisoformat(str(row[0])).timestamp() * 1000)
                out.append(Candle(ts_ms, float(row[1]), float(row[2]), float(row[3]), float(row[4]), float(row[5]) if len(row) > 5 else 0.0, True))
            out.sort(key=lambda c: c.time_ms)
            return out[-60:]
        except Exception:
            return []

    async def _fetch_nifty_yahoo_fallback(self) -> Optional[tuple[float, List[Candle]]]:
        url = "https://query1.finance.yahoo.com/v8/finance/chart/%5ENSEI?interval=5m&range=1d"
        async with httpx.AsyncClient(timeout=8.0) as client:
            resp = await client.get(url, headers={"User-Agent": "EagleBABA-ICT/1.0", "Accept": "application/json"})
        if resp.status_code != 200:
            return None
        res = (resp.json().get("chart", {}).get("result") or [None])[0]
        if not res:
            return None
        ts = res.get("timestamp") or []
        q = (res.get("indicators", {}).get("quote") or [{}])[0]
        opens, highs, lows, closes = q.get("open") or [], q.get("high") or [], q.get("low") or [], q.get("close") or []
        candles: List[Candle] = []
        for i, t in enumerate(ts):
            if i >= len(opens) or opens[i] is None or highs[i] is None or lows[i] is None or closes[i] is None:
                continue
            candles.append(Candle(int(t) * 1000, float(opens[i]), float(highs[i]), float(lows[i]), float(closes[i]), 0.0, True))
        meta_price = res.get("meta", {}).get("regularMarketPrice")
        ltp = float(meta_price) if meta_price else (candles[-1].close if candles else 0.0)
        if ltp <= 0:
            return None
        # Drop trailing flat LTP-only tick from 5m candle history
        if len(candles) >= 2 and candles[-1].open == candles[-1].close == candles[-1].high == candles[-1].low:
            candles = candles[:-1]
        return ltp, candles

    async def _run_nifty_upstox_poll(self) -> None:
        while self._running:
            try:
                tokens = self._resolve_upstox_tokens()
                dt = now_ist()
                in_nse = is_nse_market_open(dt)
                if not in_nse:
                    self.feed_status["NIFTY50"] = "MARKET_CLOSED"
                else:
                    upstox_ok = False
                    last_http: Optional[int] = None
                    for token in tokens:
                        url = "https://api.upstox.com/v2/market-quote/ltp?instrument_key=NSE_INDEX|Nifty%2050"
                        async with httpx.AsyncClient(timeout=8.0) as client:
                            resp = await client.get(url, headers={"Authorization": f"Bearer {token}", "Accept": "application/json"})
                        last_http = resp.status_code
                        if resp.status_code == 200:
                            data = resp.json().get("data", {})
                            item = next(iter(data.values()), None)
                            if item and item.get("last_price"):
                                ltp = float(item["last_price"])
                                candles_5m = await self._fetch_nifty_5m_upstox(token)
                                if candles_5m:
                                    self.candles_5m["NIFTY50"] = candles_5m
                                bucket = int(time.time() // 60) * 60_000
                                prev_c = self.candles_1m["NIFTY50"][-1] if self.candles_1m["NIFTY50"] else None
                                if prev_c and prev_c.time_ms == bucket:
                                    c = Candle(bucket, prev_c.open, max(prev_c.high, ltp), min(prev_c.low, ltp), ltp, 0.0, False)
                                else:
                                    c = Candle(bucket, ltp, ltp, ltp, ltp, 0.0, False)
                                self.feed_status["NIFTY50"] = "LIVE_UPSTOX"

                                # Fetch live option quote if there is an open NIFTY50 option trade
                                open_opt = next((t for t in self.trades if t.symbol == "NIFTY50" and t.status == "OPEN" and t.strike and t.option_type), None)
                                opt_ltp = None
                                opt_delta = None
                                if open_opt is not None:
                                    oq = await self.fetch_live_nifty_option_quote(int(open_opt.strike), str(open_opt.option_type))
                                    if oq:
                                        opt_ltp = oq["ltp"]
                                        opt_delta = oq["delta"]

                                await self.process_tick("NIFTY50", ltp, c, option_ltp=opt_ltp, option_delta=opt_delta)
                                upstox_ok = True
                                break
                    if not upstox_ok:
                        if last_http is not None:
                            self.feed_status["NIFTY50"] = f"UPSTOX_HTTP_{last_http}"
                        fb = await self._fetch_nifty_yahoo_fallback()
                        if fb is not None:
                            ltp, candles_5m = fb
                            if candles_5m:
                                self.candles_5m["NIFTY50"] = candles_5m[-60:]
                            self.feed_status["NIFTY50"] = "LIVE_YAHOO_FALLBACK"
                            bucket = int(time.time() // 60) * 60_000
                            c = Candle(bucket, ltp, ltp, ltp, ltp, 0.0, False)
                            await self.process_tick("NIFTY50", ltp, c)
                        elif not tokens:
                            self.feed_status["NIFTY50"] = "TOKEN_UNSET"
            except asyncio.CancelledError:
                break
            except Exception as exc:
                self.feed_status["NIFTY50"] = f"POLL_ERR ({type(exc).__name__})"
            await asyncio.sleep(10.0)

    def start(self) -> None:
        if self._running:
            return
        self._running = True
        self._tasks = [
            asyncio.create_task(self._run_binance_ws("BTCUSDT", "wss://stream.binance.com:9443/ws/btcusdt@kline_1m")),
            asyncio.create_task(self._run_binance_ws(GoldFeedAdapter.SYMBOL, GoldFeedAdapter.WS_URL)),
            asyncio.create_task(self._run_nifty_upstox_poll()),
            asyncio.create_task(self._run_max_hold_watchdog()),
        ]

    async def stop(self) -> None:
        self._running = False
        for t in self._tasks:
            t.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks.clear()
