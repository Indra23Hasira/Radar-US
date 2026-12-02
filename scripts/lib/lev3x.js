// ============================================================================
// ETF 3x (TECL & SOXL) — swing singkat "beli saat indeks turun", modal $1.000
//
// Kenapa begini (uji 2 Des 2026, histori sejak 2008/2010):
//   - day trade (beli open, jual close, TP/SL) RUGI di semua varian: hampir semua
//     kenaikan ETF 3x terjadi semalam (SOXL: open→close −18,9%/thn, close→open +58,9%/thn)
//   - TECS & SOXS (versi 3x turun) rugi di semua skema → tidak ditradingkan
//   - swing 5–10 hari setelah indeks turun = satu-satunya yang positif
//
// Aturan (dipilih dari 18 kombinasi lewat walk-forward tahunan):
//   sinyal  : indeks asli (XLK / SOXX) turun ≥ dip% dalam 5 hari bursa (dibaca di close)
//   beli    : open hari bursa berikutnya, lembar utuh, semua kas
//   jual    : TP / SL (kalau dipakai) atau close hari ke-`hold` (hari beli = hari ke-1)
//             gap di open melewati TP/SL → jual di open; TP & SL di hari sama → SL dulu
//   biaya   : komisi IBKR Pro Fixed $0,005/lembar, min $1, maks 1% nilai order
//             (sama dengan Radar-DayTrade lib/markets.js orderFee) + selisih harga 0,02%/sisi
// ============================================================================

export const LEV_ETFS = [
  { key: "TECL", underlying: "XLK", name: "Direxion Daily Technology Bull 3X", isi: "3x harian sektor teknologi AS (S&P Technology Select Sector)" },
  { key: "SOXL", underlying: "SOXX", name: "Direxion Daily Semiconductor Bull 3X", isi: "3x harian indeks semikonduktor" }
];
export const CAPITAL = 1000;
export const FEES = { perShare: 0.005, minOrder: 1, maxPct: 1 };
export const SLIP = 0.0002;
export const LIVE_START = "2026-12-03";
export const MIN_TRAIN_YEARS = 3;

export const RULES = [];
for (const dip of [3, 5, 7]) for (const hold of [5, 10]) for (const [tp, sl] of [[0, 0], [15, 10], [20, 15]])
  RULES.push({ id: `d${dip}h${hold}${tp ? `t${tp}s${sl}` : ""}`, dip, hold, tp, sl });
export const ruleLabel = r => `indeks turun ≥${r.dip}% (5 hari) · tahan ${r.hold} hari${r.tp ? ` · TP +${r.tp}% / SL −${r.sl}%` : " · tanpa TP/SL"}`;

// komisi IBKR Pro Fixed — persis Radar-DayTrade orderFee (buyPct/sellPct US = 0)
export function ibkrFee(price, shares) {
  if (!(shares > 0)) return 0;
  const value = price * shares;
  let c = FEES.perShare * shares;
  c = Math.max(c, FEES.minOrder);
  c = Math.min(c, (value * FEES.maxPct) / 100);
  return c;
}

const r2 = n => (n == null || !isFinite(n) ? null : Number(n.toFixed(2)));
const r4 = n => (n == null || !isFinite(n) ? null : Number(n.toFixed(4)));

