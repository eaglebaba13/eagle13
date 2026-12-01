import { describe, it, expect } from "vitest";
import {
  classifyOvm9Scenario,
  computeOptionChainIntelligence,
  isOpeningSettlementWindow,
  resolveStrikeStep,
  type OptionChainIntelligenceInput,
} from "./optionChainIntelligence";
import type { StrikeDominance } from "@/lib/options/ltp-calculator-engine.server";

describe("optionChainIntelligence Engine", () => {
  const mockCallStrikes: StrikeDominance[] = [
    { strike: 25200, volume: 10000, volPct: 20, oi: 20000, oiPct: 25, ltp: 220, iv: 13.5, isMaxVol: false, isMaxOi: false, isWttVol: false, isWtbVol: false, isWttOi: false, isWtbOi: false, reversalPrice: 25420 },
    { strike: 25300, volume: 30000, volPct: 60, oi: 45000, oiPct: 56, ltp: 140, iv: 13.8, isMaxVol: false, isMaxOi: false, isWttVol: false, isWtbVol: false, isWttOi: false, isWtbOi: false, reversalPrice: 25440 },
    { strike: 25400, volume: 50000, volPct: 100, oi: 80000, oiPct: 100, ltp: 80, iv: 14.1, isMaxVol: true, isMaxOi: true, isWttVol: false, isWtbVol: false, isWttOi: false, isWtbOi: false, reversalPrice: 25480 },
    { strike: 25500, volume: 40000, volPct: 80, oi: 64000, oiPct: 80, ltp: 35, iv: 14.5, isMaxVol: false, isMaxOi: false, isWttVol: false, isWtbVol: false, isWttOi: false, isWtbOi: false, reversalPrice: 25535 },
  ];

  const mockPutStrikes: StrikeDominance[] = [
    { strike: 25200, volume: 42000, volPct: 84, oi: 68000, oiPct: 85, ltp: 38, iv: 14.2, isMaxVol: false, isMaxOi: false, isWttVol: false, isWtbVol: false, isWttOi: false, isWtbOi: false, reversalPrice: 25162 },
    { strike: 25300, volume: 50000, volPct: 100, oi: 80000, oiPct: 100, ltp: 85, iv: 14.0, isMaxVol: true, isMaxOi: true, isWttVol: false, isWtbVol: false, isWttOi: false, isWtbOi: false, reversalPrice: 25215 },
    { strike: 25400, volume: 25000, volPct: 50, oi: 35000, oiPct: 43, ltp: 145, iv: 13.9, isMaxVol: false, isMaxOi: false, isWttVol: false, isWtbVol: false, isWttOi: false, isWtbOi: false, reversalPrice: 25255 },
    { strike: 25500, volume: 10000, volPct: 20, oi: 15000, oiPct: 18, ltp: 225, iv: 13.6, isMaxVol: false, isMaxOi: false, isWttVol: false, isWtbVol: false, isWttOi: false, isWtbOi: false, reversalPrice: 25275 },
  ];

  it("resolves correct strike steps for index and symbols", () => {
    expect(resolveStrikeStep("NIFTY")).toBe(50);
    expect(resolveStrikeStep("BANKNIFTY")).toBe(100);
    expect(resolveStrikeStep("SENSEX")).toBe(100);
    expect(resolveStrikeStep("MIDCPNIFTY")).toBe(25);
    expect(resolveStrikeStep("CUSTOM", undefined, [1000, 1020, 1040])).toBe(20);
  });

  it("computes Primary Anchor Zones (PAZ-Sup and PAZ-Res)", () => {
    const res = computeOptionChainIntelligence({
      underlying: "NIFTY",
      spotPrice: 25350,
      atmStrike: 25350,
      callStrikes: mockCallStrikes,
      putStrikes: mockPutStrikes,
      timestamp: "2026-11-23T11:30:00.000Z",
    });

    expect(res.pazSup.strike).toBe(25300);
    expect(res.pazSup.factor).toBe("BOTH");
    expect(res.pazSup.reversalPrice).toBe(25215);

    expect(res.pazRes.strike).toBe(25400);
    expect(res.pazRes.factor).toBe("BOTH");
    expect(res.pazRes.reversalPrice).toBe(25480);
  });

  it("calculates Pressure Drift Index (PDI) with >= 75% drift detection", () => {
    const res = computeOptionChainIntelligence({
      underlying: "NIFTY",
      spotPrice: 25350,
      atmStrike: 25350,
      callStrikes: mockCallStrikes,
      putStrikes: mockPutStrikes,
      timestamp: "2026-11-23T11:30:00.000Z",
    });

    // Call side: 25500 has 64000/80000 = 80% (>= 75% higher strike -> TOP)
    expect(res.pdiTop.isDrifting).toBe(true);
    expect(res.pdiTop.direction).toBe("TOP");
    expect(res.pdiTop.driftPct).toBe(80.0);
    expect(res.pdiTop.label).toContain("WTT ↗");

    // Put side: 25200 has 68000/80000 = 85% (>= 75% lower strike -> BOTTOM)
    expect(res.pdiBot.isDrifting).toBe(true);
    expect(res.pdiBot.direction).toBe("BOTTOM");
    expect(res.pdiBot.driftPct).toBe(85.0);
    expect(res.pdiBot.label).toContain("WTB ↘");
  });

  it("evaluates OVM-9 Momentum Surge and Cascade Breakdown regimes correctly", () => {
    // Momentum surge: huge put additions, negative call change
    const bullishLegs = [
      { strike: 25300, side: "CE" as const, oi: 50000, changeOi: -15000, volume: 40000, ltp: 100, changePct: 10, iv: 14, bid: null, ask: null },
      { strike: 25300, side: "PE" as const, oi: 90000, changeOi: 45000, volume: 60000, ltp: 80, changePct: -10, iv: 14, bid: null, ask: null },
    ];

    const bullRes = computeOptionChainIntelligence({
      underlying: "NIFTY",
      spotPrice: 25300,
      legs: bullishLegs,
      timestamp: "2026-11-23T11:30:00.000Z",
    });

    expect(bullRes.ovm9.regime).toBe("Momentum Surge");
    expect(bullRes.ovm9.sentiment).toBe("BULLISH");
    expect(bullRes.rsbExecution.side).toBe("BUY_CE");

    // Cascade breakdown: huge call additions, negative put change
    const bearishLegs = [
      { strike: 25300, side: "CE" as const, oi: 95000, changeOi: 50000, volume: 65000, ltp: 110, changePct: 15, iv: 14, bid: null, ask: null },
      { strike: 25300, side: "PE" as const, oi: 40000, changeOi: -20000, volume: 30000, ltp: 70, changePct: -15, iv: 14, bid: null, ask: null },
    ];

    const bearRes = computeOptionChainIntelligence({
      underlying: "NIFTY",
      spotPrice: 25300,
      legs: bearishLegs,
      timestamp: "2026-11-23T11:30:00.000Z",
    });

    expect(bearRes.ovm9.regime).toBe("Cascade Breakdown");
    expect(bearRes.ovm9.sentiment).toBe("BEARISH");
    expect(bearRes.rsbExecution.side).toBe("BUY_PE");
    expect(bearRes.rsbExecution.invalidatedLevels).toContain("conservativeEntry");
  });

  it("handles RSB-Ext extension when intraday support migrates bottom-to-top", () => {
    const res = computeOptionChainIntelligence({
      underlying: "NIFTY",
      spotPrice: 25350,
      atmStrike: 25350,
      callStrikes: mockCallStrikes,
      putStrikes: mockPutStrikes,
      intradayShiftHistory: [
        {
          timestamp: "2026-11-23T09:45:00.000Z",
          side: "PUT",
          fromStrike: 25200,
          toStrike: 25300,
          type: "BOTTOM_TO_TOP",
        },
      ],
      timestamp: "2026-11-23T11:30:00.000Z",
    });

    expect(res.rsbExecution.extendedTolerance).toBe(true);
    expect(res.rsbExecution.extensionStrikes).toBe(1);
    // Upper target 3 should be extended by +1 strike (50 pts)
    expect(res.rsbExecution.target3).toBe(25480 + 50);
  });

  it("enforces R:R filter and opening settlement window (09:15 - 09:20 IST)", () => {
    // 09:17 IST is 03:47 UTC
    const openingUtc = "2026-11-23T03:47:00.000Z";
    expect(isOpeningSettlementWindow(openingUtc)).toBe(true);

    const openingRes = computeOptionChainIntelligence({
      underlying: "NIFTY",
      spotPrice: 25350,
      callStrikes: mockCallStrikes,
      putStrikes: mockPutStrikes,
      timestamp: openingUtc,
    });

    expect(openingRes.rsbExecution.tradable).toBe(false);
    expect(openingRes.rsbExecution.tradeReason).toContain("Opening Settlement 09:15-09:20");
  });

  it("calculates Top-Down Range Matrix with Greeks/IV Weekly Range and 09:20 Day Range", () => {
    const res = computeOptionChainIntelligence({
      underlying: "NIFTY",
      spotPrice: 25000,
      atmStrike: 25000,
      callStrikes: mockCallStrikes,
      putStrikes: mockPutStrikes,
      timestamp: "2026-11-23T11:30:00.000Z",
      expiry: "2026-11-28",
      static0920Snapshot: {
        eos: 24850,
        eosMinus1: 24800,
        eor: 25150,
        eorPlus1: 25200,
        sModerate: 24850,
        sRisky: 24900,
        rModerate: 25150,
        rRisky: 25100,
        supportStrike: 24900,
        resistanceStrike: 25100,
        spotPrice: 25000,
        maxPainSl: 24750,
        maxGainTarget: 25300,
      },
    });

    expect(res.topDownRange.weeklyRange.low).toBeLessThan(25000);
    expect(res.topDownRange.weeklyRange.high).toBeGreaterThan(25000);
    expect(res.topDownRange.dayRange0920.low).toBe(24850);
    expect(res.topDownRange.dayRange0920.high).toBe(25150);
    expect(res.topDownRange.dayRange0920.source).toBe("STATIC_0920");
  });

  it("classifies explicit anchor pressure states (STABLE_STRONG, WTT_TO_STRONG, WTB_TO_STRONG, SHIFTED_B2T, SHIFTED_T2B)", () => {
    // WTT_TO_STRONG & WTB_TO_STRONG from mockCallStrikes / mockPutStrikes
    const driftRes = computeOptionChainIntelligence({
      underlying: "NIFTY",
      spotPrice: 25350,
      atmStrike: 25350,
      callStrikes: mockCallStrikes,
      putStrikes: mockPutStrikes,
      timestamp: "2026-11-23T11:30:00.000Z",
    });
    expect(driftRes.pdiTop.pressureState).toBe("WTT_TO_STRONG");
    expect(driftRes.pdiTop.pressureBias).toBe("BEARISH");
    expect(driftRes.pdiBot.pressureState).toBe("WTB_TO_STRONG");
    expect(driftRes.pdiBot.pressureBias).toBe("BULLISH");

    // STABLE_STRONG when no strike >= 75% of anchor
    const stableCalls: StrikeDominance[] = [
      { ...mockCallStrikes[2], strike: 25400, isMaxOi: true, isMaxVol: true },
      { ...mockCallStrikes[3], strike: 25500, oi: 20000, volume: 15000 },
    ];
    const stablePuts: StrikeDominance[] = [
      { ...mockPutStrikes[1], strike: 25300, isMaxOi: true, isMaxVol: true },
      { ...mockPutStrikes[0], strike: 25200, oi: 20000, volume: 15000 },
    ];
    const stableRes = computeOptionChainIntelligence({
      underlying: "NIFTY",
      spotPrice: 25350,
      atmStrike: 25350,
      callStrikes: stableCalls,
      putStrikes: stablePuts,
      timestamp: "2026-11-23T11:30:00.000Z",
    });
    expect(stableRes.pdiTop.pressureState).toBe("STABLE_STRONG");
    expect(stableRes.pdiTop.pressureBias).toBe("NEUTRAL");
    expect(stableRes.pdiBot.pressureState).toBe("STABLE_STRONG");

    // SHIFTED_B2T & SHIFTED_T2B from intradayShiftHistory
    const shiftRes = computeOptionChainIntelligence({
      underlying: "NIFTY",
      spotPrice: 25350,
      atmStrike: 25350,
      callStrikes: stableCalls,
      putStrikes: stablePuts,
      intradayShiftHistory: [
        { timestamp: "2026-11-23T10:00:00.000Z", side: "PUT", fromStrike: 25200, toStrike: 25300, type: "BOTTOM_TO_TOP" },
        { timestamp: "2026-11-23T10:15:00.000Z", side: "CALL", fromStrike: 25500, toStrike: 25400, type: "TOP_TO_BOTTOM" },
      ],
      timestamp: "2026-11-23T11:30:00.000Z",
    });
    expect(shiftRes.pdiBot.pressureState).toBe("SHIFTED_B2T");
    expect(shiftRes.pdiBot.pressureBias).toBe("BULLISH");
    expect(shiftRes.pdiTop.pressureState).toBe("SHIFTED_T2B");
    expect(shiftRes.pdiTop.pressureBias).toBe("BEARISH");
  });

  it("enforces one-sided direction gating, SL risk tiering, and D1 (1:1) scalp plan", () => {
    const bullLegs = [
      { strike: 25300, side: "CE" as const, oi: 50000, changeOi: -15000, volume: 40000, ltp: 100, changePct: 10, iv: 14, bid: null, ask: null },
      { strike: 25300, side: "PE" as const, oi: 90000, changeOi: 45000, volume: 60000, ltp: 80, changePct: -10, iv: 14, bid: null, ask: null },
    ];
    const bullRes = computeOptionChainIntelligence({
      underlying: "NIFTY",
      spotPrice: 25210, // Close to 25220 - 25 = 25195 stop -> TIGHT (15 pts <= 25 cap)
      legs: bullLegs,
      timestamp: "2026-11-23T11:30:00.000Z",
    });
    expect(bullRes.rsbExecution.oneSidedGating).toBe("BULLISH_ONLY");
    expect(bullRes.rsbExecution.suppressedSide).toBe("BEARISH");
    expect(bullRes.rsbExecution.slDistancePts).toBe(15);
    expect(bullRes.rsbExecution.slRiskTier).toBe("TIGHT");
    expect(bullRes.d1ScalpPlan.recommendedCapPts).toBe(25);
    expect(bullRes.d1ScalpPlan.overExtended).toBe(false);
    expect(bullRes.d1ScalpPlan.targetPrice).toBe(25210 + 15);

    const bearLegs = [
      { strike: 25300, side: "CE" as const, oi: 95000, changeOi: 50000, volume: 65000, ltp: 110, changePct: 15, iv: 14, bid: null, ask: null },
      { strike: 25300, side: "PE" as const, oi: 40000, changeOi: -20000, volume: 30000, ltp: 70, changePct: -15, iv: 14, bid: null, ask: null },
    ];
    const bearRes = computeOptionChainIntelligence({
      underlying: "NIFTY",
      spotPrice: 25300, // Invalidation stop = 25410 + 25 = 25435 -> 135 pts > 75 -> WIDE & overExtended
      legs: bearLegs,
      timestamp: "2026-11-23T11:30:00.000Z",
    });
    expect(bearRes.rsbExecution.oneSidedGating).toBe("BEARISH_ONLY");
    expect(bearRes.rsbExecution.suppressedSide).toBe("BULLISH");
    expect(bearRes.rsbExecution.slRiskTier).toBe("WIDE");
    expect(bearRes.d1ScalpPlan.direction).toBe("BEARISH");
    expect(bearRes.d1ScalpPlan.overExtended).toBe(true);
    expect(bearRes.d1ScalpPlan.pointDistance).toBe(135);
    expect(bearRes.d1ScalpPlan.targetPrice).toBe(25300 - 135);
  });

  it("evaluates Session OI Profile, ATM participation, and ΔOI vs Volume contrast", () => {
    // 1. EXPIRY_BARRIER_RANGE on expiry day with high OI (> 200k and > 1.15x vol)
    const expiryRes = computeOptionChainIntelligence({
      underlying: "NIFTY",
      spotPrice: 25350,
      atmStrike: 25350,
      callStrikes: mockCallStrikes,
      putStrikes: mockPutStrikes,
      expiry: "2026-11-23T15:30:00.000Z",
      timestamp: "2026-11-23T11:30:00.000Z",
    });
    expect(expiryRes.sessionFlow.isExpirySession).toBe(true);
    expect(expiryRes.sessionFlow.oiProfile).toBe("EXPIRY_BARRIER_RANGE");
    expect(expiryRes.sessionFlow.highOiOverride).toBe(false);

    // 2. EVENT_HIGH_OI_OVERRIDE on non-expiry day when OI >= 1.5x Vol and >= 200k
    const eventLegs = [
      { strike: 25300, side: "CE" as const, oi: 200000, changeOi: 40000, volume: 60000, ltp: 100, changePct: 2, iv: 14, bid: null, ask: null },
      { strike: 25300, side: "PE" as const, oi: 180000, changeOi: 10000, volume: 90000, ltp: 90, changePct: -2, iv: 14, bid: null, ask: null },
    ];
    const overrideRes = computeOptionChainIntelligence({
      underlying: "NIFTY",
      spotPrice: 25300,
      atmStrike: 25300,
      legs: eventLegs,
      expiry: "2026-11-28T15:30:00.000Z",
      timestamp: "2026-11-23T11:30:00.000Z",
    });
    expect(overrideRes.sessionFlow.isExpirySession).toBe(false);
    expect(overrideRes.sessionFlow.oiProfile).toBe("EVENT_HIGH_OI_OVERRIDE");
    expect(overrideRes.sessionFlow.highOiOverride).toBe(true);
    expect(overrideRes.sessionFlow.atmVolumeDominance).toBe("PUT");
    // High Call ΔOI on lower Call vol contrasted by stronger Put ATM vol -> PUT_FLOW_EDGE
    expect(overrideRes.sessionFlow.flowBias).toBe("PUT_FLOW_EDGE");

    // 3. DIRECTIONAL_MOMENTUM with CALL_FLOW_EDGE
    const momentumLegs = [
      { strike: 25300, side: "CE" as const, oi: 60000, changeOi: 35000, volume: 120000, ltp: 105, changePct: 12, iv: 14, bid: null, ask: null },
      { strike: 25300, side: "PE" as const, oi: 50000, changeOi: -10000, volume: 40000, ltp: 80, changePct: -10, iv: 14, bid: null, ask: null },
    ];
    const momRes = computeOptionChainIntelligence({
      underlying: "NIFTY",
      spotPrice: 25300,
      atmStrike: 25300,
      legs: momentumLegs,
      expiry: "2026-11-28T15:30:00.000Z",
      timestamp: "2026-11-23T11:30:00.000Z",
    });
    expect(momRes.sessionFlow.oiProfile).toBe("DIRECTIONAL_MOMENTUM");
    expect(momRes.sessionFlow.atmVolumeDominance).toBe("CALL");
    expect(momRes.sessionFlow.flowBias).toBe("CALL_FLOW_EDGE");
  });

  it("classifies all 9 OVM-9 Support x Resistance combinations and Trading @ EOS / EOR rules", () => {
    const cases = [
      { sup: "STRONG", res: "STRONG", id: 1, bias: "RANGE_BOUND", gating: "NONE", eos: "ACTIVE", eor: "ACTIVE" },
      { sup: "STRONG", res: "TOP", id: 2, bias: "BULLISH", gating: "BULLISH_ONLY", eos: "RESTRICTED", eor: "ACTIVE" },
      { sup: "STRONG", res: "BOTTOM", id: 3, bias: "BEARISH", gating: "BEARISH_ONLY", eos: "ACTIVE", eor: "RESTRICTED" },
      { sup: "TOP", res: "STRONG", id: 4, bias: "BULLISH", gating: "BULLISH_ONLY", eos: "RESTRICTED", eor: "ACTIVE" },
      { sup: "BOTTOM", res: "STRONG", id: 5, bias: "BEARISH", gating: "BEARISH_ONLY", eos: "ACTIVE", eor: "RESTRICTED" },
      { sup: "TOP", res: "TOP", id: 6, bias: "BULLISH", gating: "BULLISH_ONLY", eos: "GATED", eor: "ACTIVE" },
      { sup: "BOTTOM", res: "BOTTOM", id: 7, bias: "BEARISH", gating: "BEARISH_ONLY", eos: "ACTIVE", eor: "GATED" },
      { sup: "TOP", res: "BOTTOM", id: 8, bias: "HIGH_RISK", gating: "NONE", eos: "GATED", eor: "GATED" },
      { sup: "BOTTOM", res: "TOP", id: 9, bias: "HIGH_RISK", gating: "NONE", eos: "GATED", eor: "GATED" },
    ] as const;

    for (const c of cases) {
      const m = classifyOvm9Scenario(c.sup, c.res);
      expect(m.scenarioId).toBe(c.id);
      expect(m.code).toBe(`OVM-9 #${c.id}`);
      expect(m.bias).toBe(c.bias);
      expect(m.oneSidedGating).toBe(c.gating);
      expect(m.eosStatus).toBe(c.eos);
      expect(m.eorStatus).toBe(c.eor);
    }

    // End-to-end check: mockCallStrikes is WTT (TOP) and mockPutStrikes is WTB (BOTTOM) -> OVM-9 #9 (WAIT)
    const divergingRes = computeOptionChainIntelligence({
      underlying: "NIFTY",
      spotPrice: 25350,
      atmStrike: 25350,
      callStrikes: mockCallStrikes,
      putStrikes: mockPutStrikes,
      timestamp: "2026-11-23T11:30:00.000Z",
    });
    expect(divergingRes.scenarioMatrix.scenarioId).toBe(9);
    expect(divergingRes.rsbExecution.side).toBe("WAIT");
    expect(divergingRes.rsbExecution.tradable).toBe(false);
    expect(divergingRes.rsbExecution.tradeReason).toContain("OVM-9 #9");
  });
});
