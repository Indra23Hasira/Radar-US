import admin from "firebase-admin";

// ============================================================================
// TAB ETF - data mentah harga + dividen ETF jangka panjang (hasil ke /etf/latest)
//
// Yang disimpan cuma data mentah (harga close harian + dividen per tanggal).
// Semua hitungan (return setelah pajak dividen, volatilitas, drawdown, simulasi DCA)
// dikerjakan di dashboard, biar pilihan pajak dividen & periode bisa diganti langsung.
//
// Harga `close` dari Yahoo chart API = sudah disesuaikan split, BELUM termasuk dividen.
// Jadi total return dihitung sendiri: dividen ditambahkan di tanggal ex-dividen,
// dipotong pajak sesuai pilihan di dashboard.
// ============================================================================


// Expense ratio = data statis (cek per pertengahan 2026, sumber factsheet / Vanguard / JPMorgan / iShares).
// `hold` = di mana Indra pegang ETF ini (cuma label info di dashboard).
export const ETFS = [
  { key: "VTI", yahoo: "VTI", name: "Vanguard Total Stock Market", isi: "Seluruh pasar saham AS (~3.500 saham, besar-kecil)", er: 0.03, domicile: "AS", dist: "Dividen tunai kuartalan", hold: "DCA di Pluang" },
  { key: "VEA", yahoo: "VEA", name: "Vanguard FTSE Developed Markets", isi: "Negara maju di luar AS (Eropa, Jepang, Kanada, Australia)", er: 0.03, domicile: "AS", dist: "Dividen tunai kuartalan", hold: "DCA di Pluang" },
  { key: "VWO", yahoo: "VWO", name: "Vanguard FTSE Emerging Markets", isi: "Negara berkembang (China, India, Taiwan, Brasil, termasuk Indonesia)", er: 0.06, domicile: "AS", dist: "Dividen tunai kuartalan", hold: "DCA di Pluang" },
  { key: "VT", yahoo: "VT", name: "Vanguard Total World Stock", isi: "Seluruh dunia dalam 1 ETF (≈ VTI + VEA + VWO, porsi ±60/30/10)", er: 0.06, domicile: "AS", dist: "Dividen tunai kuartalan", hold: "IBKR (sekali beli)" },
  { key: "JEPQ", yahoo: "JEPQ", name: "JPMorgan Nasdaq Equity Premium Income", isi: "Saham Nasdaq-100 + jual opsi call → dividen besar bulanan, tapi naiknya dibatasi", er: 0.35, domicile: "AS", dist: "Dividen tunai bulanan (besar)", hold: "GoTrade (DRIP)" },
  { key: "CSPX", yahoo: "CSPX.L", name: "iShares Core S&P 500 UCITS (Acc)", isi: "500 saham besar AS (S&P 500), versi Irlandia", er: 0.07, domicile: "Irlandia", dist: "Akumulasi (dividen otomatis diinvestasikan, pajak 15% di level fund)", hold: null },
  { key: "VUAA", yahoo: "VUAA.L", name: "Vanguard S&P 500 UCITS (Acc)", isi: "500 saham besar AS (S&P 500), versi Irlandia", er: 0.07, domicile: "Irlandia", dist: "Akumulasi (dividen otomatis diinvestasikan, pajak 15% di level fund)", hold: null },
  { key: "VOO", yahoo: "VOO", name: "Vanguard S&P 500 (pembanding)", isi: "500 saham besar AS (S&P 500), versi AS - pembanding langsung CSPX/VUAA", er: 0.03, domicile: "AS", dist: "Dividen tunai kuartalan", hold: null }
];

export async function fetchEtf(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=10y&interval=1d&events=div`;
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!res.ok) throw new Error(`Yahoo ${symbol}: ${res.status}`);
  const r = (await res.json()).chart?.result?.[0];
  if (!r?.timestamp) throw new Error(`Data kosong ${symbol}`);
  const close = r.indicators.quote[0].close;
  const days = [], closes = [];
  r.timestamp.forEach((t, i) => {
    if (close[i] == null) return;
    days.push(Math.floor(t / 86400));             // hari sejak 1970 (hemat tempat)
    closes.push(Number(close[i].toPrecision(6)));
  });
  const divs = Object.values(r.events?.dividends || {})
    .map(d => [Math.floor(d.date / 86400), Number(d.amount.toPrecision(6))])
    .sort((a, b) => a[0] - b[0]);
  return { currency: r.meta?.currency || "USD", exchange: r.meta?.exchangeName || "", d: days, c: closes, div: divs.flat() };
}

async function main() {
  if (!admin.apps.length) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY);
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
  }
  const db = admin.firestore();
  const out = {};
  for (const e of ETFS) {
    try {
      const data = await fetchEtf(e.yahoo);
      // deret harga disimpan sebagai 1 string JSON: array angka ribuan elemen bikin Firestore
      // nolak dokumen ("too many index entries"), string cuma dihitung 1 entri index
      const { d, c, div, ...meta } = data;
      out[e.key] = { ...e, ...meta, series: JSON.stringify({ d, c, div }) };
      console.log(`${e.key.padEnd(5)} ${data.d.length} hari, ${data.div.length / 2} dividen, ${data.currency} ${data.exchange}`);
    } catch (err) {
      console.error(`${e.key} gagal:`, err.message);
    }
    await new Promise(r => setTimeout(r, 300));
  }
  if (!Object.keys(out).length) throw new Error("Semua ETF gagal diambil");
  await db.collection("etf").doc("latest").set({
    generatedAt: admin.firestore.FieldValue.serverTimestamp(),
    order: ETFS.map(e => e.key).filter(k => out[k]),
    etfs: out
  });
  console.log("Tersimpan ke /etf/latest");
}

// jalan cuma kalau dipanggil langsung (`node etfScan.js`), bukan waktu di-import
if (process.argv[1]?.endsWith("etfScan.js")) {
  main().catch(err => {
    console.error("ETF scan gagal:", err);
    process.exit(1);
  });
}
