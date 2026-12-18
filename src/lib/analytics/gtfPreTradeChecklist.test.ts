import { describe, expect, it } from "vitest";
import { buildGtfPreTradeChecklist } from "./gtfPreTradeChecklist";

describe("gtfPreTradeChecklist", () => {
  it("marks Indian Index and non-ban F&O stocks eligible with 1% risk cap and directional metadata", () => {
    const morningIst = Date.parse("2026-12-18T10:15:00+05:30");
    const nifty = buildGtfPreTradeChecklist({
      symbol: "NIFTY50",
      bucket: "INDEX",
      ltp: 24500,
      reversalDirection: "BULLISH_REVERSAL",
      emaStatus: "CONFIRMED_BUY",
      suggestedSl: 24480,
      tp1: 24530,
      indiaVix: 14.2,
      nowMs: morningIst,
    });
    expect(nifty.eligibleForOptionBuying).toBe(true);
    expect(nifty.direction).toBe("CE (BULLISH)");
    expect(nifty.expectedMovePct).toBeCloseTo(0.12, 2);
    expect(nifty.timeWindow).toContain("Prime Morning");
    expect(nifty.ivContext).toContain("Normal VIX");
    expect(nifty.spreadLiquidity).toBe("LIQUID");
    expect(nifty.foBanStatus).toBe("N/A");
    expect(nifty.riskCapPct).toBe(1.0);
  });

  it("excludes BTC, GOLD, and IN_BAN / UPCOMING_BAN F&O stocks from GTF option-buying scope", () => {
    const btc = buildGtfPreTradeChecklist({
      symbol: "BTCUSDT",
      bucket: "BTC",
      ltp: 90000,
      reversalDirection: "BULLISH_REVERSAL",
      emaStatus: "CONFIRMED_BUY",
      suggestedSl: 89600,
    });
    expect(btc.eligibleForOptionBuying).toBe(false);
    expect(btc.spreadLiquidity).toBe("EXCLUDED");
    expect(btc.gateReason).toBe("NON_INDIAN_EXCLUDED");

    const sail = buildGtfPreTradeChecklist({
      symbol: "SAIL",
      bucket: "F&O",
      ltp: 120,
      reversalDirection: "BEARISH_REVERSAL",
      emaStatus: "CONFIRMED_SELL",
      suggestedSl: 121.2,
      foBanStatus: "UPCOMING_BAN",
    });
    expect(sail.eligibleForOptionBuying).toBe(false);
    expect(sail.foBanStatus).toBe("UPCOMING_BAN");
    expect(sail.gateReason).toBe("FO_UPCOMING_BAN");
  });
});
