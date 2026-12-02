import { describe, expect, it } from "vitest";
import {
  advanceSignalLifecycle,
  clampMaxSlPts,
  evaluateLiveSignalSetup,
  exportSignalJournalCsv,
  summarizeSignalJournal,
  type AgentCandle,
  type LiveSignalRecord,
} from "./liveSignalAgent";

function makeUptrendCandles(count = 32, base = 24000, lastLow = 24090, lastClose = 24112): AgentCandle[] {
  const start = Date.parse("2026-12-02T09:15:00+05:30");
  const candles: AgentCandle[] = [];
  for (let i = 0; i < count - 2; i++) {
    const p = base + i * 3;
    candles.push({
      time: start + i * 60_000,
      open: p - 2,
      high: p + 4,
      low: p - 4,
      close: p + 2,
      volume: 1000,
    });
  }
  const prevHigh = lastClose - 4;
  candles.push({
    time: start + (count - 2) * 60_000,
    open: lastLow + 6,
    high: prevHigh,
    low: lastLow + 2,
    close: lastLow + 8,
    volume: 1200,
  });
  candles.push({
    time: start + (count - 1) * 60_000,
    open: lastLow + 4,
    high: lastClose + 2,
    low: lastLow,
    close: lastClose,
    volume: 2000,
  });
  return candles;
}

