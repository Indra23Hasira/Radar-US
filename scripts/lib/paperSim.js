// ============================================================================
// Simulasi modal (paper trading) - dipakai actionSim.js untuk versi LIVE dan SIMULASI MUNDUR.
//
// Aturan:
//   - sinyal dibaca di close hari H (hasil scan), beli di harga OPEN hari H+1
//   - jual di TP (+tp%) atau SL (sl%), atau di close hari ke-`hold` (hari beli = hari ke-1),
//     mana yang duluan
//   - kalau harga open udah lompat lewat TP/SL (gap), jual di harga open itu
//   - kalau di hari yang sama low nyentuh SL DAN high nyentuh TP, dianggap kena SL dulu (konservatif)
//   - biaya `fee`% dipotong tiap beli & tiap jual
//   - modal compounding: untung/rugi langsung ngubah besar beli berikutnya
//   - saham pecahan (fractional) boleh, jadi modal kecil tetap bisa beli saham mahal
//
// Mode siklus:
//   "siklus"   - modal dibagi rata ke nPos saham, beli lagi baru setelah SEMUA posisi ditutup
//   "bergilir" - tiap slot (1/nPos dari total modal) jalan sendiri; begitu satu slot ditutup,
//                besoknya langsung beli saham terbaik berikutnya yang belum dipegang
// ============================================================================

const r2 = n => (n == null || !isFinite(n) ? null : Number(n.toFixed(2)));
const r4 = n => (n == null || !isFinite(n) ? null : Number(n.toFixed(4)));

export const VARIANTS = [
  { key: "2-siklus", nPos: 2, mode: "siklus" },
  { key: "2-bergilir", nPos: 2, mode: "bergilir" },
  { key: "4-siklus", nPos: 4, mode: "siklus" },
  { key: "4-bergilir", nPos: 4, mode: "bergilir" }
];

export const DEFAULT_CFG = { capital: 1000, tp: 5, sl: -8, hold: 5, fee: 0.1 };

/**
 * @param cal       array tanggal "YYYY-MM-DD" (kalender trading)
 * @param series    { TICKER: { open, high, low, close } } array sejajar dengan cal
 * @param startIdx  index mulai (modal awal dihitung di close hari ini, sinyal pertama juga hari ini)
 * @param endIdx    index terakhir
 * @param signalsAt (i) => array ticker urut terbaik dulu, atau null kalau gak ada scan hari itu
 * @param variant   { nPos, mode }
 * @param cfg       { capital, tp, sl, hold, fee }
 */
