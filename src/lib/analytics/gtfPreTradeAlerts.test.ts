import { describe, expect, it } from "vitest";
import {
  PRIMARY_PAPER_DESK_ASSETS,
  SECONDARY_OUT_OF_SCOPE_ASSETS,
  classifyPaperTradeGtfGate,
  computeDeskKpiInvariants,
  computePerOrderCharges,
  evaluateGtfGates,
  formatPaperOptionSymbol,
  formatTelegramGtfAlert,
  formatWhatsAppGtfAlert,
  getKillZoneLabel,
  getRiskCapAudit,
  isGtfScopeEligibleSymbol,
  type GtfPreTradeAlertPayload,
} from "./gtfPreTradeAlerts";

function createSamplePayload(): GtfPreTradeAlertPayload {
  return {
    schema: "eaglebaba.gtf.pretrade.v1",
    mode: "PAPER_ONLY",
    liveBrokerExecution: false,
    scope: "INDIAN_INDICES_AND_NON_BAN_FNO",
    invariantRiskPct: 1.0,
    timestampIst: "2026-12-21T10:09:00+05:30",
    instrument: {
      symbol: "NIFTY",
      expiry: "22DEC",
      strike: 25600,
      optionType: "CE",
      isFnOBanned: false,
    },
    gates: {
      directionAndZone: {
        passed: true,
        htfZone: "HTF Demand Zone",
        bias: "BULLISH",
        notes: "Option chain/OI/PCR used only as secondary confirmation",
      },
      expectedMoveAndTime: {
        passed: true,
        expectedMovePts: 150,
        window: "Intraday / Session",
        legPurpose: "DIRECTIONAL",
      },
      ivAndSpread: {
        passed: true,
        ivPct: 14.2,
        ivRankTag: "LOW_TO_MID",
        spreadPts: 1.5,
      },
      riskAndInvalidation: {
        passed: true,
        riskPct: 1.0,
        entryPrice: 105.85,
        invalidationLevel: 91.92,
        targetLevel: 133.71,
      },
      noTradeGate: {
        decision: "PASS",
        reasons: [],
      },
    },
    channels: {
      telegram: true,
      whatsapp: true,
    },
  };
}

