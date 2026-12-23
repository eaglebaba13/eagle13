import {
  buildTradeLogicSummary,
  formatHoldDuration,
  formatIstTimestamp,
  type JournalTradeLogicInput,
} from "./paperJournalFormatters";

export interface JournalXlsxTradeRow extends JournalTradeLogicInput {
  readonly id: string;
  readonly symbol: string;
  readonly model: string;
  readonly direction: "LONG" | "SHORT" | string;
  readonly entry_price: number;
  readonly sl_price: number;
  readonly initial_sl_price: number;
  readonly tp_price: number;
  readonly quantity: number;
  readonly status: "OPEN" | "CLOSED" | string;
  readonly be_moved: boolean;
  readonly exit_reason: string | null;
  readonly pnl: number;
  readonly kill_zone: string;
  readonly rationale: string;
  readonly opened_at: string;
  readonly closed_at: string | null;
  readonly optionSymbol?: string | null;
  readonly optionType?: string | null;
  readonly lots?: number | null;
  readonly bucket?: string | null;
  readonly tp1Price?: number | null;
  readonly holdMinutes?: number;
  readonly grossPnl?: number;
  readonly estimatedCharges?: number;
  readonly netPnl?: number;
}

export interface PaperDeskSummarySnapshot {
  readonly equity: number;
  readonly realizedBalance: number;
  readonly floatingPnl: number;
  readonly winRatePct: number;
  readonly currentRiskPct: number;
  readonly maxHoldMinutes?: number;
  readonly strategyFilter: string;
  readonly modelFilter: string;
  readonly assetFilter: string;
  readonly exportedAtMs?: number;
}

export const JOURNAL_XLSX_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export const JOURNAL_EXPORT_HEADERS = [
  "Trade ID",
  "Strategy",
  "Symbol",
  "Direction",
  "Model / Setup",
  "Entry",
  "SL",
  "TP1",
  "TP2 / TP",
  "Lot / Qty",
  "Gross P&L",
  "Est. Charges",
  "Net P&L",
  "Status",
  "Entry Time (IST)",
  "Exit Time (IST)",
  "Hold Duration",
  "Trade Logic / Rationale",
] as const;

type CellValue = string | number | null | undefined;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function stripControlChars(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    const isUnsafeControl =
      code <= 0x08 ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f;
    if (!isUnsafeControl) {
      out += raw[i];
    }
  }
  return out;
}

/**
 * Neutralize spreadsheet formula injection payloads (`=`, `+`, `-`, `@`, tab, CR)
 * and strip unsafe XML control characters.
 */
