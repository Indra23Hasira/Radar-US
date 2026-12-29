import { RULES, ibkrFee, SLIP } from "./lev3x.js";

// ============================================================================
// Notifikasi Telegram tab ETF 3x (TECL & SOXL) — mengikuti akun simulasi LIVE.
// Bot & chat sama dengan Radar BTC / XAU / DayTrade: secret TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID.
//
// Kapan kirim (dicek tiap run; tiap kejadian cuma dikirim 1x, dicatat di /lev3x/notify):
//   BELI      : ada sinyal di close terakhir          → beli di open sesi berikutnya
//   DIBUKA    : simulasi baru beli di sesi terakhir    → harga beli + level TP/SL buat dipasang di IBKR
//   HARI AKHIR: sesi berikutnya = hari ke-`hold`       → jual sebelum tutup kalau TP/SL belum kena
//   TERJUAL   : posisi ditutup di sesi terakhir        → hasil + modal simulasi sekarang
// Workflow dijadwalkan beberapa kali sehari (GitHub sering telat berjam-jam), jadi pesan
// datang dari run pertama yang jalan; run berikutnya tidak kirim ulang.
// ============================================================================

const LINK = "https://indra23hasira.github.io/Radar-US/";
const FOOT = `\n\n<i>Simulasi pola historis, bukan saran keuangan.</i>\n${LINK}`;
const BULAN = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];

const usd = v => "$" + Number(v).toLocaleString("id-ID", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = v => `${v > 0 ? "+" : ""}${Number(v).toFixed(2).replace(".", ",")}%`;
const tgl = d => { const [y, m, dd] = d.split("-"); return `${Number(dd)} ${BULAN[Number(m) - 1]} ${y}`; };
const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// libur bursa AS (NYSE) — sama dengan kalkulator order di index.html. Perbarui tiap tahun.
const US_HOLIDAYS = new Set([
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24"
]);
// hari bursa ke-n setelah tanggal `d` (lewati Sabtu/Minggu & libur bursa AS)
function nextWeekday(d, n = 1) {
  const t = new Date(d + "T12:00:00Z");
  while (n > 0) {
    t.setUTCDate(t.getUTCDate() + 1);
    const w = t.getUTCDay(), iso = t.toISOString().slice(0, 10);
    if (w !== 0 && w !== 6 && !US_HOLIDAYS.has(iso)) n--;
  }
  return t.toISOString().slice(0, 10);
}

// jam buka bursa AS (09:30 New York) untuk tanggal `d`, dalam UTC — otomatis ikut EST/EDT
function nyOpenUtc(d) {
  const guess = new Date(`${d}T14:30:00Z`);
  const nyHour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hour12: false }).format(guess));
  return new Date(guess.getTime() - (nyHour - 9) * 3600000); // 14:30Z = 09:30 EST; kalau EDT (10:30 NY) mundur 1 jam
}
const wib = date => new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Jakarta", hour: "2-digit", minute: "2-digit" }).format(date).replace(".", ":");

export async function sendTelegram(text, { dry = false } = {}) {
  const tok = (process.env.TELEGRAM_BOT_TOKEN || "").trim(), chat = (process.env.TELEGRAM_CHAT_ID || "").trim();
  if (dry) { console.log("----- TELEGRAM (dry run) -----\n" + text + "\n------------------------------"); return { ok: true, dry: true }; }
  if (!tok || !chat) { console.warn("Telegram: secret TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID belum diisi, pesan tidak dikirim"); return { ok: false, skipped: true }; }
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${tok}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true }),
        signal: AbortSignal.timeout(20000)
      });
      const j = await res.json().catch(() => ({}));
      if (j.ok) return { ok: true };
      // pesan error sengaja tanpa URL, supaya token tidak pernah tercetak di log
      console.warn(`Telegram gagal: ${j.description || res.status}`);
    } catch (err) {
      console.warn(`Telegram gagal: ${err.name === "TimeoutError" ? "timeout" : err.message}`);
    }
  }
  return { ok: false };
}

