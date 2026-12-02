import admin from "firebase-admin";
import { fetchDaily, sma, lastClose, pctReturn, clamp } from "./lib/yahoo.js";
import { fetchSp500 } from "./lib/sp500.js";
import { getInsiderSignal } from "./lib/secEdgar.js";
import { getEarningsSignal, getEarningsStats } from "./lib/earnings.js";
import { FORMULA_VERSION, volumeScore, rankToScore, entryPhase, computeComposite } from "./lib/composite.js";
import { pullbackOrder, mom12_1FromCloses } from "./lib/pullback.js";

// ---------- Firebase Admin init ----------
if (!admin.apps.length) {
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY);
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
}
const db = admin.firestore();

// ---------- Helper: proses banyak item dengan concurrency terbatas ----------
async function mapWithConcurrency(items, worker, concurrency, delayMs) {
  const results = [];
  for (let i = 0; i < items.length; i += concurrency) {
    const batch = items.slice(i, i + concurrency);
    const batchResults = await Promise.all(
      batch.map(item =>
        worker(item).catch(err => {
          console.error(`Gagal proses item:`, err.message);
          return null;
        })
      )
    );
    results.push(...batchResults);
    if (delayMs) await new Promise(r => setTimeout(r, delayMs));
  }
  return results;
}

// Klasifikasi akselerasi - RS 5 hari (per hari) dibanding RS 1 bulan (per hari).
// Biar kelihatan mana yang lagi "gaspol" (fresh momentum) vs "udah capek" (momentum bulan lalu, minggu ini melambat)
// tanpa perlu itung manual. Ini cuma label info, TIDAK masuk ke composite score.
function momentumLabel(rs5d, rs1m) {
  if (rs5d == null || rs1m == null) return "-";
  if (rs5d < 0) return "Melemah";

  const dailyRs5d = rs5d / 5;
  const dailyRs1m = rs1m / 21; // ~21 hari trading per bulan

  if (rs1m <= 0.5 || dailyRs1m <= 0) return "Baru mulai"; // belum ada tren bulanan buat dibandingin

  const ratio = dailyRs5d / dailyRs1m;
  if (ratio >= 1.5) return "Akselerasi kuat";
  if (ratio >= 1.1) return "Akselerasi";
  if (ratio >= 0.7) return "Stabil";
  if (ratio >= 0.3) return "Melambat";
  return "Melambat tajam";
}
// volumeScore, rankToScore, entryPhase & formula composite ada di lib/composite.js (dipakai bareng uji historis)

