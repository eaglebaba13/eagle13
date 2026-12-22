export type GtfBias = "BULLISH" | "BEARISH";
export type GtfDecision = "PASS" | "NO_TRADE";

export interface GtfPreTradeAlertPayload {
  schema: "eaglebaba.gtf.pretrade.v1";
  mode: "PAPER_ONLY";
  liveBrokerExecution: false;
  scope: "INDIAN_INDICES_AND_NON_BAN_FNO";
  invariantRiskPct: 1.0;
  timestampIst: string;
  instrument: {
    symbol: string;
    expiry?: string;
    strike?: number;
    optionType?: "CE" | "PE";
    isFnOBanned: boolean;
  };
  gates: {
    directionAndZone: {
      passed: boolean;
      htfZone: string;
      bias: GtfBias;
      notes?: string;
    };
    expectedMoveAndTime: {
      passed: boolean;
      expectedMovePts: number;
      window: string;
      legPurpose: "DIRECTIONAL" | "COST_REDUCTION" | "PROTECTION";
    };
    ivAndSpread: {
      passed: boolean;
      ivPct: number;
      ivRankTag: "LOW" | "LOW_TO_MID" | "MID" | "HIGH";
      spreadPts: number;
    };
    riskAndInvalidation: {
      passed: boolean;
      riskPct: 1.0;
      entryPrice: number;
      invalidationLevel: number;
      targetLevel: number;
    };
    noTradeGate: {
      decision: GtfDecision;
      reasons: string[];
    };
  };
  channels?: {
    telegram: boolean;
    whatsapp: boolean;
  };
  parityStatus?: "OK" | "STALE_CHAIN" | "PRE_0920_UNSETTLED";
  ltpTimestamp?: string;
  source?: string;
  setupInvalidated?: boolean;
  invalidationReason?: string;
}

const EXCLUDED_NON_INDIAN_PREFIXES = ["BTC", "ETH", "GOLD", "XAU", "SILVER", "XAG", "PAXG"] as const;

