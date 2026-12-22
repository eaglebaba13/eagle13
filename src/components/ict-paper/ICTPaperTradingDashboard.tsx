import React, { useEffect, useMemo, useState } from "react";
import { Activity, Download, RotateCcw, ShieldCheck, TrendingUp } from "lucide-react";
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
  computeDeskKpiInvariants,
  computePerOrderCharges,
  formatPaperOptionSymbol,
  getKillZoneLabel,
  getRiskCapAudit,
  type GtfPaperTradeGateStatus,
  type PerOrderChargeBreakdown,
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
  readonly chargeBreakdown?: PerOrderChargeBreakdown;
  readonly riskReason?: string | null;
  readonly kzEnforced?: boolean | null;
  readonly kzLabel?: string | null;
  readonly entryBarIndex?: number | null;
  readonly exitBarIndex?: number | null;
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

export interface IctEquityPoint {
  readonly timestamp: string;
  readonly equity: number;
  readonly realizedBalance: number;
}

export interface IctPaperState {
  readonly startCapital?: number;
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
  readonly noEntryAfterIst?: string;
  readonly squareOffTimeIst?: string;
  readonly notionalFeeBps?: number;
  readonly rolloverBps8h?: number;
  readonly trades: readonly IctPaperTrade[];
  readonly equityHistory: readonly IctEquityPoint[];
  readonly perAsset: Readonly<Record<string, IctAssetMetric>>;
  readonly updatedAt: string;
}

export interface NiftyFallbackQuote {
  readonly price: number;
  readonly change?: number | null;
  readonly changePct?: number | null;
  readonly lastVerifiedAt?: string | null;
  readonly label?: string | null;
}

export interface ICTPaperTradingDashboardProps {
  readonly streamUrl?: string;
  readonly stateUrl?: string;
  readonly niftyFallbackQuote?: NiftyFallbackQuote | null;
}

const PAGE_SIZE = 200;
const MODEL_OPTIONS = [
  "ALL",
  "Model 11",
  "Model 12",
  "Model 13",
  "Silver Bullet",
  "Unicorn",
  "IFVG",
  "CRT",
  "AMD",
] as const;
const ASSET_OPTIONS = ["ALL", "NIFTY50", "GOLD", "BTCUSDT"] as const;
const STRATEGY_OPTIONS = [
  { id: "ALL", label: "ALL" },
  { id: "ICT", label: "ICT" },
  { id: "SCREENER_1M", label: "SCREENER 1M" },
] as const;
const GTF_OPTIONS = [
  { id: "ALL", label: "ALL" },
  { id: "PASS", label: "PASS" },
  { id: "NO-TRADE", label: "NO-TRADE" },
  { id: "OUT-OF-SCOPE", label: "OUT-OF-SCOPE" },
] as const;

const fmtNum = (n: number | null | undefined, digits = 2) =>
  n == null || !Number.isFinite(n)
    ? "—"
    : n.toLocaleString("en-IN", { minimumFractionDigits: digits, maximumFractionDigits: digits });

const fmtInr = (n: number | null | undefined, digits = 2) =>
  n == null || !Number.isFinite(n) ? "—" : `₹${fmtNum(n, digits)}`;

const fmtShortIst = (iso: string) => {
  const dt = new Date(iso);
  if (!Number.isFinite(dt.getTime())) return iso.slice(0, 16);
  return dt.toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
};

function readInitialFilters() {
  if (typeof window === "undefined") {
    return {
      strategy: "ALL" as "ALL" | "ICT" | "SCREENER_1M",
      model: "ALL",
      gtf: "ALL" as "ALL" | GtfPaperTradeGateStatus,
      asset: "ALL",
      page: 1,
    };
  }
  const sp = new URLSearchParams(window.location.search);
  const st = (sp.get("strategy") || "ALL").toUpperCase();
  const strategy = (st === "ICT" || st === "SCREENER_1M" ? st : "ALL") as
    | "ALL"
    | "ICT"
    | "SCREENER_1M";
  const gtfRaw = (sp.get("gtf") || "ALL").toUpperCase();
  const gtf = (
    gtfRaw === "PASS" || gtfRaw === "NO-TRADE" || gtfRaw === "OUT-OF-SCOPE"
      ? gtfRaw
      : "ALL"
  ) as "ALL" | GtfPaperTradeGateStatus;
  const pageNum = Math.max(1, Number.parseInt(sp.get("page") || "1", 10) || 1);
  return {
    strategy,
    model: sp.get("model") || "ALL",
    gtf,
    asset: sp.get("asset") || "ALL",
    page: pageNum,
  };
}

