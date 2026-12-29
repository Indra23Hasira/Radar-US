import { LEV_ETFS, RULES, CAPITAL, FEES, SLIP, LIVE_START, fetchFull, align, analyze } from "./lib/lev3x.js";
import { monteCarloTrades } from "./lib/monteCarlo.js";
import { lev3xEvents, lev3xStatus, sendTelegram } from "./lib/lev3xNotify.js";

// ============================================================================
// TAB ETF 3x — jalan tiap hari bursa setelah pasar AS tutup (workflow lev3x.yml)
//   node lev3x.js          → hitung & simpan ke Firestore /lev3x/latest
//   node lev3x.js --local  → cetak saja (tanpa Firebase), pesan Telegram cuma dicetak
//   node lev3x.js --test-telegram → plus kirim pesan tes/status ke Telegram
// Logika ada di lib/lev3x.js.
// ============================================================================

async function main() {
  const local = process.argv.includes("--local");
  const out = {};
  for (const e of LEV_ETFS) {
    const [etf, und] = await Promise.all([fetchFull(e.key), fetchFull(e.underlying)]);
    const { bars, uc } = align(etf, und);
    const a = analyze({ bars, uc, undBars: und });
    const mc = monteCarloTrades(a.wf.pcts, { slots: 1, horizon: Math.max(1, Math.round(a.wf.tradesPerYear)) });
    out[e.key] = { ...e, ...a, mc: mc ? { ...mc, horizonLabel: "1 tahun ke depan" } : null };

    const s = a.wf.stats;
    console.log(`\n=== ${e.key} (indeks ${e.underlying}) data ${a.from} s/d ${a.lastDate} ===`);
    console.log(`Backtest jujur ${a.wf.from}: $1000 → $${s.final} (${s.returnPct}%), CAGR ${s.cagr}%, maxDD ${s.maxDD}%, trade ${s.trades}, menang ${s.winRate}%, fee $${s.fees}`);
    console.log(`Beli-tahan ${e.key}: CAGR ${a.wf.bh.cagr}% maxDD ${a.wf.bh.maxDD}% | ${e.underlying}: CAGR ${a.wf.und.cagr}% maxDD ${a.wf.und.maxDD}%`);
    console.log("Aturan per tahun:", a.ruleByYear.map(r => `${r.year}:${r.id}`).join(" "));
    console.log(`Aturan aktif: ${a.rule.label} | indeks 5 hari ${a.chg5}%`);
    console.log("Top 5 aturan (seluruh periode, in-sample):", a.grid.slice(0, 5).map(g => `${g.id} CAGR ${g.cagr}% DD ${g.maxDD}%`).join(" · "));
    if (mc) console.log(`Monte Carlo 1 thn: median ${mc.ret.p50}%, 5% terburuk ${mc.ret.p5}%, peluang rugi ${mc.probLoss}%, DD 5% terburuk ${mc.mdd.p5}%`);
    console.log(`Live sejak ${LIVE_START}:`, a.live.stats ? `$${a.live.stats.final}` : "belum ada bar", "| pending:", JSON.stringify(a.live.pending), "| posisi:", JSON.stringify(a.live.open));
  }
  if (local) {
    for (const e of LEV_ETFS) for (const ev of lev3xEvents(e, out[e.key])) await sendTelegram(ev.text, { dry: true });
    if (process.argv.includes("--test-telegram")) await sendTelegram(lev3xStatus(out), { dry: true });
    return out;
  }

  const { default: admin } = await import("firebase-admin");
  if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY)) });
  // deret panjang disimpan sebagai string JSON (Firestore menolak array besar: "too many index entries")
  const etfs = {};
  for (const [k, v] of Object.entries(out)) {
    const { wf, live, ...rest } = v;
    const { dates, equity, bhEq, undEq, pcts, trades, ...wfRest } = wf;
    etfs[k] = {
      ...rest,
      wf: { ...wfRest, series: JSON.stringify({ dates, equity, bhEq, undEq }), trades: JSON.stringify(trades) },
      live: { ...live, dates: null, equity: null, bhEq: null, trades: null,
        series: JSON.stringify({ dates: live.dates, equity: live.equity, bhEq: live.bhEq || [] }), tradesJson: JSON.stringify(live.trades) }
    };
  }
  await admin.firestore().collection("lev3x").doc("latest").set({
    generatedAt: admin.firestore.FieldValue.serverTimestamp(),
    config: { capital: CAPITAL, fees: FEES, slip: SLIP, liveStart: LIVE_START, rules: RULES.length },
    order: LEV_ETFS.map(e => e.key),
    etfs
  });
  console.log("\nTersimpan ke /lev3x/latest");

  // ---------- notifikasi Telegram (tiap kejadian 1x, dicatat di /lev3x/notify) ----------
  const notifyRef = admin.firestore().collection("lev3x").doc("notify");
  const snap = await notifyRef.get();
  const sent = snap.exists ? snap.data().sent || {} : {};
  let changed = false;
  for (const e of LEV_ETFS) {
    for (const ev of lev3xEvents(e, out[e.key])) {
      if (sent[ev.key]) { console.log(`Telegram: ${ev.key} sudah pernah dikirim`); continue; }
      const r = await sendTelegram(ev.text);
      console.log(`Telegram: ${ev.key} → ${r.ok ? "terkirim" : "GAGAL"}`);
      if (r.ok) { sent[ev.key] = new Date().toISOString(); changed = true; }
    }
  }
  if (process.argv.includes("--test-telegram")) {
    const r = await sendTelegram(lev3xStatus(out));
    console.log(`Telegram tes → ${r.ok ? "terkirim" : "GAGAL"}`);
  }
  if (changed) {
    // simpan 200 kejadian terakhir saja
    const keep = Object.entries(sent).sort((a, b) => (a[1] < b[1] ? 1 : -1)).slice(0, 200);
    await notifyRef.set({ sent: Object.fromEntries(keep), updatedAt: admin.firestore.FieldValue.serverTimestamp() });
  }
}

main().catch(err => { console.error("ETF 3x gagal:", err); process.exit(1); });