// histori harian penuh (period1=0 → Yahoo kirim harian; range=max diam-diam bulanan)
export async function fetchFull(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=0&period2=${Math.floor(Date.now() / 1000)}&interval=1d`;
  let last;
  for (let k = 0; k < 3; k++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const r = (await res.json()).chart?.result?.[0];
      const q = r.indicators.quote[0];
      return r.timestamp.map((t, i) => ({ t, d: new Date(t * 1000).toISOString().slice(0, 10), o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i] }))
        .filter(b => b.c > 0 && b.o > 0 && b.h > 0 && b.l > 0);
    } catch (e) { last = e; await new Promise(r => setTimeout(r, 1500 * (k + 1))); }
  }
  throw new Error(`Yahoo ${symbol}: ${last?.message}`);
}

// sejajarkan ETF & indeks; buang bar hari ini kalau pasar belum tutup (bar Yahoo = jam buka 9:30 ET)
export function align(etf, und, minBarAgeHours = 6.6) {
  const now = Date.now() / 1000;
  const um = new Map(und.map(b => [b.d, b]));
  const bars = etf.filter(b => um.has(b.d) && now - b.t >= minBarAgeHours * 3600);
  return { bars, uc: bars.map(b => um.get(b.d).c) };
}

const r5 = (uc, i) => (i >= 5 && uc[i - 5] > 0 ? (uc[i] / uc[i - 5] - 1) * 100 : null);

/**
 * Simulasi akun $1.000 dari index `from` s/d `to`. ruleAt(i) → aturan yang berlaku untuk sinyal di hari i
 * (dan aturan itu yang dipakai sampai posisi ditutup).
 */
export function simulate({ bars, uc, from, to, ruleAt, capital = CAPITAL }) {
  let cash = capital, pos = null, pending = null;
  const trades = [], equity = [];
  let inMkt = 0;
  for (let i = from; i <= to; i++) {
    const b = bars[i];
    // 1) eksekusi beli di open
    if (pending && !pos) {
      const px = b.o * (1 + SLIP);
      let sh = Math.floor(cash / px);
      while (sh > 0 && sh * px + ibkrFee(px, sh) > cash) sh--;
      if (sh > 0) {
        const fee = ibkrFee(px, sh);
        cash -= sh * px + fee;
        const R = pending.rule;
        pos = { entryIdx: i, entryPx: px, shares: sh, buyFee: fee, rule: R, sigDate: pending.sigDate,
          tpPx: R.tp ? px * (1 + R.tp / 100) : null, slPx: R.sl ? px * (1 - R.sl / 100) : null };
      }
      pending = null;
    }
    // 2) cek keluar
    if (pos) {
      const dayNo = i - pos.entryIdx + 1;
      let x = null, why = null;
      if (i > pos.entryIdx) {
        if (pos.slPx && b.o <= pos.slPx) { x = b.o; why = "SL"; }
        else if (pos.tpPx && b.o >= pos.tpPx) { x = b.o; why = "TP"; }
      }
      if (x == null && pos.slPx && b.l <= pos.slPx) { x = pos.slPx; why = "SL"; }
      if (x == null && pos.tpPx && b.h >= pos.tpPx) { x = pos.tpPx; why = "TP"; }
      if (x == null && dayNo >= pos.rule.hold) { x = b.c; why = "Waktu"; }
      if (x != null) {
        const px = x * (1 - SLIP), fee = ibkrFee(px, pos.shares);
        const proceeds = pos.shares * px - fee, cost = pos.shares * pos.entryPx + pos.buyFee;
        cash += proceeds;
        trades.push({ sd: pos.sigDate, ed: bars[pos.entryIdx].d, ep: r2(pos.entryPx), xd: b.d, xp: r2(px), sh: pos.shares,
          fee: r2(pos.buyFee + fee), why, days: dayNo, pct: r2((proceeds / cost - 1) * 100), pnl: r2(proceeds - cost), rule: pos.rule.id });
        pos = null;
      }
    }
    // 3) nilai akun di close
    if (pos) inMkt++;
    equity.push(r2(cash + (pos ? pos.shares * b.c : 0)));
    // 4) sinyal di close → beli besok
    if (!pos && !pending && i < to + 1) {
      const R = ruleAt(i);
      const ch = r5(uc, i);
      if (R && ch != null && ch <= -R.dip) pending = { rule: R, sigDate: b.d };
    }
  }
  const last = bars[to];
  const open = pos ? {
    ed: bars[pos.entryIdx].d, ep: r2(pos.entryPx), sh: pos.shares, rule: pos.rule.id, day: to - pos.entryIdx + 1, hold: pos.rule.hold,
    tp: r2(pos.tpPx), sl: r2(pos.slPx), last: r2(last.c),
    pct: r2(((pos.shares * last.c * (1 - SLIP) - ibkrFee(last.c, pos.shares)) / (pos.shares * pos.entryPx + pos.buyFee) - 1) * 100)
  } : null;
  return { equity, trades, open, pending: pending ? { sigDate: pending.sigDate, rule: pending.rule.id } : null, cash: r2(cash),
    exposure: equity.length ? Math.round((inMkt / equity.length) * 100) : 0 };
}

export function statsOf(equity, trades, capital = CAPITAL) {
  const final = equity.length ? equity[equity.length - 1] : capital;
  let pk = -Infinity, mdd = 0;
  equity.forEach(v => { pk = Math.max(pk, v); mdd = Math.min(mdd, v / pk - 1); });
  const yrs = equity.length / 252;
  const wins = trades.filter(t => t.pnl > 0);
  const exits = { TP: 0, SL: 0, Waktu: 0 };
  trades.forEach(t => { exits[t.why] = (exits[t.why] || 0) + 1; });
  return {
    final: r2(final), returnPct: r2((final / capital - 1) * 100),
    cagr: yrs >= 1 ? r2((Math.pow(final / capital, 1 / yrs) - 1) * 100) : null,
    maxDD: r2(mdd * 100), trades: trades.length,
    winRate: trades.length ? Math.round((wins.length / trades.length) * 100) : null,
    avgPct: trades.length ? r2(trades.reduce((a, t) => a + t.pct, 0) / trades.length) : null,
    fees: r2(trades.reduce((a, t) => a + t.fee, 0)),
    exposure: null, exits
  };
}

// beli-tahan dengan $1.000 (1x beli di open hari pertama, nilai di close), komisi IBKR
export function buyHold(bars, closeOf, from, to) {
  const px = (closeOf ? closeOf(from, "o") : bars[from].o) * (1 + SLIP);
  let sh = Math.floor(CAPITAL / px);
  while (sh > 0 && sh * px + ibkrFee(px, sh) > CAPITAL) sh--;
  const cash = CAPITAL - sh * px - ibkrFee(px, sh);
  const eq = [];
  for (let i = from; i <= to; i++) eq.push(r2(cash + sh * (closeOf ? closeOf(i, "c") : bars[i].c)));
  return eq;
}

// skor pemilihan aturan = nilai akhir akun (majemuk → otomatis menghukum drawdown besar)
function pickRule(bars, uc, endIdx) {
  let best = null;
  for (const R of RULES) {
    const s = simulate({ bars, uc, from: 5, to: endIdx, ruleAt: () => R });
    const v = s.equity[s.equity.length - 1];
    if (!best || v > best.v) best = { R, v };
  }
  return best.R;
}

/** semua hasil untuk 1 ETF */
export function analyze({ bars, uc, undBars }) {
  const n = bars.length, last = n - 1;
  const years = [...new Set(bars.map(b => b.d.slice(0, 4)))];
  const firstYear = Number(years[0]);
  // aturan per tahun: dipilih dari data SEBELUM 1 Jan tahun itu
  const ruleByYear = {};
  for (const y of years.map(Number)) {
    if (y < firstYear + MIN_TRAIN_YEARS) continue;
    const endIdx = bars.findIndex(b => b.d >= `${y}-01-01`) - 1;
    if (endIdx > 300) ruleByYear[y] = pickRule(bars, uc, endIdx);
  }
  const ruleAt = i => ruleByYear[Number(bars[i].d.slice(0, 4))] || null;
  const wfFrom = bars.findIndex(b => ruleByYear[Number(b.d.slice(0, 4))]);

  // 1) BACKTEST jujur (walk-forward), $1.000
  const wf = simulate({ bars, uc, from: wfFrom, to: last, ruleAt });
  const wfStats = { ...statsOf(wf.equity, wf.trades), exposure: wf.exposure };
  const bh = buyHold(bars, null, wfFrom, last);
  const um = new Map(undBars.map(b => [b.d, b]));
  const und = buyHold(bars, (i, k) => um.get(bars[i].d)[k], wfFrom, last);

  // 2) LIVE sejak LIVE_START, $1.000, aturan sama (walk-forward tahunan)
  const liveFrom = bars.findIndex(b => b.d >= LIVE_START);
  const live = liveFrom >= 0 ? simulate({ bars, uc, from: liveFrom, to: last, ruleAt }) : null;

  // 3) tabel 18 aturan, seluruh periode (in-sample, transparansi)
  const grid = RULES.map(R => {
    const s = simulate({ bars, uc, from: wfFrom, to: last, ruleAt: () => R });
    return { id: R.id, label: ruleLabel(R), ...statsOf(s.equity, s.trades) };
  }).sort((a, b) => b.final - a.final);

  // 4) aturan aktif & sinyal hari ini
  const curRule = ruleAt(last) || ruleByYear[Math.max(...Object.keys(ruleByYear).map(Number))];
  const chg5 = r5(uc, last);
  return {
    from: bars[0].d, lastDate: bars[last].d, lastClose: r2(bars[last].c), undClose: r2(uc[last]), chg5: r2(chg5),
    rule: { ...curRule, label: ruleLabel(curRule) },
    ruleByYear: Object.entries(ruleByYear).map(([y, R]) => ({ year: Number(y), id: R.id, label: ruleLabel(R) })),
    wf: { from: bars[wfFrom].d, stats: wfStats, bh: statsOf(bh, []), und: statsOf(und, []),
      dates: bars.slice(wfFrom).map(b => b.d), equity: wf.equity, bhEq: bh, undEq: und,
      trades: wf.trades.slice().reverse(), open: wf.open, pending: wf.pending, pcts: wf.trades.map(t => t.pct),
      tradesPerYear: r2(wf.trades.length / (wf.equity.length / 252)) },
    live: live ? { from: bars[liveFrom].d, stats: { ...statsOf(live.equity, live.trades), exposure: live.exposure }, dates: bars.slice(liveFrom).map(b => b.d),
      equity: live.equity, trades: live.trades.slice().reverse(), open: live.open, pending: live.pending, cash: live.cash,
      bhEq: buyHold(bars, null, liveFrom, last) } : { from: LIVE_START, stats: null, dates: [], equity: [], trades: [], open: null, pending: null, cash: CAPITAL },
    grid
  };
}
