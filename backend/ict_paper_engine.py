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
import os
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


def now_ist() -> datetime:
    return datetime.now(IST)


def is_in_kill_zone(symbol: str, dt: Optional[datetime] = None) -> tuple[bool, str]:
    dt = dt or now_ist()
    mins = dt.hour * 60 + dt.minute
    wd = dt.weekday()  # 0=Mon .. 6=Sun

    if symbol == "NIFTY50":
        if wd >= 5:
            return False, "NSE Weekend Closed"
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


def detect_ict_fvg_setup(
    symbol: str,
    candles_1m: List[Candle],
    candles_5m: List[Candle],
    current_price: float,
    kill_zone: str,
) -> Optional[Dict[str, Any]]:
    """
    ICT Models 11, 12 & 13:
    1. Identify recent swing high/low liquidity pool.
    2. Detect sweep + impulsive displacement.
    3. Confirm 3-candle FVG on 5m (or 1m refinement) aligned with displacement.
    4. Enforce 15-25 pt max SL cap on NIFTY50.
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

    c2_body = abs(c2.close - c2.open)
    c2_range = max(1e-9, c2.high - c2.low)
    impulsive = c2_body >= 0.45 * c2_range and c2_body > 0

    if not impulsive:
        return None

    # Bullish FVG: c1.high < c3.low after sweeping prior_low
    swept_low = min(c1.low, c2.low) <= prior_low
    bull_fvg = c1.high < c3.low and c2.close > c2.open
    if swept_low and bull_fvg and current_price >= c1.high:
        sl_price = round(min(c1.low, c2.low) - (2.0 if symbol == "NIFTY50" else current_price * 0.0004), 2)
        sl_dist = abs(current_price - sl_price)
        if sl_dist <= 0:
            return None
        if symbol == "NIFTY50" and (sl_dist < 15.0 or sl_dist > 25.0):
            if sl_dist > 25.0:
                return None
            sl_dist = 15.0
            sl_price = round(current_price - 15.0, 2)
        tp_price = round(current_price + sl_dist * 2.5, 2)
        return {
            "symbol": symbol,
            "model": "ICT Model 12 (Sweep + FVG)",
            "direction": "LONG",
            "entry_price": round(current_price, 2),
            "sl_price": sl_price,
            "tp_price": tp_price,
            "kill_zone": kill_zone,
            "rationale": f"Swept low {prior_low:.2f} -> impulsive displacement -> 3-candle FVG [{c1.high:.2f}, {c3.low:.2f}]",
        }

    # Bearish FVG: c1.low > c3.high after sweeping prior_high
    swept_high = max(c1.high, c2.high) >= prior_high
    bear_fvg = c1.low > c3.high and c2.close < c2.open
    if swept_high and bear_fvg and current_price <= c1.low:
        sl_price = round(max(c1.high, c2.high) + (2.0 if symbol == "NIFTY50" else current_price * 0.0004), 2)
        sl_dist = abs(sl_price - current_price)
        if sl_dist <= 0:
            return None
        if symbol == "NIFTY50" and (sl_dist < 15.0 or sl_dist > 25.0):
            if sl_dist > 25.0:
                return None
            sl_dist = 15.0
            sl_price = round(current_price + 15.0, 2)
        tp_price = round(current_price - sl_dist * 2.5, 2)
        return {
            "symbol": symbol,
            "model": "ICT Model 13 (Sweep + FVG)",
            "direction": "SHORT",
            "entry_price": round(current_price, 2),
            "sl_price": sl_price,
            "tp_price": tp_price,
            "kill_zone": kill_zone,
            "rationale": f"Swept high {prior_high:.2f} -> impulsive displacement -> 3-candle FVG [{c3.high:.2f}, {c1.low:.2f}]",
        }

    return None


class TelegramNotifier:
    def __init__(self) -> None:
        self.token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
        self.chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
        self.enabled = os.environ.get("TELEGRAM_ENABLED", "true").lower() in ("1", "true", "yes")

    async def send(self, text: str) -> None:
        if not self.enabled or not self.token or not self.chat_id:
            return
        url = f"https://api.telegram.org/bot{self.token}/sendMessage"
        try:
            async with httpx.AsyncClient(timeout=8.0) as client:
                await client.post(url, json={"chat_id": self.chat_id, "text": text, "parse_mode": "HTML"})
        except Exception as exc:
            logger.warning("Telegram alert dispatch failed: %s", type(exc).__name__)


class GoldFeedAdapter:
    """Adapter slot for XAU/MCX data; defaults to 24/7 Binance PAXGUSDT spot-gold proxy."""

    WS_URL = "wss://stream.binance.com:9443/ws/paxgusdt@kline_1m"
    SYMBOL = "GOLD"


class IctPaperEngine:
    def __init__(self, db_path: Optional[str] = None, initial_balance: float = 100_000.0) -> None:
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

        self.candles_1m: Dict[str, List[Candle]] = {s: [] for s in ASSETS}
        self.candles_5m: Dict[str, List[Candle]] = {s: [] for s in ASSETS}
        self.prices: Dict[str, float] = {s: 0.0 for s in ASSETS}
        self.feed_status: Dict[str, str] = {s: "INITIALIZING" for s in ASSETS}
        self.trades: List[PaperTrade] = []
        self.equity_history: List[Dict[str, Any]] = []
        self.listeners: List[asyncio.Queue[str]] = []
        self.notifier = TelegramNotifier()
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
                    closed_at TEXT
                );
                CREATE TABLE IF NOT EXISTS equity_history (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT,
                    timestamp TEXT NOT NULL,
                    equity REAL NOT NULL,
                    realized_balance REAL NOT NULL
                );
                """
            )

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
                INSERT INTO trades (id, symbol, model, direction, entry_price, sl_price, initial_sl_price, tp_price, risk_pct, risk_amount, quantity, status, be_moved, exit_price, exit_reason, pnl, kill_zone, rationale, opened_at, closed_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                  sl_price=excluded.sl_price,
                  status=excluded.status,
                  be_moved=excluded.be_moved,
                  exit_price=excluded.exit_price,
                  exit_reason=excluded.exit_reason,
                  pnl=excluded.pnl,
                  closed_at=excluded.closed_at
                """,
                (
                    t.id, t.symbol, t.model, t.direction, t.entry_price, t.sl_price,
                    t.initial_sl_price, t.tp_price, t.risk_pct, t.risk_amount, t.quantity,
                    t.status, int(t.be_moved), t.exit_price, t.exit_reason, t.pnl,
                    t.kill_zone, t.rationale, t.opened_at, t.closed_at,
                ),
            )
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
            if t.status != "OPEN":
                continue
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

    async def process_tick(self, symbol: str, price: float, candle: Optional[Candle] = None, now: Optional[datetime] = None) -> None:
        alerts: List[str] = []
        async with self._lock:
            self.prices[symbol] = price
            if candle is not None:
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

            # 1. Manage OPEN trades for symbol
            for idx, t in enumerate(self.trades):
                if t.symbol != symbol or t.status != "OPEN":
                    continue
                is_long = t.direction == "LONG"
                target_dist = abs(t.tp_price - t.entry_price)
                fav_move = (price - t.entry_price) if is_long else (t.entry_price - price)

                # Break-even at 75% target distance
                if not t.be_moved and target_dist > 0 and fav_move >= 0.75 * target_dist:
                    t.be_moved = True
                    t.sl_price = t.entry_price
                    self._upsert_trade(t)
                    alerts.append(f"🛡️ <b>BE SHIFT</b> {t.symbol} {t.direction} @ {t.entry_price:.2f} (75% target reached)")

                hit_tp = price >= t.tp_price if is_long else price <= t.tp_price
                hit_sl = price <= t.sl_price if is_long else price >= t.sl_price

                if hit_tp or hit_sl:
                    exit_px = t.tp_price if hit_tp else t.sl_price
                    diff = (exit_px - t.entry_price) if is_long else (t.entry_price - exit_px)
                    pnl = round(diff * t.quantity, 2)
                    t.status = "CLOSED"
                    t.exit_price = exit_px
                    t.exit_reason = "TP_HIT" if hit_tp else ("BE_EXIT" if t.be_moved else "SL_HIT")
                    t.pnl = pnl
                    t.closed_at = (now or now_ist()).isoformat()
                    self.realized_balance = round(self.realized_balance + pnl, 2)
                    self.apply_risk_governor(pnl)
                    self._upsert_trade(t)
                    self.trades[idx] = t
                    alerts.append(
                        f"{'✅' if pnl >= 0 else '❌'} <b>{t.exit_reason}</b> {t.symbol} {t.direction} @ {exit_px:.2f} | PnL: {pnl:+.2f} | Next Risk: {self.current_risk_pct:.2f}%"
                    )
                else:
                    t.pnl = round(fav_move * t.quantity, 2)

            # 2. Check new FVG setup if no open trade on symbol & in Kill Zone
            has_open = any(t.symbol == symbol and t.status == "OPEN" for t in self.trades)
            in_kz, kz_label = is_in_kill_zone(symbol, now)
            if not has_open and in_kz:
                setup = detect_ict_fvg_setup(symbol, self.candles_1m[symbol], self.candles_5m[symbol], price, kz_label)
                if setup:
                    risk_amt = round(self.realized_balance * (self.current_risk_pct / 100.0), 2)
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
                    )
                    self.trades.insert(0, trade)
                    self.trades = self.trades[:200]
                    self._upsert_trade(trade)
                    alerts.append(
                        f"⚡ <b>NEW ICT FVG</b> {trade.symbol} {trade.direction} @ {trade.entry_price:.2f} | SL {trade.sl_price:.2f} | TP {trade.tp_price:.2f} | Risk {trade.risk_pct:.2f}%"
                    )

        for msg in alerts:
            await self.notifier.send(msg)
        await self._broadcast()

    def get_state(self) -> Dict[str, Any]:
        dt = now_ist()
        per_asset: Dict[str, Any] = {}
        for sym in ASSETS:
            sym_trades = [t for t in self.trades if t.symbol == sym]
            closed = [t for t in sym_trades if t.status == "CLOSED"]
            wins = sum(1 for t in closed if t.pnl > 0)
            losses = sum(1 for t in closed if t.pnl < 0)
            in_kz, kz_label = is_in_kill_zone(sym, dt)
            per_asset[sym] = {
                "symbol": sym,
                "price": self.prices.get(sym, 0.0),
                "feedStatus": self.feed_status.get(sym, "IDLE"),
                "inKillZone": in_kz,
                "killZoneLabel": kz_label,
                "openTrades": sum(1 for t in sym_trades if t.status == "OPEN"),
                "closedTrades": len(closed),
                "wins": wins,
                "losses": losses,
                "winRatePct": round((wins / (wins + losses)) * 100, 1) if (wins + losses) > 0 else 0.0,
                "realizedPnl": round(sum(t.pnl for t in closed), 2),
                "floatingPnl": round(sum(t.pnl for t in sym_trades if t.status == "OPEN"), 2),
            }

        closed_all = [t for t in self.trades if t.status == "CLOSED"]
        wins_all = sum(1 for t in closed_all if t.pnl > 0)
        losses_all = sum(1 for t in closed_all if t.pnl < 0)
        return {
            "initialBalance": round(self.initial_balance, 2),
            "realizedBalance": round(self.realized_balance, 2),
            "floatingPnl": self.floating_pnl(),
            "equity": round(self.realized_balance + self.floating_pnl(), 2),
            "currentRiskPct": self.current_risk_pct,
            "riskCutActive": self.risk_cut_active,
            "lossToRecover": round(self.loss_to_recover, 2),
            "recoveredAmount": round(self.recovered_amount, 2),
            "consecutiveWins": self.consecutive_wins,
            "winRatePct": round((wins_all / (wins_all + losses_all)) * 100, 1) if (wins_all + losses_all) > 0 else 0.0,
            "trades": [asdict(t) for t in self.trades],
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

    async def _run_nifty_upstox_poll(self) -> None:
        while self._running:
            try:
                token = (os.environ.get("UPSTOX_ACCESS_TOKEN") or os.environ.get("UPSTOX_ANALYTICS_TOKEN") or "").strip()
                dt = now_ist()
                in_nse = dt.weekday() < 5 and (9 * 60 + 15 <= dt.hour * 60 + dt.minute <= 15 * 60 + 30)
                if not token:
                    self.feed_status["NIFTY50"] = "TOKEN_UNSET"
                elif not in_nse:
                    self.feed_status["NIFTY50"] = "MARKET_CLOSED"
                else:
                    url = "https://api.upstox.com/v2/market-quote/ltp?instrument_key=NSE_INDEX|Nifty%2050"
                    async with httpx.AsyncClient(timeout=8.0) as client:
                        resp = await client.get(url, headers={"Authorization": f"Bearer {token}", "Accept": "application/json"})
                    if resp.status_code == 200:
                        data = resp.json().get("data", {})
                        item = next(iter(data.values()), None)
                        if item and item.get("last_price"):
                            ltp = float(item["last_price"])
                            bucket = int(time.time() // 60) * 60_000
                            prev_c = self.candles_1m["NIFTY50"][-1] if self.candles_1m["NIFTY50"] else None
                            if prev_c and prev_c.time_ms == bucket:
                                c = Candle(bucket, prev_c.open, max(prev_c.high, ltp), min(prev_c.low, ltp), ltp, 0.0, False)
                            else:
                                c = Candle(bucket, ltp, ltp, ltp, ltp, 0.0, False)
                            self.feed_status["NIFTY50"] = "LIVE_UPSTOX"
                            await self.process_tick("NIFTY50", ltp, c)
                    else:
                        self.feed_status["NIFTY50"] = f"UPSTOX_HTTP_{resp.status_code}"
            except asyncio.CancelledError:
                break
            except Exception as exc:
                self.feed_status["NIFTY50"] = f"POLL_ERR ({type(exc).__name__})"
            await asyncio.sleep(5.0)

    def start(self) -> None:
        if self._running:
            return
        self._running = True
        self._tasks = [
            asyncio.create_task(self._run_binance_ws("BTCUSDT", "wss://stream.binance.com:9443/ws/btcusdt@kline_1m")),
            asyncio.create_task(self._run_binance_ws(GoldFeedAdapter.SYMBOL, GoldFeedAdapter.WS_URL)),
            asyncio.create_task(self._run_nifty_upstox_poll()),
        ]

    async def stop(self) -> None:
        self._running = False
        for t in self._tasks:
            t.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks.clear()
