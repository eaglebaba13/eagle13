import { UNIVERSAL_INSTRUMENTS } from "@/lib/market-data/fo-universe";

export interface NseFnOEquity {
  readonly symbol: string;
  readonly displayName: string;
  readonly yahooSymbol: string;
}

/**
 * Additional active NSE F&O equities beyond UNIVERSAL_INSTRUMENTS
 * to ensure full ~200+ NSE F&O coverage for the intraday screener.
 */
const EXTENDED_NSE_FNO_SYMBOLS: readonly [string, string][] = [
  ["ADANIENSOL", "Adani Energy Solutions"],
  ["ADANIGREEN", "Adani Green Energy"],
  ["ALKEM", "Alkem Laboratories"],
  ["ANGELONE", "Angel One"],
  ["APLAPOLLO", "APL Apollo Tubes"],
  ["ASTRAL", "Astral"],
  ["ATUL", "Atul"],
  ["AUROPHARMA", "Aurobindo Pharma"],
  ["BALKRISIND", "Balkrishna Industries"],
  ["BANKINDIA", "Bank of India"],
  ["BATAINDIA", "Bata India"],
  ["BERGEPAINT", "Berger Paints"],
  ["BHARATFORG", "Bharat Forge"],
  ["BIOCON", "Biocon"],
  ["BOSCHLTD", "Bosch"],
  ["BSE", "BSE"],
  ["BSOFT", "Birlasoft"],
  ["CAMS", "CAMS"],
  ["CDSL", "CDSL"],
  ["CESC", "CESC"],
  ["CGPOWER", "CG Power"],
  ["CHAMBLFERT", "Chambal Fertilisers"],
  ["COFORGE", "Coforge"],
  ["COLPAL", "Colgate-Palmolive"],
  ["CONCOR", "Container Corp"],
  ["CROMPTON", "Crompton Greaves"],
  ["CUB", "City Union Bank"],
  ["CUMMINSIND", "Cummins India"],
  ["CYIENT", "Cyient"],
  ["DALBHARAT", "Dalmia Bharat"],
  ["DEEPAKNTR", "Deepak Nitrite"],
  ["DELHIVERY", "Delhivery"],
  ["DIXON", "Dixon Technologies"],
  ["DMART", "Avenue Supermarts"],
  ["ESCORTS", "Escorts Kubota"],
  ["EXIDEIND", "Exide Industries"],
  ["GLENMARK", "Glenmark Pharma"],
  ["GMRAIRPORT", "GMR Airports"],
  ["GRANULES", "Granules India"],
  ["HDFCAMC", "HDFC AMC"],
  ["HFCL", "HFCL"],
  ["HINDCOPPER", "Hindustan Copper"],
  ["HINDPETRO", "HPCL"],
  ["HUDCO", "HUDCO"],
  ["IEX", "Indian Energy Exchange"],
  ["IGL", "Indraprastha Gas"],
  ["INDHOTEL", "Indian Hotels"],
  ["INDIANB", "Indian Bank"],
  ["INDUSTOWER", "Indus Towers"],
  ["IRB", "IRB Infrastructure"],
  ["IRCTC", "IRCTC"],
  ["IRFC", "IRFC"],
  ["JIOFIN", "Jio Financial"],
  ["JKCEMENT", "JK Cement"],
  ["JSWENERGY", "JSW Energy"],
  ["JUBLFOOD", "Jubilant FoodWorks"],
  ["KALYANKJIL", "Kalyan Jewellers"],
  ["KEI", "KEI Industries"],
  ["KPITTECH", "KPIT Technologies"],
  ["LICHSGFIN", "LIC Housing Finance"],
  ["LICI", "LIC India"],
  ["LODHA", "Macrotech Developers"],
  ["LTF", "L&T Finance"],
  ["LTIM", "LTIMindtree"],
  ["LTTS", "L&T Technology"],
  ["MANAPPURAM", "Manappuram Finance"],
  ["MAXHEALTH", "Max Healthcare"],
  ["MCX", "MCX India"],
  ["MFSL", "Max Financial"],
  ["MGL", "Mahanagar Gas"],
  ["MOTHERSON", "Samvardhana Motherson"],
  ["MPHASIS", "Mphasis"],
  ["MRF", "MRF"],
  ["NATIONALUM", "NALCO"],
  ["NBCC", "NBCC India"],
  ["NCC", "NCC"],
  ["NHPC", "NHPC"],
  ["NMDC", "NMDC"],
  ["NYKAA", "FSN E-Commerce"],
  ["OBEROIRLTY", "Oberoi Realty"],
  ["OFSS", "Oracle Financial"],
  ["OIL", "Oil India"],
  ["PAGEIND", "Page Industries"],
  ["PATANJALI", "Patanjali Foods"],
  ["PAYTM", "One 97 Communications"],
  ["PERSISTENT", "Persistent Systems"],
  ["PETRONET", "Petronet LNG"],
  ["PIIND", "PI Industries"],
  ["POLICYBZR", "PB Fintech"],
  ["POLYCAB", "Polycab India"],
  ["POONAWALLA", "Poonawalla Fincorp"],
  ["PRESTIGE", "Prestige Estates"],
  ["PVRINOX", "PVR INOX"],
  ["RAMCOCEM", "Ramco Cements"],
  ["RBLBANK", "RBL Bank"],
  ["SAIL", "SAIL"],
  ["SJVN", "SJVN"],
  ["SOLARINDS", "Solar Industries"],
  ["SONACOMS", "Sona BLW"],
  ["SRF", "SRF"],
  ["SUPREMEIND", "Supreme Industries"],
  ["SYNGENE", "Syngene International"],
  ["TATACHEM", "Tata Chemicals"],
  ["TATACOMM", "Tata Communications"],
  ["TATAELXSI", "Tata Elxsi"],
  ["TIINDIA", "Tube Investments"],
  ["TORNTPHARM", "Torrent Pharma"],
  ["TORNTPOWER", "Torrent Power"],
  ["UBL", "United Breweries"],
  ["UNIONBANK", "Union Bank of India"],
  ["UNITDSPR", "United Spirits"],
  ["UPL", "UPL"],
  ["VBL", "Varun Beverages"],
  ["VOLTAS", "Voltas"],
  ["YESBANK", "Yes Bank"],
];

