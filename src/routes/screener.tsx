import { useCallback, useEffect, useMemo, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Bell, BellOff, ExternalLink, RefreshCw, Search, Smartphone } from "lucide-react";
import { NavMenuTrigger } from "@/components/navigation/NavMenuTrigger";
import { WhatsAppBridgeModal } from "@/components/notifications/WhatsAppBridgeModal";
import { ThemeToggle } from "@/components/ThemeToggle";
import {
  filterScreenerResults,
  type ScreenerAssetBucket,
  type ScreenerDirectionFilter,
  type ScreenerSnapshot,
} from "@/lib/analytics/intradayReversalScreener";
import { fetchIntradayReversalScreener } from "@/lib/analytics/intradayReversalScreener.functions";

export const Route = createFileRoute("/screener")({
  component: IntradayReversalScreenerPage,
  head: () => ({
    meta: [{ title: "Intraday Reversal Screener | EagleBABA" }],
  }),
});

const ASSET_BUCKETS: readonly ("ALL" | ScreenerAssetBucket)[] = [
  "ALL",
  "INDEX",
  "F&O",
  "GOLD",
  "SILVER",
  "BTC",
];

const DIRECTION_FILTERS: readonly { id: ScreenerDirectionFilter; label: string }[] = [
  { id: "ALL", label: "ALL" },
  { id: "BULLISH_REVERSAL", label: "BULLISH REVERSAL" },
  { id: "BEARISH_REVERSAL", label: "BEARISH REVERSAL" },
  { id: "CONFIRMED_1M_EMA", label: "1M EMA CONFIRMED" },
];

function fmt(val: number | null | undefined, digits = 2): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "—";
  return val.toFixed(digits);
}

function fmtIstTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const match = iso.match(/T(\d{2}:\d{2}:\d{2})/);
  return match ? `${match[1]} IST` : iso;
}

