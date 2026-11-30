import admin from "firebase-admin";
import { fetchSp500 } from "./lib/sp500.js";
import { FORMULA_VERSION } from "./lib/composite.js";
import { SECTOR_ETFS, mean, loadPrices, fwdReturn, factorsAt } from "./lib/priceHistory.js";

// ---------- Firebase Admin init ----------
if (!admin.apps.length) {
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY);
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
}
const db = admin.firestore();

// ============================================================================
// UJI HISTORIS - lapisan berbasis harga, ~4 tahun ke belakang
//
// Backtest mingguan (backtest.js) cuma bisa nguji tanggal yang udah pernah di-scan,
// jadi buktinya nambah 1 periode per minggu dan cuma ngeliat 1-2 kondisi pasar.
// Script ini ngitung ulang semua komponen yang asalnya dari HARGA untuk tiap minggu
// selama ~4 tahun terakhir, langsung dari histori harga Yahoo:
//   - lapisan yang sekarang ada di skor: sektor, industri, RS 5 hari, RS 1 bulan, volume
//   - kandidat baru buat swing mingguan-bulanan: RS 3 & 6 bulan, momentum 12-1 bulan,
//     jarak ke high 52 minggu, jarak ke MA50 & MA200
//   - composite score rekonstruksi, formula v1 (lama) vs v2 (sekarang), pakai kode yang
//     sama persis dengan scan harian (lib/composite.js)
//
// Yang TIDAK bisa direkonstruksi: insider & earnings/revisi (gak ada data historisnya
// yang gratis) - di sini dianggap netral 50, dan tetap diuji lewat backtest mingguan.
//
// Catatan bias: universe = daftar S&P 500 SAAT INI (saham yang bertahan / baru masuk).
// Return absolutnya jadi agak bias ke atas, tapi perbandingan kelompok atas vs bawah
// di tanggal yang sama jauh lebih kecil kena biasnya.
// ============================================================================

const RANGE = "5y";
const LOOKBACK = 252;          // butuh 1 tahun data sebelum tanggal uji (momentum 12 bulan, high 52 minggu, MA200)
const HORIZONS = [5, 10, 20];  // hari trading
const TOP_N = 20;
const QUINTILES = 5;

const round2 = n => (n == null || !isFinite(n) ? null : Number(n.toFixed(2)));
function stdev(a) {
  if (a.length < 2) return null;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
}

// helper harga & factorsAt ada di lib/priceHistory.js (dipakai bareng actionSim.js)

// faktor yang dibagi kuintil. Q5 = nilai tertinggi.
// (jarak ke high 52 minggu: nilainya ≤ 0, Q5 = paling dekat ke high)
const FACTORS = {
  compositeV1: r => r.compositeV1,
  compositeV2: r => r.compositeV2,
  sector: r => r.sectorScore,
  industry: r => r.industryScore,
  rs5d: r => r.rs5d,
  rs1m: r => r.rs1m,
  rs3m: r => r.rs3m,
  rs6m: r => r.rs6m,
  mom12_1: r => r.mom12_1,
  distHigh52: r => r.distHigh52,
  distMa50: r => r.distMa50,
  distMa200: r => r.distMa200,
  volume: r => r.volRatio
};