const SYMBOL_NORMALIZATION_MAP: Readonly<Record<string, { symbol: string; displayName?: string }>> = {
  AMARAJABAT: { symbol: "ARE&M", displayName: "Amara Raja Energy" },
  BIRLASOFT: { symbol: "BSOFT", displayName: "Birlasoft Ltd" },
  HPCL: { symbol: "HINDPETRO", displayName: "Hindustan Petroleum" },
  "L&TFH": { symbol: "LTF", displayName: "L&T Finance" },
  MPHTASIS: { symbol: "MPHASIS", displayName: "Mphasis" },
  PEL: { symbol: "PIRAMALFIN", displayName: "Piramal Finance" },
  TATAMOTORS: { symbol: "TMPV", displayName: "Tata Motors (TMPV)" },
  ZOMATO: { symbol: "ETERNAL", displayName: "Eternal (Zomato)" },
};

function buildNseFnOUniverse(): readonly NseFnOEquity[] {
  const seen = new Set<string>();
  const list: NseFnOEquity[] = [];

  for (const inst of UNIVERSAL_INSTRUMENTS) {
    if (inst.category !== "FO_EQUITY") continue;
    const rawSym = inst.symbol.trim().toUpperCase();
    const mapped = SYMBOL_NORMALIZATION_MAP[rawSym];
    const sym = mapped ? mapped.symbol : rawSym;
    const displayName = mapped?.displayName ?? inst.name;
    if (!sym || seen.has(sym)) continue;
    seen.add(sym);
    list.push({
      symbol: sym,
      displayName,
      yahooSymbol: `${sym}.NS`,
    });
  }

  for (const [rawSym, name] of EXTENDED_NSE_FNO_SYMBOLS) {
    const sym = rawSym.trim().toUpperCase();
    if (!sym || seen.has(sym)) continue;
    seen.add(sym);
    list.push({
      symbol: sym,
      displayName: name,
      yahooSymbol: `${sym}.NS`,
    });
  }

  return list;
}

export const NSE_FNO_UNIVERSE: readonly NseFnOEquity[] = buildNseFnOUniverse();