export function isGtfScopeEligibleSymbol(symbol: string): boolean {
  const upper = symbol.trim().toUpperCase();
  if (!upper) return false;
  return !EXCLUDED_NON_INDIAN_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export function evaluateGtfGates(payload: GtfPreTradeAlertPayload): GtfPreTradeAlertPayload {
  const reasons: string[] = [...payload.gates.noTradeGate.reasons];

  if (!isGtfScopeEligibleSymbol(payload.instrument.symbol)) {
    reasons.push("Instrument outside Indian Indices / F&O scope");
  }
  if (payload.instrument.isFnOBanned) {
    reasons.push("Instrument is in F&O ban");
  }
  if (payload.gates.riskAndInvalidation.riskPct !== 1.0) {
    reasons.push("Risk must remain at 1.00% invariant cap");
  }
  if (!payload.gates.directionAndZone.passed) {
    reasons.push("HTF zone / direction gate failed");
  }
  if (!payload.gates.expectedMoveAndTime.passed) {
    reasons.push("Expected move / time window mismatch");
  }
  if (!payload.gates.ivAndSpread.passed) {
    reasons.push("IV rank or bid-ask spread failed");
  }
  if (payload.parityStatus && payload.parityStatus !== "OK") {
    reasons.push(
      payload.parityStatus === "STALE_CHAIN"
        ? "STALE_CHAIN: option chain/spot parity stale"
        : "PRE_0920_UNSETTLED: awaiting 09:20 IST settlement",
    );
  }
  if (payload.setupInvalidated) {
    reasons.push(
      payload.invalidationReason
        ? `INVALIDATED: ${payload.invalidationReason}`
        : "INVALIDATED: setup breached invalidation level",
    );
  }
  if (!payload.gates.riskAndInvalidation.passed) {
    reasons.push("Invalidation / SL not pre-committed");
  }

  const uniqueReasons = Array.from(new Set(reasons));
  const decision: GtfDecision = uniqueReasons.length === 0 ? "PASS" : "NO_TRADE";

  return {
    ...payload,
    liveBrokerExecution: false,
    invariantRiskPct: 1.0,
    gates: {
      ...payload.gates,
      noTradeGate: {
        decision,
        reasons: uniqueReasons,
      },
    },
  };
}

function formatContractLabel(instrument: GtfPreTradeAlertPayload["instrument"]): string {
  return [instrument.symbol, instrument.expiry, instrument.strike, instrument.optionType]
    .filter((v) => v !== undefined && v !== null && String(v).trim() !== "")
    .join(" ");
}

function resolveAlertPrefix(p: GtfPreTradeAlertPayload): string {
  if (p.setupInvalidated) return "[INVALIDATED] ";
  if (p.parityStatus === "STALE_CHAIN") return "[STALE_CHAIN] ";
  if (p.parityStatus === "PRE_0920_UNSETTLED") return "[STALE_CHAIN] ";
  if (p.gates.noTradeGate.decision !== "PASS") return "[NO-TRADE] ";
  return "";
}

export function formatTelegramGtfAlert(raw: GtfPreTradeAlertPayload): string {
  const p = evaluateGtfGates(raw);
  const contract = formatContractLabel(p.instrument);
  const prefix = resolveAlertPrefix(p);

  const gateStatus =
    p.gates.noTradeGate.decision === "PASS"
      ? "PASS"
      : `NO-TRADE: ${p.gates.noTradeGate.reasons.join("; ")}`;

  return [
    `${prefix}🦅 EAGLEBABA GTF CHECKLIST | ${contract}`,
    `Mode: PAPER ONLY (Live Execution: DISABLED) | Risk: ${p.invariantRiskPct.toFixed(2)}%`,
    `1. Zone/Dir: ${p.gates.directionAndZone.htfZone} | ${p.gates.directionAndZone.bias}`,
    `2. Move/Time: ${p.gates.expectedMoveAndTime.expectedMovePts} pts in ${p.gates.expectedMoveAndTime.window}`,
    `3. IV/Spread: IV ${p.gates.ivAndSpread.ivPct}% (${p.gates.ivAndSpread.ivRankTag}) | Spread ${p.gates.ivAndSpread.spreadPts}`,
    `4. SL/Invalidation: ${p.gates.riskAndInvalidation.invalidationLevel} | TP: ${p.gates.riskAndInvalidation.targetLevel}`,
    `5. Gate Status: ${gateStatus}`,
  ].join("\n");
}

export function formatWhatsAppGtfAlert(raw: GtfPreTradeAlertPayload): string {
  const p = evaluateGtfGates(raw);
  const contract = formatContractLabel(p.instrument);
  const prefix = resolveAlertPrefix(p);

  const execText =
    p.gates.noTradeGate.decision === "PASS"
      ? "DISABLED (Paper Ready)"
      : `NO TRADE (${p.gates.noTradeGate.reasons.join(", ")})`;

  return [
    `${prefix}*EagleBABA GTF Pre-Trade Alert*`,
    `Instrument: *${contract}* (Paper Desk)`,
    `Scope: Indian Indices / Non-Ban F&O | Risk: *${p.invariantRiskPct.toFixed(2)}%*`,
    `Zone & Bias: ${p.gates.directionAndZone.htfZone} — ${p.gates.directionAndZone.bias}`,
    `Move & Time: ~${p.gates.expectedMoveAndTime.expectedMovePts} pts | ${p.gates.expectedMoveAndTime.window}`,
    `IV & Spread: IV ${p.gates.ivAndSpread.ivPct}% (${p.gates.ivAndSpread.ivRankTag}), spread ${p.gates.ivAndSpread.spreadPts}`,
    `Invalidation: SL *${p.gates.riskAndInvalidation.invalidationLevel}* | Execution: *${execText}*`,
  ].join("\n");
}

export type GtfPaperTradeGateStatus = "PASS" | "NO-TRADE" | "OUT-OF-SCOPE";

export interface GtfPaperTradeGateResult {
  readonly status: GtfPaperTradeGateStatus;
  readonly reason: string;
}

const EXCLUDED_BUCKETS = new Set(["BTC", "GOLD", "SILVER", "CRYPTO", "COMMODITY"]);
const RAW_INDEX_SYMBOLS = new Set(["NIFTY", "NIFTY50", "BANKNIFTY", "FINNIFTY", "SENSEX", "MIDCPNIFTY"]);

/**
 * Classify a Paper-Trading Desk trade row into GTF gate status for UI badges & filtering:
 * - OUT-OF-SCOPE: non-Indian instrument (BTC, GOLD, SILVER, etc.)
 * - NO-TRADE: Indian instrument violating GTF guardrails (missing SL, risk > 1.00%, or raw INDEX spot)
 * - PASS: Indian index option or non-ban F&O trade with committed SL and risk <= 1.00%
 */
export function classifyPaperTradeGtfGate(trade: {
  readonly symbol: string;
  readonly bucket?: string | null;
  readonly optionSymbol?: string | null;
  readonly risk_pct: number;
  readonly sl_price: number;
}): GtfPaperTradeGateResult {
  const symUpper = String(trade.symbol ?? "").trim().toUpperCase();
  const bucketUpper = String(trade.bucket ?? "").trim().toUpperCase();

  if (EXCLUDED_BUCKETS.has(bucketUpper) || !isGtfScopeEligibleSymbol(symUpper)) {
    return {
      status: "OUT-OF-SCOPE",
      reason: "Outside Indian Indices / F&O scope",
    };
  }

  if (
    (bucketUpper === "INDEX" || RAW_INDEX_SYMBOLS.has(symUpper)) &&
    !trade.optionSymbol
  ) {
    return {
      status: "NO-TRADE",
      reason: "Raw INDEX spot entry (option leg required)",
    };
  }

  if (!Number.isFinite(trade.risk_pct) || trade.risk_pct > 1.0) {
    return {
      status: "NO-TRADE",
      reason: "Risk exceeds 1.00% invariant cap",
    };
  }

  if (!Number.isFinite(trade.sl_price) || trade.sl_price <= 0) {
    return {
      status: "NO-TRADE",
      reason: "Invalidation / SL not pre-committed",
    };
  }

  return {
    status: "PASS",
    reason: "Indian scope, SL committed & risk <= 1.00%",
  };
}

export const PRIMARY_PAPER_DESK_ASSETS = ["NIFTY50"] as const;
export const SECONDARY_OUT_OF_SCOPE_ASSETS = ["GOLD", "BTCUSDT"] as const;

export interface RiskCapAuditResult {
  readonly isInvariant: boolean;
  readonly severity: "OK" | "GOVERNOR_CUT" | "VIOLATION" | "OUT_OF_SCOPE";
  readonly badgeLabel: string | null;
  readonly note: string | null;
}

/**
 * Audit a trade row's risk_pct against EagleBABA's 1.00% invariant risk cap
 * without mutating historical P&L math. Distinguishes expected GOVERNOR_CUT
 * (0.50% with riskReason="GOVERNOR_CUT" or active governor), OUT_OF_SCOPE
 * rows (excluded from GTF Indian risk-governor violation flags), and VIOLATION
 * (>1.00% or unexplained non-1.00% on in-scope trades).
 */
export function getRiskCapAudit(
  riskPct: number,
  options?: {
    readonly riskReason?: string | null;
    readonly riskCutActive?: boolean;
    readonly isOutOfScope?: boolean;
  },
): RiskCapAuditResult {
  if (options?.isOutOfScope) {
    return {
      isInvariant: true,
      severity: "OUT_OF_SCOPE",
      badgeLabel: null,
      note: "Secondary out-of-scope feed (GOLD / BTCUSDT) — excluded from GTF Indian risk-governor audit",
    };
  }
  if (!Number.isFinite(riskPct)) {
    return {
      isInvariant: false,
      severity: "VIOLATION",
      badgeLabel: "VIOLATION: invalid risk",
      note: "Invalid risk %; expected 1.00% invariant cap",
    };
  }
  if (Math.abs(riskPct - 1.0) < 0.005) {
    return {
      isInvariant: true,
      severity: "OK",
      badgeLabel: null,
      note: null,
    };
  }
  const isExplainedGovernorCut =
    Math.abs(riskPct - 0.5) < 0.005 &&
    (options?.riskReason === "GOVERNOR_CUT" || options?.riskCutActive === true);
  if (isExplainedGovernorCut) {
    return {
      isInvariant: false,
      severity: "GOVERNOR_CUT",
      badgeLabel: `GOVERNOR_CUT (${riskPct.toFixed(2)}%)`,
      note: "Expected 50% risk-cut governor (1.00% → 0.50%) — historical P&L unchanged",
    };
  }
  if (riskPct > 1.0) {
    return {
      isInvariant: false,
      severity: "VIOLATION",
      badgeLabel: `VIOLATION (${riskPct.toFixed(2)}% > 1.00%)`,
      note: "Exceeds 1.00% invariant risk cap — historical P&L unchanged",
    };
  }
  return {
    isInvariant: false,
    severity: "VIOLATION",
    badgeLabel: `VIOLATION (${riskPct.toFixed(2)}% ≠ 1.00%)`,
    note: "Unexplained non-1.00% risk (missing GOVERNOR_CUT reason) — historical P&L unchanged",
  };
}

export interface PerOrderChargeBreakdown {
  readonly total: number;
  readonly brokerage: number;
  readonly stt: number;
  readonly exchangeCharges: number;
  readonly sebi: number;
  readonly gst: number;
  readonly stamp: number;
  readonly rollover: number;
  readonly formula: string;
  readonly label: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Per-order statutory charge schedule matching backend compute_charge_breakdown().
 * Indian F&O/Options: Brokerage ₹20×2, STT 0.0625% sell, Exch 0.0495% turnover,
 * SEBI ₹10/cr, GST 18% on (brok+exch+SEBI), Stamp 0.003% buy.
 */
export function computePerOrderCharges(input: {
  readonly symbol: string;
  readonly entry_price: number;
  readonly exit_price?: number | null;
  readonly quantity: number;
  readonly direction?: "LONG" | "SHORT" | string;
  readonly holdMinutes?: number;
  readonly feeBps?: number;
  readonly rolloverBps8h?: number;
}): PerOrderChargeBreakdown {
  const qty = Math.max(0, Number(input.quantity) || 0);
  const ep = Math.max(0, Number(input.entry_price) || 0);
  const xp = Math.max(
    0,
    input.exit_price != null && Number.isFinite(input.exit_price) && input.exit_price > 0
      ? Number(input.exit_price)
      : ep,
  );
  const isLong = String(input.direction ?? "LONG").toUpperCase() !== "SHORT";
  const buyVal = (isLong ? ep : xp) * qty;
  const sellVal = (isLong ? xp : ep) * qty;
  const turnover = buyVal + sellVal;
  if (qty <= 0 || turnover <= 0) {
    return {
      total: 0,
      brokerage: 0,
      stt: 0,
      exchangeCharges: 0,
      sebi: 0,
      gst: 0,
      stamp: 0,
      rollover: 0,
      formula: "No notional turnover",
      label: "0.00 (no turnover)",
    };
  }

  if (isGtfScopeEligibleSymbol(input.symbol)) {
    const brokerage = 40.0;
    const stt = round2(sellVal * 0.000625);
    const exchangeCharges = round2(turnover * 0.000495);
    const sebi = round2(turnover * 0.000001);
    const gst = round2((brokerage + exchangeCharges + sebi) * 0.18);
    const stamp = round2(buyVal * 0.00003);
    const total = round2(brokerage + stt + exchangeCharges + sebi + gst + stamp);
    return {
      total,
      brokerage,
      stt,
      exchangeCharges,
      sebi,
      gst,
      stamp,
      rollover: 0,
      formula: `Brokerage ₹${brokerage.toFixed(2)} (₹20×2) + STT ₹${stt.toFixed(2)} (0.0625% sell) + Exch ₹${exchangeCharges.toFixed(2)} (0.0495% turnover) + SEBI ₹${sebi.toFixed(2)} (₹10/cr) + GST ₹${gst.toFixed(2)} (18% on brok+exch+SEBI) + Stamp ₹${stamp.toFixed(2)} (0.003% buy)`,
      label: "NSE per-order schedule (est.)",
    };
  }

  const fBps = input.feeBps ?? 4.0;
  const rBps = input.rolloverBps8h ?? 1.0;
  const holdMins = Math.max(0, Number(input.holdMinutes) || 0);
  const brokerage = round2(turnover * (fBps / 10_000));
  const rollover = round2(ep * qty * (holdMins / 480) * (rBps / 10_000));
  const total = round2(brokerage + rollover);
  return {
    total,
    brokerage,
    stt: 0,
    exchangeCharges: 0,
    sebi: 0,
    gst: 0,
    stamp: 0,
    rollover,
    formula: `Brokerage/Fee ₹${brokerage.toFixed(2)} (${fBps.toFixed(1)}bps/side × turnover) + Rollover ₹${rollover.toFixed(2)} (${rBps.toFixed(1)}bps/8h × ${holdMins}m)`,
    label: `Est. paper assumption (${fBps.toFixed(1)}bps/side + ${rBps.toFixed(1)}bps/8h)`,
  };
}

/**
 * Normalize option symbol to canonical format: "NIFTY 22DEC26 25400 CE".
 * Appends 2-digit year (from openedAt or fallback "26") when only DDMMM is present.
 */
export function formatPaperOptionSymbol(raw: string, openedAtIso?: string | null): string {
  const trimmed = String(raw ?? "").trim().replace(/\s+/g, " ").toUpperCase();
  const shortMatch = trimmed.match(/^([A-Z0-9]+)\s+(\d{2}[A-Z]{3})\s+(\d+)\s+(CE|PE)$/);
  if (shortMatch) {
    const [, root, ddmmm, strike, type] = shortMatch;
    let yy = "26";
    if (openedAtIso) {
      const m = String(openedAtIso).match(/^20(\d{2})-/);
      if (m) yy = m[1];
    }
    return `${root} ${ddmmm}${yy} ${strike} ${type}`;
  }
  return trimmed;
}

export function getKillZoneLabel(trade: {
  readonly kzEnforced?: boolean | null;
  readonly strategy?: string | null;
  readonly kill_zone?: string | null;
}): "KZ: enforced" | "KZ: bypassed" {
  if (typeof trade.kzEnforced === "boolean") {
    return trade.kzEnforced ? "KZ: enforced" : "KZ: bypassed";
  }
  if (String(trade.strategy ?? "ICT").toUpperCase() === "SCREENER_1M") {
    return "KZ: bypassed";
  }
  const kz = String(trade.kill_zone ?? "").toLowerCase();
  if (kz.includes("silver bullet") && !kz.includes("kill zone")) {
    return "KZ: bypassed";
  }
  return kz.includes("kill zone") ? "KZ: enforced" : "KZ: bypassed";
}

export interface DeskLaneKpi {
  readonly startCapital: number;
  readonly realizedPnl: number;
  readonly floatingPnl: number;
  readonly equity: number;
  readonly openTrades: number;
  readonly closedTrades: number;
  readonly wins: number;
  readonly losses: number;
  readonly winRatePct: number;
}

export interface DeskKpiInvariants {
  readonly inScope: DeskLaneKpi;
  readonly outOfScope: DeskLaneKpi;
  readonly equityIdentityOk: boolean;
  readonly realizedSumOk: boolean;
  readonly winRateIdentityOk: boolean;
}

export function computeDeskKpiInvariants(
  trades: readonly {
    readonly symbol: string;
    readonly bucket?: string | null;
    readonly strategy?: string | null;
    readonly status: "OPEN" | "CLOSED";
    readonly pnl: number;
  }[],
  startCapital: number,
): DeskKpiInvariants {
  const ictTrades = trades.filter((t) => String(t.strategy ?? "ICT").toUpperCase() === "ICT");
  const isInScope = (t: (typeof ictTrades)[number]) =>
    !EXCLUDED_BUCKETS.has(String(t.bucket ?? "").trim().toUpperCase()) &&
    isGtfScopeEligibleSymbol(t.symbol);

  const summarize = (list: typeof ictTrades, cap: number): DeskLaneKpi => {
    const closed = list.filter((t) => t.status === "CLOSED");
    const open = list.filter((t) => t.status === "OPEN");
    const wins = closed.filter((t) => t.pnl > 0).length;
    const losses = closed.filter((t) => t.pnl < 0).length;
    const realizedPnl = round2(closed.reduce((acc, t) => acc + (Number(t.pnl) || 0), 0));
    const floatingPnl = round2(open.reduce((acc, t) => acc + (Number(t.pnl) || 0), 0));
    const winRatePct = closed.length > 0 ? Math.round((wins / closed.length) * 1000) / 10 : 0;
    return {
      startCapital: round2(cap),
      realizedPnl,
      floatingPnl,
      equity: round2(cap + realizedPnl + floatingPnl),
      openTrades: open.length,
      closedTrades: closed.length,
      wins,
      losses,
      winRatePct,
    };
  };

  const inScope = summarize(ictTrades.filter(isInScope), startCapital);
  const outOfScope = summarize(ictTrades.filter((t) => !isInScope(t)), 0);

  const equityIdentityOk =
    Math.abs(inScope.equity - (inScope.startCapital + inScope.realizedPnl + inScope.floatingPnl)) < 0.02;
  const totalRealized = round2(
    ictTrades.filter((t) => t.status === "CLOSED").reduce((acc, t) => acc + (Number(t.pnl) || 0), 0),
  );
  const realizedSumOk = Math.abs(totalRealized - (inScope.realizedPnl + outOfScope.realizedPnl)) < 0.02;
  const expectedWr =
    inScope.closedTrades > 0 ? Math.round((inScope.wins / inScope.closedTrades) * 1000) / 10 : 0;
  const winRateIdentityOk = Math.abs(inScope.winRatePct - expectedWr) < 0.01;

  return {
    inScope,
    outOfScope,
    equityIdentityOk,
    realizedSumOk,
    winRateIdentityOk,
  };
}
