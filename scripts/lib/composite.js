import { clamp } from "./yahoo.js";

// ============================================================================
// Formula composite score - SATU tempat, dipakai bareng oleh:
//   - stockScan.js        (scan harian, live)
//   - historyTest.js      (uji historis, rekonstruksi dari histori harga)
// Biar yang diuji di histori = persis yang jalan di scan harian.
//
// Versi formula:
//   v1 (Agu–Nov 2026): formula awal.
//   v2 (Des 2026), dari backtest live Agu–Nov 2026 + uji historis 4 tahun (historyTest.js):
//     - Saham Below MA50 skornya dikali 0.7 (praktis keluar dari top 20): di top 20 live selalu
//       jadi kelompok paling jelek di semua checkpoint sejak Sep 2026; di uji historis netral
//       sampai sedikit negatif, jadi gak ada ruginya.
//     - Earnings/revisi dinetralkan (skor 50): live terbalik tajam (6 periode, 1 musim laporan
//       di pasar koreksi). Gak bisa diuji historis (gak ada data revisi gratis), jadi dinetralkan
//       dulu, BUKAN dibalik. Data mentahnya tetap disimpan di `components` & diuji backtest mingguan.
//     - Volume TETAP dipakai. Live 3 bulan sempat terbalik, tapi di uji historis 200 periode
//       mingguan (2022-2026) volume justru sedikit membantu, dan menetralkannya bikin top 20 lebih jelek.
// ============================================================================

export const FORMULA_VERSION = 2;
export const BELOW_MA50_FACTOR = 0.7;
export const EXTENDED_FACTOR = 0.85;

export function volumeScore(ratio) {
  if (ratio == null) return 50;
  if (ratio >= 2) return 100;
  if (ratio >= 1.5) return 80;
  if (ratio >= 1) return 60;
  if (ratio >= 0.7) return 45;
  return 30;
}

export function rankToScore(rank, total) {
  if (total <= 1) return 100;
  return Math.round(100 - ((rank - 1) * 100) / (total - 1));
}

// Klasifikasi fase - label info, tapi Below MA50 juga kena penalti di formula v2
export function entryPhase({ pctAboveMa50, rs1m, rs5d }) {
  if (pctAboveMa50 == null) return "n/a";
  if (pctAboveMa50 < 0) return "belowMa50";
  if (rs1m > 40 || pctAboveMa50 > 20) return "extended";
  // "early" = bener2 deket MA50 (baru breakout) DAN momentum 5 hari nyata
  if (pctAboveMa50 <= 5 && (rs5d ?? 0) > 1) return "early";
  return "building";
}

// semua skor 0-100; yang kosong dianggap netral 50
export function computeComposite(c, version = FORMULA_VERSION) {
  const v = x => (x == null || !isFinite(x) ? 50 : x);
  const vol = v(c.volScore);
  const earnings = version >= 2 ? 50 : v(c.earningsScore);

  const stockScore = Math.round(
    v(c.rs5dScore) * 0.25 +
    v(c.rs1mScore) * 0.10 +
    vol * 0.20 +
    v(c.insiderScore) * 0.25 +
    earnings * 0.20
  );
  let composite = clamp(Math.round(
    v(c.marketScore) * 0.15 + v(c.sectorScore) * 0.25 + v(c.industryScore) * 0.15 + stockScore * 0.45
  ));

  // udah "extended" (naik >40% sebulan / >20% di atas MA50) didorong turun - biar gak nyuruh chasing
  if (c.phase === "extended") composite = Math.round(composite * EXTENDED_FACTOR);
  if (version >= 2 && c.phase === "belowMa50") composite = Math.round(composite * BELOW_MA50_FACTOR);
  return composite;
}
