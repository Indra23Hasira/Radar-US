// ============================================================================
// FORMULA v3 — "koreksi dalam tren kuat" (MODE BAYANGAN sejak 2 Des 2026)
//
// 1. saring: momentum 12–1 bulan (return 12 bulan, tanpa 1 bulan terakhir) di
//    SEPERTIGA teratas universe → saham dengan tren jangka menengah paling kuat
// 2. urut: return 5 hari paling TURUN dulu → beli saat koreksi pendek, bukan saat sudah lari
//
// Dasar: dua pola yang terdokumentasi lama di riset (momentum 12–1 bulan, pembalikan
// jangka pendek), sama dengan logika "belum lari" di Radar IDX. Diuji 2 Des 2026:
// top 20 tahan 5 hari, periode uji Des 2023–Nov 2026 edge +0,57%/minggu (t 2,15),
// positif tiap tahun 2022–2026; composite v2 di periode sama +0,11% (t 0,64).
// Catatan: ±10 variasi diuji hari itu & universe = S&P 500 saat ini (bias bertahan
// hidup) → belum dipakai untuk ranking utama sampai lolos uji live (±12 minggu).
// ============================================================================

export const V3_LABEL = "v3 · koreksi dalam tren kuat";
export const V3_MOM_FRACTION = 1 / 3;

// momentum 12–1 bulan dari deret close (index terakhir = hari ini), % atau null
export function mom12_1FromCloses(closes) {
  const n = closes.length;
  if (n < 253) return null;
  const a = closes[n - 22], b = closes[n - 253];
  return a > 0 && b > 0 ? (a / b - 1) * 100 : null;
}

// list → urutan v3 (terbaik dulu); yang di luar sepertiga momentum teratas dibuang.
// get(x) harus mengembalikan { mom12_1, rs5d } (angka).
export function pullbackOrder(list, get = x => x) {
  const ok = list.filter(x => { const r = get(x); return r && r.mom12_1 != null && isFinite(r.mom12_1) && r.rs5d != null && isFinite(r.rs5d); });
  const byMom = [...ok].sort((a, b) => get(b).mom12_1 - get(a).mom12_1);
  return byMom.slice(0, Math.floor(byMom.length * V3_MOM_FRACTION)).sort((a, b) => get(a).rs5d - get(b).rs5d);
}