export function simulate({ cal, series, startIdx, endIdx, signalsAt, variant, cfg = DEFAULT_CFG }) {
  const { nPos, mode } = variant;
  const fee = cfg.fee / 100;
  let cash = cfg.capital;
  let positions = [];
  let pending = [];
  const trades = [];
  const equity = [];
  let skipped = 0;

  const markValue = d => positions.reduce((s, p) => {
    const c = series[p.ticker].close[d];
    if (c > 0) p.last = c;
    return s + p.shares * p.last;
  }, 0);

  for (let d = startIdx; d <= endIdx; d++) {
    // 1) eksekusi rencana beli di harga open hari ini
    for (const p of pending) {
      const px = series[p.ticker]?.open[d];
      if (!(px > 0) || p.alloc <= 0) { skipped++; continue; } // gak ada harga → batal, uang tetap cash
      cash -= p.alloc;
      positions.push({
        ticker: p.ticker,
        entryIdx: d,
        entryPx: px,
        alloc: p.alloc,
        shares: (p.alloc * (1 - fee)) / px,
        tpPx: px * (1 + cfg.tp / 100),
        slPx: px * (1 + cfg.sl / 100),
        last: px
      });
    }
    pending = [];

    // 2) cek TP / SL / batas hari
    const still = [];
    for (const p of positions) {
      const s = series[p.ticker];
      const o = s.open[d], h = s.high[d], l = s.low[d], c = s.close[d];
      const dayNo = d - p.entryIdx + 1;
      let exitPx = null, why = null;
      if (d > p.entryIdx && o > 0) {
        if (o <= p.slPx) { exitPx = o; why = "SL"; }
        else if (o >= p.tpPx) { exitPx = o; why = "TP"; }
      }
      if (exitPx == null && l > 0 && l <= p.slPx) { exitPx = p.slPx; why = "SL"; }
      if (exitPx == null && h > 0 && h >= p.tpPx) { exitPx = p.tpPx; why = "TP"; }
      if (exitPx == null && dayNo >= cfg.hold && c > 0) { exitPx = c; why = "5H"; }

      if (exitPx == null) { still.push(p); continue; }
      const proceeds = p.shares * exitPx * (1 - fee);
      cash += proceeds;
      trades.push({
        t: p.ticker,
        ed: cal[p.entryIdx], ep: r2(p.entryPx),
        xd: cal[d], xp: r2(exitPx),
        why,
        days: dayNo,
        pct: r2((proceeds / p.alloc - 1) * 100),
        pnl: r2(proceeds - p.alloc)
      });
    }
    positions = still;

    // 3) nilai modal di close hari ini
    const total = cash + markValue(d);
    equity.push(r2(total));

    // 4) sinyal di close hari ini → rencana beli besok
    const free = mode === "siklus" ? (positions.length === 0 ? nPos : 0) : nPos - positions.length;
    if (free > 0) {
      const list = signalsAt(d);
      if (list && list.length) {
        const held = new Set(positions.map(p => p.ticker));
        const picks = list.filter(t => !held.has(t) && series[t]?.close[d] > 0).slice(0, free);
        let cashLeft = cash;
        for (const t of picks) {
          const alloc = mode === "siklus" ? cash / nPos : Math.min(cashLeft, total / nPos);
          cashLeft -= alloc;
          pending.push({ ticker: t, alloc });
        }
      }
    }
  }

  // ---------- ringkasan ----------
  const final = equity.length ? equity[equity.length - 1] : cfg.capital;
  let peak = -Infinity, maxDD = 0;
  equity.forEach(v => { peak = Math.max(peak, v); maxDD = Math.min(maxDD, (v / peak - 1) * 100); });
  const wins = trades.filter(t => t.pnl > 0);
  const count = why => trades.filter(t => t.why === why).length;
  const stats = {
    final: r2(final),
    returnPct: r2((final / cfg.capital - 1) * 100),
    maxDrawdown: r2(maxDD),
    trades: trades.length,
    winRate: trades.length ? Math.round((wins.length / trades.length) * 100) : null,
    avgTradePct: trades.length ? r2(trades.reduce((s, t) => s + t.pct, 0) / trades.length) : null,
    exits: { TP: count("TP"), SL: count("SL"), "5H": count("5H") },
    best: trades.length ? trades.reduce((a, b) => (b.pct > a.pct ? b : a)) : null,
    worst: trades.length ? trades.reduce((a, b) => (b.pct < a.pct ? b : a)) : null,
    skipped
  };

  const last = endIdx;
  const open = positions.map(p => ({
    t: p.ticker,
    ed: cal[p.entryIdx], ep: r2(p.entryPx),
    tp: r2(p.tpPx), sl: r2(p.slPx),
    day: last - p.entryIdx + 1,
    last: r2(p.last),
    alloc: r2(p.alloc),
    value: r2(p.shares * p.last),
    pct: r2((p.shares * p.last * (1 - fee) / p.alloc - 1) * 100), // kalau dijual sekarang, setelah biaya
    shares: r4(p.shares)
  }));
  const plan = pending.map(p => ({ t: p.ticker, alloc: r2(p.alloc), refPx: r2(series[p.ticker].close[last]) }));

  return { equity, trades, open, plan, cash: r2(cash), stats };
}

// Kurva SPY beli-tahan dengan modal yang sama, buat pembanding
export function spyCurve(spy, startIdx, endIdx, capital) {
  const base = spy.close[startIdx];
  const out = [];
  let last = base;
  for (let d = startIdx; d <= endIdx; d++) {
    if (spy.close[d] > 0) last = spy.close[d];
    out.push(r2((capital * last) / base));
  }
  return out;
}
