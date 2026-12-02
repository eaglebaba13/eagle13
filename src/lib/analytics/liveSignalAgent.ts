/**
 * EagleBABA LiveChart AI Signal Co-Pilot Engine
 * Pure, deterministic, research & signal-journaling engine.
 * NEVER places real broker orders (LIVE_ORDER_ENABLED remains false).
 */

import type { Ovm9ScenarioId } from "./optionChainIntelligence";

export const MIN_AGENT_SL_PTS = 15;
export const MAX_AGENT_SL_PTS = 25;
export const DEFAULT_AGENT_SL_PTS = 20;

export const CANONICAL_LOT_SIZES: Readonly<Record<string, number>> = {
  NIFTY: 25,
  NIFTY50: 25,
  BANKNIFTY: 15,
  FINNIFTY: 25,
  MIDCPNIFTY: 50,
  SENSEX: 10,
};

export function resolveLotSize(symbol: string): number {
  const upper = symbol.trim().toUpperCase();
  return CANONICAL_LOT_SIZES[upper] ?? 1;
}

export function clampMaxSlPts(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_AGENT_SL_PTS;
  return Math.max(MIN_AGENT_SL_PTS, Math.min(MAX_AGENT_SL_PTS, Math.round(value)));
}

export type AgentCandle = {
  readonly time: number; // ms or sec
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume?: number | null;
};

export type CoPilotMode = "ICT" | "LTP";

export type SignalDirection = "BUY_CE" | "BUY_PE";

export type SignalStatus =
  | "ACTIVE"
  | "TP1_HIT"
  | "TP2_HIT"
  | "TP3_HIT"
  | "SL_HIT"
  | "EOD_CLOSED";

export type SignalRejectionReason =
  | "GATED_OVM9_TRAP"
  | "SIDEWAYS_CHOP"
  | "REJECTED_WIDE_SL"
  | "NO_CONFLUENCE"
  | "DIRECTION_GATED"
  | "POST_CUTOFF";

export interface LiveSignalEvaluationInput {
  readonly coPilotMode?: CoPilotMode;
  readonly symbol: string;
  readonly candles: readonly AgentCandle[];
  readonly spotPrice: number;
  readonly timestampMs: number;
  readonly ovm9ScenarioId: Ovm9ScenarioId;
  readonly ovm9Code: string;
  readonly oneSidedGating?: "BULLISH_ONLY" | "BEARISH_ONLY" | "NONE";
  readonly eosLevel?: number | null;
  readonly eorLevel?: number | null;
  readonly wttSupportLevel?: number | null;
  readonly wtbResistanceLevel?: number | null;
  readonly vwap?: number | null;
  readonly cprPivot?: number | null;
  readonly maxSlPts?: number;
}

export interface LiveSignalRecord {
  readonly signalId: string;
  readonly coPilotMode?: CoPilotMode;
  readonly dateIst: string;
  readonly timeIst: string;
  readonly timestampMs: number;
  readonly symbol: string;
  readonly direction: SignalDirection;
  readonly ovm9Scenario: string;
  readonly ovm9ScenarioId: Ovm9ScenarioId;
  readonly entryPrice: number;
  readonly initialSlPrice: number;
  readonly slPrice: number; // trails to entryPrice after TP1_HIT
  readonly slPoints: number;
  readonly tp1: number;
  readonly tp2: number;
  readonly tp3: number;
  readonly status: SignalStatus;
  readonly exitPrice: number | null;
  readonly exitTimeIst: string | null;
  readonly exitReason: string | null;
  readonly pnlPoints: number;
  readonly estimatedPnlInr: number;
  readonly lotSize: number;
  readonly breakevenArmed: boolean;
  readonly rationale: string;
}

export type ConfluenceCheckStatus = "MET" | "PENDING" | "BLOCKED";

export interface ConfluenceCheckItem {
  readonly id: "ovm9_gate" | "ema_alignment" | "vwap_cpr" | "sweep_displacement" | "max_sl_cap";
  readonly label: string;
  readonly status: ConfluenceCheckStatus;
  readonly detail: string;
}

export type SignalEvaluationOutcome =
  | {
      readonly accepted: true;
      readonly signal: LiveSignalRecord;
      readonly ema10: number;
      readonly ema30: number;
      readonly confluenceChecklist: readonly ConfluenceCheckItem[];
    }
  | {
      readonly accepted: false;
      readonly reason: SignalRejectionReason;
      readonly detail: string;
      readonly structuralSlPts?: number;
      readonly confluenceChecklist: readonly ConfluenceCheckItem[];
    };

