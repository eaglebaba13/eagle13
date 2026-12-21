import React, { useEffect, useMemo, useState } from "react";
import { Activity, Download, ShieldCheck, TrendingUp } from "lucide-react";
import {
  buildTradeLogicSummary,
  formatHoldDuration,
  formatIstTimestamp,
} from "@/lib/analytics/paperJournalFormatters";
import {
  JOURNAL_XLSX_MIME,
  buildPaperJournalFilename,
  buildPaperJournalXlsx,
} from "@/lib/analytics/paperJournalXlsx";
import {
  PRIMARY_PAPER_DESK_ASSETS,
  SECONDARY_OUT_OF_SCOPE_ASSETS,
  classifyPaperTradeGtfGate,
  getRiskCapAudit,
  type GtfPaperTradeGateStatus,
} from "@/lib/analytics/gtfPreTradeAlerts";

export interface IctPaperTrade {
  readonly id: string;
  readonly symbol: "NIFTY50" | "GOLD" | "BTCUSDT" | string;
  readonly model: string;
  readonly direction: "LONG" | "SHORT";
  readonly entry_price: number;
  readonly sl_price: number;
  readonly initial_sl_price: number;
  readonly tp_price: number;
  readonly risk_pct: number;
  readonly risk_amount: number;
  readonly quantity: number;
  readonly status: "OPEN" | "CLOSED";
  readonly be_moved: boolean;
  readonly exit_price: number | null;
  readonly exit_reason: string | null;
  readonly pnl: number;
  readonly kill_zone: string;
  readonly rationale: string;
  readonly opened_at: string;
  readonly closed_at: string | null;
  readonly optionSymbol?: string | null;
  readonly optionType?: "CE" | "PE" | string | null;
  readonly strike?: number | null;
  readonly delta?: number | null;
  readonly indexAtr?: number | null;
  readonly indexSlPoints?: number | null;
  readonly optionEntry?: number | null;
  readonly optionSl?: number | null;
  readonly optionTp?: number | null;
  readonly lots?: number | null;
  readonly lotSize?: number | null;
  readonly setupTag?: string | null;
  readonly amdPhase?: string | null;
  readonly crtStatus?: string | null;
  readonly ifvgActive?: boolean;
  readonly strategy?: "ICT" | "SCREENER_1M" | string;
  readonly bucket?: string | null;
  readonly tp1Price?: number | null;
  readonly trailMode?: string | null;
  readonly holdMinutes?: number;
  readonly grossPnl?: number;
  readonly estimatedCharges?: number;
  readonly netPnl?: number;
  readonly chargesLabel?: string;
}

export interface IctAssetMetric {
  readonly symbol: string;
  readonly price: number;
  readonly feedStatus: string;
  readonly inKillZone: boolean;
  readonly killZoneLabel: string;
  readonly amdPhase?: "ACCUMULATION" | "MANIPULATION" | "DISTRIBUTION" | string;
  readonly crtStatus?: "BULLISH_CRT_SWEEP" | "BEARISH_CRT_SWEEP" | "INSIDE_RANGE" | string;
  readonly ifvgActive?: boolean;
  readonly lastGatedReason?: string | null;
  readonly openTrades: number;
  readonly closedTrades: number;
  readonly wins: number;
  readonly losses: number;
  readonly winRatePct: number;
  readonly realizedPnl: number;
  readonly floatingPnl: number;
}

export interface IctPaperState {
  readonly initialBalance: number;
  readonly realizedBalance: number;
  readonly floatingPnl: number;
  readonly equity: number;
  readonly currentRiskPct: number;
  readonly riskCutActive: boolean;
  readonly lossToRecover: number;
  readonly recoveredAmount: number;
  readonly consecutiveWins: number;
  readonly winRatePct: number;
  readonly maxHoldMinutes?: number;
  readonly notionalFeeBps?: number;
  readonly rolloverBps8h?: number;
  readonly trades: readonly IctPaperTrade[];
  readonly equityHistory: readonly {
    readonly timestamp: string;
    readonly equity: number;
    readonly realizedBalance: number;
  }[];
  readonly perAsset: Readonly<Record<string, IctAssetMetric>>;
  readonly updatedAt: string;
}

export interface ICTPaperTradingDashboardProps {
  readonly streamUrl?: string;
  readonly stateUrl?: string;
}

