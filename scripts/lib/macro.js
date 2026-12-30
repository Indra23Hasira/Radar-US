// Makro global dari FRED (Federal Reserve Bank of St. Louis) + Yahoo Finance.
// FRED diambil lewat API resmi (api.stlouisfed.org) kalau secret FRED_API_KEY ada —
// key-nya gratis. Cadangan: endpoint CSV publik (fredgraph.csv) tanpa key; sejak
// Des 2026 endpoint CSV ini sering menggantung/menolak klien otomatis (GitHub Actions).
//
// File ini dipakai bareng (salinan identik) oleh:
//   - Radar US  : scripts/lib/macro.js         → field `macro` di /marketRegime/{date}
//   - Radar IDX : scripts/lib/macro.js         → data/macro.json (dibaca dashboard.html)
// Kalau ubah logika di satu repo, samakan juga di repo satunya.
//
// PENTING: skor makro ini INFORMASI saja, belum ikut composite score / aturan entry.
// Bobotnya heuristik; baru boleh dipakai sebagai filter setelah diuji di backtest.

const FRED_URL = (id, start) => `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}&cosd=${start}`;
const FRED_KEY = (process.env.FRED_API_KEY || "").trim();
const FRED_API_URL = (id, start) => `https://api.stlouisfed.org/fred/series/observations?series_id=${encodeURIComponent(id)}` +
  `&observation_start=${start}&file_type=json&api_key=${encodeURIComponent(FRED_KEY)}`;
const YAHOO_URL = s => `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(s)}?range=3mo&interval=1d`;

function isoDaysAgo(n) {
  return new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
}