async function main() {
  console.log("Ambil daftar S&P 500...");
  const universe = await fetchSp500();

  console.log(`Ambil histori harga ${RANGE} untuk ${universe.length} saham + SPY + ${SECTOR_ETFS.length} ETF sektor...`);
  // kalender = hari trading SPY, buang bar hari ini kalau market belum tutup
  const { cal, n, series } = await loadPrices([...SECTOR_ETFS, ...universe.map(u => u.ticker)], RANGE, 7);
  const spy = series.SPY;
  const etfSeries = {};
  SECTOR_ETFS.forEach(e => { if (series[e]) etfSeries[e] = series[e]; });
  const stocks = universe
    .filter(u => series[u.ticker])
    .map(u => ({ ticker: u.ticker, etf: u.etf, subIndustry: u.subIndustry, ...series[u.ticker] }));
  console.log(`Kalender: ${cal[0]} s/d ${cal[n - 1]} (${n} hari trading), saham dengan data: ${stocks.length}`);

  const results = {};
  const factorCache = new Map(); // faktor per tanggal (dipakai ulang antar horizon)

  for (const h of HORIZONS) {
    // tanggal uji: tiap h hari trading (gak tumpang tindih), mundur dari tanggal terbaru yang udah punya data forward
    const periods = [];
    for (let i = n - 1 - h; i >= LOOKBACK; i -= h) periods.push(i);
    periods.reverse();

    const qBuckets = {}, perPeriodSpread = {};
    Object.keys(FACTORS).forEach(f => {
      qBuckets[f] = Array.from({ length: QUINTILES }, () => []);
      perPeriodSpread[f] = [];
    });
    const phaseBuckets = {};
    const top = { compositeV1: [], compositeV2: [] };

    for (const i of periods) {
      if (!factorCache.has(i)) factorCache.set(i, factorsAt(stocks, etfSeries, i));
      const rows = factorCache.get(i)
        .map(r => ({ r, fr: fwdReturn(r.s, i, h) }))
        .filter(x => x.fr != null);
      if (rows.length < 100) continue;
      const uMean = mean(rows.map(x => x.fr));
      const spyRet = fwdReturn(spy, i, h);
      const year = cal[i].slice(0, 4);
      rows.forEach(x => {
        x.excess = x.fr - uMean;
        (phaseBuckets[x.r.phase] ||= []).push(x.excess);
      });

      // kuintil per tanggal
      Object.entries(FACTORS).forEach(([f, get]) => {
        const valid = rows.filter(x => get(x.r) != null).sort((a, b) => get(a.r) - get(b.r));
        if (valid.length < 50) return;
        const qs = Array.from({ length: QUINTILES }, () => []);
        valid.forEach((x, k) => { qs[Math.min(QUINTILES - 1, Math.floor((k * QUINTILES) / valid.length))].push(x.excess); });
        qs.forEach((list, q) => qBuckets[f][q].push(...list));
        perPeriodSpread[f].push({ year, spread: mean(qs[QUINTILES - 1]) - mean(qs[0]) });
      });

      // top 20 menurut composite rekonstruksi, v1 vs v2
      ["compositeV1", "compositeV2"].forEach(v => {
        const picks = [...rows].sort((a, b) => b.r[v] - a.r[v]).slice(0, TOP_N);
        top[v].push({
          year,
          avgRet: mean(picks.map(x => x.fr)),
          excess: mean(picks.map(x => x.excess)),
          vsSpy: spyRet != null ? mean(picks.map(x => x.fr)) - spyRet : null,
          win: picks.filter(x => x.fr > 0).length / picks.length
        });
      });
    }

    // ---------- ringkas ----------
    const factors = {};
    Object.keys(FACTORS).forEach(f => {
      const sp = perPeriodSpread[f];
      if (!sp.length) return;
      const spreads = sp.map(x => x.spread);
      const sd = stdev(spreads);
      const byYear = {};
      sp.forEach(x => { (byYear[x.year] ||= []).push(x.spread); });
      factors[f] = {
        quintiles: qBuckets[f].map((list, q) => ({ q: q + 1, count: list.length, avgExcess: round2(mean(list)) })),
        spread: round2(mean(spreads)),          // rata-rata (Q5 - Q1) per periode
        hitRate: Math.round((spreads.filter(x => x > 0).length / spreads.length) * 100), // % periode Q5 > Q1
        tStat: sd ? round2(mean(spreads) / (sd / Math.sqrt(spreads.length))) : null,
        periods: spreads.length,
        byYear: Object.entries(byYear).map(([y, a]) => ({ year: y, spread: round2(mean(a)), periods: a.length }))
      };
    });

    const summarizeTop = list => {
      if (!list.length) return null;
      const ex = list.map(x => x.excess);
      const sd = stdev(ex);
      const byYear = {};
      list.forEach(x => { (byYear[x.year] ||= []).push(x.excess); });
      return {
        periods: list.length,
        avgReturn: round2(mean(list.map(x => x.avgRet))),
        edgeUniverse: round2(mean(ex)),
        edgeSpy: round2(mean(list.filter(x => x.vsSpy != null).map(x => x.vsSpy))),
        winRate: Math.round(mean(list.map(x => x.win)) * 100),
        hitRate: Math.round((ex.filter(x => x > 0).length / ex.length) * 100), // % periode top 20 ngalahin rata2 saham
        tStat: sd ? round2(mean(ex) / (sd / Math.sqrt(ex.length))) : null,
        byYear: Object.entries(byYear).map(([y, a]) => ({ year: y, edge: round2(mean(a)), periods: a.length }))
      };
    };

    const byPhase = {};
    Object.entries(phaseBuckets).forEach(([p, list]) => { byPhase[p] = { count: list.length, avgExcess: round2(mean(list)) }; });

    results[String(h)] = {
      periods: periods.length,
      from: periods.length ? cal[periods[0]] : null,
      to: periods.length ? cal[periods[periods.length - 1]] : null,
      top20: { v1: summarizeTop(top.compositeV1), v2: summarizeTop(top.compositeV2) },
      factors,
      byPhase
    };

    console.log(`\n=== Hold ${h} hari: ${periods.length} periode (${results[String(h)].from} s/d ${results[String(h)].to}) ===`);
    console.log("Top 20 v1:", results[String(h)].top20.v1);
    console.log("Top 20 v2:", results[String(h)].top20.v2);
    Object.entries(factors).forEach(([f, x]) =>
      console.log(`${f.padEnd(12)} spread ${String(x.spread).padStart(6)}%  menang ${String(x.hitRate).padStart(3)}% periode  t=${x.tStat}`));
  }

  await db.collection("backtest").doc("history").set({
    generatedAt: admin.firestore.FieldValue.serverTimestamp(),
    range: RANGE,
    calendar: { from: cal[0], to: cal[n - 1] },
    universeSize: stocks.length,
    formulaVersion: FORMULA_VERSION,
    horizons: HORIZONS,
    topN: TOP_N,
    results
  });
  console.log("\nHasil uji historis tersimpan ke /backtest/history");
}

main().catch(err => {
  console.error("Uji historis gagal:", err);
  process.exit(1);
});