async function main() {
  const date = new Date().toISOString().slice(0, 10);

  console.log("Ambil daftar S&P 500...");
  const universe = await fetchSp500();
  console.log(`Universe: ${universe.length} saham`);

  // ambil market score & sector score hari ini (udah ditulis scan.js)
  const marketDoc = await db.collection("marketRegime").doc(date).get();
  let marketScore = marketDoc.exists ? marketDoc.data().score : 50;

  const sectorSnap = await db.collection("sectorScores").doc(date).collection("sectors").get();
  const sectorScoreByEtf = {};
  const sectorCount = sectorSnap.size || 11;
  sectorSnap.forEach(doc => {
    const d = doc.data();
    sectorScoreByEtf[d.etf] = rankToScore(d.rank, sectorCount);
  });

  // ---------- Layer 4a: harga, RS, volume per saham ----------
  console.log("Ambil data harga per saham (Yahoo)...");
  const priceData = await mapWithConcurrency(universe, async (stock) => {
    const daily = await fetchDaily(stock.ticker, "2y"); // 2 thn: butuh >252 hari buat momentum 12–1 (v3)
    const price = lastClose(daily);
    const rs1m = pctReturn(daily, 21);
    const rs5d = pctReturn(daily, 5);
    const change1d = pctReturn(daily, 1);
    const ma50 = sma(daily, 50);
    const aboveMa50 = price != null && ma50 != null ? price > ma50 : null;
    const pctAboveMa50 = price != null && ma50 ? ((price - ma50) / ma50) * 100 : null;

    const priorDaily = daily.slice(0, -1); // exclude hari ini biar avg volume fair
    const vol20 = sma(priorDaily.map(d => ({ close: d.volume })), 20);
    const lastVol = daily.length ? daily[daily.length - 1].volume : null;
    const volRatio = vol20 && lastVol ? lastVol / vol20 : null;

    const mom12_1 = mom12_1FromCloses(daily.map(d => d.close));
    return { ...stock, price, rs1m, rs5d, change1d, volRatio, aboveMa50, pctAboveMa50, mom12_1 };
  }, 8, 250);

  const validStocks = priceData.filter(s => s && s.rs1m != null);
  console.log(`Berhasil ambil harga: ${validStocks.length}/${universe.length}`);

  // ---------- Upgrade breadth dari proxy (11 sector ETF) ke breadth beneran (% saham individual di atas MA50) ----------
  const breadthEligible = validStocks.filter(s => s.aboveMa50 !== null);
  const breadthPct = breadthEligible.length
    ? Math.round((breadthEligible.filter(s => s.aboveMa50).length / breadthEligible.length) * 100)
    : null;

  if (marketDoc.exists && breadthPct != null) {
    const d = marketDoc.data();
    const spxTrendScoreVal = d.spxTrendScore ?? 55;
    const nasdaqTrendScoreVal = d.nasdaqTrendScore ?? 55;
    const vixScoreVal = d.vixScore ?? 50;
    marketScore = clamp(Math.round((spxTrendScoreVal + nasdaqTrendScoreVal + vixScoreVal + breadthPct) / 4));

    await db.collection("marketRegime").doc(date).set({
      breadth: `${breadthPct}%`,
      breadthSource: `S&P 500 (${breadthEligible.length} saham)`,
      score: marketScore
    }, { merge: true });

    console.log(`Breadth diupdate ke breadth beneran: ${breadthPct}% dari ${breadthEligible.length} saham. Market score baru: ${marketScore}`);
  }

  // ---------- Layer 4b: rank RS dalam masing-masing sector ----------
  const bySector = {};
  validStocks.forEach(s => {
    if (!bySector[s.etf]) bySector[s.etf] = [];
    bySector[s.etf].push(s);
  });
  Object.values(bySector).forEach(list => {
    list.sort((a, b) => b.rs1m - a.rs1m);
    list.forEach((s, i) => { s.rs1mScoreInSector = rankToScore(i + 1, list.length); });

    const rs5dSorted = [...list].sort((a, b) => (b.rs5d ?? -999) - (a.rs5d ?? -999));
    rs5dSorted.forEach((s, i) => { s.rs5dScoreInSector = rankToScore(i + 1, rs5dSorted.length); });
  });

  // ---------- Layer 3: industry (GICS sub-industry) - rata2 RS, rank dalam sector ----------
  const bySubIndustry = {};
  validStocks.forEach(s => {
    const key = `${s.etf}::${s.subIndustry}`;
    (bySubIndustry[key] ||= []).push(s.rs1m);
  });
  const subIndustryAvg = {};
  Object.entries(bySubIndustry).forEach(([key, arr]) => {
    subIndustryAvg[key] = arr.reduce((a, b) => a + b, 0) / arr.length;
  });
  Object.entries(bySector).forEach(([etf, list]) => {
    const subs = [...new Set(list.map(s => s.subIndustry))];
    const ranked = subs
      .map(sub => ({ sub, avg: subIndustryAvg[`${etf}::${sub}`] }))
      .sort((a, b) => b.avg - a.avg);
    const scoreBySub = {};
    ranked.forEach((r, i) => { scoreBySub[r.sub] = rankToScore(i + 1, ranked.length); });
    list.forEach(s => { s.industryScore = scoreBySub[s.subIndustry]; });
  });

  // ---------- Layer 4c: insider signal dari SEC EDGAR ----------
  console.log("Ambil sinyal insider (SEC EDGAR)... ini paling lama");
  const withInsider = await mapWithConcurrency(validStocks, async (s) => {
    const insider = await getInsiderSignal(s.cik);
    return { ...s, insiderLabel: insider.label, insiderScore: insider.score };
  }, 5, 300);

  console.log("Ambil sinyal earnings & revisi analis (Yahoo)...");
  const withEarnings = await mapWithConcurrency(withInsider.filter(Boolean), async (s) => {
    const earnings = await getEarningsSignal(s.ticker);
    return { ...s, earningsLabel: earnings.label, earningsScore: earnings.score };
  }, 8, 200);

  // cek kesehatan data - dua komponen ini dulu sempat mati total tanpa ketahuan
  const insiderActive = withInsider.filter(s => s && s.insiderLabel !== "-").length;
  const es = getEarningsStats();
  console.log(`Insider: ${insiderActive}/${withInsider.length} saham ada transaksi beli/jual 10 hari terakhir`);
  console.log(`Earnings: ${es.ok} berhasil, ${es.fail} gagal`);
  if (es.ok === 0) console.error("PERINGATAN: data earnings gagal semua - skor earnings jadi netral 50 untuk semua saham");

  // ---------- Composite score ----------
  console.log("Hitung composite score...");
  const finalStocks = withEarnings.filter(Boolean).map(s => {
    const sectorScore = sectorScoreByEtf[s.etf] ?? 50;
    const volScore = volumeScore(s.volRatio);
    const phase = entryPhase(s);
    // formula v2 (lib/composite.js): earnings dinetralkan, Below MA50 kena penalti.
    // Skor asli tiap komponen tetap disimpan di `components` biar terus bisa diuji backtest.
    const compositeScore = computeComposite({
      marketScore,
      sectorScore,
      industryScore: s.industryScore,
      rs5dScore: s.rs5dScoreInSector,
      rs1mScore: s.rs1mScoreInSector,
      volScore,
      insiderScore: s.insiderScore,
      earningsScore: s.earningsScore,
      phase
    });

    return {
      ticker: s.ticker,
      name: s.name,
      sector: s.etf,
      phase,
      price: s.price != null ? `$${s.price.toFixed(2)}` : "-",
      changeDay: s.change1d != null ? `${s.change1d >= 0 ? "+" : ""}${s.change1d.toFixed(2)}%` : "-",
      momentum: momentumLabel(s.rs5d, s.rs1m),
      rs: `${s.rs1m.toFixed(1)}%`,
      rs5d: s.rs5d != null ? `${s.rs5d.toFixed(1)}%` : "-",
      volume: s.volRatio != null ? `${s.volRatio.toFixed(1)}x` : "-",
      insider: s.insiderLabel,
      earnings: s.earningsLabel,
      // skor 0-100 tiap lapisan, disimpen biar backtest bisa nguji lapisan mana yang beneran prediktif
      components: {
        market: marketScore,
        sector: sectorScore,
        industry: s.industryScore ?? 50,
        rs5d: s.rs5dScoreInSector ?? 50,
        rs1m: s.rs1mScoreInSector ?? 50,
        volume: volScore,
        insider: s.insiderScore,
        earnings: s.earningsScore
      },
      formula: FORMULA_VERSION,
      compositeScore
    };
  });

  finalStocks.sort((a, b) => b.compositeScore - a.compositeScore);

  // ---------- v3 mode bayangan (lib/pullback.js): urutan "koreksi dalam tren kuat" ----------
  // Disimpan sebagai v3Rank (1 = terbaik). Belum mempengaruhi compositeScore / ranking utama.
  const rawByTicker = new Map(withEarnings.filter(Boolean).map(s => [s.ticker, s]));
  const v3Order = pullbackOrder(finalStocks, x => rawByTicker.get(x.ticker));
  const v3Rank = new Map(v3Order.map((x, k) => [x.ticker, k + 1]));
  finalStocks.forEach(x => {
    const raw = rawByTicker.get(x.ticker);
    x.mom12_1 = raw?.mom12_1 != null ? Number(raw.mom12_1.toFixed(2)) : null;
    x.v3Rank = v3Rank.get(x.ticker) ?? null;
  });
  console.log(`v3 (bayangan): ${v3Order.length} saham lolos saring momentum, top 5: ${v3Order.slice(0, 5).map(x => x.ticker).join(", ")}`);

  console.log(`Tulis ${finalStocks.length} saham ke Firestore...`);
  const stocksRef = db.collection("stockScores").doc(date).collection("stocks");
  const CHUNK = 400;
  for (let i = 0; i < finalStocks.length; i += CHUNK) {
    const batch = db.batch();
    finalStocks.slice(i, i + CHUNK).forEach(s => {
      batch.set(stocksRef.doc(s.ticker), {
        name: s.name,
        sector: s.sector,
        phase: s.phase,
        price: s.price,
        changeDay: s.changeDay,
        momentum: s.momentum,
        rs: s.rs,
        rs5d: s.rs5d,
        volume: s.volume,
        insider: s.insider,
        earnings: s.earnings,
        components: s.components,
        formula: s.formula,
        compositeScore: s.compositeScore,
        mom12_1: s.mom12_1,
        v3Rank: s.v3Rank
      });
    });
    await batch.commit();
  }

  console.log("Selesai. Top 5:", finalStocks.slice(0, 5).map(s => `${s.ticker} (${s.phase}, ${s.compositeScore})`).join(", "));
}

main().catch(err => {
  console.error("Stock scan gagal:", err);
  process.exit(1);
});
