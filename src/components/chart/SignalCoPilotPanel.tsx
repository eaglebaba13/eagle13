import React, { useMemo, useState } from "react";
import { Download, Pause, Play, ShieldAlert, Trash2 } from "lucide-react";
import {
  exportSignalJournalCsv,
  MAX_AGENT_SL_PTS,
  MIN_AGENT_SL_PTS,
  summarizeSignalJournal,
  type CoPilotMode,
  type LiveSignalRecord,
  type SignalEvaluationOutcome,
  type SignalStatus,
} from "@/lib/analytics/liveSignalAgent";
import { downloadBlob } from "@/lib/download";

export interface SignalCoPilotPanelProps {
  readonly symbol: string;
  readonly currencySymbol: string;
  readonly coPilotMode: CoPilotMode;
  readonly onChangeCoPilotMode: (mode: CoPilotMode) => void;
  readonly isActive: boolean;
  readonly onToggleActive: () => void;
  readonly maxSlPts: number;
  readonly onChangeMaxSlPts: (pts: number) => void;
  readonly lastOutcome: SignalEvaluationOutcome | null;
  readonly signals: readonly LiveSignalRecord[];
  readonly onClearJournal: () => void;
}

const STATUS_BADGE: Record<SignalStatus, string> = {
  ACTIVE: "bg-cyan-500/15 text-cyan-300 border-cyan-500/35",
  TP1_HIT: "bg-emerald-500/15 text-emerald-300 border-emerald-500/35",
  TP2_HIT: "bg-emerald-500/20 text-emerald-200 border-emerald-400/50",
  TP3_HIT: "bg-amber-500/20 text-amber-300 border-amber-500/45",
  SL_HIT: "bg-rose-500/15 text-rose-300 border-rose-500/35",
  EOD_CLOSED: "bg-zinc-800 text-zinc-300 border-zinc-700",
};

