/**
 * EagleBABA Modular ICT Advanced Confluences
 *
 * Pure deterministic detectors for:
 *  1. IFVG (Inverse Fair Value Gap): full candle body close invalidating a prior FVG.
 *  2. CRT (Candle Range Theory): HTF reference candle high/low sweep + close back inside.
 *  3. Power of 3 (AMD): Accumulation / Manipulation / Distribution session phase gating.
 *
 * Strictly isolated inside the ICT research & paper-trading lane.
 * Paper-trading & research only — no broker execution.
 */

export type IctSetupTag = "ICT_IFVG" | "ICT_CRT" | "ICT_AMD";

export type AmdPhase = "ACCUMULATION" | "MANIPULATION" | "DISTRIBUTION";

export type CrtSweepStatus =
  | "BULLISH_CRT_SWEEP"
  | "BEARISH_CRT_SWEEP"
  | "INSIDE_RANGE";

export interface IctBar {
  readonly timeMs: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
}

export interface IfvgResult {
  readonly detected: boolean;
  readonly direction: "BULLISH" | "BEARISH" | null;
  readonly fvgLow: number | null;
  readonly fvgHigh: number | null;
  readonly invalidatingClose: number | null;
  readonly rationale: string;
}

export interface CrtResult {
  readonly crtHigh: number | null;
  readonly crtLow: number | null;
  readonly status: CrtSweepStatus;
  readonly targetPrice: number | null;
  readonly sweptLevel: number | null;
  readonly rationale: string;
}

export interface AmdResult {
  readonly phase: AmdPhase;
  readonly rangeHigh: number | null;
  readonly rangeLow: number | null;
  readonly entryAllowed: boolean;
  readonly scoreBoost: number;
  readonly rationale: string;
}

export interface IctAdvancedSignal {
  readonly status: "ACTIVE" | "GATED_ACCUMULATION" | "REJECTED_WIDE_SL" | "NO_SIGNAL";
  readonly setupTag: IctSetupTag | null;
  readonly direction: "LONG" | "SHORT" | null;
  readonly entryPrice: number | null;
  readonly slPrice: number | null;
  readonly slPoints: number | null;
  readonly tp1: number | null; // 1.5R (BE trail trigger)
  readonly tp2: number | null; // 2.5R
  readonly tp3: number | null; // 4.0R
  readonly confluenceScore: number;
  readonly ifvg: IfvgResult;
  readonly crt: CrtResult;
  readonly amd: AmdResult;
}

const round2 = (v: number) => Math.round(v * 100) / 100;

/**
 * 1. IFVG (Inverse Fair Value Gap):
 * Triggers ONLY when a subsequent candle's full body closes beyond a prior 3-candle FVG
 * (wick-only rejection does NOT invert).
 */
export function detectInverseFvg(bars: readonly IctBar[]): IfvgResult {
  if (bars.length < 5) {
    return {
      detected: false,
      direction: null,
      fvgLow: null,
      fvgHigh: null,
      invalidatingClose: null,
      rationale: "Insufficient bars for IFVG scan",
    };
  }

  const last = bars[bars.length - 1];
  const isBullishBody = last.close > last.open;
  const isBearishBody = last.close < last.open;

  // Scan recent prior 3-candle FVGs before the latest candle
  for (let i = bars.length - 2; i >= 2; i--) {
    const c1 = bars[i - 2];
    const c2 = bars[i - 1];
    const c3 = bars[i];

    // Prior Bullish FVG [c1.high, c3.low] inverted by full bearish body close below c1.high
    if (c1.high < c3.low && c2.close > c2.open) {
      const fvgLow = c1.high;
      const fvgHigh = c3.low;
      if (isBearishBody && last.close < fvgLow && last.open >= fvgLow) {
        return {
          detected: true,
          direction: "BEARISH",
          fvgLow: round2(fvgLow),
          fvgHigh: round2(fvgHigh),
          invalidatingClose: round2(last.close),
          rationale: `Prior Bullish FVG [${round2(fvgLow)}, ${round2(fvgHigh)}] inverted by full bearish body close ${round2(last.close)}`,
        };
      }
    }

    // Prior Bearish FVG [c3.high, c1.low] inverted by full bullish body close above c1.low
    if (c1.low > c3.high && c2.close < c2.open) {
      const fvgLow = c3.high;
      const fvgHigh = c1.low;
      if (isBullishBody && last.close > fvgHigh && last.open <= fvgHigh) {
        return {
          detected: true,
          direction: "BULLISH",
          fvgLow: round2(fvgLow),
          fvgHigh: round2(fvgHigh),
          invalidatingClose: round2(last.close),
          rationale: `Prior Bearish FVG [${round2(fvgLow)}, ${round2(fvgHigh)}] inverted by full bullish body close ${round2(last.close)}`,
        };
      }
    }
  }

  return {
    detected: false,
    direction: null,
    fvgLow: null,
    fvgHigh: null,
    invalidatingClose: null,
    rationale: "No body-close FVG inversion detected",
  };
}

