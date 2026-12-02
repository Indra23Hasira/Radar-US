import admin from "firebase-admin";
import { fetchSp500 } from "./lib/sp500.js";
import { SECTOR_ETFS, loadPrices, factorsAt } from "./lib/priceHistory.js";
import { simulate, spyCurve, VARIANTS, DEFAULT_CFG } from "./lib/paperSim.js";
import { monteCarloTrades } from "./lib/monteCarlo.js";
import { pullbackOrder } from "./lib/pullback.js";

// ============================================================================
// ACTION - simulasi modal 1000 USD yang ngikutin radar (lihat lib/paperSim.js buat aturannya)
//
//   node actionSim.js live      → mulai LIVE_START, pakai hasil scan harian beneran
//                                 (skor lengkap termasuk insider). Jalan tiap hari setelah scan.
//                                 Hasil: /action/live
//   node actionSim.js history   → simulasi mundur ~4 tahun dari histori harga Yahoo
//                                 (skor rekonstruksi, insider & earnings netral). Jalan mingguan.
//                                 Hasil: /action/history
//
// Dua-duanya dihitung ulang dari awal tiap kali jalan (gak nyimpen state), jadi kalau aturan
// diubah, seluruh riwayat ikut dihitung ulang dengan aturan baru.
// ============================================================================

const LIVE_START = "2026-11-30";   // sinyal pertama = scan 30 Nov 2026, beli pertama open 1 Des 2026
const HISTORY_RANGE = "5y";
const HISTORY_LOOKBACK = 252;      // 1 tahun data sebelum mulai (MA200, high 52 minggu)
const PICKS_PER_DAY = 10;          // simpan 10 teratas per scan (cadangan kalau saham teratas udah dipegang)
const MAX_TRADES_SAVED = 200;      // riwayat transaksi yang disimpan per varian (biar dokumen gak kegedean)

if (!admin.apps.length) {
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY);
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
}
const db = admin.firestore();

function runAll({ cal, series, startIdx, endIdx, signalsAt, mcPerYear = false }) {
  const variants = {};
  const years = (endIdx - startIdx + 1) / 252;
  for (const v of VARIANTS) {
    const res = simulate({ cal, series, startIdx, endIdx, signalsAt, variant: v, cfg: DEFAULT_CFG });
    // Monte Carlo dari SEMUA trade (bukan cuma 200 yang disimpan). Simulasi mundur → proyeksi 1 tahun;
    // live → periode yang sama dengan jumlah trade sekarang. null kalau trade < 10.
    const pcts = res.trades.map(t => t.pct);
    const mc = monteCarloTrades(pcts, {
      slots: v.nPos,
      horizon: mcPerYear && years >= 1 ? Math.round(pcts.length / years) : null
    });
    variants[v.key] = {
      nPos: v.nPos,
      mode: v.mode,
      equity: res.equity,
      stats: res.stats,
      cash: res.cash,
      open: res.open,
      plan: res.plan,
      trades: res.trades.slice(-MAX_TRADES_SAVED).reverse(), // terbaru dulu
      mc: mc ? { ...mc, horizonLabel: mcPerYear && years >= 1 ? "1 tahun ke depan" : "periode yang sama" } : null
    };
    const s = res.stats;
    console.log(`${v.key.padEnd(11)} modal akhir ${s.final}  (${s.returnPct}%)  maxDD ${s.maxDrawdown}%  trade ${s.trades}  win ${s.winRate}%  TP/SL/5H ${s.exits.TP}/${s.exits.SL}/${s.exits["5H"]}`);
  }
  const spy = spyCurve(series.SPY, startIdx, endIdx, DEFAULT_CFG.capital);
  console.log(`SPY beli-tahan: ${spy[spy.length - 1]}`);
  return { dates: cal.slice(startIdx, endIdx + 1), spy, variants };
}

// ---------------------------------------------------------------------------
async function runHistory() {
  const universe = await fetchSp500();
  console.log(`Ambil histori harga ${HISTORY_RANGE} untuk ${universe.length} saham...`);
  const { cal, n, series } = await loadPrices([...SECTOR_ETFS, ...universe.map(u => u.ticker)], HISTORY_RANGE, 7);
  const etfSeries = {};
  SECTOR_ETFS.forEach(e => { if (series[e]) etfSeries[e] = series[e]; });
  const stocks = universe
    .filter(u => series[u.ticker])
    .map(u => ({ ticker: u.ticker, etf: u.etf, subIndustry: u.subIndustry, ...series[u.ticker] }));

  const cache = new Map();
  const signalsAt = i => {
    if (!cache.has(i)) {
      const rows = factorsAt(stocks, etfSeries, i);
      rows.sort((a, b) => b.compositeV2 - a.compositeV2 || b.rs1m - a.rs1m);
      cache.set(i, rows.slice(0, PICKS_PER_DAY).map(r => r.s.ticker));
    }
    return cache.get(i);
  };

  const startIdx = HISTORY_LOOKBACK, endIdx = n - 1;
  console.log(`Simulasi ${cal[startIdx]} s/d ${cal[endIdx]} (${endIdx - startIdx + 1} hari trading)`);
  const out = runAll({ cal, series, startIdx, endIdx, signalsAt, mcPerYear: true });

  // v3 (mode bayangan, lib/pullback.js): koreksi dalam tren kuat
  const cacheV3 = new Map();
  const signalsAtV3 = i => {
    if (!cacheV3.has(i)) cacheV3.set(i, pullbackOrder(factorsAt(stocks, etfSeries, i)).slice(0, PICKS_PER_DAY).map(r => r.s.ticker));
    return cacheV3.get(i);
  };
  console.log("--- v3 (koreksi dalam tren kuat) ---");
  out.variantsV3 = runAll({ cal, series, startIdx, endIdx, signalsAt: signalsAtV3, mcPerYear: true }).variants;

  await db.collection("action").doc("history").set({
    generatedAt: admin.firestore.FieldValue.serverTimestamp(),
    kind: "history",
    config: DEFAULT_CFG,
    universeSize: stocks.length,
    note: "Skor rekonstruksi dari harga (formula v2), insider & earnings dianggap netral. Universe = S&P 500 saat ini.",
    ...out
  });
  console.log("Tersimpan ke /action/history");
}

