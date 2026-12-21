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