describe("gtfPreTradeAlerts", () => {
  it("passes all 5 gates and formats Telegram + WhatsApp alerts cleanly", () => {
    const sample = createSamplePayload();
    const evaluated = evaluateGtfGates(sample);
    expect(evaluated.gates.noTradeGate.decision).toBe("PASS");
    expect(evaluated.gates.noTradeGate.reasons).toEqual([]);
    expect(evaluated.liveBrokerExecution).toBe(false);
    expect(evaluated.invariantRiskPct).toBe(1.0);

    const tg = formatTelegramGtfAlert(sample);
    expect(tg).toContain("EAGLEBABA GTF CHECKLIST | NIFTY 22DEC 25600 CE");
    expect(tg).toContain("Mode: PAPER ONLY (Live Execution: DISABLED) | Risk: 1.00%");
    expect(tg).toContain("1. Zone/Dir: HTF Demand Zone | BULLISH");
    expect(tg).toContain("2. Move/Time: 150 pts in Intraday / Session");
    expect(tg).toContain("3. IV/Spread: IV 14.2% (LOW_TO_MID) | Spread 1.5");
    expect(tg).toContain("4. SL/Invalidation: 91.92 | TP: 133.71");
    expect(tg).toContain("5. Gate Status: PASS");

    const wa = formatWhatsAppGtfAlert(sample);
    expect(wa).toContain("*EagleBABA GTF Pre-Trade Alert*");
    expect(wa).toContain("Instrument: *NIFTY 22DEC 25600 CE* (Paper Desk)");
    expect(wa).toContain("SL *91.92*");
    expect(wa).toContain("Execution: *DISABLED (Paper Ready)*");
  });

  it("blocks F&O ban, non-Indian symbols (BTC/GOLD), risk mismatch, and failed gates", () => {
    expect(isGtfScopeEligibleSymbol("NIFTY")).toBe(true);
    expect(isGtfScopeEligibleSymbol("RELIANCE")).toBe(true);
    expect(isGtfScopeEligibleSymbol("BTCUSDT")).toBe(false);
    expect(isGtfScopeEligibleSymbol("GOLD")).toBe(false);

    const banned = createSamplePayload();
    banned.instrument.symbol = "SAIL";
    banned.instrument.isFnOBanned = true;
    banned.gates.ivAndSpread.passed = false;
    banned.gates.riskAndInvalidation.riskPct = 2.0 as 1.0;

    const evaluated = evaluateGtfGates(banned);
    expect(evaluated.gates.noTradeGate.decision).toBe("NO_TRADE");
    expect(evaluated.gates.noTradeGate.reasons).toContain("Instrument is in F&O ban");
    expect(evaluated.gates.noTradeGate.reasons).toContain("IV rank or bid-ask spread failed");
    expect(evaluated.gates.noTradeGate.reasons).toContain("Risk must remain at 1.00% invariant cap");

    const tg = formatTelegramGtfAlert(banned);
    expect(tg).toContain("5. Gate Status: NO-TRADE:");
    const wa = formatWhatsAppGtfAlert(banned);
    expect(wa).toContain("NO TRADE (");

    const btc = createSamplePayload();
    btc.instrument.symbol = "BTCUSDT";
    const btcEval = evaluateGtfGates(btc);
    expect(btcEval.gates.noTradeGate.decision).toBe("NO_TRADE");
    expect(btcEval.gates.noTradeGate.reasons).toContain(
      "Instrument outside Indian Indices / F&O scope",
    );
  });

  it("classifies Paper-Trading Desk rows into PASS, NO-TRADE, and OUT-OF-SCOPE", () => {
    expect(
      classifyPaperTradeGtfGate({
        symbol: "NIFTY50",
        optionSymbol: "NIFTY 22DEC 25600 CE",
        risk_pct: 1.0,
        sl_price: 91.92,
      }).status,
    ).toBe("PASS");

    expect(
      classifyPaperTradeGtfGate({
        symbol: "RELIANCE",
        bucket: "F&O",
        risk_pct: 0.5,
        sl_price: 1245.5,
      }).status,
    ).toBe("PASS");

    expect(
      classifyPaperTradeGtfGate({
        symbol: "SENSEX",
        bucket: "INDEX",
        risk_pct: 1.0,
        sl_price: 83000,
      }).status,
    ).toBe("NO-TRADE");

    expect(
      classifyPaperTradeGtfGate({
        symbol: "TCS",
        bucket: "F&O",
        risk_pct: 1.5,
        sl_price: 4100,
      }).status,
    ).toBe("NO-TRADE");

    expect(
      classifyPaperTradeGtfGate({
        symbol: "BTCUSDT",
        risk_pct: 1.0,
        sl_price: 95000,
      }).status,
    ).toBe("OUT-OF-SCOPE");

    expect(
      classifyPaperTradeGtfGate({
        symbol: "GOLD",
        bucket: "GOLD",
        risk_pct: 1.0,
        sl_price: 2600,
      }).status,
    ).toBe("OUT-OF-SCOPE");
  });

  it("isolates primary Indian asset from secondary out-of-scope feeds and audits non-1.00% risk", () => {
    expect([...PRIMARY_PAPER_DESK_ASSETS]).toEqual(["NIFTY50"]);
    expect([...SECONDARY_OUT_OF_SCOPE_ASSETS]).toEqual(["GOLD", "BTCUSDT"]);
    for (const sym of PRIMARY_PAPER_DESK_ASSETS) {
      expect(isGtfScopeEligibleSymbol(sym)).toBe(true);
    }
    for (const sym of SECONDARY_OUT_OF_SCOPE_ASSETS) {
      expect(isGtfScopeEligibleSymbol(sym)).toBe(false);
    }

    expect(getRiskCapAudit(1.0)).toMatchObject({ isInvariant: true, severity: "OK", badgeLabel: null });
    // Explained GOVERNOR_CUT (expected)
    expect(getRiskCapAudit(0.5, { riskReason: "GOVERNOR_CUT" })).toMatchObject({
      isInvariant: false,
      severity: "GOVERNOR_CUT",
      badgeLabel: "GOVERNOR_CUT (0.50%)",
    });
    // Unexplained 0.50% -> VIOLATION
    expect(getRiskCapAudit(0.5)).toMatchObject({
      isInvariant: false,
      severity: "VIOLATION",
      badgeLabel: "VIOLATION (0.50% ≠ 1.00%)",
    });
    // >1.00% -> VIOLATION
    expect(getRiskCapAudit(1.5)).toMatchObject({
      isInvariant: false,
      severity: "VIOLATION",
      badgeLabel: "VIOLATION (1.50% > 1.00%)",
    });
    // Out-of-scope rows (GOLD/BTCUSDT) are excluded from GTF violation flags
    expect(getRiskCapAudit(0.5, { isOutOfScope: true })).toMatchObject({
      isInvariant: true,
      severity: "OUT_OF_SCOPE",
      badgeLabel: null,
    });
  });

  it("computes per-order statutory charge schedule with formula tooltip", () => {
    const bd = computePerOrderCharges({
      symbol: "NIFTY50",
      entry_price: 100,
      exit_price: 120,
      quantity: 65,
      direction: "LONG",
    });
    expect(bd.brokerage).toBe(40);
    expect(bd.stt).toBeCloseTo(120 * 65 * 0.000625, 2);
    expect(bd.exchangeCharges).toBeCloseTo((100 + 120) * 65 * 0.000495, 2);
    expect(bd.sebi).toBeCloseTo((100 + 120) * 65 * 0.000001, 2);
    expect(bd.gst).toBeCloseTo((bd.brokerage + bd.exchangeCharges + bd.sebi) * 0.18, 2);
    expect(bd.stamp).toBeCloseTo(Math.round(100 * 65 * 0.00003 * 100) / 100, 2);
    expect(bd.total).toBeCloseTo(
      bd.brokerage + bd.stt + bd.exchangeCharges + bd.sebi + bd.gst + bd.stamp,
      2,
    );
    expect(bd.formula).toContain("STT");
    expect(bd.formula).toContain("GST");
    expect(bd.formula).toContain("Stamp");
  });

  it("enforces IN_SCOPE KPI invariants, option symbol formatting, and KZ labels", () => {
    const inv = computeDeskKpiInvariants(
      [
        { symbol: "NIFTY50", status: "CLOSED", pnl: 1500, strategy: "ICT" },
        { symbol: "NIFTY50", status: "CLOSED", pnl: -500, strategy: "ICT" },
        { symbol: "NIFTY50", status: "OPEN", pnl: 250, strategy: "ICT" },
        { symbol: "GOLD", bucket: "GOLD", status: "CLOSED", pnl: -800, strategy: "ICT" },
        { symbol: "BTCUSDT", bucket: "BTC", status: "OPEN", pnl: 400, strategy: "ICT" },
      ],
      100_000,
    );
    expect(inv.equityIdentityOk).toBe(true);
    expect(inv.realizedSumOk).toBe(true);
    expect(inv.winRateIdentityOk).toBe(true);
    expect(inv.inScope.realizedPnl).toBe(1000);
    expect(inv.inScope.floatingPnl).toBe(250);
    expect(inv.inScope.equity).toBe(101_250);
    expect(inv.inScope.wins).toBe(1);
    expect(inv.inScope.closedTrades).toBe(2);
    expect(inv.inScope.winRatePct).toBe(50);
    expect(inv.outOfScope.realizedPnl).toBe(-800);
    expect(inv.outOfScope.floatingPnl).toBe(400);

    expect(formatPaperOptionSymbol("NIFTY 22DEC 25400 CE", "2026-12-22T10:00:00+05:30")).toBe(
      "NIFTY 22DEC26 25400 CE",
    );
    expect(formatPaperOptionSymbol("NIFTY 22DEC26 25400 CE")).toBe("NIFTY 22DEC26 25400 CE");

    expect(getKillZoneLabel({ kzEnforced: true })).toBe("KZ: enforced");
    expect(getKillZoneLabel({ kzEnforced: false })).toBe("KZ: bypassed");
    expect(getKillZoneLabel({ strategy: "SCREENER_1M" })).toBe("KZ: bypassed");
  });

  it("prefixes STALE_CHAIN and INVALIDATED alerts and forces NO_TRADE", () => {
    const stale = { ...createSamplePayload(), parityStatus: "STALE_CHAIN" as const };
    const staleEval = evaluateGtfGates(stale);
    expect(staleEval.gates.noTradeGate.decision).toBe("NO_TRADE");
    expect(formatTelegramGtfAlert(stale)).toMatch(/^\[STALE_CHAIN\] /);
    expect(formatWhatsAppGtfAlert(stale)).toMatch(/^\[STALE_CHAIN\] /);

    const inv = {
      ...createSamplePayload(),
      setupInvalidated: true,
      invalidationReason: "Spot reclaimed EOR",
    };
    const invEval = evaluateGtfGates(inv);
    expect(invEval.gates.noTradeGate.decision).toBe("NO_TRADE");
    expect(formatTelegramGtfAlert(inv)).toMatch(/^\[INVALIDATED\] /);
    expect(formatWhatsAppGtfAlert(inv)).toMatch(/^\[INVALIDATED\] /);
  });
});
