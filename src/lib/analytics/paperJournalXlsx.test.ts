import { describe, expect, it } from "vitest";
import {
  JOURNAL_EXPORT_HEADERS,
  buildPaperJournalFilename,
  buildPaperJournalRows,
  buildPaperJournalSummaryRows,
  buildPaperJournalXlsx,
  sanitizeSpreadsheetText,
  type JournalXlsxTradeRow,
} from "./paperJournalXlsx";

function extractZipFiles(archive: Uint8Array): Map<string, string> {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const decoder = new TextDecoder("utf-8");
  const files = new Map<string, string>();
  let offset = 0;

  while (offset + 4 <= archive.length) {
    const sig = view.getUint32(offset, true);
    if (sig !== 0x04034b50) break;
    const compSize = view.getUint32(offset + 18, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const name = decoder.decode(archive.subarray(nameStart, nameStart + nameLen));
    const dataStart = nameStart + nameLen + extraLen;
    const content = decoder.decode(archive.subarray(dataStart, dataStart + compSize));
    files.set(name, content);
    offset = dataStart + compSize;
  }

  return files;
}

const SAMPLE_TRADES: readonly JournalXlsxTradeRow[] = [
  {
    id: "ict-BTCUSDT-001",
    symbol: "BTCUSDT",
    strategy: "ICT",
    model: "ICT Model 12",
    direction: "LONG",
    entry_price: 90000,
    sl_price: 89600,
    initial_sl_price: 89600,
    tp_price: 90800,
    quantity: 0.25,
    status: "CLOSED",
    be_moved: true,
    exit_reason: "TP_HIT",
    pnl: 200,
    grossPnl: 200,
    estimatedCharges: 4.5,
    netPnl: 195.5,
    kill_zone: "London Kill Zone (12:30-15:30 IST)",
    rationale: "Liquidity sweep low + displacement FVG",
    opened_at: "2026-12-16T12:40:00+05:30",
    closed_at: "2026-12-16T13:22:00+05:30",
    holdMinutes: 42,
    setupTag: "ICT_IFVG",
  },
  {
    id: "scr1m-CESC-S-002",
    symbol: "CESC",
    strategy: "SCREENER_1M",
    bucket: "F&O",
    model: "SCREENER 1M EMA",
    direction: "SHORT",
    entry_price: 127.4,
    sl_price: 127.4,
    initial_sl_price: 128.4,
    tp1Price: 125.9,
    tp_price: 124.9,
    quantity: 1,
    status: "OPEN",
    be_moved: true,
    exit_reason: null,
    pnl: 1.5,
    grossPnl: 1.5,
    estimatedCharges: 0,
    netPnl: 1.5,
    kill_zone: "F&O",
    rationale: "=HYPERLINK(\"https://bad.example\",\"click\") & safe <text>",
    opened_at: "2026-12-16T14:05:00+05:30",
    closed_at: null,
    holdMinutes: 18,
  },
];

describe("paperJournalXlsx", () => {
  it("neutralizes Excel formula injection prefixes (=, +, -, @, tab) and preserves plain text", () => {
    expect(sanitizeSpreadsheetText("=SUM(A1:A5)")).toBe("'=SUM(A1:A5)");
    expect(sanitizeSpreadsheetText("+cmd|' /C calc'!A0")).toBe("'+cmd|' /C calc'!A0");
    expect(sanitizeSpreadsheetText("-1+1")).toBe("'-1+1");
    expect(sanitizeSpreadsheetText("@IMPORTXML()")).toBe("'@IMPORTXML()");
    expect(sanitizeSpreadsheetText("  =1+1")).toBe("'  =1+1");
    expect(sanitizeSpreadsheetText("Normal FVG rationale")).toBe("Normal FVG rationale");
  });

  it("builds deterministic filenames reflecting IST date and active filters", () => {
    const tMs = Date.parse("2026-12-16T15:00:00+05:30");
    expect(
      buildPaperJournalFilename({
        strategyFilter: "ALL",
        modelFilter: "ALL",
        assetFilter: "ALL",
        nowMs: tMs,
      }),
    ).toBe("paper-trading-desk-journal-2026-12-16.xlsx");

    expect(
      buildPaperJournalFilename({
        strategyFilter: "SCREENER_1M",
        modelFilter: "ALL",
        assetFilter: "NIFTY50",
        nowMs: tMs,
      }),
    ).toBe("paper-trading-desk-journal-screener-1m-nifty50-2026-12-16.xlsx");
  });

  it("generates a valid multi-sheet OOXML .xlsx archive scoped to filtered rows and Desk Summary", () => {
    const tMs = Date.parse("2026-12-16T14:30:00+05:30");
    const filteredOnlyScreener = SAMPLE_TRADES.filter((t) => t.strategy === "SCREENER_1M");
    const bytes = buildPaperJournalXlsx(filteredOnlyScreener, {
      equity: 100200,
      realizedBalance: 100200,
      floatingPnl: 1.5,
      winRatePct: 100,
      currentRiskPct: 1.0,
      maxHoldMinutes: 240,
      strategyFilter: "SCREENER_1M",
      modelFilter: "ALL",
      assetFilter: "ALL",
      exportedAtMs: tMs,
    });

    // Starts with PKZIP Local File Header signature PK\x03\x04
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(bytes[2]).toBe(0x03);
    expect(bytes[3]).toBe(0x04);

    const files = extractZipFiles(bytes);
    expect(Array.from(files.keys())).toEqual([
      "[Content_Types].xml",
      "_rels/.rels",
      "xl/workbook.xml",
      "xl/_rels/workbook.xml.rels",
      "xl/styles.xml",
      "xl/worksheets/sheet1.xml",
      "xl/worksheets/sheet2.xml",
    ]);

    const workbookXml = files.get("xl/workbook.xml") ?? "";
    expect(workbookXml).toContain('name="Journal"');
    expect(workbookXml).toContain('name="Desk Summary"');

    const sheet1Xml = files.get("xl/worksheets/sheet1.xml") ?? "";
    for (const h of JOURNAL_EXPORT_HEADERS) {
      expect(sheet1Xml).toContain(h.replace(/&/g, "&amp;"));
    }
    // Scoped strictly to filtered rows (SCREENER_1M present, ICT excluded)
    expect(sheet1Xml).toContain("scr1m-CESC-S-002");
    expect(sheet1Xml).not.toContain("ict-BTCUSDT-001");
    // Formula payload & XML special chars are properly escaped
    expect(sheet1Xml).toContain("&lt;text&gt;");

    // Direct formula-start cell sanitization check
    const rawInjectionRows = buildPaperJournalRows([
      { ...filteredOnlyScreener[0], id: "=CMD()", rationale: "ok" },
    ]);
    expect(rawInjectionRows[1][0]).toBe("=CMD()");
    expect(sanitizeSpreadsheetText(String(rawInjectionRows[1][0]))).toBe("'=CMD()");

    const sheet2Xml = files.get("xl/worksheets/sheet2.xml") ?? "";
    const summaryRows = buildPaperJournalSummaryRows(
      {
        equity: 100200,
        realizedBalance: 100200,
        floatingPnl: 1.5,
        winRatePct: 100,
        currentRiskPct: 1.0,
        strategyFilter: "SCREENER_1M",
        modelFilter: "ALL",
        assetFilter: "ALL",
        exportedAtMs: tMs,
      },
      1,
    );
    expect(summaryRows.some((r) => r[0] === "Virtual Equity" && r[1] === 100200)).toBe(true);
    expect(sheet2Xml).toContain("Virtual Equity");
    expect(sheet2Xml).toContain("100200");
    expect(sheet2Xml).toContain("SCREENER_1M");
    expect(sheet2Xml).toContain("16 Dec, 14:30 IST");
  });
});
