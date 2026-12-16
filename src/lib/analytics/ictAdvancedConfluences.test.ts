import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyAmdPhase,
  detectCandleRangeTheory,
  detectInverseFvg,
  evaluateIctAdvancedSignal,
  type IctBar,
} from "./ictAdvancedConfluences";

function makeBars(specs: Array<[number, number, number, number]>): IctBar[] {
  const base = 1_765_000_000_000;
  return specs.map(([open, high, low, close], i) => ({
    timeMs: base + i * 300_000,
    open,
    high,
    low,
    close,
  }));
}

describe("EagleBABA ICT Advanced Confluences (IFVG, CRT, Power of 3 / AMD)", () => {
  it("IFVG: triggers ONLY on full candle body close through prior FVG (wick-only does NOT invert)", () => {
    // Bearish FVG between c3.high=24090 and c1.low=24100 -> zone [24090, 24100]
    const wickOnlyBars = makeBars([
      [24110, 24112, 24100, 24102], // c1 (low=24100)
      [24102, 24103, 24085, 24088], // c2 bearish displacement
      [24088, 24090, 24080, 24084], // c3 (high=24090) -> bearish FVG [24090, 24100]
      [24085, 24095, 24082, 24092], // inside
      [24092, 24106, 24090, 24098], // wick above 24100, but closes INSIDE at 24098
    ]);
    const wickResult = detectInverseFvg(wickOnlyBars);
    expect(wickResult.detected).toBe(false);

    // Now full bullish body closes above 24100
    const bodyCloseBars = makeBars([
      [24110, 24112, 24100, 24102],
      [24102, 24103, 24085, 24088],
      [24088, 24090, 24080, 24084],
      [24085, 24095, 24082, 24092],
      [24094, 24108, 24093, 24105], // bullish body close > 24100
    ]);
    const bodyResult = detectInverseFvg(bodyCloseBars);
    expect(bodyResult.detected).toBe(true);
    expect(bodyResult.direction).toBe("BULLISH");
    expect(bodyResult.fvgLow).toBe(24090);
    expect(bodyResult.fvgHigh).toBe(24100);
    expect(bodyResult.invalidatingClose).toBe(24105);
  });

  it("CRT: detects CRT_HIGH / CRT_LOW sweep + close back inside reference range", () => {
    const htfRef: IctBar = {
      timeMs: 1_765_000_000_000,
      open: 24050,
      high: 24120,
      low: 24000,
      close: 24080,
    };

    // Bearish CRT sweep: wick above 24120 then close back inside <= 24120
    const bearishBars = makeBars([
      [24090, 24126, 24088, 24118],
      [24118, 24122, 24102, 24105],
    ]);
    const bearishCrt = detectCandleRangeTheory(htfRef, bearishBars);
    expect(bearishCrt.status).toBe("BEARISH_CRT_SWEEP");
    expect(bearishCrt.sweptLevel).toBe(24120);
    expect(bearishCrt.targetPrice).toBe(24000);

    // Bullish CRT sweep: wick below 24000 then close back inside >= 24000
    const bullishBars = makeBars([
      [24015, 24020, 23992, 24004],
      [24004, 24018, 24001, 24014],
    ]);
    const bullishCrt = detectCandleRangeTheory(htfRef, bullishBars);
    expect(bullishCrt.status).toBe("BULLISH_CRT_SWEEP");
    expect(bullishCrt.sweptLevel).toBe(24000);
    expect(bullishCrt.targetPrice).toBe(24120);
  });

  it("Power of 3 (AMD): classifies Accumulation vs Manipulation vs Distribution and enforces 15-25 pt SL cap", () => {
    // Pure Accumulation chop
    const accumBars = makeBars([
      [24000, 24015, 23995, 24010],
      [24010, 24014, 23998, 24005],
      [24005, 24012, 23999, 24008],
      [24008, 24013, 24000, 24006],
      [24006, 24011, 24001, 24009],
      [24009, 24013, 24002, 24007],
      [24007, 24012, 24003, 24010],
      [24010, 24013, 24004, 24008],
    ]);
    const accum = classifyAmdPhase(accumBars);
    expect(accum.phase).toBe("ACCUMULATION");
    expect(accum.entryAllowed).toBe(false);

    const gated = evaluateIctAdvancedSignal({
      bars: accumBars,
      htfReferenceCandle: null,
    });
    expect(gated.status).toBe("GATED_ACCUMULATION");

    // Manipulation sweep + IFVG within <= 25 pt SL
    const manipIfvgBars = makeBars([
      [24100, 24115, 24095, 24108],
      [24108, 24114, 24096, 24104],
      [24104, 24112, 24098, 24106],
      [24106, 24113, 24099, 24109],
      [24109, 24112, 24100, 24102], // c1 (low=24100)
      [24102, 24103, 24085, 24088], // c2 sweeps opening low 24095 -> bearish FVG [24090, 24100]
      [24088, 24090, 24084, 24086], // c3 (high=24090)
      [24092, 24108, 24091, 24105], // bullish body close > 24100 -> ICT_IFVG
    ]);
    const active = evaluateIctAdvancedSignal({
      bars: manipIfvgBars,
      htfReferenceCandle: null,
    });
    expect(active.status).toBe("ACTIVE");
    expect(active.setupTag).toBe("ICT_IFVG");
    expect(active.direction).toBe("LONG");
    expect(active.slPoints).toBeGreaterThanOrEqual(15);
    expect(active.slPoints).toBeLessThanOrEqual(25);
    expect(active.tp1).toBeDefined();
    expect(active.tp2).toBeDefined();
    expect(active.tp3).toBeDefined();

    // Wide structural SL > 25 pts -> REJECTED_WIDE_SL
    const wideSlBars = [...manipIfvgBars];
    wideSlBars[wideSlBars.length - 2] = {
      ...wideSlBars[wideSlBars.length - 2],
      low: 24060,
    };
    const rejected = evaluateIctAdvancedSignal({
      bars: wideSlBars,
      htfReferenceCandle: null,
    });
    expect(rejected.status).toBe("REJECTED_WIDE_SL");
  });

  it("contains zero external creator or educator names", () => {
    const code = readFileSync(
      resolve(__dirname, "ictAdvancedConfluences.ts"),
      "utf8",
    ).toLowerCase();
    for (const term of ["youtuber", "tradingview", "chartink", "streak"]) {
      expect(code).not.toContain(term);
    }
  });
});