/**
 * 2. CRT (Candle Range Theory):
 * Tracks HTF Reference Candle high/low and detects purge/sweep beyond CRT_HIGH or CRT_LOW
 * followed by a close back inside the reference range, targeting the opposite extreme.
 */
export function detectCandleRangeTheory(
  htfReferenceCandle: IctBar | null,
  ltfBars: readonly IctBar[],
): CrtResult {
  if (!htfReferenceCandle || ltfBars.length < 2) {
    return {
      crtHigh: htfReferenceCandle ? round2(htfReferenceCandle.high) : null,
      crtLow: htfReferenceCandle ? round2(htfReferenceCandle.low) : null,
      status: "INSIDE_RANGE",
      targetPrice: null,
      sweptLevel: null,
      rationale: "Awaiting HTF Reference Candle & LTF bars",
    };
  }

  const crtHigh = round2(htfReferenceCandle.high);
  const crtLow = round2(htfReferenceCandle.low);
  const last = ltfBars[ltfBars.length - 1];
  const prev = ltfBars[ltfBars.length - 2];

  // Bearish CRT: purge above crtHigh (prev or last wick) + close back inside <= crtHigh
  const sweptHigh = Math.max(prev.high, last.high) > crtHigh;
  if (sweptHigh && last.close <= crtHigh && last.close >= crtLow) {
    return {
      crtHigh,
      crtLow,
      status: "BEARISH_CRT_SWEEP",
      targetPrice: crtLow,
      sweptLevel: crtHigh,
      rationale: `Purged CRT_HIGH ${crtHigh} -> closed back inside @ ${round2(last.close)} targeting CRT_LOW ${crtLow}`,
    };
  }

  // Bullish CRT: purge below crtLow (prev or last wick) + close back inside >= crtLow
  const sweptLow = Math.min(prev.low, last.low) < crtLow;
  if (sweptLow && last.close >= crtLow && last.close <= crtHigh) {
    return {
      crtHigh,
      crtLow,
      status: "BULLISH_CRT_SWEEP",
      targetPrice: crtHigh,
      sweptLevel: crtLow,
      rationale: `Purged CRT_LOW ${crtLow} -> closed back inside @ ${round2(last.close)} targeting CRT_HIGH ${crtHigh}`,
    };
  }

  return {
    crtHigh,
    crtLow,
    status: "INSIDE_RANGE",
    targetPrice: null,
    sweptLevel: null,
    rationale: `Price trading within CRT [${crtLow}, ${crtHigh}]`,
  };
}

/**
 * 3. Power of 3 (AMD — Accumulation, Manipulation, Distribution):
 * Classifies session phase from opening range vs. sweep & displacement.
 */
export function classifyAmdPhase(bars: readonly IctBar[]): AmdResult {
  if (bars.length < 8) {
    return {
      phase: "ACCUMULATION",
      rangeHigh: null,
      rangeLow: null,
      entryAllowed: false,
      scoreBoost: 0,
      rationale: "Insufficient bars — treated as Accumulation",
    };
  }

  const openingWindow = bars.slice(0, Math.min(5, bars.length - 3));
  const rangeHigh = round2(Math.max(...openingWindow.map((b) => b.high)));
  const rangeLow = round2(Math.min(...openingWindow.map((b) => b.low)));
  const rangeSpan = Math.max(1e-6, rangeHigh - rangeLow);

  const recent = bars.slice(-3);
  const last = bars[bars.length - 1];
  const lastBody = Math.abs(last.close - last.open);

  const sweptHigh = recent.some((b) => b.high > rangeHigh);
  const sweptLow = recent.some((b) => b.low < rangeLow);

  // Distribution: displaced outside opening range with strong impulsive body
  if (
    (last.close > rangeHigh + 0.35 * rangeSpan || last.close < rangeLow - 0.35 * rangeSpan) &&
    lastBody >= 0.45 * Math.max(1e-6, last.high - last.low)
  ) {
    return {
      phase: "DISTRIBUTION",
      rangeHigh,
      rangeLow,
      entryAllowed: true,
      scoreBoost: 2,
      rationale: `Distribution displacement away from opening range [${rangeLow}, ${rangeHigh}]`,
    };
  }

  // Manipulation: Judas swing sweep of opening high/low
  if (sweptHigh || sweptLow) {
    return {
      phase: "MANIPULATION",
      rangeHigh,
      rangeLow,
      entryAllowed: true,
      scoreBoost: 2,
      rationale: `Manipulation sweep of opening ${sweptLow ? `low ${rangeLow}` : `high ${rangeHigh}`}`,
    };
  }

  return {
    phase: "ACCUMULATION",
    rangeHigh,
    rangeLow,
    entryAllowed: false,
    scoreBoost: 0,
    rationale: `Accumulation chop inside opening range [${rangeLow}, ${rangeHigh}]`,
  };
}

