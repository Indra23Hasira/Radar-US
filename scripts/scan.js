import admin from "firebase-admin";
import { fetchDaily, sma, lastClose, pctReturn, clamp } from "./lib/yahoo.js";
import { trendLabel, trendScore, vixLabel, vixScore } from "./lib/scoring.js";
import { computeMacro } from "./lib/macro.js";

// ---------- Firebase Admin init ----------
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY);
admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
const db = admin.firestore();

// ---------- Sector ETF universe (SPDR Select Sector) ----------
const SECTORS = [
  { sector: "Technology", etf: "XLK" },
  { sector: "Financials", etf: "XLF" },
  { sector: "Healthcare", etf: "XLV" },
  { sector: "Consumer Discretionary", etf: "XLY" },
  { sector: "Consumer Staples", etf: "XLP" },
  { sector: "Energy", etf: "XLE" },
  { sector: "Industrials", etf: "XLI" },
  { sector: "Materials", etf: "XLB" },
  { sector: "Utilities", etf: "XLU" },
  { sector: "Real Estate", etf: "XLRE" },
  { sector: "Communication Services", etf: "XLC" }
];

async function computeMarketRegime() {
  const [spy, qqq, vixData] = await Promise.all([
    fetchDaily("SPY"),
    fetchDaily("QQQ"),
    fetchDaily("^VIX")
  ]);

  const spyPrice = lastClose(spy);
  const spyMa50 = sma(spy, 50);
  const spyMa200 = sma(spy, 200);
  const spxTrend = trendLabel(spyPrice, spyMa50, spyMa200);

  const qqqPrice = lastClose(qqq);
  const qqqMa50 = sma(qqq, 50);
  const qqqMa200 = sma(qqq, 200);
  const nasdaqTrend = trendLabel(qqqPrice, qqqMa50, qqqMa200);

  const vix = lastClose(vixData);

  return { spxTrend, nasdaqTrend, vix, spyMa50, qqqMa50 };
}

async function computeSectorRotation(spyDaily) {
  const spyRs = pctReturn(spyDaily, 21); // ~1 bulan trading days

  const results = await Promise.all(
    SECTORS.map(async ({ sector, etf }) => {
      const daily = await fetchDaily(etf);
      const rs1m = pctReturn(daily, 21);
      const relativeStrength = rs1m != null && spyRs != null ? rs1m - spyRs : null;
      const price = lastClose(daily);
      const ma50 = sma(daily, 50);
      return { sector, etf, rs1m: rs1m != null ? Number(rs1m.toFixed(2)) : null, relativeStrength, aboveMa50: price != null && ma50 != null ? price > ma50 : null };
    })
  );

  results.sort((a, b) => (b.relativeStrength ?? -999) - (a.relativeStrength ?? -999));
  results.forEach((r, i) => { r.rank = i + 1; });

  const breadthCount = results.filter(r => r.aboveMa50).length;
  const breadth = Math.round((breadthCount / results.length) * 100);

  return { results, breadth };
}

async function main() {
  console.log("Mulai scan market regime + sector rotation...");

  const spyDaily = await fetchDaily("SPY");
  const regime = await computeMarketRegime();
  const { results: sectorResults, breadth } = await computeSectorRotation(spyDaily);

  const marketScore = clamp(Math.round(
    (trendScore(regime.spxTrend) + trendScore(regime.nasdaqTrend) + vixScore(regime.vix) + breadth) / 4
  ));

  const date = new Date().toISOString().slice(0, 10);

  // Makro global (FRED + Yahoo): INFORMASI saja, belum ikut marketScore.
  // Kalau gagal total, scan tetap lanjut tanpa field macro.
  let macro = null;
  try {
    macro = await computeMacro();
    if (macro.errors.length) console.warn("Makro: sebagian seri gagal —", macro.errors.join("; "));
    console.log(`Makro: ${macro.score} (${macro.labelText})`);
  } catch (err) {
    console.warn("Makro gagal diambil, dilewati:", err.message);
  }

  // /marketRegime/{date}
  // breadth di sini masih proxy dari 11 sector ETF - stockScan.js bakal update
  // ke breadth beneran (% dari 500 saham individual) begitu dia jalan abis ini.
  await db.collection("marketRegime").doc(date).set({
    spxTrend: regime.spxTrend,
    nasdaqTrend: regime.nasdaqTrend,
    breadth: `${breadth}%`,
    breadthSource: "11 sector ETF (proxy)",
    vix: `${regime.vix?.toFixed(1) ?? "-"} (${vixLabel(regime.vix)})`,
    score: marketScore,
    spxTrendScore: trendScore(regime.spxTrend),
    nasdaqTrendScore: trendScore(regime.nasdaqTrend),
    vixScore: vixScore(regime.vix),
    ...(macro ? { macro } : {}),
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  });

  // /sectorScores/{date}/sectors/{etf}
  const batch = db.batch();
  const sectorsRef = db.collection("sectorScores").doc(date).collection("sectors");
  sectorResults.forEach(r => {
    batch.set(sectorsRef.doc(r.etf), {
      sector: r.sector,
      etf: r.etf,
      rs1m: r.rs1m,
      rank: r.rank
    });
  });
  await batch.commit();

  // /meta/latest + /meta/scanDates (buat historical tracking - dashboard butuh tau tanggal2 scan sebelumnya)
  await db.collection("meta").doc("latest").set({ date });
  await db.collection("meta").doc("scanDates").set({
    dates: admin.firestore.FieldValue.arrayUnion(date)
  }, { merge: true });

  console.log(`Selesai. Market score: ${marketScore}, breadth: ${breadth}%`);
  console.log("Sector ranking:", sectorResults.map(r => `${r.rank}. ${r.etf} (${r.rs1m}%)`).join(", "));
}

main().catch(err => {
  console.error("Scan gagal:", err);
  process.exit(1);
});
