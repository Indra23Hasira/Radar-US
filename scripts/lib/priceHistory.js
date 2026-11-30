import { fetchDaily } from "./yahoo.js";
import { GICS_TO_ETF } from "./sp500.js";
import { volumeScore, rankToScore, entryPhase, computeComposite } from "./composite.js";

// ============================================================================
// Histori harga + rekonstruksi faktor berbasis harga per tanggal.
// Dipakai bareng historyTest.js (uji per komponen) dan actionSim.js (simulasi modal).
// ============================================================================

export const SECTOR_ETFS = [...new Set(Object.values(GICS_TO_ETF))];

export const mean = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
export const ymd = t => new Date(t * 1000).toISOString().slice(0, 10);

export async function mapWithConcurrency(items, fn, concurrency = 8, delayMs = 200) {
  for (let i = 0; i < items.length; i += concurrency) {
    await Promise.all(items.slice(i, i + concurrency).map(fn));
    if (i + concurrency < items.length) await new Promise(r => setTimeout(r, delayMs));
  }
}

// seri harga disejajarkan ke kalender trading SPY
export function align(daily, dateIndex, n) {
  const close = new Array(n).fill(null), open = new Array(n).fill(null), vol = new Array(n).fill(null);
  const high = new Array(n).fill(null), low = new Array(n).fill(null);
  for (const b of daily) {
    const i = dateIndex.get(ymd(b.t));
    if (i == null) continue;
    close[i] = b.close;
    open[i] = b.open > 0 ? b.open : null;
    high[i] = b.high > 0 ? b.high : null;
    low[i] = b.low > 0 ? b.low : null;
    vol[i] = b.volume;
  }
  return { close, open, high, low, vol };
}

// Ambil harga semua simbol & bangun kalender dari hari trading SPY.
// minBarAgeHours: bar hari ini cuma dipakai kalau udah selama itu sejak open (market tutup 6.5 jam setelah open).
export async function loadPrices(symbols, range, minBarAgeHours = 7) {
  const raw = {};
  let fail = 0;
  const all = [...new Set(["SPY", ...symbols])];
  await mapWithConcurrency(all, async sym => {
    try { raw[sym] = await fetchDaily(sym, range); } catch { fail++; }
  });
  console.log(`Harga berhasil: ${all.length - fail}, gagal: ${fail}`);
  if (!raw.SPY) throw new Error("Harga SPY gagal diambil");

  const now = Date.now() / 1000;
  const cal = raw.SPY.filter(b => now - b.t >= minBarAgeHours * 3600).map(b => ymd(b.t));
  const dateIndex = new Map(cal.map((d, i) => [d, i]));
  const n = cal.length;
  const series = {};
  Object.entries(raw).forEach(([sym, daily]) => { series[sym] = align(daily, dateIndex, n); });
  return { cal, dateIndex, n, series };
}

export const ret = (c, i, n) => (i - n >= 0 && c[i] > 0 && c[i - n] > 0 ? (c[i] / c[i - n] - 1) * 100 : null);
export function smaAt(c, i, n) {
  if (i - n + 1 < 0) return null;
  let s = 0;
  for (let k = i - n + 1; k <= i; k++) { if (!(c[k] > 0)) return null; s += c[k]; }
  return s / n;
}
export function maxAt(c, i, n) {
  if (i - n + 1 < 0) return null;
  let m = -Infinity;
  for (let k = i - n + 1; k <= i; k++) { if (!(c[k] > 0)) return null; if (c[k] > m) m = c[k]; }
  return m;
}
// beli open H+1, jual close hari ke-h (sama persis kayak backtest mingguan)
export function fwdReturn(s, i, h) {
  const entry = s.open[i + 1] ?? s.close[i + 1];
  const exit = s.close[i + h];
  return entry > 0 && exit > 0 ? (exit / entry - 1) * 100 : null;
}

