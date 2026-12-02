import { fetchSp500 } from "./lib/sp500.js";
import { SECTOR_ETFS, mean, loadPrices, fwdReturn, factorsAt } from "./lib/priceHistory.js";
import { pullbackOrder } from "./lib/pullback.js";

// ============================================================================
// WALK-FORWARD — uji "seandainya aturan dipilih HANYA dari data masa lalu"
//
// Masalah uji historis biasa (historyTest.js): formula v2 dipilih SETELAH melihat
// data 2022–2026, lalu dinilai dengan data yang sama → hasilnya pasti kelihatan bagus
// (in-sample). Walk-forward meniru keadaan nyata:
//
//   1. tiap minggu (5 hari bursa, gak tumpang tindih) hitung top 20 untuk tiap kandidat
//      sinyal, catat return 5 hari ke depan (beli open H+1, jual close H+5)
//   2. per kuartal (13 minggu): pilih kandidat dengan edge rata-rata terbaik dari SEMUA
//      minggu SEBELUM kuartal itu (min. 1 tahun data), lalu pakai di kuartal itu
//   3. gabungkan hasil kuartal-kuartal itu = hasil out-of-sample (OOS) yang jujur
//
// Edge = rata-rata return top 20 dikurangi rata-rata semua saham S&P 500 di minggu
// yang sama (pasar naik-turun teredam). Juga dicatat selisih vs SPY.
//
// Jalankan: node walkForward.js          → simpan ke Firestore /backtest/walkForward
//           node walkForward.js --local  → cetak saja (tanpa Firebase)
// ============================================================================

const RANGE = "5y";
const LOOKBACK = 252;
const H = 5;            // hari bursa tahan (sama dengan tab Action)
const TOP_N = 20;
const TEST_WEEKS = 13;  // 1 kuartal
const MIN_TRAIN = 52;   // 1 tahun data sebelum boleh memilih

// kandidat sinyal (nilai lebih tinggi = lebih bagus)
export const CANDIDATES = {
  compositeV2: { label: "Composite v2 (formula sekarang)", get: r => r.compositeV2 },
  compositeV1: { label: "Composite v1 (formula lama)", get: r => r.compositeV1 },
  pullbackV3: { label: "v3 · koreksi dalam tren kuat", order: list => pullbackOrder(list, x => x.r) },
  rs5d: { label: "Naik paling kencang 5 hari", get: r => r.rs5d },
  rs5dRev: { label: "Turun paling dalam 5 hari (pantulan)", get: r => (r.rs5d == null ? null : -r.rs5d) },
  rs1m: { label: "Momentum 1 bulan", get: r => r.rs1m },
  rs3m: { label: "Momentum 3 bulan", get: r => r.rs3m },
  rs6m: { label: "Momentum 6 bulan", get: r => r.rs6m },
  mom12_1: { label: "Momentum 12–1 bulan", get: r => r.mom12_1 },
  distHigh52: { label: "Paling dekat high 52 minggu", get: r => r.distHigh52 }
};

const r2 = n => (n == null || !isFinite(n) ? null : Number(n.toFixed(2)));
const r3 = n => (n == null || !isFinite(n) ? null : Number(n.toFixed(3)));
function stdev(a) {
  if (a.length < 2) return null;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
}
const tStat = a => { const sd = stdev(a); return sd ? mean(a) / (sd / Math.sqrt(a.length)) : null; };

// 1) hasil mingguan per kandidat
export function weeklyResults({ cal, n, series, stocks, etfSeries }) {
  const spy = series.SPY;
  const weeks = [];
  for (let i = LOOKBACK; i <= n - 1 - H; i += H) {
    const rows = factorsAt(stocks, etfSeries, i).map(r => ({ r, fr: fwdReturn(r.s, i, H) })).filter(x => x.fr != null);
    if (rows.length < 100) continue;
    const uMean = mean(rows.map(x => x.fr));
    const spyRet = fwdReturn(spy, i, H);
    const res = {};
    for (const [k, c] of Object.entries(CANDIDATES)) {
      let top;
      if (c.order) {
        top = c.order(rows).slice(0, TOP_N);
        if (top.length < TOP_N) continue;
      } else {
        const valid = rows.filter(x => c.get(x.r) != null);
        if (valid.length < 50) continue;
        top = valid.sort((a, b) => c.get(b.r) - c.get(a.r)).slice(0, TOP_N);
      }
      const ret = mean(top.map(x => x.fr));
      res[k] = { ret, edge: ret - uMean, vsSpy: spyRet != null ? ret - spyRet : null };
    }
    weeks.push({ date: cal[i], uMean, spyRet, res });
  }
  return weeks;
}

function summarize(list) {
  const e = list.filter(x => x).map(x => x.edge);
  if (!e.length) return null;
  const v = list.filter(x => x && x.vsSpy != null).map(x => x.vsSpy);
  return {
    weeks: e.length,
    edge: r3(mean(e)),                        // % per minggu vs rata-rata saham
    vsSpy: r3(mean(v)),                       // % per minggu vs SPY
    hit: Math.round((e.filter(x => x > 0).length / e.length) * 100),
    t: r2(tStat(e))
  };
}