// ---------------------------------------------------------------------------
async function runLive() {
  // daftar tanggal scan sejak LIVE_START, dan 10 saham teratas tiap tanggal (di-cache di /action/livePicks)
  const datesDoc = await db.collection("meta").doc("scanDates").get();
  const scanDates = (datesDoc.exists ? datesDoc.data().dates || [] : []).filter(d => d >= LIVE_START).sort();
  const picksRef = db.collection("action").doc("livePicks");
  const picksDoc = await picksRef.get();
  const picks = picksDoc.exists ? picksDoc.data().picks || {} : {};
  const picksV3 = picksDoc.exists ? picksDoc.data().picksV3 || {} : {}; // v3 bayangan: ada sejak scan yang punya v3Rank

  // tanggal hari ini selalu dibaca ulang (kalau scan di-rerun, hasilnya bisa berubah)
  const today = new Date().toISOString().slice(0, 10);
  let fetched = 0;
  for (const d of scanDates) {
    if (picks[d] && picksV3[d] !== undefined && d !== today) continue;
    if (!picks[d] || d === today) {
      const snap = await db.collection("stockScores").doc(d).collection("stocks")
        .orderBy("compositeScore", "desc").limit(PICKS_PER_DAY).get();
      if (!snap.empty) { picks[d] = snap.docs.map(x => x.id); fetched++; }
    }
    if (picksV3[d] === undefined || d === today) {
      const s3 = await db.collection("stockScores").doc(d).collection("stocks")
        .where("v3Rank", "<=", PICKS_PER_DAY).orderBy("v3Rank").get();
      picksV3[d] = s3.empty ? null : s3.docs.map(x => x.id); // null = scan lama tanpa v3
      fetched++;
    }
  }
  if (fetched) await picksRef.set({ picks, picksV3, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
  console.log(`Scan sejak ${LIVE_START}: ${scanDates.length} tanggal (${fetched} dibaca baru)`);

  if (!scanDates.length) {
    console.log("Belum ada scan sejak tanggal mulai - nunggu scan pertama.");
    return;
  }

  const tickers = [...new Set([...Object.values(picks).flat(), ...Object.values(picksV3).filter(Boolean).flat()])];
  const daysSince = (Date.now() - new Date(LIVE_START).getTime()) / 86400000;
  const range = daysSince > 600 ? "5y" : daysSince > 250 ? "2y" : "1y";
  // bar hari ini dipakai kalau market udah tutup (scan jalan ~15 menit setelah tutup)
  const { cal, series } = await loadPrices(tickers, range, 6.6);

  const startIdx = cal.findIndex(d => d >= LIVE_START);
  if (startIdx < 0) {
    console.log("Kalender harga belum sampai tanggal mulai.");
    return;
  }
  const endIdx = cal.length - 1;
  const signalsAt = i => picks[cal[i]] || null;
  console.log(`Live ${cal[startIdx]} s/d ${cal[endIdx]}`);
  const out = runAll({ cal, series, startIdx, endIdx, signalsAt });
  const v3Dates = Object.keys(picksV3).filter(d => picksV3[d]).sort();
  if (v3Dates.length) {
    const s3 = cal.findIndex(d => d >= v3Dates[0]);
    if (s3 >= 0) {
      console.log(`--- v3 live mulai ${cal[s3]} ---`);
      const r3 = runAll({ cal, series, startIdx: s3, endIdx, signalsAt: i => picksV3[cal[i]] || null });
      out.v3 = { start: cal[s3], dates: r3.dates, spy: r3.spy, variants: r3.variants };
    }
  }

  await db.collection("action").doc("live").set({
    generatedAt: admin.firestore.FieldValue.serverTimestamp(),
    kind: "live",
    config: DEFAULT_CFG,
    liveStart: LIVE_START,
    lastScan: scanDates[scanDates.length - 1],
    note: "Pakai hasil scan harian (skor lengkap termasuk insider).",
    ...out
  });
  console.log("Tersimpan ke /action/live");
}

const which = process.argv[2];
(which === "history" ? runHistory() : which === "live" ? runLive() : Promise.reject(new Error("pakai: node actionSim.js live|history")))
  .catch(err => {
    console.error("Action sim gagal:", err);
    process.exit(1);
  });
