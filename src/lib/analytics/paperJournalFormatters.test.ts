import { describe, expect, it } from "vitest";
import {
  buildTradeLogicSummary,
  formatHoldDuration,
  formatIstTimestamp,
} from "./paperJournalFormatters";

describe("paperJournalFormatters", () => {
  it("formats IST entry/exit timestamps and hold durations cleanly", () => {
    expect(formatIstTimestamp("2026-12-16T13:45:00+05:30")).toBe("16 Dec, 13:45 IST");
    expect(formatIstTimestamp("2026-12-16T09:15:00Z")).toBe("16 Dec, 14:45 IST");
    expect(formatIstTimestamp(null)).toBe("—");

    expect(formatHoldDuration("2026-12-16T13:00:00+05:30", "2026-12-16T13:42:00+05:30")).toBe("42m");
    expect(formatHoldDuration("2026-12-16T10:00:00+05:30", "2026-12-16T13:15:00+05:30")).toBe("3h 15m");
    expect(formatHoldDuration("2026-12-16T10:00:00+05:30", null, 195)).toBe("3h 15m");
  });

  it("builds readable Setup Trigger and Risk/Exit Rule summaries for ICT and SCREENER_1M trades", () => {
    const ictLogic = buildTradeLogicSummary({
      symbol: "BTCUSDT",
      model: "ICT Model 12",
      direction: "LONG",
      strategy: "ICT",
      entry_price: 90000,
      sl_price: 89600,
      initial_sl_price: 89600,
      tp_price: 90800,
      status: "CLOSED",
      be_moved: true,
      exit_reason: "TIME_EXIT",
      kill_zone: "London Kill Zone (12:30-15:30 IST)",
      rationale: "Liquidity sweep low followed by FVG displacement",
      setupTag: "ICT_CRT",
      amdPhase: "DISTRIBUTION",
      crtStatus: "BULLISH_CRT_SWEEP",
      ifvgActive: true,
      maxHoldMinutes: 240,
    });
    expect(ictLogic.setupTrigger).toContain("Sweep + Displacement + FVG");
    expect(ictLogic.setupTrigger).toContain("ICT_CRT");
    expect(ictLogic.riskExitRule).toContain("BE Moved @ 75% Target");
    expect(ictLogic.riskExitRule).toContain("Max Hold 240m");
    expect(ictLogic.riskExitRule).toContain("Exit: TIME_EXIT");

    const scrLogic = buildTradeLogicSummary({
      symbol: "CESC",
      model: "SCREENER 1M EMA",
      direction: "SHORT",
      strategy: "SCREENER_1M",
      entry_price: 127.4,
      sl_price: 127.4,
      initial_sl_price: 128.4,
      tp1Price: 125.9,
      tp_price: 124.9,
      status: "OPEN",
      be_moved: true,
      exit_reason: null,
      kill_zone: "F&O",
      rationale: "Screener 1m EMA (5/15/50) confirmed [F&O] · BE SHIFT",
    });
    expect(scrLogic.setupTrigger).toContain("5m triple-oscillator extreme + 1m 5/15/50 EMA alignment");
    expect(scrLogic.riskExitRule).toContain("TP1 @ 1.5R (125.9) -> BE");
    expect(scrLogic.riskExitRule).toContain("TP2 @ 2.5R (124.9)");
  });
});