function IntradayReversalScreenerPage() {
  const [snapshot, setSnapshot] = useState<ScreenerSnapshot | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [bucketFilter, setBucketFilter] = useState<"ALL" | ScreenerAssetBucket>("ALL");
  const [directionFilter, setDirectionFilter] = useState<ScreenerDirectionFilter>("ALL");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [visibleCount, setVisibleCount] = useState<number>(50);
  const [autoRefreshSec, setAutoRefreshSec] = useState<0 | 15 | 30>(30);
  const [alertsEnabled, setAlertsEnabled] = useState<boolean>(true);
  const [waModalOpen, setWaModalOpen] = useState<boolean>(false);

  const loadSnapshot = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchIntradayReversalScreener({ data: { alertsEnabled } });
      setSnapshot(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to refresh screener feed");
    } finally {
      setLoading(false);
    }
  }, [alertsEnabled]);

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  useEffect(() => {
    if (autoRefreshSec === 0) return;
    const id = setInterval(() => {
      void loadSnapshot();
    }, autoRefreshSec * 1000);
    return () => clearInterval(id);
  }, [autoRefreshSec, loadSnapshot]);

  const filtered = useMemo(
    () =>
      filterScreenerResults(
        snapshot?.results ?? [],
        bucketFilter,
        directionFilter,
        searchQuery,
      ),
    [snapshot?.results, bucketFilter, directionFilter, searchQuery],
  );

  useEffect(() => {
    setVisibleCount(50);
  }, [bucketFilter, directionFilter, searchQuery]);

  const visibleRows = useMemo(
    () => filtered.slice(0, visibleCount),
    [filtered, visibleCount],
  );

  const bucketCounts = useMemo(() => {
    const all = snapshot?.results ?? [];
    return {
      ALL: all.length,
      INDEX: all.filter((r) => r.bucket === "INDEX").length,
      "F&O": all.filter((r) => r.bucket === "F&O").length,
      GOLD: all.filter((r) => r.bucket === "GOLD").length,
      SILVER: all.filter((r) => r.bucket === "SILVER").length,
      BTC: all.filter((r) => r.bucket === "BTC").length,
    } as Record<"ALL" | ScreenerAssetBucket, number>;
  }, [snapshot?.results]);

  const summary = useMemo(() => {
    const all = snapshot?.results ?? [];
    return {
      total: all.length,
      live: all.filter((r) => r.marketStatus !== "UNAVAILABLE" && r.ltp !== null).length,
      bullish: all.filter((r) => r.reversalDirection === "BULLISH_REVERSAL").length,
      bearish: all.filter((r) => r.reversalDirection === "BEARISH_REVERSAL").length,
      confirmed: all.filter(
        (r) => r.emaStatus === "CONFIRMED_BUY" || r.emaStatus === "CONFIRMED_SELL",
      ).length,
    };
  }, [snapshot?.results]);

  return (
    <div className="min-h-screen bg-[#090c10] text-zinc-200 flex flex-col font-mono tabular-nums">
      <header className="px-4 py-2.5 border-b border-white/10 bg-[#090c10]/95 flex items-center justify-between">
        <div className="flex items-center gap-2 text-xs">
          <span className="font-bold text-amber-400 tracking-wider">EAGLEBABA</span>
          <span className="text-zinc-600">/</span>
          <span className="text-zinc-300">Intraday Reversal Screener</span>
        </div>
        <div className="flex items-center gap-2">
          <ThemeToggle />
          <NavMenuTrigger />
        </div>
      </header>

      <main className="flex-1 p-4 max-w-7xl w-full mx-auto space-y-4">
        {/* Top Banner */}
        <div className="p-4 rounded-xl bg-[#11161f] border border-white/10 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-[10px] uppercase tracking-widest text-amber-400 font-bold">
              EagleBABA Multi-Asset Intraday Reversal Screener · Research &amp; Scanning Only
            </div>
            <h1 className="text-lg font-bold text-zinc-100 mt-0.5">
              5m Triple-Oscillator + 1m EMA (5/15/50) Scanner
            </h1>
            <p className="text-[11px] text-zinc-400">
              Bullish: RSI(14) &lt; 30 · Stoch &lt; 20 · %R &lt; -80 · Green 5m | Bearish: RSI(14) &gt; 70 · Stoch &gt; 80 · %R &gt; -20 · Red 5m
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <span
              className={`px-2.5 py-1 rounded border font-bold ${
                summary.total > 0 && summary.live === summary.total
                  ? "bg-emerald-500/15 border-emerald-500/35 text-emerald-300"
                  : "bg-[#141b26] border-white/10 text-zinc-200"
              }`}
            >
              Live: {summary.live} / {summary.total}
            </span>
            <span className="px-2.5 py-1 rounded bg-[#141b26] border border-white/10 text-zinc-300">
              Updated: {fmtIstTime(snapshot?.generatedAtIst)}
            </span>

            <div className="flex items-center rounded bg-[#141b26] border border-white/10 overflow-hidden">
              {([0, 15, 30] as const).map((sec) => (
                <button
                  key={sec}
                  type="button"
                  onClick={() => setAutoRefreshSec(sec)}
                  className={`px-2 py-1 text-[10px] font-bold cursor-pointer ${
                    autoRefreshSec === sec
                      ? "bg-amber-500/20 text-amber-300"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {sec === 0 ? "AUTO: OFF" : `${sec}s`}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => setAlertsEnabled((prev) => !prev)}
              className={`px-2.5 py-1 rounded border font-bold flex items-center gap-1.5 cursor-pointer ${
                alertsEnabled
                  ? "bg-emerald-500/15 border-emerald-500/35 text-emerald-300"
                  : "bg-[#141b26] border-white/10 text-zinc-400"
              }`}
              title={
                snapshot?.alertStatus?.lastDispatchedAtIst
                  ? `Last alert: ${snapshot.alertStatus.lastAlertLabel} @ ${fmtIstTime(snapshot.alertStatus.lastDispatchedAtIst)}`
                  : "Auto-send Telegram & WhatsApp alerts on 1m EMA (5/15/50) confirmation"
              }
            >
              {alertsEnabled ? (
                <Bell className="w-3.5 h-3.5" />
              ) : (
                <BellOff className="w-3.5 h-3.5" />
              )}
              Alerts: {alertsEnabled ? "ON" : "OFF"}
              {snapshot?.alertStatus?.lastDispatchedAtIst && (
                <span className="text-[10px] text-zinc-300 font-normal">
                  ({snapshot.alertStatus.lastAlertLabel})
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setWaModalOpen(true)}
              className="px-2.5 py-1 rounded bg-[#141b26] border border-white/10 hover:border-emerald-500/40 text-zinc-200 flex items-center gap-1.5 cursor-pointer"
            >
              <Smartphone className="w-3.5 h-3.5 text-emerald-400" />
              WhatsApp Bridge
            </button>

            <button
              type="button"
              onClick={() => void loadSnapshot()}
              disabled={loading}
              className="px-3 py-1 rounded bg-[#141b26] border border-white/10 hover:border-amber-500/40 text-zinc-200 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </button>
          </div>
        </div>

        {/* Summary KPI Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="p-3 rounded-xl bg-[#11161f] border border-white/10">
            <div className="text-[10px] text-zinc-400">WATCHLIST SCANNED</div>
            <div className="text-xl font-bold text-zinc-100 mt-1">{summary.total}</div>
          </div>
          <div className="p-3 rounded-xl bg-[#11161f] border border-white/10">
            <div className="text-[10px] text-zinc-400">5M BULLISH REVERSAL</div>
            <div className="text-xl font-bold text-emerald-400 mt-1">{summary.bullish}</div>
          </div>
          <div className="p-3 rounded-xl bg-[#11161f] border border-white/10">
            <div className="text-[10px] text-zinc-400">5M BEARISH REVERSAL</div>
            <div className="text-xl font-bold text-rose-400 mt-1">{summary.bearish}</div>
          </div>
          <div className="p-3 rounded-xl bg-[#11161f] border border-white/10">
            <div className="text-[10px] text-zinc-400">1M EMA CONFIRMED</div>
            <div className="text-xl font-bold text-cyan-300 mt-1">{summary.confirmed}</div>
          </div>
        </div>

        {error && (
          <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs">
            {error}
          </div>
        )}

        {/* Filter Bar + Table */}
        <div className="rounded-xl bg-[#11161f] border border-white/10 overflow-hidden">
          <div className="p-3 border-b border-white/10 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1">
              {ASSET_BUCKETS.map((b) => (
                <button
                  key={b}
                  type="button"
                  onClick={() => setBucketFilter(b)}
                  className={`px-2.5 py-1 rounded text-[10px] font-bold border cursor-pointer ${
                    bucketFilter === b
                      ? "bg-amber-500/20 text-amber-300 border-amber-500/40"
                      : "bg-[#090c10] text-zinc-400 border-white/10 hover:text-zinc-200"
                  }`}
                >
                  {b} ({bucketCounts[b] ?? 0})
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="w-3 h-3 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search symbol..."
                  className="pl-7 pr-2.5 py-1 rounded bg-[#090c10] border border-white/10 text-[11px] text-zinc-200 placeholder:text-zinc-500 focus:outline-none focus:border-amber-500/40 w-40"
                />
              </div>

              <div className="flex flex-wrap items-center gap-1">
                {DIRECTION_FILTERS.map((df) => (
                  <button
                    key={df.id}
                    type="button"
                    onClick={() => setDirectionFilter(df.id)}
                    className={`px-2.5 py-1 rounded text-[10px] font-bold border cursor-pointer ${
                      directionFilter === df.id
                        ? "bg-cyan-500/20 text-cyan-300 border-cyan-500/40"
                        : "bg-[#090c10] text-zinc-400 border-white/10 hover:text-zinc-200"
                    }`}
                  >
                    {df.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left whitespace-nowrap text-[11px]">
              <thead className="bg-[#141b26] text-zinc-400 text-[10px]">
                <tr>
                  <th className="px-3 py-2.5">SYMBOL</th>
                  <th className="px-3 py-2.5">BUCKET</th>
                  <th className="px-3 py-2.5 text-right">LTP</th>
                  <th className="px-3 py-2.5 text-right">5M RSI</th>
                  <th className="px-3 py-2.5 text-right">5M STOCH</th>
                  <th className="px-3 py-2.5 text-right">5M %R</th>
                  <th className="px-3 py-2.5">5M CANDLE</th>
                  <th className="px-3 py-2.5">1M EMA (5/15/50)</th>
                  <th className="px-3 py-2.5">REVERSAL STATUS</th>
                  <th className="px-3 py-2.5 text-right">CHART</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {visibleRows.length === 0 ? (
                  <tr>
                    <td colSpan={10} className="px-3 py-8 text-center text-zinc-500">
                      {loading
                        ? "Scanning multi-asset 5m & 1m feeds…"
                        : "No instruments match the selected filters."}
                    </td>
                  </tr>
                ) : (
                  visibleRows.map((row) => (
                    <tr key={row.symbol} className="hover:bg-white/5">
                      <td className="px-3 py-2.5">
                        <div className="flex items-center gap-2">
                          <span className="font-bold text-zinc-100">{row.displayName}</span>
                          <span
                            className={`px-1.5 py-0.5 rounded text-[9px] font-bold border ${
                              row.marketStatus === "LIVE"
                                ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/35"
                                : row.marketStatus === "MARKET_CLOSED"
                                  ? "bg-zinc-500/15 text-zinc-400 border-white/10"
                                  : "bg-amber-500/15 text-amber-300 border-amber-500/35"
                            }`}
                          >
                            {row.marketStatus === "MARKET_CLOSED" ? "CLOSED" : row.marketStatus}
                          </span>
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-zinc-400">{row.bucket}</td>
                      <td className="px-3 py-2.5 text-right font-bold text-zinc-100">
                        {fmt(row.ltp)}
                      </td>
                      <td
                        className={`px-3 py-2.5 text-right ${
                          row.rsi14 !== null && row.rsi14 < 30
                            ? "text-emerald-300 font-bold"
                            : row.rsi14 !== null && row.rsi14 > 70
                              ? "text-rose-300 font-bold"
                              : "text-zinc-300"
                        }`}
                      >
                        {fmt(row.rsi14)}
                      </td>
                      <td
                        className={`px-3 py-2.5 text-right ${
                          row.stochK !== null && row.stochK < 20
                            ? "text-emerald-300 font-bold"
                            : row.stochK !== null && row.stochK > 80
                              ? "text-rose-300 font-bold"
                              : "text-zinc-300"
                        }`}
                      >
                        {fmt(row.stochK)}
                      </td>
                      <td
                        className={`px-3 py-2.5 text-right ${
                          row.williamsR14 !== null && row.williamsR14 < -80
                            ? "text-emerald-300 font-bold"
                            : row.williamsR14 !== null && row.williamsR14 > -20
                              ? "text-rose-300 font-bold"
                              : "text-zinc-300"
                        }`}
                      >
                        {fmt(row.williamsR14)}
                      </td>
                      <td className="px-3 py-2.5">
                        {row.candle5mColor ? (
                          <span
                            className={`px-1.5 py-0.5 rounded text-[9px] font-bold border ${
                              row.candle5mColor === "GREEN"
                                ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/35"
                                : row.candle5mColor === "RED"
                                  ? "bg-rose-500/15 text-rose-300 border-rose-500/35"
                                  : "bg-zinc-500/15 text-zinc-400 border-white/10"
                            }`}
                          >
                            {row.candle5mColor}
                          </span>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        {row.marketStatus === "UNAVAILABLE" ? (
                          <span className="text-zinc-500">—</span>
                        ) : (
                          <div className="space-y-0.5">
                            <div className="flex items-center gap-1.5">
                              <span
                                className={`px-1.5 py-0.5 rounded text-[9px] font-bold border ${
                                  row.emaStatus === "CONFIRMED_BUY"
                                    ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/35"
                                    : row.emaStatus === "CONFIRMED_SELL"
                                      ? "bg-rose-500/15 text-rose-300 border-rose-500/35"
                                      : row.emaStatus === "WATCH_1M_EMA"
                                        ? "bg-amber-500/15 text-amber-300 border-amber-500/35"
                                        : "bg-[#141b26] text-zinc-400 border-white/10"
                                }`}
                              >
                                {row.emaStatus}
                              </span>
                              {row.lifecycleStage === "ACTIVE" && (
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[9px] font-bold border ${
                                    row.beTrailActive
                                      ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/35"
                                      : "bg-cyan-500/15 text-cyan-300 border-cyan-500/35"
                                  }`}
                                >
                                  {row.trailStatus ?? "ACTIVE"}
                                </span>
                              )}
                              {row.lifecycleStage === "WATCH_LATCHED" && (
                                <span className="px-1.5 py-0.5 rounded text-[9px] font-bold border bg-amber-500/10 text-amber-300 border-amber-500/30">
                                  LATCHED
                                </span>
                              )}
                            </div>
                            <div className="text-[10px] text-zinc-400 flex flex-wrap items-center gap-2">
                              {row.triggeredAtIst && (
                                <span>Trig {row.triggeredAtIst}</span>
                              )}
                              {row.entryPrice != null && (
                                <span>Entry {fmt(row.entryPrice)}</span>
                              )}
                              {row.livePnlPct != null && (
                                <span
                                  className={
                                    row.livePnlPct >= 0
                                      ? "text-emerald-300 font-bold"
                                      : "text-rose-300 font-bold"
                                  }
                                >
                                  {row.livePnlPct >= 0 ? "+" : ""}
                                  {fmt(row.livePnlPct)}%
                                </span>
                              )}
                              {row.suggestedSl !== null && (
                                <span>
                                  SL {fmt(row.suggestedSl)} ({fmt(row.slDistance)}
                                  {row.slGuardrailFlag && row.slGuardrailFlag !== "OK"
                                    ? ` · ${row.slGuardrailFlag}`
                                    : ""}
                                  )
                                </span>
                              )}
                              {row.tp1 != null && (
                                <span>TP1 {fmt(row.tp1)}</span>
                              )}
                              {row.tp2 != null && (
                                <span>TP2 {fmt(row.tp2)}</span>
                              )}
                            </div>
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        {row.marketStatus === "UNAVAILABLE" ? (
                          <span className="text-zinc-500">—</span>
                        ) : (
                          <div className="space-y-1">
                            <span
                              className={`px-2 py-0.5 rounded text-[9px] font-bold border ${
                                row.reversalDirection === "BULLISH_REVERSAL"
                                  ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/35"
                                  : row.reversalDirection === "BEARISH_REVERSAL"
                                    ? "bg-rose-500/15 text-rose-300 border-rose-500/35"
                                    : "bg-[#141b26] text-zinc-500 border-white/10"
                              }`}
                            >
                              {row.reversalDirection.replace("_", " ")}
                            </span>
                            {row.gtfChecklist && (
                              <div className="text-[9px] text-zinc-400 leading-tight whitespace-normal max-w-[240px]">
                                <span
                                  className={
                                    row.gtfChecklist.eligibleForOptionBuying
                                      ? "text-cyan-300 font-bold"
                                      : "text-amber-300 font-bold"
                                  }
                                >
                                  {row.gtfChecklist.eligibleForOptionBuying
                                    ? `GTF: ${row.gtfChecklist.direction}`
                                    : `GTF: ${row.gtfChecklist.gateReason ?? "EXCLUDED"}`}
                                </span>
                                {row.gtfChecklist.expectedMovePct != null &&
                                  ` · Exp ${row.gtfChecklist.expectedMovePct}%`}
                                {` · ${row.gtfChecklist.timeWindow} · ${row.gtfChecklist.ivContext} · ${row.gtfChecklist.spreadLiquidity}`}
                                {row.gtfChecklist.foBanStatus !== "N/A" &&
                                  ` · Ban: ${row.gtfChecklist.foBanStatus}`}
                              </div>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        <Link
                          to="/live-chart"
                          search={{ symbol: row.liveChartSymbol }}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#141b26] border border-white/10 hover:border-amber-500/40 text-zinc-200 text-[10px]"
                        >
                          Chart
                          <ExternalLink className="w-3 h-3" />
                        </Link>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {filtered.length > visibleRows.length && (
            <div className="p-3 border-t border-white/10 bg-[#141b26] flex items-center justify-between text-[11px]">
              <span className="text-zinc-400">
                Showing {visibleRows.length} of {filtered.length} instruments (Signals-First order)
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setVisibleCount((prev) => prev + 50)}
                  className="px-3 py-1 rounded bg-[#090c10] border border-white/10 hover:border-amber-500/40 text-zinc-200 font-bold cursor-pointer"
                >
                  Load More (+50)
                </button>
                <button
                  type="button"
                  onClick={() => setVisibleCount(filtered.length)}
                  className="px-3 py-1 rounded bg-[#090c10] border border-white/10 hover:border-cyan-500/40 text-cyan-300 font-bold cursor-pointer"
                >
                  Show All ({filtered.length})
                </button>
              </div>
            </div>
          )}
        </div>
      </main>

      <WhatsAppBridgeModal
        open={waModalOpen}
        onClose={() => setWaModalOpen(false)}
      />
    </div>
  );
}