// → [{ key, text }] kejadian yang perlu dikabarkan untuk 1 ETF, berdasarkan hasil analyze()
export function lev3xEvents(e, a, now = new Date()) {
  const L = a.live;
  if (!L || !L.stats) return [];
  const ev = [];
  const last = a.lastDate, next = nextWeekday(last);
  const head = `<b>[US] ETF 3x · ${e.key}</b>`;
  const modal = L.stats.final;

  // BELI — sinyal di close terakhir, belum pegang posisi
  if (L.pending && L.pending.sigDate === last) {
    const R = RULES.find(r => r.id === L.pending.rule) || a.rule;
    const ref = a.lastClose;
    const px = ref * (1 + SLIP);
    let sh = Math.floor(modal / px);
    while (sh > 0 && sh * px + ibkrFee(px, sh) > modal) sh--;
    const open = nyOpenUtc(next);
    const late = now > open;
    const exitLine = R.tp
      ? `• TP <b>+${R.tp}%</b> ≈ ${usd(ref * (1 + R.tp / 100))} · SL <b>−${R.sl}%</b> ≈ ${usd(ref * (1 - R.sl / 100))} (pasti-nya dihitung dari harga beli)\n`
      : `• Tanpa TP/SL — cukup tahan\n`;
    ev.push({
      key: `buy:${e.key}:${last}`,
      text: `🟢 ${head} — <b>SINYAL BELI</b>\n` +
        `Close ${tgl(last)}: indeks ${e.underlying} turun <b>${Math.abs(a.chg5).toFixed(2).replace(".", ",")}%</b> dalam 5 hari (syarat ≤ −${R.dip}%).\n\n` +
        `<b>Rencana:</b>\n• Beli ${e.key} di <b>open ${tgl(next)}</b> (${wib(open)} WIB)\n` +
        `• Close terakhir ${usd(ref)} → modal simulasi ${usd(modal)} ≈ <b>${sh} lembar</b>\n` + exitLine +
        `• Tahan maks <b>${R.hold} hari bursa</b> (hari beli = hari ke-1), jual di close hari terakhir kalau belum kena\n` +
        `• Beli pakai order market / MOO. Setelah terisi, hitung TP/SL dari harga belimu di tab ETF 3x → <b>Kalkulator order</b>` +
        (late ? `\n\n⚠️ Pesan ini terlambat — bursa sudah buka ${wib(open)} WIB. Simulasi tetap beli di harga open.` : "") + FOOT
    });
  }

  // DIBUKA — simulasi beli di sesi terakhir
  if (L.open && L.open.ed === last) {
    const o = L.open;
    const lastDay = nextWeekday(o.ed, o.hold - 1);
    ev.push({
      key: `open:${e.key}:${o.ed}`,
      text: `✅ ${head} — <b>POSISI DIBUKA</b> (simulasi)\n` +
        `Beli ${o.sh} lembar @ ${usd(o.ep)} pada open ${tgl(o.ed)} · close hari ini ${usd(o.last)} (${pct(o.pct)})\n\n` +
        (o.tp ? `<b>Pasang order di IBKR (GTC):</b>\n• Jual limit TP: <b>${usd(o.tp)}</b>\n• Jual stop SL: <b>${usd(o.sl)}</b>\n` : `Aturan ini tanpa TP/SL.\n`) +
        `• Hari terakhir (ke-${o.hold}): <b>${tgl(lastDay)}</b> — kalau belum kena, jual sebelum bursa tutup\n` +
        `Harga belimu beda? Hitung ulang di tab ETF 3x → <b>Kalkulator order</b>.` + FOOT
    });
  }

  // HARI TERAKHIR — sesi berikutnya hari ke-hold
  if (L.open && L.open.hold > 1 && L.open.day === L.open.hold - 1) {
    const o = L.open;
    ev.push({
      key: `last:${e.key}:${o.ed}`,
      text: `⏰ ${head} — <b>BESOK HARI TERAKHIR</b>\n` +
        `Posisi sejak ${tgl(o.ed)} @ ${usd(o.ep)} · close ${tgl(last)} ${usd(o.last)} (${pct(o.pct)})\n\n` +
        `Sesi ${tgl(next)} = hari ke-${o.hold}. ${o.tp ? "Kalau TP/SL belum kena, <b>jual sebelum bursa tutup</b>" : "<b>Jual sebelum bursa tutup</b>"} ` +
        `(bisa pakai order MOC — Market on Close).` + FOOT
    });
  }

  // TERJUAL — posisi ditutup di sesi terakhir (trades terbaru dulu)
  const t = (L.trades || [])[0];
  if (t && t.xd === last) {
    const why = { TP: "kena TP", SL: "kena SL", Waktu: `hari ke-${t.days}, jual di close` }[t.why] || t.why;
    ev.push({
      key: `exit:${e.key}:${t.ed}`,
      text: `${t.pnl >= 0 ? "🟢" : "🔴"} ${head} — <b>TERJUAL</b> (${esc(why)})\n` +
        `Beli ${tgl(t.ed)} @ ${usd(t.ep)} → jual ${tgl(t.xd)} @ ${usd(t.xp)} · ${t.sh} lembar\n` +
        `Hasil <b>${pct(t.pct)}</b> (${t.pnl >= 0 ? "+" : "−"}${usd(Math.abs(t.pnl))}, komisi ${usd(t.fee)})\n\n` +
        `Modal simulasi sekarang: <b>${usd(modal)}</b> (${pct(L.stats.returnPct)} sejak ${tgl(L.from)})` + FOOT
    });
  }
  return ev;
}

// pesan tes / status (dipanggil manual lewat workflow_dispatch test_telegram)
export function lev3xStatus(out) {
  const lines = Object.values(out).map(a => {
    const L = a.live, R = a.rule;
    const pos = L?.open ? `pegang ${L.open.sh} lembar @ ${usd(L.open.ep)}, hari ${L.open.day}/${L.open.hold} (${pct(L.open.pct)})` : "tidak pegang posisi";
    return `• <b>${a.key}</b>: indeks ${a.underlying} 5 hari ${pct(a.chg5)} (syarat ≤ −${R.dip}%) · ${pos} · modal ${usd(L?.stats?.final ?? 1000)}`;
  });
  return `✅ <b>[US] ETF 3x — bot terhubung</b>\nKamu akan dapat pesan di sini saat ada sinyal BELI, posisi dibuka, besok hari terakhir, dan terjual.\n\n<b>Status close ${tgl(Object.values(out)[0].lastDate)}</b>\n${lines.join("\n")}` + FOOT;
}