export function SignalCoPilotPanel({
  symbol,
  currencySymbol,
  coPilotMode,
  onChangeCoPilotMode,
  isActive,
  onToggleActive,
  maxSlPts,
  onChangeMaxSlPts,
  lastOutcome,
  signals,
  onClearJournal,
}: SignalCoPilotPanelProps) {
  const [dateFilter, setDateFilter] = useState<string>("");
  const [modeFilter, setModeFilter] = useState<CoPilotMode | "ALL">("ALL");

  const availableDates = useMemo(
    () => [...new Set(signals.map((s) => s.dateIst))].sort((a, b) => b.localeCompare(a)),
    [signals],
  );

  const visibleSignals = useMemo(
    () =>
      signals.filter((s) => {
        if (dateFilter && s.dateIst !== dateFilter) return false;
        if (modeFilter !== "ALL" && (s.coPilotMode ?? "LTP") !== modeFilter) return false;
        return true;
      }),
    [signals, dateFilter, modeFilter],
  );

  const summary = useMemo(
    () => summarizeSignalJournal(signals, dateFilter || undefined, modeFilter),
    [signals, dateFilter, modeFilter],
  );

  const activeSignal = useMemo(
    () =>
      signals.find(
        (s) =>
          s.symbol === symbol &&
          (s.status === "ACTIVE" || s.status === "TP1_HIT" || s.status === "TP2_HIT"),
      ) ?? null,
    [signals, symbol],
  );

  const handleExportCsv = () => {
    const csv = exportSignalJournalCsv(visibleSignals);
    downloadBlob(
      csv,
      `eaglebaba-signal-journal-${dateFilter || "all"}.csv`,
      "text/csv;charset=utf-8;",
    );
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-y-auto p-2.5 space-y-3 font-mono text-xs bg-[#090c10]">
      {/* Agent Controls */}
      <div className="p-2.5 rounded-lg bg-[#11161f] border border-white/10 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="text-[10px] uppercase tracking-wider text-amber-400 font-bold">
              AI Signal Co-Pilot
            </div>
            <div className="text-[10px] text-zinc-500">Research &amp; Journaling Only</div>
          </div>
          <button
            type="button"
            onClick={onToggleActive}
            className={`px-2.5 py-1 rounded-md text-[11px] font-bold border flex items-center gap-1 cursor-pointer transition-all ${
              isActive
                ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/45"
                : "bg-zinc-900 text-zinc-300 border-white/15 hover:border-amber-500/40"
            }`}
          >
            {isActive ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
            <span>{isActive ? "Active" : "Paused"}</span>
          </button>
        </div>

        {/* Mode Switcher: Co-Pilot for ICT vs Co-Pilot for LTP */}
        <div className="grid grid-cols-2 gap-1 p-0.5 rounded-md bg-[#090c10] border border-white/10">
          <button
            type="button"
            onClick={() => onChangeCoPilotMode("ICT")}
            className={`px-2 py-1 rounded text-[10px] font-bold transition-all cursor-pointer ${
              coPilotMode === "ICT"
                ? "bg-amber-500/20 text-amber-300 border border-amber-500/40"
                : "text-zinc-400 hover:text-zinc-200 border border-transparent"
            }`}
            title="Fractal Liquidity & Pullback (Discount/Premium Equilibrium + Sweep)"
          >
            Co-Pilot for ICT
          </button>
          <button
            type="button"
            onClick={() => onChangeCoPilotMode("LTP")}
            className={`px-2 py-1 rounded text-[10px] font-bold transition-all cursor-pointer ${
              coPilotMode === "LTP"
                ? "bg-cyan-500/20 text-cyan-300 border border-cyan-500/40"
                : "text-zinc-400 hover:text-zinc-200 border border-transparent"
            }`}
            title="Option Chain OVM-9 (#1-#7) & EOS/EOR/WTT/WTB Sweep"
          >
            Co-Pilot for LTP
          </button>
        </div>

        {/* Max SL Cap Selector (15-25 pts) */}
        <div className="flex items-center justify-between gap-2 pt-1 border-t border-white/5">
          <label htmlFor="copilot-max-sl" className="text-[11px] text-zinc-400">
            Max SL Cap ({MIN_AGENT_SL_PTS}–{MAX_AGENT_SL_PTS} pts)
          </label>
          <select
            id="copilot-max-sl"
            value={maxSlPts}
            onChange={(e) => onChangeMaxSlPts(Number(e.target.value))}
            className="bg-[#090c10] border border-white/15 rounded px-2 py-0.5 text-[11px] text-amber-300 font-bold tabular-nums"
          >
            {[15, 18, 20, 22, 25].map((pts) => (
              <option key={pts} value={pts}>
                {pts} pts
              </option>
            ))}
          </select>
        </div>

        {/* Latest Evaluation Status */}
        {lastOutcome && !lastOutcome.accepted && (
          <div
            className={`px-2 py-1.5 rounded border text-[10px] flex items-start gap-1.5 ${
              lastOutcome.reason === "REJECTED_WIDE_SL" || lastOutcome.reason === "GATED_OVM9_TRAP"
                ? "bg-rose-500/10 border-rose-500/30 text-rose-300"
                : "bg-[#090c10] border-white/10 text-zinc-400"
            }`}
          >
            <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span>
              <strong>{lastOutcome.reason}:</strong> {lastOutcome.detail}
            </span>
          </div>
        )}

        {/* Live Confluence Readiness Checklist */}
        {lastOutcome?.confluenceChecklist && (
          <div className="pt-1.5 border-t border-white/5 space-y-1">
            <div className="text-[10px] uppercase tracking-wider text-zinc-500 font-bold">
              Confluence Readiness
            </div>
            <div className="space-y-1">
              {lastOutcome.confluenceChecklist.map((item) => (
                <div
                  key={item.id}
                  className="px-2 py-1 rounded bg-[#141b26] border border-white/5 flex items-center justify-between gap-2 text-[10px] tabular-nums"
                >
                  <div className="min-w-0">
                    <div className="text-zinc-200 font-semibold truncate">{item.label}</div>
                    <div className="text-zinc-500 truncate">{item.detail}</div>
                  </div>
                  <span
                    className={`px-1.5 py-0.5 rounded text-[9px] font-bold border shrink-0 ${
                      item.status === "MET"
                        ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/35"
                        : item.status === "BLOCKED"
                          ? "bg-rose-500/15 text-rose-300 border-rose-500/35"
                          : "bg-amber-500/15 text-amber-300 border-amber-500/35"
                    }`}
                  >
                    {item.status}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Active Signal Card */}
      {activeSignal && (
        <div className="p-2.5 rounded-lg bg-[#141b26] border border-cyan-500/35 space-y-1.5">
          <div className="flex items-center justify-between gap-1">
            <span className="font-bold text-zinc-100 flex items-center gap-1.5">
              <span>{activeSignal.symbol} · {activeSignal.direction}</span>
              <span className="px-1 py-0.2 rounded text-[9px] bg-white/10 text-zinc-300 border border-white/10">
                {activeSignal.coPilotMode ?? "LTP"}
              </span>
            </span>
            <span className={`px-1.5 py-0.5 rounded text-[10px] border font-bold ${STATUS_BADGE[activeSignal.status]}`}>
              {activeSignal.status}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-1 text-[11px] tabular-nums">
            <div className="text-zinc-400">
              Entry: <strong className="text-zinc-100">{currencySymbol}{activeSignal.entryPrice}</strong>
            </div>
            <div className="text-zinc-400">
              SL ({activeSignal.slPoints}p):{" "}
              <strong className={activeSignal.breakevenArmed ? "text-emerald-300" : "text-rose-300"}>
                {currencySymbol}{activeSignal.slPrice}
                {activeSignal.breakevenArmed ? " (BE)" : ""}
              </strong>
            </div>
            <div className="text-zinc-400">
              TP1/2: <strong className="text-emerald-300">{activeSignal.tp1} / {activeSignal.tp2}</strong>
            </div>
            <div className="text-zinc-400">
              TP3: <strong className="text-amber-300">{activeSignal.tp3}</strong>
            </div>
          </div>
          <div className="text-[10px] text-zinc-400">{activeSignal.rationale}</div>
        </div>
      )}

      {/* Daily P&L Summary Cards */}
      <div className="grid grid-cols-2 gap-1.5 tabular-nums">
        <div className="p-2 rounded-lg bg-[#11161f] border border-white/10">
          <div className="text-[10px] text-zinc-500">NET POINTS</div>
          <div className={`text-sm font-bold ${summary.netPoints >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
            {summary.netPoints >= 0 ? "+" : ""}{summary.netPoints} pts
          </div>
        </div>
        <div className="p-2 rounded-lg bg-[#11161f] border border-white/10">
          <div className="text-[10px] text-zinc-500">EST. P&amp;L (INR)</div>
          <div className={`text-sm font-bold ${summary.netPnlInr >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
            {summary.netPnlInr >= 0 ? "+" : ""}₹{summary.netPnlInr.toLocaleString("en-IN")}
          </div>
        </div>
        <div className="p-2 rounded-lg bg-[#11161f] border border-white/10">
          <div className="text-[10px] text-zinc-500">WIN RATE</div>
          <div className="text-xs font-bold text-zinc-200">
            {summary.winRatePct}% ({summary.wins}W / {summary.losses}L / {summary.breakeven}BE)
          </div>
        </div>
        <div className="p-2 rounded-lg bg-[#11161f] border border-white/10">
          <div className="text-[10px] text-zinc-500">BEST / WORST</div>
          <div className="text-xs font-bold text-zinc-200">
            <span className="text-emerald-300">+{summary.bestTradePts}</span> /{" "}
            <span className="text-rose-300">{summary.worstTradePts}</span>
          </div>
        </div>
      </div>

      {/* Post-Mortem Insights */}
      <div className="p-2.5 rounded-lg bg-[#11161f] border border-white/10 space-y-1">
        <div className="text-[10px] uppercase tracking-wider text-zinc-400 font-bold">
          Daily Post-Mortem
        </div>
        {summary.postMortemInsights.map((line, i) => (
          <div key={i} className="text-[11px] text-zinc-300 leading-relaxed">
            • {line}
          </div>
        ))}
      </div>

      {/* Journal Filter & Export */}
      <div className="flex items-center justify-between gap-1">
        <select
          aria-label="Filter journal by mode"
          value={modeFilter}
          onChange={(e) => setModeFilter(e.target.value as CoPilotMode | "ALL")}
          className="bg-[#11161f] border border-white/10 rounded px-1.5 py-1 text-[10px] text-amber-300 font-bold"
        >
          <option value="ALL">All</option>
          <option value="ICT">ICT</option>
          <option value="LTP">LTP</option>
        </select>
        <select
          aria-label="Filter journal by date"
          value={dateFilter}
          onChange={(e) => setDateFilter(e.target.value)}
          className="flex-1 min-w-0 bg-[#11161f] border border-white/10 rounded px-2 py-1 text-[11px] text-zinc-200"
        >
          <option value="">All Dates ({signals.length})</option>
          {availableDates.map((d) => (
            <option key={d} value={d}>
              {d}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={handleExportCsv}
          disabled={visibleSignals.length === 0}
          className="px-2 py-1 rounded border border-white/10 bg-[#11161f] hover:border-amber-500/40 text-zinc-300 text-[11px] flex items-center gap-1 cursor-pointer disabled:opacity-40"
          title="Export Signal Journal CSV"
        >
          <Download className="w-3 h-3" />
          <span>CSV</span>
        </button>
        <button
          type="button"
          onClick={onClearJournal}
          disabled={signals.length === 0}
          className="p-1.5 rounded border border-white/10 bg-[#11161f] hover:border-rose-500/40 text-zinc-400 hover:text-rose-300 cursor-pointer disabled:opacity-40"
          title="Clear Signal Journal"
        >
          <Trash2 className="w-3 h-3" />
        </button>
      </div>

      {/* Journal List */}
      <div className="space-y-1.5">
        {visibleSignals.length === 0 ? (
          <div className="p-4 text-center text-[11px] text-zinc-500 border border-white/5 rounded-lg">
            No signals logged yet. Toggle Co-Pilot Active during market confluence.
          </div>
        ) : (
          visibleSignals.slice(0, 40).map((sig) => (
            <div
              key={sig.signalId}
              className="p-2 rounded-lg bg-[#11161f] border border-white/10 space-y-1 tabular-nums"
            >
              <div className="flex items-center justify-between gap-1">
                <span className="font-bold text-zinc-200 flex items-center gap-1.5">
                  <span>{sig.symbol} · {sig.direction}</span>
                  <span className="px-1 py-0.2 rounded text-[9px] bg-white/10 text-zinc-300 border border-white/10">
                    {sig.coPilotMode ?? "LTP"}
                  </span>
                </span>
                <span className={`px-1.5 py-0.5 rounded text-[9px] border font-bold ${STATUS_BADGE[sig.status]}`}>
                  {sig.status}
                </span>
              </div>
              <div className="flex items-center justify-between text-[10px] text-zinc-400">
                <span>
                  {sig.dateIst} {sig.timeIst} · {sig.ovm9Scenario}
                </span>
                <span className={`font-bold ${sig.pnlPoints >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
                  {sig.pnlPoints >= 0 ? "+" : ""}{sig.pnlPoints}p (₹{sig.estimatedPnlInr})
                </span>
              </div>
              <div className="text-[10px] text-zinc-500">
                Entry {sig.entryPrice} · SL {sig.slPrice} ({sig.slPoints}p) · TP1 {sig.tp1}
                {sig.exitReason ? ` · ${sig.exitReason}` : ""}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