export function computeEma(values: readonly number[], period: number): number | null {
  if (values.length < period || period <= 0) return null;
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return Number(ema.toFixed(2));
}

export function formatIstDateTime(ms: number): { dateIst: string; timeIst: string; minutesIst: number } {
  const norm = ms > 1e11 ? ms : ms * 1000;
  const shifted = new Date(norm + 5.5 * 60 * 60 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mm = String(shifted.getUTCMinutes()).padStart(2, "0");
  const ss = String(shifted.getUTCSeconds()).padStart(2, "0");
  return {
    dateIst: `${y}-${m}-${d}`,
    timeIst: `${hh}:${mm}:${ss}`,
    minutesIst: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
  };
}

/**
 * Evaluates live price/candle structure against OVM-9, EOS/EOR sweep + displacement,
 * EMA 10/30 alignment, VWAP/CPR bias, and strict 15-25 pt max SL cap.
 */
export function evaluateLiveSignalSetup(input: LiveSignalEvaluationInput): SignalEvaluationOutcome {
  const coPilotMode: CoPilotMode = input.coPilotMode ?? "LTP";
  const maxSlPts = clampMaxSlPts(input.maxSlPts ?? DEFAULT_AGENT_SL_PTS);
  const { dateIst, timeIst, minutesIst } = formatIstDateTime(input.timestampMs);

  const hasBars = input.candles.length >= 30 && Number.isFinite(input.spotPrice) && input.spotPrice > 0;
  const closes = hasBars ? input.candles.map((c) => c.close) : [];
  const ema10 = hasBars ? computeEma(closes, 10) : null;
  const ema30 = hasBars ? computeEma(closes, 30) : null;

  let bullDisplacement = false;
  let bearDisplacement = false;
  let bullSweepZone: string | null = null;
  let bearSweepZone: string | null = null;
  let bullBias = false;
  let bearBias = false;
  let candidateSlPts: number | null = null;
  let recentSwingLow = 0;
  let recentSwingHigh = 0;
  let isSidewaysChop = false;
  let recentRangePts = 0;
  let ictEquilibriumMet = true;

  if (hasBars && ema10 != null && ema30 != null) {
    const last = input.candles[input.candles.length - 1];
    const prev = input.candles[input.candles.length - 2];
    const recentLookback = input.candles.slice(-6, -1);
    const recent6 = input.candles.slice(-6);
    recentRangePts = Number(
      (Math.max(...recent6.map((c) => c.high)) - Math.min(...recent6.map((c) => c.low))).toFixed(1),
    );
    const minRangeThreshold = Math.max(8, input.spotPrice * 0.00035);
    const minBodyThreshold = Math.max(2.5, input.spotPrice * 0.0001);
    isSidewaysChop =
      recentRangePts < minRangeThreshold || Math.abs(last.close - last.open) < minBodyThreshold;

    const priorSwingLow = Math.min(...recentLookback.map((c) => c.low));
    const priorSwingHigh = Math.max(...recentLookback.map((c) => c.high));
    recentSwingLow = Math.min(priorSwingLow, last.low);
    recentSwingHigh = Math.max(priorSwingHigh, last.high);

    const eqWindow = input.candles.slice(-24);
    const eqHigh = Math.max(...eqWindow.map((c) => c.high));
    const eqLow = Math.min(...eqWindow.map((c) => c.low));
    const eqMid = (eqHigh + eqLow) / 2;
    const eqTolerance = (eqHigh - eqLow) * 0.25;
    const inDiscount = input.spotPrice <= eqMid + eqTolerance;
    const inPremium = input.spotPrice >= eqMid - eqTolerance;
    ictEquilibriumMet = ema10 >= ema30 ? inDiscount : inPremium;

    const sweepTolerance = Math.max(5, Number((input.spotPrice * 0.0004).toFixed(2)));

    if (last.close > last.open && last.close > prev.high) {
      const sweptEos =
        coPilotMode === "LTP" &&
        input.eosLevel != null &&
        last.low <= input.eosLevel + 5 &&
        last.close > input.eosLevel;
      const sweptWtt =
        coPilotMode === "LTP" &&
        input.wttSupportLevel != null &&
        last.low <= input.wttSupportLevel + sweepTolerance &&
        last.close > input.wttSupportLevel;
      const sweptVwapOrCpr =
        (input.vwap != null && last.low <= input.vwap + sweepTolerance && last.close > input.vwap) ||
        (input.cprPivot != null &&
          last.low <= input.cprPivot + sweepTolerance &&
          last.close > input.cprPivot);
      const sweptSwingLow = last.low <= Math.min(prev.low, priorSwingLow);

      bullSweepZone = sweptEos
        ? "EOS"
        : sweptWtt
          ? "WTT Support"
          : sweptVwapOrCpr
            ? "VWAP/CPR"
            : sweptSwingLow
              ? "Swing Low"
              : null;
      bullDisplacement = bullSweepZone != null;
    }

    if (last.close < last.open && last.close < prev.low) {
      const sweptEor =
        coPilotMode === "LTP" &&
        input.eorLevel != null &&
        last.high >= input.eorLevel - 5 &&
        last.close < input.eorLevel;
      const sweptWtb =
        coPilotMode === "LTP" &&
        input.wtbResistanceLevel != null &&
        last.high >= input.wtbResistanceLevel - sweepTolerance &&
        last.close < input.wtbResistanceLevel;
      const sweptVwapOrCprBear =
        (input.vwap != null && last.high >= input.vwap - sweepTolerance && last.close < input.vwap) ||
        (input.cprPivot != null &&
          last.high >= input.cprPivot - sweepTolerance &&
          last.close < input.cprPivot);
      const sweptSwingHigh = last.high >= Math.max(prev.high, priorSwingHigh);

      bearSweepZone = sweptEor
        ? "EOR"
        : sweptWtb
          ? "WTB Resistance"
          : sweptVwapOrCprBear
            ? "VWAP/CPR"
            : sweptSwingHigh
              ? "Swing High"
              : null;
      bearDisplacement = bearSweepZone != null;
    }

    bullBias =
      ema10 > ema30 &&
      (coPilotMode === "ICT" ? inDiscount : true) &&
      (input.vwap == null || input.spotPrice >= input.vwap) &&
      (input.cprPivot == null || input.spotPrice >= input.cprPivot);

    bearBias =
      ema10 < ema30 &&
      (coPilotMode === "ICT" ? inPremium : true) &&
      (input.vwap == null || input.spotPrice <= input.vwap) &&
      (input.cprPivot == null || input.spotPrice <= input.cprPivot);

    const candidateSlPrice = ema10 >= ema30 ? recentSwingLow - 2 : recentSwingHigh + 2;
    candidateSlPts = Number(Math.abs(input.spotPrice - candidateSlPrice).toFixed(1));
  }

  const isOvm9Blocked =
    coPilotMode === "LTP" && (input.ovm9ScenarioId === 8 || input.ovm9ScenarioId === 9);
  const emaAligned = ema10 != null && ema30 != null && ema10 !== ema30;
  const vwapCprAligned =
    ema10 != null &&
    ema30 != null &&
    ((ema10 > ema30 &&
      (input.vwap == null || input.spotPrice >= input.vwap) &&
      (input.cprPivot == null || input.spotPrice >= input.cprPivot)) ||
      (ema10 < ema30 &&
        (input.vwap == null || input.spotPrice <= input.vwap) &&
        (input.cprPivot == null || input.spotPrice <= input.cprPivot)));
  const sweepConfirmed = bullDisplacement || bearDisplacement;
  const slWithinCap = candidateSlPts != null && candidateSlPts <= maxSlPts;

  const confluenceChecklist: ConfluenceCheckItem[] = [
    coPilotMode === "ICT"
      ? {
          id: "ovm9_gate",
          label: "ICT Equilibrium & Chop",
          status: isSidewaysChop ? "BLOCKED" : ictEquilibriumMet ? "MET" : "PENDING",
          detail: isSidewaysChop
            ? `Compressed chop (${recentRangePts}p range)`
            : ictEquilibriumMet
              ? "Discount/Premium aligned"
              : "Extended past equilibrium",
        }
      : {
          id: "ovm9_gate",
          label: "OVM-9 Regime Gate",
          status: isOvm9Blocked || isSidewaysChop ? "BLOCKED" : "MET",
          detail: isOvm9Blocked
            ? `${input.ovm9Code} trap/whip gated`
            : isSidewaysChop
              ? `Sideways chop (${recentRangePts}p range)`
              : `${input.ovm9Code} eligible`,
        },
    {
      id: "ema_alignment",
      label: "EMA 10 / EMA 30",
      status: emaAligned ? "MET" : "PENDING",
      detail:
        ema10 != null && ema30 != null
          ? `${ema10 > ema30 ? "BULL" : ema10 < ema30 ? "BEAR" : "FLAT"} (${ema10}/${ema30})`
          : "Need >= 30 bars",
    },
    {
      id: "vwap_cpr",
      label: "VWAP / CPR Context",
      status: vwapCprAligned ? "MET" : "PENDING",
      detail: vwapCprAligned ? "Spot aligned with VWAP/CPR" : "Awaiting VWAP/CPR alignment",
    },
    {
      id: "sweep_displacement",
      label: "Sweep + Displacement",
      status: sweepConfirmed ? "MET" : "PENDING",
      detail: bullSweepZone
        ? `Bullish ${bullSweepZone} sweep & displacement`
        : bearSweepZone
          ? `Bearish ${bearSweepZone} sweep & displacement`
          : coPilotMode === "ICT"
            ? "Awaiting liquidity sweep + displacement"
            : "Awaiting EOS/EOR or intraday swing sweep",
    },
    {
      id: "max_sl_cap",
      label: `Max SL Cap (15–25p)`,
      status: candidateSlPts == null ? "PENDING" : slWithinCap ? "MET" : "BLOCKED",
      detail:
        candidateSlPts == null
          ? `Cap ${maxSlPts}p`
          : slWithinCap
            ? `${candidateSlPts}p <= ${maxSlPts}p cap`
            : `${candidateSlPts}p > ${maxSlPts}p cap`,
    },
  ];

  // 1. OVM-9 #8 (Dual-Side Trap) and #9 (Diverging Expansion) suppressed in LTP mode
  if (isOvm9Blocked) {
    return {
      accepted: false,
      reason: "GATED_OVM9_TRAP",
      detail: `${input.ovm9Code} active — two-sided trap/expansion gated.`,
      confluenceChecklist,
    };
  }

  // 2. Sideways / low-range compression gate (avoids options SL whipsaw)
  if (isSidewaysChop) {
    return {
      accepted: false,
      reason: "SIDEWAYS_CHOP",
      detail: `Low-range sideways compression (${recentRangePts} pts) — gated to avoid options whipsaw.`,
      confluenceChecklist,
    };
  }

  // Late session entry cutoff after 15:15 IST (915 mins)
  if (minutesIst >= 915) {
    return {
      accepted: false,
      reason: "POST_CUTOFF",
      detail: "Past 15:15 IST new-entry cutoff.",
      confluenceChecklist,
    };
  }

  if (!hasBars || ema10 == null || ema30 == null) {
    return {
      accepted: false,
      reason: "NO_CONFLUENCE",
      detail: "Insufficient candle history (need >= 30 bars for EMA 10/30).",
      confluenceChecklist,
    };
  }

  let direction: SignalDirection | null = null;
  let structuralSlPrice = 0;
  let rationaleParts: string[] = [];

  if (bullDisplacement && bullBias) {
    if (input.oneSidedGating === "BEARISH_ONLY") {
      return {
        accepted: false,
        reason: "DIRECTION_GATED",
        detail: `${input.ovm9Code} is BEARISH_ONLY; bullish signal suppressed.`,
        confluenceChecklist,
      };
    }
    direction = "BUY_CE";
    structuralSlPrice = Number((recentSwingLow - 2).toFixed(2));
    rationaleParts = [
      `${input.ovm9Code}`,
      "EMA10>EMA30",
      `${bullSweepZone ?? "Bull"} sweep`,
      input.vwap != null ? "Above VWAP" : "Trend aligned",
    ];
  } else if (bearDisplacement && bearBias) {
    if (input.oneSidedGating === "BULLISH_ONLY") {
      return {
        accepted: false,
        reason: "DIRECTION_GATED",
        detail: `${input.ovm9Code} is BULLISH_ONLY; bearish signal suppressed.`,
        confluenceChecklist,
      };
    }
    direction = "BUY_PE";
    structuralSlPrice = Number((recentSwingHigh + 2).toFixed(2));
    rationaleParts = [
      `${input.ovm9Code}`,
      "EMA10<EMA30",
      `${bearSweepZone ?? "Bear"} sweep`,
      input.vwap != null ? "Below VWAP" : "Trend aligned",
    ];
  }

  if (!direction) {
    return {
      accepted: false,
      reason: "NO_CONFLUENCE",
      detail: "Waiting for EMA 10/30 + VWAP/CPR + sweep displacement confluence.",
      confluenceChecklist,
    };
  }

  const entryPrice = Number(input.spotPrice.toFixed(2));
  const rawSlPts = Math.abs(entryPrice - structuralSlPrice);

  // Strict max SL cap (15-25 pts)
  if (rawSlPts > maxSlPts) {
    return {
      accepted: false,
      reason: "REJECTED_WIDE_SL",
      detail: `Structural SL ${rawSlPts.toFixed(1)} pts exceeds ${maxSlPts} pt max cap.`,
      structuralSlPts: Number(rawSlPts.toFixed(2)),
      confluenceChecklist,
    };
  }

  const effectiveSlPts = Number(Math.max(MIN_AGENT_SL_PTS, rawSlPts).toFixed(2));
  const slPrice = Number(
    (direction === "BUY_CE" ? entryPrice - effectiveSlPts : entryPrice + effectiveSlPts).toFixed(2),
  );
  const sign = direction === "BUY_CE" ? 1 : -1;
  const tp1 = Number((entryPrice + sign * effectiveSlPts * 1.5).toFixed(2));
  const tp2 = Number((entryPrice + sign * effectiveSlPts * 2.5).toFixed(2));
  const tp3 = Number((entryPrice + sign * effectiveSlPts * 4.0).toFixed(2));
  const lotSize = resolveLotSize(input.symbol);

  return {
    accepted: true,
    ema10,
    ema30,
    confluenceChecklist,
    signal: {
      signalId: `sig-${coPilotMode}-${input.symbol}-${dateIst}-${timeIst.replace(/:/g, "")}`,
      coPilotMode,
      dateIst,
      timeIst,
      timestampMs: input.timestampMs,
      symbol: input.symbol,
      direction,
      ovm9Scenario: input.ovm9Code,
      ovm9ScenarioId: input.ovm9ScenarioId,
      entryPrice,
      initialSlPrice: slPrice,
      slPrice,
      slPoints: effectiveSlPts,
      tp1,
      tp2,
      tp3,
      status: "ACTIVE",
      exitPrice: null,
      exitTimeIst: null,
      exitReason: null,
      pnlPoints: 0,
      estimatedPnlInr: 0,
      lotSize,
      breakevenArmed: false,
      rationale: rationaleParts.join(" · "),
    },
  };
}

/**
 * Advances an active/open signal against a new price tick or candle bar:
 * - Hits TP1 -> arms breakeven trail (slPrice = entryPrice)
 * - Hits TP2 / TP3 -> updates status & realized/open PnL
 * - Hits SL -> closes as SL_HIT (or breakeven if TP1 was already hit)
 * - At >= 15:25 IST -> closes as EOD_CLOSED
 */
export function advanceSignalLifecycle(
  signal: LiveSignalRecord,
  bar: { readonly high: number; readonly low: number; readonly close: number; readonly timestampMs: number },
): LiveSignalRecord {
  if (signal.status === "SL_HIT" || signal.status === "TP3_HIT" || signal.status === "EOD_CLOSED") {
    return signal;
  }

  const { timeIst, minutesIst } = formatIstDateTime(bar.timestampMs);
  const isLong = signal.direction === "BUY_CE";

  // Check Stop-Loss first (conservative ordering)
  const hitSl = isLong ? bar.low <= signal.slPrice : bar.high >= signal.slPrice;
  if (hitSl) {
    const exitPrice = signal.slPrice;
    const pnlPoints = Number((isLong ? exitPrice - signal.entryPrice : signal.entryPrice - exitPrice).toFixed(2));
    return {
      ...signal,
      status: "SL_HIT",
      exitPrice,
      exitTimeIst: timeIst,
      exitReason: signal.breakevenArmed ? "Breakeven Stop after TP1" : "Initial Invalidation SL",
      pnlPoints,
      estimatedPnlInr: Math.round(pnlPoints * signal.lotSize),
    };
  }

  // Check TP3
  const hitTp3 = isLong ? bar.high >= signal.tp3 : bar.low <= signal.tp3;
  if (hitTp3) {
    const pnlPoints = Number((isLong ? signal.tp3 - signal.entryPrice : signal.entryPrice - signal.tp3).toFixed(2));
    return {
      ...signal,
      status: "TP3_HIT",
      slPrice: signal.entryPrice,
      breakevenArmed: true,
      exitPrice: signal.tp3,
      exitTimeIst: timeIst,
      exitReason: "Target 3 (4.0R) Hit",
      pnlPoints,
      estimatedPnlInr: Math.round(pnlPoints * signal.lotSize),
    };
  }

  // Check TP2
  const hitTp2 = isLong ? bar.high >= signal.tp2 : bar.low <= signal.tp2;
  if (hitTp2 && signal.status !== "TP2_HIT") {
    const pnlPoints = Number((isLong ? signal.tp2 - signal.entryPrice : signal.entryPrice - signal.tp2).toFixed(2));
    return {
      ...signal,
      status: "TP2_HIT",
      slPrice: signal.entryPrice,
      breakevenArmed: true,
      pnlPoints,
      estimatedPnlInr: Math.round(pnlPoints * signal.lotSize),
    };
  }

  // Check TP1 -> arm breakeven trail
  const hitTp1 = isLong ? bar.high >= signal.tp1 : bar.low <= signal.tp1;
  if (hitTp1 && signal.status === "ACTIVE") {
    const pnlPoints = Number((isLong ? signal.tp1 - signal.entryPrice : signal.entryPrice - signal.tp1).toFixed(2));
    return {
      ...signal,
      status: "TP1_HIT",
      slPrice: signal.entryPrice,
      breakevenArmed: true,
      pnlPoints,
      estimatedPnlInr: Math.round(pnlPoints * signal.lotSize),
    };
  }

  // Session Close (15:25 IST = 925 mins)
  if (minutesIst >= 925) {
    const exitPrice = Number(bar.close.toFixed(2));
    const pnlPoints = Number((isLong ? exitPrice - signal.entryPrice : signal.entryPrice - exitPrice).toFixed(2));
    return {
      ...signal,
      status: "EOD_CLOSED",
      exitPrice,
      exitTimeIst: timeIst,
      exitReason: "Session Close (15:25 IST)",
      pnlPoints,
      estimatedPnlInr: Math.round(pnlPoints * signal.lotSize),
    };
  }

  // Update mark-to-market open PnL
  const openPnl = Number((isLong ? bar.close - signal.entryPrice : signal.entryPrice - bar.close).toFixed(2));
  return {
    ...signal,
    pnlPoints: openPnl,
    estimatedPnlInr: Math.round(openPnl * signal.lotSize),
  };
}

export interface SignalJournalSummary {
  readonly totalTrades: number;
  readonly activeCount: number;
  readonly wins: number;
  readonly losses: number;
  readonly breakeven: number;
  readonly winRatePct: number;
  readonly netPoints: number;
  readonly netPnlInr: number;
  readonly bestTradePts: number;
  readonly worstTradePts: number;
  readonly lossPatterns: readonly { readonly label: string; readonly count: number; readonly pointsLost: number }[];
  readonly postMortemInsights: readonly string[];
}

export function summarizeSignalJournal(
  signals: readonly LiveSignalRecord[],
  dateFilter?: string,
  modeFilter: CoPilotMode | "ALL" = "ALL",
): SignalJournalSummary {
  const filtered = signals.filter((s) => {
    if (dateFilter && s.dateIst !== dateFilter) return false;
    if (modeFilter !== "ALL" && (s.coPilotMode ?? "LTP") !== modeFilter) return false;
    return true;
  });
  if (filtered.length === 0) {
    return {
      totalTrades: 0,
      activeCount: 0,
      wins: 0,
      losses: 0,
      breakeven: 0,
      winRatePct: 0,
      netPoints: 0,
      netPnlInr: 0,
      bestTradePts: 0,
      worstTradePts: 0,
      lossPatterns: [],
      postMortemInsights: ["No recorded co-pilot signals for this filter yet."],
    };
  }

  let wins = 0;
  let losses = 0;
  let breakeven = 0;
  let activeCount = 0;
  let netPoints = 0;
  let netPnlInr = 0;
  let bestTradePts = -Infinity;
  let worstTradePts = Infinity;

  const lossMap = new Map<string, { count: number; pointsLost: number }>();

  for (const s of filtered) {
    if (s.status === "ACTIVE" || s.status === "TP1_HIT" || s.status === "TP2_HIT") {
      activeCount++;
    }
    netPoints += s.pnlPoints;
    netPnlInr += s.estimatedPnlInr;
    if (s.pnlPoints > bestTradePts) bestTradePts = s.pnlPoints;
    if (s.pnlPoints < worstTradePts) worstTradePts = s.pnlPoints;

    if (s.pnlPoints > 0.5) {
      wins++;
    } else if (s.pnlPoints < -0.5) {
      losses++;
      const hh = Number(s.timeIst.slice(0, 2));
      const windowTag = hh < 10 ? "Opening Window" : hh >= 14 ? "Late Session" : "Mid-Session";
      const key = `${s.ovm9Scenario} · ${windowTag}`;
      const prev = lossMap.get(key) ?? { count: 0, pointsLost: 0 };
      lossMap.set(key, {
        count: prev.count + 1,
        pointsLost: Number((prev.pointsLost + Math.abs(s.pnlPoints)).toFixed(2)),
      });
    } else {
      breakeven++;
    }
  }

  const closedOrScored = wins + losses;
  const winRatePct = closedOrScored > 0 ? Number(((wins / closedOrScored) * 100).toFixed(1)) : 0;
  const lossPatterns = [...lossMap.entries()]
    .map(([label, v]) => ({ label, count: v.count, pointsLost: v.pointsLost }))
    .sort((a, b) => b.pointsLost - a.pointsLost);

  const postMortemInsights: string[] = [];
  if (losses === 0 && wins > 0) {
    postMortemInsights.push("Clean execution: zero stopped-out losses in this session.");
  } else if (lossPatterns.length > 0) {
    const top = lossPatterns[0];
    postMortemInsights.push(
      `Primary loss cluster: ${top.label} (${top.count} trade${top.count > 1 ? "s" : ""}, -${top.pointsLost} pts).`,
    );
  }
  if (breakeven > 0) {
    postMortemInsights.push(
      `${breakeven} trade${breakeven > 1 ? "s" : ""} exited at breakeven after TP1 trail protected capital.`,
    );
  }

  return {
    totalTrades: filtered.length,
    activeCount,
    wins,
    losses,
    breakeven,
    winRatePct,
    netPoints: Number(netPoints.toFixed(2)),
    netPnlInr: Math.round(netPnlInr),
    bestTradePts: Number((Number.isFinite(bestTradePts) ? bestTradePts : 0).toFixed(2)),
    worstTradePts: Number((Number.isFinite(worstTradePts) ? worstTradePts : 0).toFixed(2)),
    lossPatterns,
    postMortemInsights,
  };
}

export function exportSignalJournalCsv(signals: readonly LiveSignalRecord[]): string {
  const header = [
    "Signal ID",
    "Mode",
    "Date IST",
    "Time IST",
    "Symbol",
    "Direction",
    "OVM-9",
    "Entry",
    "Initial SL",
    "Current SL",
    "SL Pts",
    "TP1",
    "TP2",
    "TP3",
    "Status",
    "Exit Price",
    "Exit Time IST",
    "Exit Reason",
    "PnL Pts",
    "Est PnL INR",
    "Rationale",
  ];
  const rows = signals.map((s) => [
    s.signalId,
    s.coPilotMode ?? "LTP",
    s.dateIst,
    s.timeIst,
    s.symbol,
    s.direction,
    s.ovm9Scenario,
    s.entryPrice,
    s.initialSlPrice,
    s.slPrice,
    s.slPoints,
    s.tp1,
    s.tp2,
    s.tp3,
    s.status,
    s.exitPrice ?? "",
    s.exitTimeIst ?? "",
    s.exitReason ?? "",
    s.pnlPoints,
    s.estimatedPnlInr,
    s.rationale,
  ]);
  return [header, ...rows]
    .map((r) => r.map((v) => `"${String(v).replaceAll('"', '""')}"`).join(","))
    .join("\r\n");
}

const JOURNAL_STORAGE_KEY = "eb-live-signal-journal-v1";

export function loadSignalJournal(): LiveSignalRecord[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(JOURNAL_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, 300) : [];
  } catch {
    return [];
  }
}

export function persistSignalJournal(signals: readonly LiveSignalRecord[]): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(JOURNAL_STORAGE_KEY, JSON.stringify(signals.slice(0, 300)));
  } catch {
    // ignore storage quota errors
  }
}