// ---------- hitung semua faktor untuk 1 tanggal ----------
// stocks: [{ ticker, etf, subIndustry, close, open, vol, ... }], etfSeries: { XLK: {close,...}, ... }
export function factorsAt(stocks, etfSeries, i) {
  // sektor: ETF di-rank menurut return 1 bulan (sama kayak scan.js) → skor 100..0
  const etfRs = SECTOR_ETFS
    .map(etf => ({ etf, r: etfSeries[etf] ? ret(etfSeries[etf].close, i, 21) : null }))
    .filter(x => x.r != null)
    .sort((a, b) => b.r - a.r);
  const sectorScore = {};
  etfRs.forEach((x, k) => { sectorScore[x.etf] = rankToScore(k + 1, etfRs.length); });

  const rows = [];
  for (const s of stocks) {
    const c = s.close;
    if (!(c[i] > 0)) continue;
    const rs1m = ret(c, i, 21);
    if (rs1m == null) continue;
    const ma50 = smaAt(c, i, 50), ma200 = smaAt(c, i, 200), hi52 = maxAt(c, i, 252);
    let volAvg = 0, volOk = true;
    for (let k = i - 20; k < i; k++) { if (!(s.vol[k] > 0)) { volOk = false; break; } volAvg += s.vol[k]; }
    const volRatio = volOk && s.vol[i] > 0 ? s.vol[i] / (volAvg / 20) : null;
    const pctAboveMa50 = ma50 ? (c[i] / ma50 - 1) * 100 : null;

    rows.push({
      s,
      etf: s.etf,
      sub: s.subIndustry,
      rs5d: ret(c, i, 5),
      rs1m,
      rs3m: ret(c, i, 63),
      rs6m: ret(c, i, 126),
      mom12_1: i - 252 >= 0 && c[i - 21] > 0 && c[i - 252] > 0 ? (c[i - 21] / c[i - 252] - 1) * 100 : null,
      distHigh52: hi52 ? (c[i] / hi52 - 1) * 100 : null,
      distMa50: pctAboveMa50,
      distMa200: ma200 ? (c[i] / ma200 - 1) * 100 : null,
      volRatio,
      sectorScore: sectorScore[s.etf] ?? null
    });
  }

  // rank RS dalam sektor + skor industri (sub-industri di-rank dalam sektor) - logika sama kayak stockScan.js
  const bySector = {};
  rows.forEach(r => { (bySector[r.etf] ||= []).push(r); });
  Object.values(bySector).forEach(list => {
    [...list].sort((a, b) => b.rs1m - a.rs1m).forEach((r, k) => { r.rs1mScore = rankToScore(k + 1, list.length); });
    [...list].sort((a, b) => (b.rs5d ?? -999) - (a.rs5d ?? -999)).forEach((r, k) => { r.rs5dScore = rankToScore(k + 1, list.length); });
    const subAvg = {};
    list.forEach(r => { (subAvg[r.sub] ||= []).push(r.rs1m); });
    const ranked = Object.entries(subAvg).map(([sub, a]) => ({ sub, avg: mean(a) })).sort((a, b) => b.avg - a.avg);
    const scoreBySub = {};
    ranked.forEach((x, k) => { scoreBySub[x.sub] = rankToScore(k + 1, ranked.length); });
    list.forEach(r => { r.industryScore = scoreBySub[r.sub]; });
  });

  rows.forEach(r => {
    r.phase = entryPhase({ pctAboveMa50: r.distMa50, rs1m: r.rs1m, rs5d: r.rs5d });
    const parts = {
      marketScore: 50, // sama buat semua saham → gak ngaruh ke ranking
      sectorScore: r.sectorScore,
      industryScore: r.industryScore,
      rs5dScore: r.rs5dScore,
      rs1mScore: r.rs1mScore,
      volScore: volumeScore(r.volRatio),
      insiderScore: 50,
      earningsScore: 50,
      phase: r.phase
    };
    r.compositeV1 = computeComposite(parts, 1);
    r.compositeV2 = computeComposite(parts, 2);
  });
  return rows;
}