/**
 * Unified evaluator enforcing 15-25 pt SL cap, TP1 (1.5R) BE trail, TP2 (2.5R), TP3 (4.0R).
 */
export function evaluateIctAdvancedSignal(args: {
  bars: readonly IctBar[];
  htfReferenceCandle: IctBar | null;
  minSlPts?: number;
  maxSlPts?: number;
}): IctAdvancedSignal {
  const minSlPts = args.minSlPts ?? 15;
  const maxSlPts = args.maxSlPts ?? 25;

  const ifvg = detectInverseFvg(args.bars);
  const crt = detectCandleRangeTheory(args.htfReferenceCandle, args.bars);
  const amd = classifyAmdPhase(args.bars);

  if (args.bars.length < 5) {
    return {
      status: "NO_SIGNAL",
      setupTag: null,
      direction: null,
      entryPrice: null,
      slPrice: null,
      slPoints: null,
      tp1: null,
      tp2: null,
      tp3: null,
      confluenceScore: 0,
      ifvg,
      crt,
      amd,
    };
  }

  if (!amd.entryAllowed) {
    return {
      status: "GATED_ACCUMULATION",
      setupTag: null,
      direction: null,
      entryPrice: null,
      slPrice: null,
      slPoints: null,
      tp1: null,
      tp2: null,
      tp3: null,
      confluenceScore: 0,
      ifvg,
      crt,
      amd,
    };
  }

  let setupTag: IctSetupTag | null = null;
  let direction: "LONG" | "SHORT" | null = null;

  if (ifvg.detected && ifvg.direction) {
    setupTag = "ICT_IFVG";
    direction = ifvg.direction === "BULLISH" ? "LONG" : "SHORT";
  } else if (crt.status === "BULLISH_CRT_SWEEP") {
    setupTag = "ICT_CRT";
    direction = "LONG";
  } else if (crt.status === "BEARISH_CRT_SWEEP") {
    setupTag = "ICT_CRT";
    direction = "SHORT";
  } else if (amd.phase === "DISTRIBUTION" && amd.rangeHigh !== null && amd.rangeLow !== null) {
    setupTag = "ICT_AMD";
    const last = args.bars[args.bars.length - 1];
    direction = last.close > amd.rangeHigh ? "LONG" : "SHORT";
  }

  if (!setupTag || !direction) {
    return {
      status: "NO_SIGNAL",
      setupTag: null,
      direction: null,
      entryPrice: null,
      slPrice: null,
      slPoints: null,
      tp1: null,
      tp2: null,
      tp3: null,
      confluenceScore: amd.scoreBoost,
      ifvg,
      crt,
      amd,
    };
  }

  const last = args.bars[args.bars.length - 1];
  const entryPrice = round2(last.close);
  const recentWindow = args.bars.slice(-3);
  const structuralSl =
    direction === "LONG"
      ? round2(Math.min(...recentWindow.map((b) => b.low)))
      : round2(Math.max(...recentWindow.map((b) => b.high)));

  const rawSlDist = round2(Math.abs(entryPrice - structuralSl));
  if (rawSlDist > maxSlPts) {
    return {
      status: "REJECTED_WIDE_SL",
      setupTag,
      direction,
      entryPrice,
      slPrice: structuralSl,
      slPoints: rawSlDist,
      tp1: null,
      tp2: null,
      tp3: null,
      confluenceScore: 0,
      ifvg,
      crt,
      amd,
    };
  }

  const slPoints = round2(Math.max(minSlPts, rawSlDist));
  const slPrice =
    direction === "LONG" ? round2(entryPrice - slPoints) : round2(entryPrice + slPoints);
  const sign = direction === "LONG" ? 1 : -1;

  const tp1 = round2(entryPrice + sign * slPoints * 1.5);
  const tp2 = round2(entryPrice + sign * slPoints * 2.5);
  const tp3 = round2(entryPrice + sign * slPoints * 4.0);

  let score = 2 + amd.scoreBoost;
  if (ifvg.detected) score += 2;
  if (crt.status !== "INSIDE_RANGE") score += 2;

  return {
    status: "ACTIVE",
    setupTag,
    direction,
    entryPrice,
    slPrice,
    slPoints,
    tp1,
    tp2,
    tp3,
    confluenceScore: score,
    ifvg,
    crt,
    amd,
  };
}