// 2) walk-forward. selectBy: "mean" = edge rata-rata tertinggi; "t" = edge dibagi galatnya
//    (lebih suka sinyal yang stabil daripada yang kadang meledak kadang jeblok)
export function walkForward(weeks, selectBy = "mean") {
  const keys = Object.keys(CANDIDATES);
  const folds = [];
  const oos = [], oosV2 = [], oosV3 = [];
  for (let start = MIN_TRAIN; start < weeks.length; start += TEST_WEEKS) {
    const train = weeks.slice(0, start);
    const test = weeks.slice(start, start + TEST_WEEKS);
    const trainScore = Object.fromEntries(keys.map(k => {
      const e = train.map(w => w.res[k]?.edge).filter(v => v != null);
      return [k, selectBy === "t" ? tStat(e) : mean(e)];
    }));
    const ranked = keys.filter(k => trainScore[k] != null).sort((a, b) => trainScore[b] - trainScore[a]);
    const pick = ranked[0];
    const testSel = test.map(w => w.res[pick]).filter(Boolean);
    const testV2 = test.map(w => w.res.compositeV2).filter(Boolean);
    testSel.forEach((x, j) => oos.push({ date: test[j].date, ...x }));
    testV2.forEach((x, j) => oosV2.push({ date: test[j].date, ...x }));
    test.forEach(w => { if (w.res.pullbackV3) oosV3.push({ date: w.date, ...w.res.pullbackV3 }); });
    folds.push({
      from: test[0].date, to: test[test.length - 1].date, weeks: test.length,
      pick, trainScore: r3(trainScore[pick]), second: ranked[1] || null,
      testEdge: r3(mean(testSel.map(x => x.edge))),
      v2TestEdge: r3(mean(testV2.map(x => x.edge))),
      testVsSpy: r3(mean(testSel.filter(x => x.vsSpy != null).map(x => x.vsSpy)))
    });
  }

  // kurva kumulatif edge (dijumlah, % poin) buat grafik
  let cs = 0, cv = 0;
  const curve = oos.map((x, j) => { cs += x.edge; cv += oosV2[j]?.edge ?? 0; return [x.date, r2(cs), r2(cv)]; });

  // per kandidat: seluruh periode (in-sample, "lihat ke belakang") + per tahun
  const candidates = {};
  keys.forEach(k => {
    const all = weeks.map(w => w.res[k]);
    const byYear = {};
    weeks.forEach(w => { if (w.res[k]) (byYear[w.date.slice(0, 4)] ||= []).push(w.res[k].edge); });
    candidates[k] = {
      label: CANDIDATES[k].label,
      full: summarize(all),
      // periode OOS yang sama (biar adil dibanding hasil walk-forward)
      oosPeriod: summarize(weeks.slice(MIN_TRAIN).map(w => w.res[k])),
      byYear: Object.entries(byYear).map(([y, a]) => ({ year: y, edge: r3(mean(a)), weeks: a.length })),
      picked: folds.filter(f => f.pick === k).length
    };
  });
  const bestHindsight = keys.filter(k => candidates[k].oosPeriod).sort((a, b) => candidates[b].oosPeriod.edge - candidates[a].oosPeriod.edge)[0];

  return {
    selectBy,
    horizon: H, topN: TOP_N, testWeeks: TEST_WEEKS, minTrain: MIN_TRAIN,
    from: weeks[0]?.date, to: weeks[weeks.length - 1]?.date, totalWeeks: weeks.length,
    oos: summarize(oos),
    oosV2: summarize(oosV2),
    oosV3: summarize(oosV3),
    bestHindsight: { key: bestHindsight, ...candidates[bestHindsight].oosPeriod },
    folds, curve, candidates
  };
}

async function main() {
  const local = process.argv.includes("--local");
  const universe = await fetchSp500();
  console.log(`Ambil histori harga ${RANGE} untuk ${universe.length} saham...`);
  const { cal, n, series } = await loadPrices([...SECTOR_ETFS, ...universe.map(u => u.ticker)], RANGE, 7);
  const etfSeries = {};
  SECTOR_ETFS.forEach(e => { if (series[e]) etfSeries[e] = series[e]; });
  const stocks = universe.filter(u => series[u.ticker]).map(u => ({ ticker: u.ticker, etf: u.etf, subIndustry: u.subIndustry, ...series[u.ticker] }));

  const weeks = weeklyResults({ cal, n, series, stocks, etfSeries });
  const out = walkForward(weeks, "mean");
  const outT = walkForward(weeks, "t");
  out.byT = { oos: outT.oos, folds: outT.folds, curve: outT.curve.map(c => [c[0], c[1]]) };
  console.log("\n--- Pilih berdasarkan t-stat ---");
  outT.folds.forEach(f => console.log(`${f.from}..${f.to}  pilih ${f.pick.padEnd(12)} (latih t ${f.trainScore})  uji ${f.testEdge}`));
  console.log("OOS terpilih (t):", outT.oos);

  console.log(`\nWalk-forward ${out.from} s/d ${out.to}: ${out.totalWeeks} minggu, ${out.folds.length} kuartal uji`);
  out.folds.forEach(f => console.log(`${f.from}..${f.to}  pilih ${f.pick.padEnd(12)} (latih ${f.trainScore})  uji ${f.testEdge}  | v2 ${f.v2TestEdge}`));
  console.log("OOS terpilih :", out.oos);
  console.log("OOS v2 tetap :", out.oosV2);
  console.log("Terbaik kalau tahu dari awal:", out.bestHindsight);
  Object.entries(out.candidates).forEach(([k, c]) => console.log(`${k.padEnd(12)} full ${JSON.stringify(c.full)}  oosPeriod edge ${c.oosPeriod?.edge} t ${c.oosPeriod?.t}  dipilih ${c.picked}x`));

  if (local) return;
  const { default: admin } = await import("firebase-admin");
  if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY)) });
  await admin.firestore().collection("backtest").doc("walkForward").set({
    generatedAt: admin.firestore.FieldValue.serverTimestamp(),
    universeSize: stocks.length,
    ...out
  });
  console.log("Tersimpan ke /backtest/walkForward");
}

if (process.argv[1]?.endsWith("walkForward.js")) {
  main().catch(err => { console.error("Walk-forward gagal:", err); process.exit(1); });
}
