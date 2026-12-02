// ============================================================================
// Monte Carlo (bootstrap) dari daftar hasil trade simulasi modal.
//
// Pertanyaan yang dijawab: "kalau urutan untung-rugi yang sama terjadi dengan urutan
// berbeda, seberapa jelek/bagus hasilnya bisa jadi?" Satu kurva modal itu cuma SATU
// kemungkinan; ini kasih rentangnya (return, turun terdalam, beruntun rugi).
//
// Cara kerja:
//   - tiap trade memakai 1/slots dari modal → modal *= 1 + pct/100/slots
//   - urutan trade diacak dengan BLOCK bootstrap (blok = `slots` trade berurutan),
//     karena trade yang dibeli berbarengan cenderung naik/turun bareng. Acak satu-satu
//     bikin drawdown kelihatan lebih ringan dari aslinya.
//   - RNG pakai seed tetap → angka gak berubah tiap halaman dibuka.
//
// Salinan fungsi yang sama ada di Radar IDX (dashboard.html, function monteCarloTrades).
// Kalau logika diubah, samakan juga di sana.
// ============================================================================

export function monteCarloTrades(pcts, { slots = 1, horizon = null, nSims = 2000, seed = 12345 } = {}) {
  const xs = (pcts || []).filter(v => v != null && isFinite(v));
  const n = xs.length;
  if (n < 10) return null;
  const H = Math.max(1, Math.round(horizon || n));
  const L = Math.max(2, Math.min(slots, Math.floor(n / 3) || 1));

  let s = seed >>> 0; // mulberry32
  const rand = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

  const path = seq => {
    let eq = 1, peak = 1, mdd = 0, streak = 0, maxStreak = 0;
    for (const p of seq) {
      eq *= 1 + p / 100 / slots;
      if (eq > peak) peak = eq;
      mdd = Math.min(mdd, eq / peak - 1);
      streak = p <= 0 ? streak + 1 : 0;
      if (streak > maxStreak) maxStreak = streak;
    }
    return { ret: (eq - 1) * 100, mdd: mdd * 100, streak: maxStreak };
  };

  const rets = [], mdds = [], streaks = [];
  for (let k = 0; k < nSims; k++) {
    const seq = [];
    while (seq.length < H) {
      const start = Math.floor(rand() * n);
      for (let j = 0; j < L && seq.length < H; j++) seq.push(xs[(start + j) % n]);
    }
    const r = path(seq);
    rets.push(r.ret); mdds.push(r.mdd); streaks.push(r.streak);
  }
  const sorted = a => a.slice().sort((x, y) => x - y);
  const q = (a, p) => a[Math.min(a.length - 1, Math.max(0, Math.floor(p * (a.length - 1))))];
  const R = sorted(rets), D = sorted(mdds), S = sorted(streaks);
  const r2 = v => Math.round(v * 100) / 100;

  // hasil asli (urutan sebenarnya, model yang sama) — buat lihat posisinya di sebaran
  const actual = H === n ? path(xs) : null;
  const rankOf = v => Math.round((R.filter(x => x <= v + 1e-9).length / R.length) * 100);

  return {
    n, horizon: H, block: L, sims: nSims, slots,
    ret: { p5: r2(q(R, 0.05)), p25: r2(q(R, 0.25)), p50: r2(q(R, 0.5)), p75: r2(q(R, 0.75)), p95: r2(q(R, 0.95)) },
    mdd: { p50: r2(q(D, 0.5)), p5: r2(q(D, 0.05)) }, // p5 = 5% skenario terburuk
    streak: { p50: q(S, 0.5), p95: q(S, 0.95) },
    probLoss: Math.round((R.filter(x => x < 0).length / R.length) * 100),
    probDD10: Math.round((D.filter(x => x <= -10).length / D.length) * 100),
    probDD20: Math.round((D.filter(x => x <= -20).length / D.length) * 100),
    actual: actual ? { ret: r2(actual.ret), mdd: r2(actual.mdd), rank: rankOf(actual.ret) } : null
  };
}