async function fetchText(url, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      // batas waktu per percobaan: sumber yang menggantung gagal cepat, bukan makan menit-menit
      const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      lastErr = err;
      await new Promise(r => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw lastErr;
}

// → [{ date: 'YYYY-MM-DD', value: number }] urut lama → baru, nilai kosong/"." dibuang
// start = tanggal awal data (default ±800 hari; cycle.js butuh sejak 1970)
export async function fetchFred(id, start = isoDaysAgo(800)) {
  if (FRED_KEY) {
    try {
      const json = JSON.parse(await fetchText(FRED_API_URL(id, start)));
      const out = [];
      for (const o of json.observations || []) {
        const v = parseFloat(o.value);
        if (o.date && Number.isFinite(v)) out.push({ date: o.date, value: v });
      }
      if (out.length) return out;
      throw new Error("data kosong");
    } catch (err) {
      // pesan error sengaja TANPA URL, supaya API key tidak pernah tercetak di log
      console.warn(`FRED API ${id} gagal (${err.name === "TimeoutError" ? "timeout" : err.message}), coba CSV publik`);
    }
  }
  const text = await fetchText(FRED_URL(id, start));
  const rows = text.trim().split(/\r?\n/).slice(1);
  const out = [];
  for (const line of rows) {
    const [date, raw] = line.split(",");
    const v = parseFloat(raw);
    if (date && Number.isFinite(v)) out.push({ date, value: v });
  }
  if (!out.length) throw new Error(`FRED ${id}: data kosong`);
  return out;
}

// → [{ date, value }] dari close harian Yahoo
export async function fetchYahooCloses(symbol) {
  const json = JSON.parse(await fetchText(YAHOO_URL(symbol)));
  const r = json?.chart?.result?.[0];
  if (!r) throw new Error(`Yahoo ${symbol}: data kosong`);
  const closes = r.indicators?.quote?.[0]?.close || [];
  const out = [];
  r.timestamp.forEach((t, i) => {
    if (closes[i] != null) out.push({ date: new Date(t * 1000).toISOString().slice(0, 10), value: closes[i] });
  });
  if (!out.length) throw new Error(`Yahoo ${symbol}: close kosong`);
  return out;
}

const last = s => (s && s.length ? s[s.length - 1] : null);
// perubahan absolut dalam N observasi terakhir (buat yield/spread, satuan poin persen)
const chgAbs = (s, n) => (s && s.length > n ? s[s.length - 1].value - s[s.length - 1 - n].value : null);
// perubahan % dalam N observasi terakhir (buat harga/indeks)
const chgPct = (s, n) => (s && s.length > n ? (s[s.length - 1].value / s[s.length - 1 - n].value - 1) * 100 : null);
const r2 = v => (v == null ? null : Math.round(v * 100) / 100);

export function curveState(series) {
  const l = last(series);
  if (!l) return null;
  if (l.value < 0) return "inverted";
  // pernah terbalik dalam ±1 tahun terakhir tapi sekarang sudah positif lagi:
  // secara historis justru fase ini yang sering mendahului resesi AS.
  const lastYear = series.slice(-252, -1);
  if (lastYear.some(o => o.value < 0)) return "re-steepening";
  return "normal";
}

export function hyLevel(v) {
  if (v == null) return null;
  if (v < 3.5) return "tenang";
  if (v <= 5) return "normal";
  return "stres";
}

// Hitung skor 0–100 + alasan yang bisa dibaca. 50 = netral.
export function scoreMacro(m) {
  const reasons = [];
  const add = (pts, text) => { if (pts) reasons.push({ pts, text }); };

  // 1) Spread obligasi high yield AS — alarm risk-off paling cepat
  if (m.hy.value != null) {
    if (m.hy.level === "tenang") add(12, `Spread HY ${m.hy.value.toFixed(2)}% rendah: pasar kredit tenang`);
    else if (m.hy.level === "stres") add(-20, `Spread HY ${m.hy.value.toFixed(2)}% tinggi: pasar kredit stres`);
    if (m.hy.chg20 != null && m.hy.chg20 >= 0.5) add(-15, `Spread HY melebar ${m.hy.chg20.toFixed(2)} poin dalam ±1 bulan: risk-off mulai`);
    else if (m.hy.chg20 != null && m.hy.chg20 <= -0.3) add(5, `Spread HY menyempit ${Math.abs(m.hy.chg20).toFixed(2)} poin dalam ±1 bulan`);
  }

  // 2) Kurva yield 10Y−2Y
  if (m.curve.state === "inverted") add(-10, `Kurva yield 10Y−2Y terbalik (${m.curve.t10y2y.toFixed(2)})`);
  else if (m.curve.state === "re-steepening") add(-8, `Kurva yield baru keluar dari terbalik (${m.curve.t10y2y.toFixed(2)}): fase yang dulu sering mendahului resesi`);
  else if (m.curve.state === "normal") add(5, `Kurva yield normal (${m.curve.t10y2y.toFixed(2)})`);

  // 3) Dolar AS (indeks dolar luas FRED, ±1 bulan) — dolar kuat = tekanan ke EM & rupiah
  const d = m.dollar.broadChg20Pct;
  if (d != null) {
    if (d >= 2) add(-15, `Dolar AS menguat ${d.toFixed(1)}% dalam ±1 bulan: tekanan kuat ke pasar berkembang`);
    else if (d >= 1) add(-8, `Dolar AS menguat ${d.toFixed(1)}% dalam ±1 bulan`);
    else if (d <= -2) add(12, `Dolar AS melemah ${Math.abs(d).toFixed(1)}% dalam ±1 bulan: angin segar buat pasar berkembang`);
    else if (d <= -1) add(8, `Dolar AS melemah ${Math.abs(d).toFixed(1)}% dalam ±1 bulan`);
  }

  // 4) Yield US 10Y naik cepat = biaya modal naik, valuasi tertekan
  const y = m.us10y.chg20;
  if (y != null) {
    if (y >= 0.3) add(-10, `Yield US 10Y naik ${(y * 100).toFixed(0)} bps dalam ±1 bulan`);
    else if (y <= -0.3) add(8, `Yield US 10Y turun ${Math.abs(y * 100).toFixed(0)} bps dalam ±1 bulan`);
  }

  // 5) Rupiah (khusus Radar IDX)
  if (m.idr && m.idr.chg20Pct != null) {
    const c = m.idr.chg20Pct;
    if (c >= 2) add(-10, `Rupiah melemah ${c.toFixed(1)}% dalam ±1 bulan (USD/IDR ${Math.round(m.idr.value)})`);
    else if (c <= -1) add(5, `Rupiah menguat ${Math.abs(c).toFixed(1)}% dalam ±1 bulan (USD/IDR ${Math.round(m.idr.value)})`);
  }

  const score = Math.max(0, Math.min(100, 50 + reasons.reduce((a, r) => a + r.pts, 0)));
  const label = score >= 60 ? "support" : score <= 40 ? "caution" : "neutral";
  const labelText = { support: "Makro mendukung", neutral: "Makro netral", caution: "Makro hati-hati" }[label];
  return { score, label, labelText, reasons };
}

// Ambil semua data + hitung. Gagal per seri gak bikin semuanya gagal.
export async function computeMacro({ includeIdr = false } = {}) {
  const errors = [];
  const safe = async (name, fn) => {
    try { return await fn(); } catch (e) { errors.push(`${name}: ${e.message}`); return null; }
  };

  const [t10y2y, t10y3m, dgs10, hy, broad, dff, dxy, idr] = await Promise.all([
    safe("T10Y2Y", () => fetchFred("T10Y2Y")),
    safe("T10Y3M", () => fetchFred("T10Y3M")),
    safe("DGS10", () => fetchFred("DGS10")),
    safe("BAMLH0A0HYM2", () => fetchFred("BAMLH0A0HYM2")),
    safe("DTWEXBGS", () => fetchFred("DTWEXBGS")),
    safe("DFF", () => fetchFred("DFF")),
    safe("DXY", () => fetchYahooCloses("DX-Y.NYB")),
    includeIdr ? safe("USDIDR", () => fetchYahooCloses("IDR=X")) : Promise.resolve(null),
  ]);

  const dxyChg5 = chgPct(dxy, 5);
  const m = {
    curve: {
      t10y2y: r2(last(t10y2y)?.value),
      t10y3m: r2(last(t10y3m)?.value),
      state: curveState(t10y2y),
      date: last(t10y2y)?.date ?? null,
    },
    hy: {
      value: r2(last(hy)?.value),
      chg20: r2(chgAbs(hy, 20)),
      level: hyLevel(last(hy)?.value),
      date: last(hy)?.date ?? null,
    },
    dollar: {
      broad: r2(last(broad)?.value),
      broadChg20Pct: r2(chgPct(broad, 20)),
      broadDate: last(broad)?.date ?? null,
      dxy: r2(last(dxy)?.value),
      dxyChg5Pct: r2(dxyChg5),
      dxyTrend: dxyChg5 == null ? null : dxyChg5 > 0.3 ? "up" : dxyChg5 < -0.3 ? "down" : "sideways",
      dxyDate: last(dxy)?.date ?? null,
    },
    us10y: { value: r2(last(dgs10)?.value), chg20: r2(chgAbs(dgs10, 20)), date: last(dgs10)?.date ?? null },
    fedFunds: r2(last(dff)?.value),
  };
  if (includeIdr) {
    m.idr = { value: r2(last(idr)?.value), chg5Pct: r2(chgPct(idr, 5)), chg20Pct: r2(chgPct(idr, 20)), date: last(idr)?.date ?? null };
  }

  return { asOf: new Date().toISOString(), ...m, ...scoreMacro(m), errors, source: "FRED (St. Louis Fed) + Yahoo Finance" };
}