export function ICTPaperTradingDashboard({
  streamUrl = "/api/ict-paper/stream",
  stateUrl = "/api/ict-paper/state",
  niftyFallbackQuote = null,
}: ICTPaperTradingDashboardProps) {
  const initial = useMemo(() => readInitialFilters(), []);
  const [state, setState] = useState<IctPaperState | null>(null);
  const [connection, setConnection] = useState<
    "CONNECTING" | "LIVE_SSE" | "POLLING" | "UNAVAILABLE"
  >("CONNECTING");
  const [strategyFilter, setStrategyFilter] = useState<"ALL" | "ICT" | "SCREENER_1M">(
    initial.strategy,
  );
  const [modelFilter, setModelFilter] = useState<string>(initial.model);
  const [gtfFilter, setGtfFilter] = useState<"ALL" | GtfPaperTradeGateStatus>(initial.gtf);
  const [assetFilter, setAssetFilter] = useState<string>(initial.asset);
  const [page, setPage] = useState<number>(initial.page);
  const [showSecondaryFeeds, setShowSecondaryFeeds] = useState(false);
  const [expandedTradeIds, setExpandedTradeIds] = useState<Record<string, boolean>>({});
  const [hoveredEqIdx, setHoveredEqIdx] = useState<number | null>(null);

  // Persist filter state & pagination in URL query string
  useEffect(() => {
    if (typeof window === "undefined") return;
    const sp = new URLSearchParams(window.location.search);
    const setOrDel = (k: string, v: string, dflt: string) => {
      if (v === dflt) sp.delete(k);
      else sp.set(k, v);
    };
    setOrDel("strategy", strategyFilter, "ALL");
    setOrDel("model", modelFilter, "ALL");
    setOrDel("gtf", gtfFilter, "ALL");
    setOrDel("asset", assetFilter, "ALL");
    setOrDel("page", String(page), "1");
    const qs = sp.toString();
    const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`;
    window.history.replaceState(null, "", nextUrl);
  }, [strategyFilter, modelFilter, gtfFilter, assetFilter, page]);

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

  const startCapital = state?.startCapital ?? state?.initialBalance ?? 100000;
  const kpiInvariants = useMemo(
    () => computeDeskKpiInvariants(state?.trades ?? [], startCapital),
    [state?.trades, startCapital],
  );
  const inScopeKpi = kpiInvariants.inScope;
  const outScopeKpi = kpiInvariants.outOfScope;

  const allTrades = state?.trades ?? [];

  const matchesModel = (t: IctPaperTrade, mdl: string) => {
    if (mdl === "ALL") return true;
    const m = t.model.includes(mdl);
    const tag =
      (mdl === "IFVG" && t.setupTag === "ICT_IFVG") ||
      (mdl === "CRT" && t.setupTag === "ICT_CRT") ||
      (mdl === "AMD" && t.setupTag === "ICT_AMD");
    return m || tag;
  };

  const chipCounts = useMemo(() => {
    const strategy: Record<string, number> = { ALL: allTrades.length, ICT: 0, SCREENER_1M: 0 };
    const model: Record<string, number> = {};
    const gtf: Record<string, number> = { ALL: allTrades.length, PASS: 0, "NO-TRADE": 0, "OUT-OF-SCOPE": 0 };
    const asset: Record<string, number> = { ALL: allTrades.length };
    for (const mdl of MODEL_OPTIONS) model[mdl] = mdl === "ALL" ? allTrades.length : 0;
    for (const sym of ASSET_OPTIONS) asset[sym] = sym === "ALL" ? allTrades.length : 0;

    for (const t of allTrades) {
      const s = (t.strategy ?? "ICT").toUpperCase();
      strategy[s] = (strategy[s] ?? 0) + 1;
      for (const mdl of MODEL_OPTIONS) {
        if (mdl !== "ALL" && matchesModel(t, mdl)) model[mdl] += 1;
      }
      const g = classifyPaperTradeGtfGate(t).status;
      gtf[g] = (gtf[g] ?? 0) + 1;
      asset[t.symbol] = (asset[t.symbol] ?? 0) + 1;
    }
    return { strategy, model, gtf, asset };
  }, [allTrades]);

  const filteredTrades = useMemo(() => {
    return allTrades.filter((t) => {
      const strat = (t.strategy ?? "ICT").toUpperCase();
      if (strategyFilter === "ICT" && strat !== "ICT") return false;
      if (strategyFilter === "SCREENER_1M" && strat !== "SCREENER_1M") return false;
      if (assetFilter !== "ALL" && t.symbol !== assetFilter) return false;
      if (!matchesModel(t, modelFilter)) return false;
      if (gtfFilter !== "ALL" && classifyPaperTradeGtfGate(t).status !== gtfFilter) return false;
      return true;
    });
  }, [allTrades, strategyFilter, assetFilter, modelFilter, gtfFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredTrades.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageStart = (safePage - 1) * PAGE_SIZE;
  const visibleTrades = useMemo(
    () => filteredTrades.slice(pageStart, pageStart + PAGE_SIZE),
    [filteredTrades, pageStart],
  );

  const handleResetFilters = () => {
    setStrategyFilter("ALL");
    setModelFilter("ALL");
    setGtfFilter("ALL");
    setAssetFilter("ALL");
    setPage(1);
  };

  const hasActiveFilter =
    strategyFilter !== "ALL" || modelFilter !== "ALL" || gtfFilter !== "ALL" || assetFilter !== "ALL";

  const setupTagBreakdown = useMemo(() => {
    return (["ICT_IFVG", "ICT_CRT", "ICT_AMD"] as const).map((tag) => {
      const tagged = allTrades.filter((t) => t.setupTag === tag);
      const closed = tagged.filter((t) => t.status === "CLOSED");
      const wins = closed.filter((t) => t.pnl > 0).length;
      const winRate = closed.length > 0 ? (wins / closed.length) * 100 : 0;
      const netPnl = closed.reduce((acc, t) => acc + t.pnl, 0);
      return { tag, total: tagged.length, closed: closed.length, winRate, netPnl };
    });
  }, [allTrades]);

  // Equity curve geometry: x-domain = first..last snapshot, rupee Y-axis, baseline, max-drawdown shading
  const equityChart = useMemo(() => {
    const pts = state?.equityHistory ?? [];
    if (pts.length < 2) return null;
    const W = 800;
    const H = 180;
    const PAD_L = 78;
    const PAD_R = 16;
    const PAD_T = 16;
    const PAD_B = 28;
    const plotW = W - PAD_L - PAD_R;
    const plotH = H - PAD_T - PAD_B;

    const eqVals = pts.map((p) => p.equity);
    const minVal = Math.min(...eqVals, startCapital);
    const maxVal = Math.max(...eqVals, startCapital);
    const padSpan = Math.max(500, (maxVal - minVal) * 0.12);
    const yMin = minVal - padSpan * 0.5;
    const yMax = maxVal + padSpan * 0.5;
    const ySpan = Math.max(1, yMax - yMin);

    const xOf = (i: number) => PAD_L + (i / (pts.length - 1)) * plotW;
    const yOf = (v: number) => PAD_T + (1 - (v - yMin) / ySpan) * plotH;

    let peak = pts[0].equity;
    let peakIdx = 0;
    let maxDdAbs = 0;
    let ddStartIdx = 0;
    let ddEndIdx = 0;
    const mapped = pts.map((p, i) => {
      if (p.equity > peak) {
        peak = p.equity;
        peakIdx = i;
      }
      const dd = peak - p.equity;
      if (dd > maxDdAbs) {
        maxDdAbs = dd;
        ddStartIdx = peakIdx;
        ddEndIdx = i;
      }
      return {
        ...p,
        idx: i,
        x: xOf(i),
        y: yOf(p.equity),
        drawdown: dd,
      };
    });

    const polyline = mapped.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
    const baselineY = yOf(startCapital);
    const ddRect =
      maxDdAbs > 0 && ddEndIdx > ddStartIdx
        ? {
            x: xOf(ddStartIdx),
            width: Math.max(2, xOf(ddEndIdx) - xOf(ddStartIdx)),
            y: PAD_T,
            height: plotH,
            maxDdAbs,
            maxDdPct: startCapital > 0 ? (maxDdAbs / startCapital) * 100 : 0,
          }
        : null;

    const yTicks = [yMax, startCapital, yMin].map((val) => ({
      val,
      y: yOf(val),
    }));

    return {
      W,
      H,
      PAD_L,
      PAD_R,
      PAD_T,
      PAD_B,
      plotW,
      plotH,
      mapped,
      polyline,
      baselineY,
      ddRect,
      yTicks,
      firstTs: pts[0].timestamp,
      lastTs: pts[pts.length - 1].timestamp,
    };
  }, [state?.equityHistory, startCapital]);

  const handleExportExcel = () => {
    if (filteredTrades.length === 0) return;
    const nowMs = Date.now();
    const bytes = buildPaperJournalXlsx(filteredTrades, {
      equity: inScopeKpi.equity,
      realizedBalance: inScopeKpi.startCapital + inScopeKpi.realizedPnl,
      floatingPnl: inScopeKpi.floatingPnl,
      winRatePct: inScopeKpi.winRatePct,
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
          <div className="text-[11px] uppercase tracking-widest text-amber-400 font-bold">
            EagleBABA · ICT Strategy Lane &amp; Screener 1m Research Journal
          </div>
          <h1 className="text-lg font-bold text-zinc-100 mt-0.5">
            PAPER-TRADING DESK
          </h1>
          <p className="text-[11px] text-zinc-300">
            Paper-Trading &amp; Research Only · No Entry After {state?.noEntryAfterIst ?? "15:00"} IST · Square-Off {state?.squareOffTimeIst ?? "15:25"} IST · Max Hold {state?.maxHoldMinutes ?? 240}m
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="px-2.5 py-1 rounded-md text-[11px] font-bold border bg-[#141b26] border-rose-500/35 text-rose-300">
            LIVE EXECUTION: DISABLED
          </span>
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

      {/* Headline KPI Cards — IN_SCOPE (Indian Indices / Non-Ban F&O) ONLY */}
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-300 px-1">
          <span>
            <strong className="text-emerald-300">IN-SCOPE HEADLINE KPIs</strong> · Start Capital: <strong className="text-zinc-100">{fmtInr(inScopeKpi.startCapital)}</strong>
          </span>
          <span className="text-zinc-300">
            Out-of-Scope (GOLD/BTCUSDT) isolated: Realized{" "}
            <strong className={outScopeKpi.realizedPnl >= 0 ? "text-emerald-300" : "text-rose-300"}>
              {outScopeKpi.realizedPnl >= 0 ? "+" : ""}{fmtInr(outScopeKpi.realizedPnl)}
            </strong>{" "}
            · Floating {outScopeKpi.floatingPnl >= 0 ? "+" : ""}{fmtInr(outScopeKpi.floatingPnl)} · n={outScopeKpi.closedTrades}
          </span>
        </div>
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
          <div className="p-3 rounded-xl bg-[#11161f] border border-white/10">
            <div className="text-[11px] text-zinc-300">IN-SCOPE EQUITY</div>
            <div className="text-base font-bold text-zinc-100 mt-1">
              {fmtInr(inScopeKpi.equity)}
            </div>
            <div className="text-[11px] text-zinc-400 mt-0.5">
              Start {fmtInr(inScopeKpi.startCapital, 0)}
            </div>
          </div>
          <div className="p-3 rounded-xl bg-[#11161f] border border-white/10">
            <div className="text-[11px] text-zinc-300">REALIZED (IN-SCOPE)</div>
            <div className={`text-base font-bold mt-1 ${inScopeKpi.realizedPnl >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
              {inScopeKpi.realizedPnl >= 0 ? "+" : ""}{fmtInr(inScopeKpi.realizedPnl)}
            </div>
            <div className="text-[11px] text-zinc-400 mt-0.5">
              n={inScopeKpi.closedTrades} closed
            </div>
          </div>
          <div className="p-3 rounded-xl bg-[#11161f] border border-white/10">
            <div className="text-[11px] text-zinc-300">FLOATING (IN-SCOPE)</div>
            <div className={`text-base font-bold mt-1 ${inScopeKpi.floatingPnl >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
              {inScopeKpi.floatingPnl >= 0 ? "+" : ""}{fmtInr(inScopeKpi.floatingPnl)}
            </div>
            <div className="text-[11px] text-zinc-400 mt-0.5">
              {inScopeKpi.openTrades} open
            </div>
          </div>
          <div className="p-3 rounded-xl bg-[#11161f] border border-white/10">
            <div className="text-[11px] text-zinc-300">WIN RATE (IN-SCOPE)</div>
            <div className="text-base font-bold text-cyan-300 mt-1">
              {fmtNum(inScopeKpi.winRatePct, 1)}%{" "}
              <span className="text-[11px] font-normal text-zinc-300">
                (n={inScopeKpi.closedTrades})
              </span>
            </div>
            <div className="text-[11px] text-zinc-400 mt-0.5">
              {inScopeKpi.wins}W / {inScopeKpi.losses}L
            </div>
          </div>
          <div
            className="p-3 rounded-xl bg-[#141b26] border border-amber-500/30"
            title="Each trade records the active governor risk % at entry time. Historical 1.00% rows coexist with an active 0.50% GOVERNOR_CUT cap after a loss or 5 consecutive wins."
          >
            <div className="text-[11px] text-amber-300 flex items-center gap-1">
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>ICT RISK GOVERNOR</span>
            </div>
            <div className="text-base font-bold text-amber-300 mt-1">
              {fmtNum(state?.currentRiskPct ?? 1.0, 2)}%{" "}
              <span className="text-[11px] text-zinc-300 font-normal">
                {state?.riskCutActive ? "(GOVERNOR_CUT)" : "(Base 1.00%)"}
              </span>
            </div>
            <div className="text-[11px] text-zinc-300 mt-0.5">
              Entry-time cap (1.00% rows historical)
            </div>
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
                    <span className="px-1.5 py-0.5 rounded text-[11px] font-bold border bg-emerald-500/15 text-emerald-300 border-emerald-500/35">
                      PRIMARY GTF SCOPE
                    </span>
                  </div>
                  <span
                    className={`px-2 py-0.5 rounded text-[11px] border font-bold ${
                      m?.inKillZone
                        ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/35"
                        : "bg-zinc-900 text-zinc-300 border-white/15"
                    }`}
                  >
                    {m?.inKillZone ? "KILL ZONE ACTIVE" : "STANDBY"}
                  </span>
                </div>
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  {(() => {
                    const livePx = m?.price ?? 0;
                    const useFallback =
                      sym === "NIFTY50" &&
                      livePx <= 0 &&
                      niftyFallbackQuote != null &&
                      niftyFallbackQuote.price > 0;
                    const displayPx = useFallback ? niftyFallbackQuote.price : livePx;
                    return (
                      <>
                        <div className="flex flex-wrap items-baseline gap-2">
                          <span className="text-lg font-bold text-zinc-100">
                            {displayPx > 0 ? fmtInr(displayPx, 2) : "—"}
                          </span>
                          {useFallback && (
                            <span className="text-[11px] text-zinc-300">
                              {niftyFallbackQuote.change != null && niftyFallbackQuote.changePct != null && (
                                <span
                                  className={
                                    niftyFallbackQuote.change >= 0 ? "text-emerald-300" : "text-rose-300"
                                  }
                                >
                                  {niftyFallbackQuote.change >= 0 ? "+" : ""}
                                  {fmtNum(niftyFallbackQuote.change, 2)} (
                                  {niftyFallbackQuote.changePct >= 0 ? "+" : ""}
                                  {fmtNum(niftyFallbackQuote.changePct, 2)}%)
                                </span>
                              )}
                            </span>
                          )}
                        </div>
                        <span className="text-[11px] text-zinc-300">
                          {useFallback
                            ? `${m?.feedStatus ?? "MARKET_CLOSED"} · ${niftyFallbackQuote.label ?? "LAST CLOSE"}${
                                niftyFallbackQuote.lastVerifiedAt
                                  ? ` (${formatIstTimestamp(niftyFallbackQuote.lastVerifiedAt)})`
                                  : ""
                              }`
                            : (m?.feedStatus ?? "CONNECTING")}
                        </span>
                      </>
                    );
                  })()}
                </div>
                <div className="text-[11px] text-zinc-300 truncate">{m?.killZoneLabel ?? "—"}</div>
                {m?.lastGatedReason && (
                  <div className="text-[11px] text-amber-300 font-bold truncate" title={m.lastGatedReason}>
                    Gate: {m.lastGatedReason}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  <span
                    className={`px-1.5 py-0.5 rounded text-[11px] font-bold border ${
                      m?.amdPhase === "DISTRIBUTION"
                        ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/35"
                        : m?.amdPhase === "MANIPULATION"
                          ? "bg-amber-500/15 text-amber-300 border-amber-500/35"
                          : "bg-[#090c10] text-zinc-300 border-white/15"
                    }`}
                  >
                    AMD: {m?.amdPhase ?? "ACCUMULATION"}
                  </span>
                  <span
                    className={`px-1.5 py-0.5 rounded text-[11px] font-bold border ${
                      m?.crtStatus && m.crtStatus !== "INSIDE_RANGE"
                        ? "bg-cyan-500/15 text-cyan-300 border-cyan-500/35"
                        : "bg-[#090c10] text-zinc-300 border-white/15"
                    }`}
                  >
                    CRT: {m?.crtStatus ?? "INSIDE_RANGE"}
                  </span>
                  {m?.ifvgActive && (
                    <span className="px-1.5 py-0.5 rounded text-[11px] font-bold border bg-purple-500/15 text-purple-300 border-purple-500/35">
                      IFVG TRIGGER
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-3 gap-2 pt-2 border-t border-white/10 text-[11px]">
                  <div>
                    <span className="text-zinc-400 block">OPEN / CLOSED</span>
                    <strong className="text-zinc-100">{m?.openTrades ?? 0} / {m?.closedTrades ?? 0}</strong>
                  </div>
                  <div>
                    <span className="text-zinc-400 block">WIN RATE</span>
                    <strong className="text-cyan-300">
                      {fmtNum(m?.winRatePct ?? 0, 1)}% (n={m?.closedTrades ?? 0})
                    </strong>
                  </div>
                  <div>
                    <span className="text-zinc-400 block">REALIZED P&amp;L</span>
                    <strong className={(m?.realizedPnl ?? 0) >= 0 ? "text-emerald-300" : "text-rose-300"}>
                      {fmtInr(m?.realizedPnl ?? 0)}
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
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <span className="px-1.5 py-0.5 rounded font-bold border bg-zinc-500/15 text-zinc-200 border-white/20">
                OUT-OF-SCOPE / SECONDARY FEEDS
              </span>
              <span className="text-zinc-300">
                GOLD &amp; BTCUSDT (separate from IN-SCOPE KPIs) · n={outScopeKpi.closedTrades} · Realized {fmtInr(outScopeKpi.realizedPnl)}
              </span>
            </div>
            <span className="text-[11px] font-bold text-cyan-300 whitespace-nowrap">
              {showSecondaryFeeds ? "Hide ▲" : "Show ▼"}
            </span>
          </button>
          {showSecondaryFeeds && (
            <div className="p-3 pt-2 grid grid-cols-1 md:grid-cols-2 gap-3 border-t border-white/10">
              {SECONDARY_OUT_OF_SCOPE_ASSETS.map((sym) => {
                const m = state?.perAsset?.[sym];
                return (
                  <div key={sym} className="p-3 rounded-xl bg-[#090c10] border border-white/10 space-y-2">
                    <div className="flex items-center justify-between">
                      <div className="font-bold text-sm text-zinc-100 flex items-center gap-1.5">
                        <Activity className="w-3.5 h-3.5 text-zinc-300" />
                        <span>{sym}</span>
                        <span className="px-1.5 py-0.5 rounded text-[11px] font-bold border bg-zinc-500/15 text-zinc-300 border-white/20">
                          OUT-OF-SCOPE
                        </span>
                      </div>
                      <span
                        className={`px-2 py-0.5 rounded text-[11px] border font-bold ${
                          m?.inKillZone
                            ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/35"
                            : "bg-zinc-900 text-zinc-300 border-white/15"
                        }`}
                      >
                        {m?.inKillZone ? "KILL ZONE ACTIVE" : "STANDBY"}
                      </span>
                    </div>
                    <div className="flex items-baseline justify-between">
                      <span className="text-base font-bold text-zinc-100">{fmtNum(m?.price)}</span>
                      <span className="text-[11px] text-zinc-300">{m?.feedStatus ?? "CONNECTING"}</span>
                    </div>
                    <div className="text-[11px] text-zinc-300 truncate">{m?.killZoneLabel ?? "—"}</div>
                    <div className="grid grid-cols-3 gap-2 pt-2 border-t border-white/10 text-[11px]">
                      <div>
                        <span className="text-zinc-400 block">OPEN / CLOSED</span>
                        <strong className="text-zinc-100">{m?.openTrades ?? 0} / {m?.closedTrades ?? 0}</strong>
                      </div>
                      <div>
                        <span className="text-zinc-400 block">WIN RATE</span>
                        <strong className="text-cyan-300">
                          {fmtNum(m?.winRatePct ?? 0, 1)}% (n={m?.closedTrades ?? 0})
                        </strong>
                      </div>
                      <div>
                        <span className="text-zinc-400 block">REALIZED P&amp;L</span>
                        <strong className={(m?.realizedPnl ?? 0) >= 0 ? "text-emerald-300" : "text-rose-300"}>
                          {fmtInr(m?.realizedPnl ?? 0)}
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

      {/* Equity Curve — full card width, rupee Y-axis, baseline, max-DD shading, tooltip */}
      <div className="p-4 rounded-xl bg-[#11161f] border border-white/10 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="space-y-0.5">
            <div className="flex flex-wrap items-center gap-2 font-bold text-zinc-100">
              <TrendingUp className="w-4 h-4 text-emerald-400" />
              <span>EQUITY CURVE (₹)</span>
              <span className="font-normal text-zinc-300">
                Baseline: {fmtInr(startCapital, 0)}
              </span>
            </div>
            {equityChart && (
              <div className="text-[11px] text-zinc-300">
                Scope: <strong>Total ICT ledger</strong> (IN-SCOPE + GOLD/BTCUSDT) · Window: {fmtShortIst(equityChart.firstTs)} → {fmtShortIst(equityChart.lastTs)} IST · {state?.equityHistory?.length ?? 0} snapshots
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3 text-zinc-300">
            {equityChart?.ddRect && (
              <span
                className="text-rose-300 font-bold"
                title="Peak-to-trough drawdown across the plotted Total ICT ledger equity snapshots"
              >
                Max DD (Total ledger): -{fmtInr(equityChart.ddRect.maxDdAbs, 0)} ({fmtNum(equityChart.ddRect.maxDdPct, 2)}%)
              </span>
            )}
          </div>
        </div>
        {equityChart ? (
          <div className="relative w-full">
            <svg
              viewBox={`0 0 ${equityChart.W} ${equityChart.H}`}
              className="w-full h-auto block"
              onMouseLeave={() => setHoveredEqIdx(null)}
            >
              {/* Max drawdown shading */}
              {equityChart.ddRect && (
                <rect
                  x={equityChart.ddRect.x}
                  y={equityChart.ddRect.y}
                  width={equityChart.ddRect.width}
                  height={equityChart.ddRect.height}
                  fill="rgba(244, 63, 94, 0.14)"
                />
              )}
              {/* Y gridlines & rupee labels */}
              {equityChart.yTicks.map((t, idx) => (
                <g key={idx}>
                  <line
                    x1={equityChart.PAD_L}
                    x2={equityChart.W - equityChart.PAD_R}
                    y1={t.y}
                    y2={t.y}
                    stroke={idx === 1 ? "rgba(229, 184, 105, 0.55)" : "rgba(255,255,255,0.08)"}
                    strokeDasharray={idx === 1 ? "5 4" : undefined}
                    strokeWidth={idx === 1 ? 1.2 : 1}
                  />
                  <text
                    x={equityChart.PAD_L - 8}
                    y={t.y + 4}
                    textAnchor="end"
                    fill={idx === 1 ? "#f6d48b" : "#d4d4d8"}
                    fontSize="11"
                    fontFamily="ui-monospace, monospace"
                  >
                    ₹{Math.round(t.val).toLocaleString("en-IN")}
                  </text>
                </g>
              ))}
              {/* Equity polyline */}
              <polyline
                fill="none"
                stroke="#10b981"
                strokeWidth="2"
                points={equityChart.polyline}
              />
              {/* X-domain first / last snapshot labels */}
              <text
                x={equityChart.PAD_L}
                y={equityChart.H - 6}
                textAnchor="start"
                fill="#d4d4d8"
                fontSize="11"
                fontFamily="ui-monospace, monospace"
              >
                {fmtShortIst(equityChart.firstTs)}
              </text>
              <text
                x={equityChart.W - equityChart.PAD_R}
                y={equityChart.H - 6}
                textAnchor="end"
                fill="#d4d4d8"
                fontSize="11"
                fontFamily="ui-monospace, monospace"
              >
                {fmtShortIst(equityChart.lastTs)}
              </text>
              {/* Hover targets */}
              {equityChart.mapped.map((pt) => (
                <circle
                  key={pt.idx}
                  cx={pt.x}
                  cy={pt.y}
                  r={hoveredEqIdx === pt.idx ? 4.5 : 8}
                  fill={hoveredEqIdx === pt.idx ? "#10b981" : "transparent"}
                  stroke={hoveredEqIdx === pt.idx ? "#ffffff" : "transparent"}
                  strokeWidth={1.5}
                  className="cursor-crosshair"
                  onMouseEnter={() => setHoveredEqIdx(pt.idx)}
                />
              ))}
            </svg>
            {hoveredEqIdx !== null && equityChart.mapped[hoveredEqIdx] && (
              <div className="mt-1.5 px-3 py-1.5 rounded bg-[#090c10] border border-white/15 flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-200">
                <span>{formatIstTimestamp(equityChart.mapped[hoveredEqIdx].timestamp)}</span>
                <span>Equity: <strong>{fmtInr(equityChart.mapped[hoveredEqIdx].equity)}</strong></span>
                <span>Realized: <strong>{fmtInr(equityChart.mapped[hoveredEqIdx].realizedBalance)}</strong></span>
                <span className="text-rose-300">
                  DD: -{fmtInr(equityChart.mapped[hoveredEqIdx].drawdown)}
                </span>
              </div>
            )}
          </div>
        ) : (
          <div className="h-28 flex items-center justify-center text-zinc-300 text-[11px]">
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
              <span className="text-[11px] font-bold text-cyan-300">{item.tag}</span>
              <div className="text-[11px] text-zinc-300 mt-0.5">
                {item.total} trades (n={item.closed} closed)
              </div>
            </div>
            <div className="text-right">
              <div className="text-xs font-bold text-zinc-100">
                {fmtNum(item.winRate, 1)}% WR (n={item.closed})
              </div>
              <div
                className={`text-[11px] font-bold ${
                  item.netPnl >= 0 ? "text-emerald-300" : "text-rose-300"
                }`}
              >
                {fmtInr(item.netPnl)}
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* Trade Journal */}
      <div className="rounded-xl bg-[#11161f] border border-white/10 overflow-hidden">
        <div className="p-3.5 border-b border-white/10 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span
              className="font-bold text-zinc-100 text-xs"
              title="Headline KPIs reflect IN-SCOPE Indian ICT trades only. The table defaults to ALL (TOTAL, including secondary out-of-scope feeds GOLD/BTCUSDT and Screener 1m rows)."
            >
              ACTIVE &amp; CLOSED PAPER TRADES — {filteredTrades.length === 0 ? "0 of 0" : `${visibleTrades.length} of ${filteredTrades.length}`} TOTAL{" "}
              <span className="text-[11px] font-normal text-zinc-300">
                (IN-SCOPE: {chipCounts.gtf["PASS"] + chipCounts.gtf["NO-TRADE"]} · OUT-OF-SCOPE: {chipCounts.gtf["OUT-OF-SCOPE"]})
              </span>
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {hasActiveFilter && (
                <button
                  type="button"
                  onClick={handleResetFilters}
                  className="px-2.5 py-1 rounded text-[11px] font-bold border bg-[#090c10] text-zinc-200 border-white/20 hover:bg-white/10 cursor-pointer flex items-center gap-1"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset</span>
                </button>
              )}
              <button
                type="button"
                onClick={handleExportExcel}
                disabled={filteredTrades.length === 0}
                className="px-2.5 py-1 rounded text-[11px] font-bold border bg-[#141b26] text-emerald-300 border-emerald-500/35 hover:bg-emerald-500/15 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer flex items-center gap-1.5"
                title="Download filtered journal & desk summary as .xlsx"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export Excel (.xlsx)</span>
              </button>
            </div>
          </div>

          {/* Labelled filter groups with live counts */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[11px]">
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Strategy filter">
              <span className="text-zinc-300 font-bold">Strategy:</span>
              {STRATEGY_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => { setStrategyFilter(opt.id); setPage(1); }}
                  className={`px-2 py-0.5 rounded text-[11px] font-bold border cursor-pointer ${
                    strategyFilter === opt.id
                      ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
                      : "bg-[#090c10] text-zinc-300 border-white/15 hover:text-white"
                  }`}
                >
                  {opt.label} ({chipCounts.strategy[opt.id] ?? 0})
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Model filter">
              <span className="text-zinc-300 font-bold">Model:</span>
              {MODEL_OPTIONS.map((mdl) => (
                <button
                  key={mdl}
                  type="button"
                  onClick={() => { setModelFilter(mdl); setPage(1); }}
                  className={`px-2 py-0.5 rounded text-[11px] font-bold border cursor-pointer ${
                    modelFilter === mdl
                      ? "bg-cyan-500/20 text-cyan-300 border-cyan-500/40"
                      : "bg-[#090c10] text-zinc-300 border-white/15 hover:text-white"
                  }`}
                >
                  {mdl} ({chipCounts.model[mdl] ?? 0})
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="GTF filter">
              <span className="text-zinc-300 font-bold">GTF:</span>
              {GTF_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => { setGtfFilter(opt.id); setPage(1); }}
                  className={`px-2 py-0.5 rounded text-[11px] font-bold border cursor-pointer ${
                    gtfFilter === opt.id
                      ? opt.id === "PASS"
                        ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
                        : opt.id === "NO-TRADE"
                          ? "bg-rose-500/20 text-rose-300 border-rose-500/40"
                          : "bg-zinc-500/25 text-zinc-100 border-zinc-400/40"
                      : "bg-[#090c10] text-zinc-300 border-white/15 hover:text-white"
                  }`}
                >
                  {opt.label} ({chipCounts.gtf[opt.id] ?? 0})
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Instrument filter">
              <span className="text-zinc-300 font-bold">Instrument:</span>
              {ASSET_OPTIONS.map((sym) => (
                <button
                  key={sym}
                  type="button"
                  onClick={() => { setAssetFilter(sym); setPage(1); }}
                  className={`px-2 py-0.5 rounded text-[11px] font-bold border cursor-pointer ${
                    assetFilter === sym
                      ? "bg-amber-500/20 text-amber-300 border-amber-500/40"
                      : "bg-[#090c10] text-zinc-300 border-white/15 hover:text-white"
                  }`}
                >
                  {sym} ({chipCounts.asset[sym] ?? 0})
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="w-full overflow-x-auto">
          <table className="w-full min-w-[1220px] text-left text-[11px]">
            <thead className="bg-[#141b26] text-zinc-300 text-[11px] whitespace-nowrap">
              <tr>
                <th className="px-3 py-2.5">SYMBOL</th>
                <th className="px-3 py-2.5">MODEL / DIR / KZ</th>
                <th className="px-3 py-2.5">TIME / HOLD (IST)</th>
                <th className="px-3 py-2.5">ENTRY / SL / TP</th>
                <th className="px-3 py-2.5">RISK %</th>
                <th className="px-3 py-2.5">STATUS</th>
                <th className="px-3 py-2.5 text-right">GROSS / NET P&amp;L</th>
                <th className="px-3 py-2.5 min-w-[300px]">TRADE LOGIC &amp; EXIT RULE</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/10">
              {visibleTrades.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-3 py-6 text-center text-zinc-300 text-[11px]">
                    No paper trades match the active filters.
                  </td>
                </tr>
              ) : (
                visibleTrades.map((t) => {
                  const displaySymbol = formatPaperOptionSymbol(t.optionSymbol ?? t.symbol, t.opened_at);
                  const entryIst = formatIstTimestamp(t.opened_at);
                  const exitIst = t.closed_at ? formatIstTimestamp(t.closed_at) : "—";
                  const holdStr = formatHoldDuration(t.opened_at, t.closed_at, t.holdMinutes);
                  const grossPnl = t.grossPnl ?? t.pnl;
                  const chargeBd =
                    t.chargeBreakdown ??
                    computePerOrderCharges({
                      symbol: t.symbol,
                      entry_price: t.entry_price,
                      exit_price: t.exit_price,
                      quantity: t.quantity,
                      direction: t.direction,
                      holdMinutes: t.holdMinutes ?? 0,
                      feeBps: state?.notionalFeeBps,
                      rolloverBps8h: state?.rolloverBps8h,
                    });
                  const estCharges = chargeBd.total;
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
                        : "bg-zinc-500/15 text-zinc-200 border-white/20";
                  const isOutOfScopeRow = gtfGate.status === "OUT-OF-SCOPE";
                  const riskAudit = getRiskCapAudit(t.risk_pct, {
                    riskReason: t.riskReason,
                    riskCutActive: state?.riskCutActive,
                    isOutOfScope: isOutOfScopeRow,
                  });
                  const kzLabel = t.kzLabel ?? getKillZoneLabel(t);

                  return (
                    <tr key={t.id} className="hover:bg-white/5 align-top">
                      <td className="px-3 py-2 font-bold text-zinc-100 leading-snug">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="whitespace-nowrap">{displaySymbol}</span>
                          <span
                            className={`px-1.5 py-0.5 rounded text-[11px] font-bold border whitespace-nowrap ${gtfBadgeClass}`}
                            title={`GTF Gate: ${gtfGate.reason}`}
                          >
                            {gtfGate.status}
                          </span>
                        </div>
                        {t.optionSymbol && (
                          <div className="text-[11px] text-zinc-300 font-normal mt-0.5">
                            Δ{fmtNum(t.delta, 2)} · Idx SL {fmtNum(t.indexSlPoints, 1)}p · {t.lots ?? 1}L ({t.quantity} qty)
                          </div>
                        )}
                        {t.strategy === "SCREENER_1M" && (
                          <div className="text-[11px] text-emerald-300 font-normal mt-0.5">
                            SCREENER 1M{t.bucket ? ` · ${t.bucket}` : ""} · 1m 5/15 EMA
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        <div>
                          <span className={t.optionType === "PE" || t.direction === "SHORT" ? "text-rose-300 font-bold" : "text-emerald-300 font-bold"}>
                            {t.optionType ?? t.direction}
                          </span>{" "}
                          <span className="text-zinc-300">· {t.model}</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1 mt-1">
                          {t.setupTag && (
                            <span className="px-1.5 py-0.5 rounded text-[11px] font-bold border bg-[#141b26] text-cyan-300 border-cyan-500/30">
                              {t.setupTag}
                            </span>
                          )}
                          <span
                            className={`px-1.5 py-0.5 rounded text-[11px] font-bold border whitespace-nowrap ${
                              kzLabel === "KZ: enforced"
                                ? "bg-emerald-500/10 text-emerald-300 border-emerald-500/30"
                                : "bg-amber-500/10 text-amber-300 border-amber-500/30"
                            }`}
                          >
                            {kzLabel}
                          </span>
                        </div>
                      </td>
                      <td className="px-3 py-2 text-[11px] leading-tight">
                        <div className="text-zinc-100">In: {entryIst}</div>
                        <div className="text-zinc-300">Out: {exitIst}</div>
                        <div className="text-cyan-300 font-bold mt-0.5">Hold: {holdStr}</div>
                      </td>
                      <td className="px-3 py-2 text-[11px] leading-tight">
                        <div className="text-zinc-100 font-bold">Entry: {fmtNum(t.entry_price)}</div>
                        <div className="text-zinc-300">
                          SL: {fmtNum(t.sl_price)}{" "}
                          {t.be_moved && <span className="text-emerald-300 font-bold">(BE)</span>}
                        </div>
                        <div className="text-zinc-200">
                          TP: {fmtNum(t.tp_price)}
                          {t.tp1Price != null ? ` (TP1: ${fmtNum(t.tp1Price)})` : ""}
                        </div>
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="space-y-1">
                          <div className="text-zinc-100">{fmtNum(t.risk_pct, 2)}%</div>
                          {!riskAudit.isInvariant && riskAudit.badgeLabel && (
                            <span
                              className={`inline-block px-1.5 py-0.5 rounded text-[11px] font-bold border whitespace-nowrap ${
                                riskAudit.severity === "VIOLATION"
                                  ? "bg-rose-500/15 text-rose-300 border-rose-500/35"
                                  : "bg-amber-500/15 text-amber-300 border-amber-500/35"
                              }`}
                              title={riskAudit.note ?? undefined}
                            >
                              {riskAudit.badgeLabel}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-2.5">
                        <span
                          className={`px-1.5 py-0.5 rounded text-[11px] font-bold border whitespace-nowrap ${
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
                          Gross: {grossPnl >= 0 ? "+" : ""}{fmtInr(grossPnl)}
                        </div>
                        <div className={`text-[11px] font-bold ${netPnl >= 0 ? "text-emerald-200" : "text-rose-200"}`}>
                          Net: {netPnl >= 0 ? "+" : ""}{fmtInr(netPnl)}
                        </div>
                        <div
                          className="text-[11px] text-zinc-300 underline decoration-dotted cursor-help"
                          title={chargeBd.formula}
                        >
                          Charges: {fmtInr(estCharges)}
                        </div>
                      </td>
                      <td className="px-3 py-2 text-zinc-200 whitespace-normal min-w-[280px] max-w-[420px] text-[11px] leading-snug break-words">
                        <div>
                          <span className="text-zinc-300 font-bold uppercase">Trigger: </span>
                          <span>{logic.setupTrigger}</span>
                        </div>
                        <div className="mt-0.5 text-zinc-300">
                          <span className="text-zinc-300 font-bold uppercase">Rule: </span>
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
                              className="text-[11px] text-cyan-300 hover:text-cyan-200 cursor-pointer underline"
                            >
                              {isExpanded ? "Hide full rationale" : "Show full rationale"}
                            </button>
                            {isExpanded && (
                              <div className="mt-1 p-2 rounded bg-[#090c10] border border-white/15 text-zinc-300 break-words">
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

        {/* Pagination bar */}
        <div className="px-3.5 py-2.5 border-t border-white/10 flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-300">
          <span>
            Showing <strong className="text-zinc-100">{visibleTrades.length}</strong> of{" "}
            <strong className="text-zinc-100">{filteredTrades.length}</strong> trades (page {safePage}/{totalPages}, page size {PAGE_SIZE})
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={safePage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="px-2.5 py-1 rounded border border-white/20 bg-[#090c10] text-zinc-200 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
            >
              Prev
            </button>
            <button
              type="button"
              disabled={safePage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="px-2.5 py-1 rounded border border-white/20 bg-[#090c10] text-zinc-200 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
            >
              Next
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