const fmtNum = (n: number | null | undefined, digits = 2) =>
  n == null || !Number.isFinite(n)
    ? "—"
    : n.toLocaleString("en-IN", { minimumFractionDigits: digits, maximumFractionDigits: digits });

export function ICTPaperTradingDashboard({
  streamUrl = "/api/ict-paper/stream",
  stateUrl = "/api/ict-paper/state",
}: ICTPaperTradingDashboardProps) {
  const [state, setState] = useState<IctPaperState | null>(null);
  const [connection, setConnection] = useState<"CONNECTING" | "LIVE_SSE" | "POLLING" | "UNAVAILABLE">("CONNECTING");
  const [assetFilter, setAssetFilter] = useState<string>("ALL");
  const [modelFilter, setModelFilter] = useState<string>("ALL");
  const [strategyFilter, setStrategyFilter] = useState<"ALL" | "ICT" | "SCREENER_1M">("ALL");
  const [gtfFilter, setGtfFilter] = useState<"ALL" | GtfPaperTradeGateStatus>("ALL");
  const [showSecondaryFeeds, setShowSecondaryFeeds] = useState(false);
  const [expandedTradeIds, setExpandedTradeIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    let closed = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    const fetchFallback = async () => {
      try {
        const res = await fetch(stateUrl, { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as IctPaperState;
        if (!closed) {
          setState(json);
          setConnection((prev) => (prev === "LIVE_SSE" ? "LIVE_SSE" : "POLLING"));
        }
      } catch {
        if (!closed) setConnection("UNAVAILABLE");
      }
    };

    void fetchFallback();

    let es: EventSource | null = null;
    if (typeof EventSource !== "undefined") {
      es = new EventSource(streamUrl);
      es.onopen = () => {
        if (!closed) setConnection("LIVE_SSE");
      };
      es.onmessage = (event) => {
        try {
          const parsed = JSON.parse(event.data) as IctPaperState;
          if (!closed) {
            setState(parsed);
            setConnection("LIVE_SSE");
          }
        } catch {
          // ignore malformed keepalive
        }
      };
      es.onerror = () => {
        if (!closed) {
          setConnection("POLLING");
          if (!pollTimer) {
            pollTimer = setInterval(fetchFallback, 5000);
          }
        }
      };
    } else {
      pollTimer = setInterval(fetchFallback, 5000);
    }

    return () => {
      closed = true;
      es?.close();
      if (pollTimer) clearInterval(pollTimer);
    };
  }, [streamUrl, stateUrl]);

  const equityPolyline = useMemo(() => {
    const pts = state?.equityHistory ?? [];
    if (pts.length < 2) return "";
    const vals = pts.map((p) => p.equity);
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const span = Math.max(1, max - min);
    return pts
      .map((p, i) => {
        const x = (i / (pts.length - 1)) * 600;
        const y = 110 - ((p.equity - min) / span) * 90;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
  }, [state?.equityHistory]);

  const visibleTrades = useMemo(() => {
    const all = state?.trades ?? [];
    return all.filter((t) => {
      const strat = (t.strategy ?? "ICT").toUpperCase();
      if (strategyFilter === "ICT" && strat !== "ICT") return false;
      if (strategyFilter === "SCREENER_1M" && strat !== "SCREENER_1M") return false;
      if (assetFilter !== "ALL" && t.symbol !== assetFilter) return false;
      if (modelFilter !== "ALL") {
        const matchesModel = t.model.includes(modelFilter);
        const matchesTag =
          (modelFilter === "IFVG" && t.setupTag === "ICT_IFVG") ||
          (modelFilter === "CRT" && t.setupTag === "ICT_CRT") ||
          (modelFilter === "AMD" && t.setupTag === "ICT_AMD");
        if (!matchesModel && !matchesTag) return false;
      }
      if (gtfFilter !== "ALL") {
        const gtf = classifyPaperTradeGtfGate(t);
        if (gtf.status !== gtfFilter) return false;
      }
      return true;
    });
  }, [state?.trades, strategyFilter, assetFilter, modelFilter, gtfFilter]);

  const setupTagBreakdown = useMemo(() => {
    const all = state?.trades ?? [];
    return (["ICT_IFVG", "ICT_CRT", "ICT_AMD"] as const).map((tag) => {
      const tagged = all.filter((t) => t.setupTag === tag);
      const closed = tagged.filter((t) => t.status === "CLOSED");
      const wins = closed.filter((t) => t.pnl > 0).length;
      const winRate = closed.length > 0 ? (wins / closed.length) * 100 : 0;
      const netPnl = closed.reduce((acc, t) => acc + t.pnl, 0);
      return { tag, total: tagged.length, closed: closed.length, winRate, netPnl };
    });
  }, [state?.trades]);

  const handleExportExcel = () => {
    if (visibleTrades.length === 0) return;
    const nowMs = Date.now();
    const bytes = buildPaperJournalXlsx(visibleTrades, {
      equity: state?.equity ?? 0,
      realizedBalance: state?.realizedBalance ?? 0,
      floatingPnl: state?.floatingPnl ?? 0,
      winRatePct: state?.winRatePct ?? 0,
      currentRiskPct: state?.currentRiskPct ?? 1,
      maxHoldMinutes: state?.maxHoldMinutes ?? 240,
      strategyFilter,
      modelFilter,
      assetFilter,
      exportedAtMs: nowMs,
    });
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    const blob = new Blob([copy.buffer], { type: JOURNAL_XLSX_MIME });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = buildPaperJournalFilename({
      strategyFilter,
      modelFilter,
      assetFilter,
      nowMs,
    });
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div className="w-full max-w-none space-y-4 font-mono text-xs text-zinc-200 tabular-nums">
      {/* Header Bar */}
      <div className="p-4 rounded-xl bg-[#11161f] border border-white/10 flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="text-[10px] uppercase tracking-widest text-amber-400 font-bold">
            EagleBABA · ICT Strategy Lane &amp; Screener 1m Research Journal
          </div>
          <h1 className="text-lg font-bold text-zinc-100 mt-0.5">
            PAPER-TRADING DESK
          </h1>
          <p className="text-[11px] text-zinc-400">
            Paper-Trading &amp; Research Only (NIFTY50, GOLD, BTCUSDT) · Auto Break-Even @ 75% · 50% Risk-Cut Governor
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={`px-2.5 py-1 rounded-md text-[11px] font-bold border flex items-center gap-1.5 ${
              connection === "LIVE_SSE"
                ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/40"
                : connection === "POLLING"
                  ? "bg-amber-500/15 text-amber-300 border-amber-500/40"
                  : "bg-rose-500/15 text-rose-300 border-rose-500/40"
            }`}
          >
            <span className="w-1.5 h-1.5 rounded-full bg-current animate-pulse" />
            {connection}
          </span>
        </div>
      </div>

      {/* Top KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <div className="p-3 rounded-xl bg-[#11161f] border border-white/10">
          <div className="text-[10px] text-zinc-500">VIRTUAL EQUITY</div>
          <div className="text-base font-bold text-zinc-100 mt-1">
            {fmtNum(state?.equity ?? 100000)}
          </div>
        </div>
        <div className="p-3 rounded-xl bg-[#11161f] border border-white/10">
          <div className="text-[10px] text-zinc-500">REALIZED BALANCE</div>
          <div className="text-base font-bold text-zinc-200 mt-1">
            {fmtNum(state?.realizedBalance ?? 100000)}
          </div>
        </div>
        <div className="p-3 rounded-xl bg-[#11161f] border border-white/10">
          <div className="text-[10px] text-zinc-500">FLOATING P&amp;L</div>
          <div className={`text-base font-bold mt-1 ${(state?.floatingPnl ?? 0) >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
            {(state?.floatingPnl ?? 0) >= 0 ? "+" : ""}{fmtNum(state?.floatingPnl ?? 0)}
          </div>
        </div>
        <div className="p-3 rounded-xl bg-[#11161f] border border-white/10">
          <div className="text-[10px] text-zinc-500">WIN RATE</div>
          <div className="text-base font-bold text-cyan-300 mt-1">
            {fmtNum(state?.winRatePct ?? 0, 1)}%
          </div>
        </div>
        <div className="p-3 rounded-xl bg-[#141b26] border border-amber-500/30">
          <div className="text-[10px] text-amber-400 flex items-center gap-1">
            <ShieldCheck className="w-3 h-3" />
            <span>ICT RISK GOVERNOR</span>
          </div>
          <div className="text-base font-bold text-amber-300 mt-1">
            {fmtNum(state?.currentRiskPct ?? 1.0, 2)}%{" "}
            <span className="text-[10px] text-zinc-400 font-normal">
              {state?.riskCutActive ? "(50% Cut Active)" : "(Base 1.0%)"}
            </span>
          </div>
        </div>
      </div>

      {/* Primary Indian Index Live Card (GTF Scope) */}
      <div className="space-y-3">
        <div className="grid grid-cols-1 gap-3">
          {PRIMARY_PAPER_DESK_ASSETS.map((sym) => {
            const m = state?.perAsset?.[sym];
            return (
              <div key={sym} className="p-3.5 rounded-xl bg-[#11161f] border border-white/10 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-bold text-sm text-zinc-100 flex items-center gap-2">
                    <Activity className="w-3.5 h-3.5 text-amber-400" />
                    <span>{sym}</span>
                    <span className="px-1.5 py-0.5 rounded text-[9px] font-bold border bg-emerald-500/15 text-emerald-300 border-emerald-500/35">
                      PRIMARY GTF SCOPE
                    </span>
                  </div>
                  <span
                    className={`px-2 py-0.5 rounded text-[10px] border font-bold ${
                      m?.inKillZone
                        ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/35"
                        : "bg-zinc-900 text-zinc-400 border-white/10"
                    }`}
                  >
                    {m?.inKillZone ? "KILL ZONE ACTIVE" : "STANDBY"}
                  </span>
                </div>
                <div className="flex items-baseline justify-between">
                  <span className="text-lg font-bold text-zinc-100">{fmtNum(m?.price)}</span>
                  <span className="text-[10px] text-zinc-400">{m?.feedStatus ?? "CONNECTING"}</span>
                </div>
                <div className="text-[10px] text-zinc-500 truncate">{m?.killZoneLabel ?? "—"}</div>
                {m?.lastGatedReason && (
                  <div className="text-[9px] text-amber-300/90 font-bold truncate" title={m.lastGatedReason}>
                    Gate: {m.lastGatedReason}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-1 pt-1">
                  <span
                    className={`px-1.5 py-0.5 rounded text-[9px] font-bold border ${
                      m?.amdPhase === "DISTRIBUTION"
                        ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/35"
                        : m?.amdPhase === "MANIPULATION"
                          ? "bg-amber-500/15 text-amber-300 border-amber-500/35"
                          : "bg-[#090c10] text-zinc-400 border-white/10"
                    }`}
                  >
                    AMD: {m?.amdPhase ?? "ACCUMULATION"}
                  </span>
                  <span
                    className={`px-1.5 py-0.5 rounded text-[9px] font-bold border ${
                      m?.crtStatus && m.crtStatus !== "INSIDE_RANGE"
                        ? "bg-cyan-500/15 text-cyan-300 border-cyan-500/35"
                        : "bg-[#090c10] text-zinc-500 border-white/10"
                    }`}
                  >
                    CRT: {m?.crtStatus ?? "INSIDE_RANGE"}
                  </span>
                  {m?.ifvgActive && (
                    <span className="px-1.5 py-0.5 rounded text-[9px] font-bold border bg-purple-500/15 text-purple-300 border-purple-500/35">
                      IFVG TRIGGER
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-3 gap-2 pt-2 border-t border-white/5 text-[10px]">
                  <div>
                    <span className="text-zinc-500 block">OPEN / CLOSED</span>
                    <strong className="text-zinc-200">{m?.openTrades ?? 0} / {m?.closedTrades ?? 0}</strong>
                  </div>
                  <div>
                    <span className="text-zinc-500 block">WIN RATE</span>
                    <strong className="text-cyan-300">{fmtNum(m?.winRatePct ?? 0, 1)}%</strong>
                  </div>
                  <div>
                    <span className="text-zinc-500 block">REALIZED P&amp;L</span>
                    <strong className={(m?.realizedPnl ?? 0) >= 0 ? "text-emerald-300" : "text-rose-300"}>
                      {fmtNum(m?.realizedPnl ?? 0)}
                    </strong>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Secondary / Out-of-Scope Feeds Drawer (Collapsed by default) */}
        <div className="rounded-xl bg-[#11161f] border border-white/10 overflow-hidden">
          <button
            type="button"
            onClick={() => setShowSecondaryFeeds((prev) => !prev)}
            className="w-full px-3.5 py-2.5 flex items-center justify-between text-left hover:bg-white/5 cursor-pointer"
            aria-expanded={showSecondaryFeeds}
          >
            <div className="flex flex-wrap items-center gap-2 text-[10px]">
              <span className="px-1.5 py-0.5 rounded font-bold border bg-zinc-500/15 text-zinc-300 border-white/15">
                OUT-OF-SCOPE / SECONDARY FEEDS
              </span>
              <span className="text-zinc-400">
                GOLD &amp; BTCUSDT (excluded from GTF Indian option-buying scope)
              </span>
            </div>
            <span className="text-[10px] font-bold text-cyan-300 whitespace-nowrap">
              {showSecondaryFeeds ? "Hide ▲" : "Show ▼"}
            </span>
          </button>
          {showSecondaryFeeds && (
            <div className="p-3 pt-1 grid grid-cols-1 md:grid-cols-2 gap-3 border-t border-white/5">
              {SECONDARY_OUT_OF_SCOPE_ASSETS.map((sym) => {
                const m = state?.perAsset?.[sym];
                return (
                  <div key={sym} className="p-3 rounded-xl bg-[#090c10] border border-white/10 space-y-2">
                    <div className="flex items-center justify-between">
                      <div className="font-bold text-sm text-zinc-200 flex items-center gap-1.5">
                        <Activity className="w-3.5 h-3.5 text-zinc-400" />
                        <span>{sym}</span>
                        <span className="px-1.5 py-0.5 rounded text-[9px] font-bold border bg-zinc-500/15 text-zinc-400 border-white/15">
                          OUT-OF-SCOPE
                        </span>
                      </div>
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] border font-bold ${
                          m?.inKillZone
                            ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/35"
                            : "bg-zinc-900 text-zinc-400 border-white/10"
                        }`}
                      >
                        {m?.inKillZone ? "KILL ZONE ACTIVE" : "STANDBY"}
                      </span>
                    </div>
                    <div className="flex items-baseline justify-between">
                      <span className="text-base font-bold text-zinc-200">{fmtNum(m?.price)}</span>
                      <span className="text-[10px] text-zinc-500">{m?.feedStatus ?? "CONNECTING"}</span>
                    </div>
                    <div className="text-[10px] text-zinc-500 truncate">{m?.killZoneLabel ?? "—"}</div>
                    <div className="grid grid-cols-3 gap-2 pt-2 border-t border-white/5 text-[10px]">
                      <div>
                        <span className="text-zinc-500 block">OPEN / CLOSED</span>
                        <strong className="text-zinc-300">{m?.openTrades ?? 0} / {m?.closedTrades ?? 0}</strong>
                      </div>
                      <div>
                        <span className="text-zinc-500 block">WIN RATE</span>
                        <strong className="text-cyan-300">{fmtNum(m?.winRatePct ?? 0, 1)}%</strong>
                      </div>
                      <div>
                        <span className="text-zinc-500 block">REALIZED P&amp;L</span>
                        <strong className={(m?.realizedPnl ?? 0) >= 0 ? "text-emerald-300" : "text-rose-300"}>
                          {fmtNum(m?.realizedPnl ?? 0)}
                        </strong>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Equity Curve */}
      <div className="p-4 rounded-xl bg-[#11161f] border border-white/10">
        <div className="flex items-center justify-between mb-2">
          <div className="text-[11px] font-bold text-zinc-300 flex items-center gap-1.5">
            <TrendingUp className="w-3.5 h-3.5 text-emerald-400" />
            <span>REAL-TIME VIRTUAL EQUITY CURVE</span>
          </div>
          <span className="text-[10px] text-zinc-500">
            {state?.equityHistory?.length ?? 0} equity snapshots
          </span>
        </div>
        {equityPolyline ? (
          <svg viewBox="0 0 600 120" className="w-full h-28 overflow-visible">
            <polyline
              fill="none"
              stroke="#10b981"
              strokeWidth="2"
              points={equityPolyline}
            />
          </svg>
        ) : (
          <div className="h-24 flex items-center justify-center text-zinc-500 text-[11px]">
            Awaiting closed paper trades to plot equity progression…
          </div>
        )}
      </div>

      {/* Setup Tag Post-Mortem Breakdown */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {setupTagBreakdown.map((item) => (
          <div
            key={item.tag}
            className="p-3 rounded-xl bg-[#11161f] border border-white/10 flex items-center justify-between"
          >
            <div>
              <span className="text-[10px] font-bold text-cyan-300">{item.tag}</span>
              <div className="text-[10px] text-zinc-500 mt-0.5">
                {item.total} trades ({item.closed} closed)
              </div>
            </div>
            <div className="text-right">
              <div className="text-xs font-bold text-zinc-200">{fmtNum(item.winRate, 1)}% WR</div>
              <div
                className={`text-[11px] font-bold ${
                  item.netPnl >= 0 ? "text-emerald-300" : "text-rose-300"
                }`}
              >
                {fmtNum(item.netPnl)}
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* GTF Pre-Trade Scope & Risk Diagnostics */}
      <div className="px-3.5 py-2.5 rounded-xl bg-[#11161f] border border-white/10 flex flex-wrap items-center justify-between gap-2 text-[10px]">
        <div className="flex flex-wrap items-center gap-2 text-zinc-300">
          <span className="px-1.5 py-0.5 rounded bg-[#141b26] border border-cyan-500/30 text-cyan-300 font-bold">
            GTF PRE-TRADE SCOPE
          </span>
          <span>Indian Indices &amp; Non-Ban F&amp;O Only (BTC, GOLD, Raw INDEX Spot &amp; F&amp;O Ban Excluded)</span>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-zinc-400">
          <span>Invariant Risk: <strong className="text-emerald-300">1.00%</strong></span>
          <span>Live Broker Execution: <strong className="text-rose-300">DISABLED</strong></span>
        </div>
      </div>

      {/* Trade Journal */}
      <div className="rounded-xl bg-[#11161f] border border-white/10 overflow-hidden">
        <div className="p-3 border-b border-white/10 flex flex-wrap items-center justify-between gap-2">
          <span className="font-bold text-zinc-200">
            ACTIVE &amp; CLOSED PAPER TRADES ({visibleTrades.length})
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleExportExcel}
              disabled={visibleTrades.length === 0}
              className="px-2.5 py-1 rounded text-[10px] font-bold border bg-[#141b26] text-emerald-300 border-emerald-500/35 hover:bg-emerald-500/15 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer flex items-center gap-1.5"
              title="Download filtered journal & desk summary as .xlsx"
            >
              <Download className="w-3 h-3" />
              <span>Export Excel (.xlsx)</span>
            </button>
            <div className="flex items-center gap-1" role="group" aria-label="Strategy filter">
              {(
                [
                  { id: "ALL", label: "ALL" },
                  { id: "ICT", label: "ICT" },
                  { id: "SCREENER_1M", label: "SCREENER 1M" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setStrategyFilter(opt.id)}
                  className={`px-2 py-0.5 rounded text-[10px] font-bold border cursor-pointer ${
                    strategyFilter === opt.id
                      ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
                      : "bg-[#090c10] text-zinc-400 border-white/10 hover:text-zinc-200"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-1">
              {["ALL", "Model 11", "Model 12", "Model 13", "Silver Bullet", "Unicorn", "IFVG", "CRT", "AMD"].map((mdl) => (
                <button
                  key={mdl}
                  type="button"
                  onClick={() => setModelFilter(mdl)}
                  className={`px-2 py-0.5 rounded text-[10px] font-bold border cursor-pointer ${
                    modelFilter === mdl
                      ? "bg-cyan-500/20 text-cyan-300 border-cyan-500/40"
                      : "bg-[#090c10] text-zinc-400 border-white/10 hover:text-zinc-200"
                  }`}
                >
                  {mdl}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-1" role="group" aria-label="GTF gate filter">
              {(
                [
                  { id: "ALL", label: "GTF: ALL" },
                  { id: "PASS", label: "GTF PASS" },
                  { id: "NO-TRADE", label: "NO-TRADE" },
                  { id: "OUT-OF-SCOPE", label: "OUT-OF-SCOPE" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setGtfFilter(opt.id)}
                  className={`px-2 py-0.5 rounded text-[10px] font-bold border cursor-pointer ${
                    gtfFilter === opt.id
                      ? opt.id === "PASS"
                        ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
                        : opt.id === "NO-TRADE"
                          ? "bg-rose-500/20 text-rose-300 border-rose-500/40"
                          : "bg-zinc-500/25 text-zinc-200 border-zinc-400/40"
                      : "bg-[#090c10] text-zinc-400 border-white/10 hover:text-zinc-200"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-1">
              {["ALL", "NIFTY50", "GOLD", "BTCUSDT"].map((sym) => (
                <button
                  key={sym}
                  type="button"
                  onClick={() => setAssetFilter(sym)}
                  className={`px-2 py-0.5 rounded text-[10px] font-bold border cursor-pointer ${
                    assetFilter === sym
                      ? "bg-amber-500/20 text-amber-300 border-amber-500/40"
                      : "bg-[#090c10] text-zinc-400 border-white/10 hover:text-zinc-200"
                  }`}
                >
                  {sym}
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="w-full overflow-x-auto">
          <table className="w-full min-w-[1160px] text-left text-[11px]">
            <thead className="bg-[#141b26] text-zinc-400 text-[10px] whitespace-nowrap">
              <tr>
                <th className="px-3 py-2">SYMBOL</th>
                <th className="px-3 py-2">MODEL / DIR</th>
                <th className="px-3 py-2">TIME / HOLD (IST)</th>
                <th className="px-3 py-2">ENTRY / SL / TP</th>
                <th className="px-3 py-2">RISK %</th>
                <th className="px-3 py-2">STATUS</th>
                <th className="px-3 py-2 text-right">GROSS / NET P&amp;L</th>
                <th className="px-3 py-2 min-w-[300px]">TRADE LOGIC &amp; EXIT RULE</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5">
              {visibleTrades.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-3 py-6 text-center text-zinc-500">
                    Monitoring live feeds for Kill Zone + Liquidity Sweep + FVG setups…
                  </td>
                </tr>
              ) : (
                visibleTrades.map((t) => {
                  const entryIst = formatIstTimestamp(t.opened_at);
                  const exitIst = t.closed_at ? formatIstTimestamp(t.closed_at) : "—";
                  const holdStr = formatHoldDuration(t.opened_at, t.closed_at, t.holdMinutes);
                  const grossPnl = t.grossPnl ?? t.pnl;
                  const estCharges = t.estimatedCharges ?? 0;
                  const netPnl = t.netPnl ?? grossPnl - estCharges;
                  const logic = buildTradeLogicSummary({
                    ...t,
                    maxHoldMinutes: state?.maxHoldMinutes ?? 240,
                  });
                  const isExpanded = Boolean(expandedTradeIds[t.id]);
                  const isTimeOrSessionExit =
                    t.exit_reason === "TIME_EXIT" || t.exit_reason === "SESSION_EXIT";
                  const gtfGate = classifyPaperTradeGtfGate(t);
                  const gtfBadgeClass =
                    gtfGate.status === "PASS"
                      ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/35"
                      : gtfGate.status === "NO-TRADE"
                        ? "bg-rose-500/15 text-rose-300 border-rose-500/35"
                        : "bg-zinc-500/15 text-zinc-400 border-white/15";

                  return (
                    <tr key={t.id} className="hover:bg-white/5 align-top">
                      <td className="px-3 py-2.5 font-bold text-zinc-100">
                        <div className="flex items-center gap-1.5">
                          <span>{t.optionSymbol ?? t.symbol}</span>
                          <span
                            className={`px-1.5 py-0.5 rounded text-[9px] font-bold border whitespace-nowrap ${gtfBadgeClass}`}
                            title={`GTF Gate: ${gtfGate.reason}`}
                          >
                            {gtfGate.status}
                          </span>
                        </div>
                        {t.optionSymbol && (
                          <div className="text-[9px] text-zinc-400 font-normal">
                            Δ{fmtNum(t.delta, 2)} · Idx SL {fmtNum(t.indexSlPoints, 1)}p · {t.lots ?? 1}L ({t.quantity} qty)
                          </div>
                        )}
                        {t.strategy === "SCREENER_1M" && (
                          <div className="text-[9px] text-emerald-300 font-normal">
                            SCREENER 1M{t.bucket ? ` · ${t.bucket}` : ""} · 1m 5/15 EMA
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        <span className={t.optionType === "PE" || t.direction === "SHORT" ? "text-rose-300 font-bold" : "text-emerald-300 font-bold"}>
                          {t.optionType ?? t.direction}
                        </span>{" "}
                        <span className="text-zinc-500">· {t.model}</span>
                        {t.setupTag && (
                          <div className="mt-1">
                            <span className="px-1.5 py-0.5 rounded text-[9px] font-bold border bg-[#141b26] text-cyan-300 border-cyan-500/30">
                              {t.setupTag}
                            </span>
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-[10px]">
                        <div className="text-zinc-200">In: {entryIst}</div>
                        <div className="text-zinc-400">Out: {exitIst}</div>
                        <div className="text-cyan-300 font-bold mt-0.5">Hold: {holdStr}</div>
                      </td>
                      <td className="px-3 py-2.5 text-[10px]">
                        <div className="text-zinc-100 font-bold">Entry: {fmtNum(t.entry_price)}</div>
                        <div className="text-zinc-400">
                          SL: {fmtNum(t.sl_price)}{" "}
                          {t.be_moved && <span className="text-emerald-400 font-bold">(BE)</span>}
                        </div>
                        <div className="text-zinc-300">
                          TP: {fmtNum(t.tp_price)}
                          {t.tp1Price != null ? ` (TP1: ${fmtNum(t.tp1Price)})` : ""}
                        </div>
                      </td>
                      <td className="px-3 py-2.5">
                        {(() => {
                          const riskAudit = getRiskCapAudit(t.risk_pct);
                          return (
                            <div className="space-y-1">
                              <div>{fmtNum(t.risk_pct, 2)}%</div>
                              {!riskAudit.isInvariant && riskAudit.badgeLabel && (
                                <span
                                  className={`inline-block px-1.5 py-0.5 rounded text-[9px] font-bold border whitespace-nowrap ${
                                    riskAudit.severity === "WARN_EXCEEDS_CAP"
                                      ? "bg-rose-500/15 text-rose-300 border-rose-500/35"
                                      : "bg-amber-500/15 text-amber-300 border-amber-500/35"
                                  }`}
                                  title={riskAudit.note ?? undefined}
                                >
                                  {riskAudit.badgeLabel}
                                </span>
                              )}
                            </div>
                          );
                        })()}
                      </td>
                      <td className="px-3 py-2.5">
                        <span
                          className={`px-1.5 py-0.5 rounded text-[9px] font-bold border ${
                            t.status === "OPEN"
                              ? "bg-cyan-500/15 text-cyan-300 border-cyan-500/35"
                              : isTimeOrSessionExit
                                ? "bg-amber-500/15 text-amber-300 border-amber-500/35"
                                : netPnl >= 0
                                  ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/35"
                                  : "bg-rose-500/15 text-rose-300 border-rose-500/35"
                          }`}
                        >
                          {t.status}
                          {t.exit_reason ? ` · ${t.exit_reason}` : ""}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        <div className={`font-bold ${grossPnl >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
                          Gross: {grossPnl >= 0 ? "+" : ""}{fmtNum(grossPnl)}
                        </div>
                        <div className={`text-[10px] font-bold ${netPnl >= 0 ? "text-emerald-200" : "text-rose-200"}`}>
                          Net: {netPnl >= 0 ? "+" : ""}{fmtNum(netPnl)}
                        </div>
                        <div className="text-[9px] text-zinc-500" title={t.chargesLabel ?? "Est. paper assumption"}>
                          Est. charges (paper): {fmtNum(estCharges)}
                          {estCharges === 0 ? " (0 bps)" : " (est.)"}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-zinc-300 whitespace-normal min-w-[300px] text-[10px] leading-relaxed break-words">
                        <div>
                          <span className="text-zinc-500 font-bold uppercase text-[9px]">Trigger: </span>
                          <span>{logic.setupTrigger}</span>
                        </div>
                        <div className="mt-0.5 text-zinc-400">
                          <span className="text-zinc-500 font-bold uppercase text-[9px]">Rule: </span>
                          <span>{logic.riskExitRule}</span>
                        </div>
                        {logic.rawDetail && (
                          <div className="mt-1">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedTradeIds((prev) => ({
                                  ...prev,
                                  [t.id]: !prev[t.id],
                                }))
                              }
                              className="text-[9px] text-cyan-400 hover:text-cyan-300 cursor-pointer underline"
                            >
                              {isExpanded ? "Hide full rationale" : "Show full rationale"}
                            </button>
                            {isExpanded && (
                              <div className="mt-1 p-1.5 rounded bg-[#090c10] border border-white/10 text-zinc-400 break-words">
                                {logic.rawDetail}
                              </div>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