export function sanitizeSpreadsheetText(raw: string): string {
  const cleaned = stripControlChars(raw);
  if (cleaned.length === 0) return "";
  const firstChar = cleaned[0];
  const trimmedStart = cleaned.trimStart();
  const trimmedFirst = trimmedStart[0] ?? "";
  if (
    firstChar === "=" ||
    firstChar === "+" ||
    firstChar === "-" ||
    firstChar === "@" ||
    firstChar === "\t" ||
    firstChar === "\r" ||
    trimmedFirst === "=" ||
    trimmedFirst === "+" ||
    trimmedFirst === "-" ||
    trimmedFirst === "@"
  ) {
    return `'${cleaned}`;
  }
  return cleaned;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function columnLetters(colIndex: number): string {
  let n = colIndex + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function buildWorksheetXml(
  rows: readonly (readonly CellValue[])[],
  hasBoldHeaderRow: boolean,
): string {
  const rowXml: string[] = [];
  for (let rIdx = 0; rIdx < rows.length; rIdx++) {
    const row = rows[rIdx];
    const rowNum = rIdx + 1;
    const styleAttr = hasBoldHeaderRow && rIdx === 0 ? ' s="1"' : "";
    const cellXml: string[] = [];
    for (let cIdx = 0; cIdx < row.length; cIdx++) {
      const val = row[cIdx];
      if (val === null || val === undefined || val === "") continue;
      const ref = `${columnLetters(cIdx)}${rowNum}`;
      if (typeof val === "number" && Number.isFinite(val)) {
        cellXml.push(`<c r="${ref}"${styleAttr} t="n"><v>${val}</v></c>`);
      } else {
        const safeText = sanitizeSpreadsheetText(String(val));
        const needsPreserve = /^\s|\s$|\n/.test(safeText);
        const spaceAttr = needsPreserve ? ' xml:space="preserve"' : "";
        cellXml.push(
          `<c r="${ref}"${styleAttr} t="inlineStr"><is><t${spaceAttr}>${escapeXml(safeText)}</t></is></c>`,
        );
      }
    }
    rowXml.push(`<row r="${rowNum}">${cellXml.join("")}</row>`);
  }
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<sheetData>${rowXml.join("")}</sheetData>` +
    "</worksheet>"
  );
}

interface ZipEntrySpec {
  readonly name: string;
  readonly data: Uint8Array;
}

function buildZipArchive(entries: readonly ZipEntrySpec[]): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const data = entry.data;
    const crc = crc32(data);

    // Local File Header (30 bytes + filename)
    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed: 2.0
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // compression: STORE
    lv.setUint16(10, 0, true); // mod time
    lv.setUint16(12, 0x5421, true); // mod date
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    localParts.push(lfh, data);

    // Central Directory Header (46 bytes + filename)
    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5421, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);

    centralParts.push(cdh);
    offset += lfh.length + data.length;
  }

  const centralSize = centralParts.reduce((sum, p) => sum + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalBytes = offset + centralSize + eocd.length;
  const archive = new Uint8Array(totalBytes);
  let cursor = 0;
  for (const part of localParts) {
    archive.set(part, cursor);
    cursor += part.length;
  }
  for (const part of centralParts) {
    archive.set(part, cursor);
    cursor += part.length;
  }
  archive.set(eocd, cursor);
  return archive;
}

export function buildPaperJournalFilename(options: {
  readonly strategyFilter: string;
  readonly modelFilter: string;
  readonly assetFilter: string;
  readonly nowMs?: number;
}): string {
  const ist = new Date((options.nowMs ?? Date.now()) + 19_800_000);
  const dateStr = ist.toISOString().slice(0, 10);
  const slugParts: string[] = [];
  for (const f of [options.strategyFilter, options.modelFilter, options.assetFilter]) {
    const clean = f
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (clean && clean !== "all") {
      slugParts.push(clean);
    }
  }
  const filterSuffix = slugParts.length > 0 ? `-${slugParts.join("-")}` : "";
  return `paper-trading-desk-journal${filterSuffix}-${dateStr}.xlsx`;
}

export function buildPaperJournalRows(
  trades: readonly JournalXlsxTradeRow[],
  maxHoldMinutes: number = 240,
  nowMs: number = Date.now(),
): CellValue[][] {
  const rows: CellValue[][] = [[...JOURNAL_EXPORT_HEADERS]];

  for (const t of trades) {
    const strategy = (t.strategy ?? "ICT").toUpperCase();
    const symbolLabel = t.optionSymbol ?? t.symbol;
    const dirLabel = t.optionType ?? t.direction;
    const modelLabel = t.setupTag ? `${t.model} (${t.setupTag})` : t.model;
    const lotQty =
      t.lots != null ? `${t.lots}L (${t.quantity} qty)` : `${t.quantity}`;
    const grossPnl = t.grossPnl ?? t.pnl;
    const estCharges = t.estimatedCharges ?? 0;
    const netPnl = Number((t.netPnl ?? grossPnl - estCharges).toFixed(2));
    const statusLabel = t.exit_reason ? `${t.status} · ${t.exit_reason}` : t.status;
    const entryIst = formatIstTimestamp(t.opened_at);
    const exitIst = t.closed_at ? formatIstTimestamp(t.closed_at) : "—";
    const holdDur = formatHoldDuration(t.opened_at, t.closed_at, t.holdMinutes, nowMs);
    const logic = buildTradeLogicSummary({ ...t, maxHoldMinutes });
    const fullLogic = `Trigger: ${logic.setupTrigger} | Rule: ${logic.riskExitRule}${
      logic.rawDetail ? ` | Detail: ${logic.rawDetail}` : ""
    }`;

    rows.push([
      t.id,
      strategy,
      symbolLabel,
      dirLabel,
      modelLabel,
      t.entry_price,
      t.sl_price,
      t.tp1Price ?? "—",
      t.tp_price,
      lotQty,
      grossPnl,
      estCharges,
      netPnl,
      statusLabel,
      entryIst,
      exitIst,
      holdDur,
      fullLogic,
    ]);
  }

  return rows;
}

export function buildPaperJournalSummaryRows(
  summary: PaperDeskSummarySnapshot,
  exportedRowCount: number,
): CellValue[][] {
  const exportedAtIst = formatIstTimestamp(
    new Date(summary.exportedAtMs ?? Date.now()).toISOString(),
  );
  return [
    ["Metric", "Value"],
    ["Desk", "PAPER-TRADING DESK"],
    ["Virtual Equity", Number(summary.equity.toFixed(2))],
    ["Realized Balance", Number(summary.realizedBalance.toFixed(2))],
    ["Floating P&L", Number(summary.floatingPnl.toFixed(2))],
    ["Win Rate (%)", Number(summary.winRatePct.toFixed(1))],
    ["Current Risk (%)", Number(summary.currentRiskPct.toFixed(2))],
    ["Exported Trades", exportedRowCount],
    ["Strategy Filter", summary.strategyFilter],
    ["Model / Setup Filter", summary.modelFilter],
    ["Asset Filter", summary.assetFilter],
    ["Charges Basis", "Est. paper assumption for BTCUSDT/GOLD (notional fee + hold rollover); Net P&L = Gross P&L - Est. Charges"],
    ["Exported At IST", exportedAtIst],
  ];
}

export function buildPaperJournalXlsx(
  trades: readonly JournalXlsxTradeRow[],
  summary: PaperDeskSummarySnapshot,
): Uint8Array {
  const nowMs = summary.exportedAtMs ?? Date.now();
  const journalRows = buildPaperJournalRows(
    trades,
    summary.maxHoldMinutes ?? 240,
    nowMs,
  );
  const summaryRows = buildPaperJournalSummaryRows(summary, trades.length);

  const encoder = new TextEncoder();

  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    "</Types>";

  const rootRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    "</Relationships>";

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    "<sheets>" +
    '<sheet name="Journal" sheetId="1" r:id="rId1"/>' +
    '<sheet name="Desk Summary" sheetId="2" r:id="rId2"/>' +
    "</sheets>" +
    "</workbook>";

  const workbookRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' +
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    "</Relationships>";

  const stylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="2">' +
    '<font><sz val="11"/><name val="Calibri"/></font>' +
    '<font><b/><sz val="11"/><name val="Calibri"/></font>' +
    "</fonts>" +
    '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="2">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
    "</cellXfs>" +
    "</styleSheet>";

  const sheet1Xml = buildWorksheetXml(journalRows, true);
  const sheet2Xml = buildWorksheetXml(summaryRows, true);

  return buildZipArchive([
    { name: "[Content_Types].xml", data: encoder.encode(contentTypesXml) },
    { name: "_rels/.rels", data: encoder.encode(rootRelsXml) },
    { name: "xl/workbook.xml", data: encoder.encode(workbookXml) },
    { name: "xl/_rels/workbook.xml.rels", data: encoder.encode(workbookRelsXml) },
    { name: "xl/styles.xml", data: encoder.encode(stylesXml) },
    { name: "xl/worksheets/sheet1.xml", data: encoder.encode(sheet1Xml) },
    { name: "xl/worksheets/sheet2.xml", data: encoder.encode(sheet2Xml) },
  ]);
}
