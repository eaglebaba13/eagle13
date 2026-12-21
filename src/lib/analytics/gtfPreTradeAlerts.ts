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

export function formatTelegramGtfAlert(raw: GtfPreTradeAlertPayload): string {
  const p = evaluateGtfGates(raw);
  const contract = formatContractLabel(p.instrument);

  const gateStatus =
    p.gates.noTradeGate.decision === "PASS"
      ? "PASS"
      : `NO-TRADE: ${p.gates.noTradeGate.reasons.join("; ")}`;

  return [
    `🦅 EAGLEBABA GTF CHECKLIST | ${contract}`,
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

  const execText =
    p.gates.noTradeGate.decision === "PASS"
      ? "DISABLED (Paper Ready)"
      : `NO TRADE (${p.gates.noTradeGate.reasons.join(", ")})`;

  return [
    "*EagleBABA GTF Pre-Trade Alert*",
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
  readonly severity: "OK" | "WARN_RISK_CUT" | "WARN_EXCEEDS_CAP";
  readonly badgeLabel: string | null;
  readonly note: string | null;
}

/**
 * Audit a trade row's risk_pct against EagleBABA's 1.00% invariant risk cap
 * without mutating historical P&L math.
 */
export function getRiskCapAudit(riskPct: number): RiskCapAuditResult {
  if (!Number.isFinite(riskPct)) {
    return {
      isInvariant: false,
      severity: "WARN_EXCEEDS_CAP",
      badgeLabel: "RISK != 1.00%",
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
  if (riskPct < 1.0) {
    return {
      isInvariant: false,
      severity: "WARN_RISK_CUT",
      badgeLabel: `${riskPct.toFixed(2)}% ≠ 1.00%`,
      note: "Non-1.00% risk (50% risk-cut governor or scaled sizing — historical P&L unchanged)",
    };
  }
  return {
    isInvariant: false,
    severity: "WARN_EXCEEDS_CAP",
    badgeLabel: `${riskPct.toFixed(2)}% > 1.00%`,
    note: "Exceeds 1.00% invariant risk cap — historical P&L unchanged",
  };
}