describe("liveSignalAgent", () => {
  it("clamps maxSlPts strictly within 15-25 points", () => {
    expect(clampMaxSlPts(10)).toBe(15);
    expect(clampMaxSlPts(20)).toBe(20);
    expect(clampMaxSlPts(40)).toBe(25);
  });

  it("suppresses signals during OVM-9 #8 and #9 trap/diverging regimes", () => {
    const candles = makeUptrendCandles(32, 24000, 24096, 24110);
    const ts = Date.parse("2026-12-02T10:30:00+05:30");

    for (const scenarioId of [8, 9] as const) {
      const res = evaluateLiveSignalSetup({
        symbol: "NIFTY",
        candles,
        spotPrice: 24110,
        timestampMs: ts,
        ovm9ScenarioId: scenarioId,
        ovm9Code: `OVM-9 #${scenarioId}`,
        eosLevel: 24098,
        vwap: 24050,
      });
      expect(res.accepted).toBe(false);
      if (!res.accepted) {
        expect(res.reason).toBe("GATED_OVM9_TRAP");
      }
    }
  });

  it("rejects setups whose structural SL exceeds the configured 15-25 pt cap (REJECTED_WIDE_SL)", () => {
    // lastLow = 24060 -> structural SL = 24058; spot = 24110 -> 52 pts > 25 pt cap
    const wideCandles = makeUptrendCandles(32, 24000, 24060, 24110);
    const ts = Date.parse("2026-12-02T10:30:00+05:30");

    const res = evaluateLiveSignalSetup({
      symbol: "NIFTY",
      candles: wideCandles,
      spotPrice: 24110,
      timestampMs: ts,
      ovm9ScenarioId: 1,
      ovm9Code: "OVM-9 #1",
      eosLevel: 24065,
      vwap: 24050,
      maxSlPts: 25,
    });

    expect(res.accepted).toBe(false);
    if (!res.accepted) {
      expect(res.reason).toBe("REJECTED_WIDE_SL");
      expect(res.structuralSlPts).toBeGreaterThan(25);
    }
  });

  it("emits valid <= 25 pt SL setup, arms breakeven on TP1_HIT, and resolves TP2/TP3/SL/EOD", () => {
    // base=24020 -> recent lookback lows >= 24094 -> structural SL = 24092; spot = 24110 -> 18 pts <= 20 pt cap
    const candles = makeUptrendCandles(32, 24020, 24094, 24110);
    const ts = Date.parse("2026-12-02T10:30:00+05:30");

    const outcome = evaluateLiveSignalSetup({
      symbol: "NIFTY",
      candles,
      spotPrice: 24110,
      timestampMs: ts,
      ovm9ScenarioId: 2,
      ovm9Code: "OVM-9 #2",
      oneSidedGating: "BULLISH_ONLY",
      eosLevel: 24096,
      vwap: 24050,
      maxSlPts: 20,
    });

    expect(outcome.accepted).toBe(true);
    if (!outcome.accepted) return;

    const sig = outcome.signal;
    expect(sig.direction).toBe("BUY_CE");
    expect(sig.slPoints).toBe(18);
    expect(sig.slPrice).toBe(24092);
    expect(sig.tp1).toBe(24137); // +27 (1.5R)
    expect(sig.tp2).toBe(24155); // +45 (2.5R)
    expect(sig.tp3).toBe(24182); // +72 (4.0R)
    expect(sig.lotSize).toBe(25);

    // Hit TP1 -> breakeven trail arms
    const afterTp1 = advanceSignalLifecycle(sig, {
      high: 24138,
      low: 24108,
      close: 24135,
      timestampMs: Date.parse("2026-12-02T10:35:00+05:30"),
    });
    expect(afterTp1.status).toBe("TP1_HIT");
    expect(afterTp1.breakevenArmed).toBe(true);
    expect(afterTp1.slPrice).toBe(24110);

    // Pullback to breakeven -> closes at 0 pts instead of -18 pts
    const afterBeStop = advanceSignalLifecycle(afterTp1, {
      high: 24120,
      low: 24109,
      close: 24110,
      timestampMs: Date.parse("2026-12-02T10:40:00+05:30"),
    });
    expect(afterBeStop.status).toBe("SL_HIT");
    expect(afterBeStop.pnlPoints).toBe(0);
    expect(afterBeStop.exitReason).toContain("Breakeven");

    // Direct TP3 hit path
    const tp3Hit = advanceSignalLifecycle(sig, {
      high: 24185,
      low: 24109,
      close: 24182,
      timestampMs: Date.parse("2026-12-02T11:15:00+05:30"),
    });
    expect(tp3Hit.status).toBe("TP3_HIT");
    expect(tp3Hit.pnlPoints).toBe(72);
    expect(tp3Hit.estimatedPnlInr).toBe(72 * 25);
  });

  it("aggregates daily P&L, loss-pattern breakdown, and CSV export accurately", () => {
    const winSig: LiveSignalRecord = {
      signalId: "s1",
      dateIst: "2026-12-02",
      timeIst: "10:15:00",
      timestampMs: Date.parse("2026-12-02T10:15:00+05:30"),
      symbol: "NIFTY",
      direction: "BUY_CE",
      ovm9Scenario: "OVM-9 #2",
      ovm9ScenarioId: 2,
      entryPrice: 24100,
      initialSlPrice: 24080,
      slPrice: 24100,
      slPoints: 20,
      tp1: 24130,
      tp2: 24150,
      tp3: 24180,
      status: "TP2_HIT",
      exitPrice: 24150,
      exitTimeIst: "10:45:00",
      exitReason: "Target 2",
      pnlPoints: 50,
      estimatedPnlInr: 1250,
      lotSize: 25,
      breakevenArmed: true,
      rationale: "OVM-9 #2 · EMA10>EMA30",
    };

    const lossSig: LiveSignalRecord = {
      ...winSig,
      signalId: "s2",
      timeIst: "14:20:00",
      ovm9Scenario: "OVM-9 #1",
      ovm9ScenarioId: 1,
      status: "SL_HIT",
      exitPrice: 24080,
      exitReason: "Initial Invalidation SL",
      pnlPoints: -20,
      estimatedPnlInr: -500,
      breakevenArmed: false,
    };

    const summary = summarizeSignalJournal([winSig, lossSig], "2026-12-02");
    expect(summary.totalTrades).toBe(2);
    expect(summary.wins).toBe(1);
    expect(summary.losses).toBe(1);
    expect(summary.winRatePct).toBe(50);
    expect(summary.netPoints).toBe(30);
    expect(summary.netPnlInr).toBe(750);
    expect(summary.bestTradePts).toBe(50);
    expect(summary.worstTradePts).toBe(-20);
    expect(summary.lossPatterns[0].label).toContain("Late Session");
    expect(summary.postMortemInsights[0]).toContain("Primary loss cluster");

    const csv = exportSignalJournalCsv([winSig, lossSig]);
    expect(csv).toContain("Signal ID");
    expect(csv).toContain("s1");
    expect(csv).toContain("s2");
  });

  it("exposes structured confluenceChecklist with MET, PENDING, and BLOCKED statuses", () => {
    const ts = Date.parse("2026-12-02T10:30:00+05:30");

    // 1. GATED_OVM9_TRAP -> ovm9_gate is BLOCKED
    const trapCandles = makeUptrendCandles(32, 24020, 24094, 24110);
    const trapRes = evaluateLiveSignalSetup({
      symbol: "NIFTY",
      candles: trapCandles,
      spotPrice: 24110,
      timestampMs: ts,
      ovm9ScenarioId: 8,
      ovm9Code: "OVM-9 #8",
      vwap: 24050,
    });
    expect(trapRes.accepted).toBe(false);
    expect(trapRes.confluenceChecklist).toHaveLength(5);
    expect(trapRes.confluenceChecklist.find((c) => c.id === "ovm9_gate")?.status).toBe("BLOCKED");

    // 2. NO_CONFLUENCE (spot below VWAP) -> vwap_cpr is PENDING
    const pendingRes = evaluateLiveSignalSetup({
      symbol: "NIFTY",
      candles: trapCandles,
      spotPrice: 24110,
      timestampMs: ts,
      ovm9ScenarioId: 1,
      ovm9Code: "OVM-9 #1",
      eosLevel: 24096,
      vwap: 24200, // spot below VWAP while EMA10 > EMA30
      maxSlPts: 20,
    });
    expect(pendingRes.accepted).toBe(false);
    expect(pendingRes.confluenceChecklist.find((c) => c.id === "ovm9_gate")?.status).toBe("MET");
    expect(pendingRes.confluenceChecklist.find((c) => c.id === "ema_alignment")?.status).toBe("MET");
    expect(pendingRes.confluenceChecklist.find((c) => c.id === "vwap_cpr")?.status).toBe("PENDING");
    expect(pendingRes.confluenceChecklist.find((c) => c.id === "sweep_displacement")?.status).toBe("MET");
    expect(pendingRes.confluenceChecklist.find((c) => c.id === "max_sl_cap")?.status).toBe("MET");

    // 3. REJECTED_WIDE_SL -> max_sl_cap is BLOCKED
    const wideCandles = makeUptrendCandles(32, 24000, 24060, 24110);
    const wideRes = evaluateLiveSignalSetup({
      symbol: "NIFTY",
      candles: wideCandles,
      spotPrice: 24110,
      timestampMs: ts,
      ovm9ScenarioId: 1,
      ovm9Code: "OVM-9 #1",
      eosLevel: 24065,
      vwap: 24050,
      maxSlPts: 25,
    });
    expect(wideRes.accepted).toBe(false);
    expect(wideRes.confluenceChecklist.find((c) => c.id === "max_sl_cap")?.status).toBe("BLOCKED");
  });

  it("triggers intraday WTT Support / Swing Low sweep + displacement even when EOS/EOR are far apart", () => {
    const ts = Date.parse("2026-12-02T10:30:00+05:30");
    // base=24020 -> recent lookback lows >= 24094 -> structural SL = 24092; spot = 24110 -> 18 pts <= 20 pt cap
    const candles = makeUptrendCandles(32, 24020, 24094, 24110);

    // Wide EOS=23800 & EOR=24500, but active WTT Support=24096 swept and reclaimed
    const wttRes = evaluateLiveSignalSetup({
      symbol: "NIFTY",
      candles,
      spotPrice: 24110,
      timestampMs: ts,
      ovm9ScenarioId: 4,
      ovm9Code: "OVM-9 #4",
      oneSidedGating: "BULLISH_ONLY",
      eosLevel: 23800,
      eorLevel: 24500,
      wttSupportLevel: 24096,
      vwap: 24050,
      maxSlPts: 20,
    });
    expect(wttRes.accepted).toBe(true);
    expect(wttRes.confluenceChecklist.find((c) => c.id === "sweep_displacement")?.status).toBe("MET");
    expect(wttRes.confluenceChecklist.find((c) => c.id === "sweep_displacement")?.detail).toContain("WTT Support");
    if (wttRes.accepted) {
      expect(wttRes.signal.rationale).toContain("WTT Support sweep");
      expect(wttRes.signal.slPoints).toBe(18);
    }

    // Also works on pure lower-TF Swing Low sweep when EOS/EOR are wide and WTT is null
    const swingRes = evaluateLiveSignalSetup({
      symbol: "NIFTY",
      candles,
      spotPrice: 24110,
      timestampMs: ts,
      ovm9ScenarioId: 1,
      ovm9Code: "OVM-9 #1",
      eosLevel: 23800,
      eorLevel: 24500,
      vwap: 24050,
      maxSlPts: 20,
    });
    expect(swingRes.accepted).toBe(true);
    expect(swingRes.confluenceChecklist.find((c) => c.id === "sweep_displacement")?.detail).toContain("Swing Low");
  });

  it("supports Co-Pilot for ICT vs LTP modes, gates sideways compression, and filters journal by mode", () => {
    const ts = Date.parse("2026-12-02T10:30:00+05:30");

    // 1. ICT mode: pulls back into discount/equilibrium (< mid + tol) after higher swing high, sweeps swing low
    const ictCandles = makeUptrendCandles(32, 24020, 24094, 24110);
    // Inject a higher high earlier in the 24-bar window so 24110 sits in Discount/Equilibrium
    ictCandles[15] = { ...ictCandles[15], high: 24220 };
    const ictRes = evaluateLiveSignalSetup({
      coPilotMode: "ICT",
      symbol: "NIFTY",
      candles: ictCandles,
      spotPrice: 24110,
      timestampMs: ts,
      ovm9ScenarioId: 8, // ICT mode uses structure/equilibrium rather than OVM-9
      ovm9Code: "OVM-9 #8",
      vwap: 24050,
      maxSlPts: 20,
    });
    expect(ictRes.accepted).toBe(true);
    expect(ictRes.confluenceChecklist[0].label).toBe("ICT Equilibrium & Chop");
    if (ictRes.accepted) {
      expect(ictRes.signal.coPilotMode).toBe("ICT");
      expect(ictRes.signal.slPoints).toBeLessThanOrEqual(20);
    }

    // 2. Sideways compression gating (narrow 6-bar range < 8.4 pts on NIFTY)
    const start = Date.parse("2026-12-02T09:15:00+05:30");
    const chopCandles: AgentCandle[] = Array.from({ length: 32 }, (_, i) => ({
      time: start + i * 60_000,
      open: 24100,
      high: 24102,
      low: 24099,
      close: 24101,
      volume: 500,
    }));
    const chopLtp = evaluateLiveSignalSetup({
      coPilotMode: "LTP",
      symbol: "NIFTY",
      candles: chopCandles,
      spotPrice: 24101,
      timestampMs: ts,
      ovm9ScenarioId: 1,
      ovm9Code: "OVM-9 #1",
      maxSlPts: 20,
    });
    expect(chopLtp.accepted).toBe(false);
    if (!chopLtp.accepted) expect(chopLtp.reason).toBe("SIDEWAYS_CHOP");

    const chopIct = evaluateLiveSignalSetup({
      coPilotMode: "ICT",
      symbol: "NIFTY",
      candles: chopCandles,
      spotPrice: 24101,
      timestampMs: ts,
      ovm9ScenarioId: 1,
      ovm9Code: "OVM-9 #1",
      maxSlPts: 20,
    });
    expect(chopIct.accepted).toBe(false);
    if (!chopIct.accepted) expect(chopIct.reason).toBe("SIDEWAYS_CHOP");

    // 3. Journal mode filtering (ICT vs LTP vs ALL)
    if (ictRes.accepted) {
      const ictSig: LiveSignalRecord = { ...ictRes.signal, signalId: "ict-1", pnlPoints: 30, estimatedPnlInr: 750 };
      const ltpSig: LiveSignalRecord = { ...ictRes.signal, signalId: "ltp-1", coPilotMode: "LTP", pnlPoints: -15, estimatedPnlInr: -375 };
      expect(summarizeSignalJournal([ictSig, ltpSig], undefined, "ALL").netPoints).toBe(15);
      expect(summarizeSignalJournal([ictSig, ltpSig], undefined, "ICT").netPoints).toBe(30);
      expect(summarizeSignalJournal([ictSig, ltpSig], undefined, "LTP").netPoints).toBe(-15);
      expect(exportSignalJournalCsv([ictSig])).toContain("ICT");
    }
  });
});
