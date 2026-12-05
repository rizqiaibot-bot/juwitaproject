// Barang rusak / kedaluwarsa (5 Des 2026).
// Dulu alasan edit stok diketik bebas ("exp date", "koreksi (exp)") dan tercampur
// dengan "Koreksi stok fisik", sehingga nilai barang yang dibuang tidak bisa dihitung.
// Bahkan barang rijek pernah dicatat sebagai penjualan piutang ke pelanggan
// "BARANG RIJEK" (ORD-20261204-12) supaya stoknya keluar -> omzet & piutang palsu.
// Sekarang jendela Edit Stok memberi pilihan jenis; jenis "rusak" selalu mengurangi
// stok dan teks sumbernya baku, sehingga laporan nilai barang rusak bisa disusun
// dari stock_mutations tanpa migrasi.

export const LABEL_RUSAK = "Barang rusak/kedaluwarsa";

// kategori -> label baku. "lainnya" wajib keterangan.
export const KATEGORI_STOK = {
  fisik: "Koreksi stok fisik",
  rusak: LABEL_RUSAK,
  lainnya: null,
};

function rapikan(s) {
  return String(s == null ? "" : s).replace(/\s+/g, " ").trim();
}

// Susun alasan penyesuaian dari pilihan jenis. kategori kosong = cara lama
// (alasan bebas, dipakai halaman Penyesuaian Stok) -> { reason: null }.
// Hasil: { reason } atau { error }.
export function alasanPenyesuaian(kategori, keterangan, direction, dariMonitor) {
  if (kategori === undefined || kategori === null || kategori === "") return { reason: null };
  const k = String(kategori).trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(KATEGORI_STOK, k)) return { error: "invalid_kategori" };
  const ket = rapikan(keterangan).slice(0, 200);
  if (k === "rusak" && direction !== "out") return { error: "rusak_harus_keluar" };
  if (k === "lainnya" && !ket) return { error: "invalid_reason" };
  const label = KATEGORI_STOK[k];
  let reason = label ? (ket ? label + ": " + ket : label) : ket;
  if (dariMonitor) reason += " (Monitor Stok)";
  return { reason };
}

// Hitung fisik / Lainnya di Monitor Stok: angka yang diketik adalah stok MUTLAK, tetapi yang
// dikirim adalah selisihnya terhadap stok di layar (data lokal, bisa basi s.d. 15 dtk + selama
// form terbuka). Bila stok server sudah berubah sejak itu (penjualan POS/Shopee, penerimaan PO),
// selisih lama membuat stok akhir != angka hitungan. stok_dasar = stok yang dilihat staf;
// beda dengan stok server -> true (tolak 409, layar minta konfirmasi dengan stok terbaru).
// Rusak = jumlah relatif (dibuang N), tetap benar walau stok berubah -> tidak dicek.
// stok_dasar kosong/tidak valid (klien lama, halaman Penyesuaian Stok) -> false (perilaku lama).
export function stokDasarBasi(stokDasar, stokKini, kategori) {
  if (String(kategori == null ? "" : kategori).trim().toLowerCase() === "rusak") return false;
  if (stokDasar === undefined || stokDasar === null) return false;
  if (typeof stokDasar !== "number" && (typeof stokDasar !== "string" || stokDasar.trim() === "")) return false;
  const a = Number(stokDasar), b = Number(stokKini);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) > 1e-9;
}

// 409 stok_berubah: mutasi terakhir produk (maks. 3, 60 menit) agar staf bisa menilai apakah
// hitungannya dibuat SESUDAH perubahan itu (OK, stok = angka hitungan) atau SEBELUMNYA
// (barang terjual setelah dihitung -> Batal, hitung ulang). Tinjau 5 Des 12.40.
export const SQL_PERUBAHAN_TERAKHIR = `SELECT created_at, type, quantity::text AS quantity,
    qty_before::text AS qty_before, qty_after::text AS qty_after, source
  FROM stock_mutations
  WHERE product_id = $1 AND created_at > now() - interval '60 minutes'
  ORDER BY id DESC LIMIT 3`;

// Baris DB -> ["12.31 POS: ORD-20261205-07 (10 → 9)", ...] (jam WIB, sumber dipendekkan).
export function ringkasPerubahan(rows) {
  return (Array.isArray(rows) ? rows : []).map(function (r) {
    const t = r.created_at == null ? new Date(NaN) : new Date(r.created_at);
    let jam = "";
    if (!Number.isNaN(t.getTime())) {
      const w = new Date(t.getTime() + 7 * 3600 * 1000);
      jam = String(w.getUTCHours()).padStart(2, "0") + "." + String(w.getUTCMinutes()).padStart(2, "0");
    }
    let sumber = String(r.source || "").replace(/^Penyesuaian Stok \((?:IN|OUT)\) - /, "").replace(/\s*\(Monitor Stok\)/, "").trim();
    if (sumber.length > 50) sumber = sumber.slice(0, 49) + "…";
    const a = Number(r.qty_before), b = Number(r.qty_after), q = Number(r.quantity);
    const angka = r.qty_before != null && r.qty_after != null && Number.isFinite(a) && Number.isFinite(b)
      ? fmt(a) + " → " + fmt(b)
      : (r.type === "IN" ? "+" : r.type === "OUT" ? "−" : "") + (Number.isFinite(q) ? fmt(q) : "?");
    return [jam, sumber || "?", "(" + angka + ")"].filter(Boolean).join(" ");
  });
}
function fmt(n) { return String(Math.round(n * 1e6) / 1e6).replace(".", ","); }

// Mutasi yang dihitung sebagai barang rusak: format baru + alasan lama yang
// jelas menyebut exp/ED/rusak/busuk/rijek/kedaluwarsa (3 baris 3-5 Des, mis. "ED" oleh Dika 5 Des).
// \\m / \\M = awal / akhir kata (regex PostgreSQL), agar nama "Basir" tidak terhitung "basi".
// (?:(?! - oleh ).)* = kata dicari hanya di alasan, bukan di nama pelaku "- oleh Ed" (tinjau 5 Des 12.30).
export const POLA_RUSAK = "^Penyesuaian Stok \\(OUT\\) - (Barang rusak|(?:(?! - oleh ).)*\\m(exp|expired|ed|rusak|busuk|rijek|reject|kedaluwarsa|kedaluarsa|kadaluarsa|kadaluwarsa|basi)\\M)";

const TGL = /^\d{4}-\d{2}-\d{2}$/;
export const MAKS_HARI = 93;

function tglValid(s) {
  if (!TGL.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// searchParams -> { dari, sampai } atau { error }.
export function parseRusakQuery(sp) {
  const dari = String(sp.get("dari") || "").trim();
  const sampai = String(sp.get("sampai") || dari).trim();
  if (!tglValid(dari) || !tglValid(sampai)) return { error: "tanggal_tidak_valid" };
  const jarak = Math.round((Date.parse(sampai) - Date.parse(dari)) / 86400000);
  if (jarak < 0) return { error: "rentang_terbalik" };
  if (jarak >= MAKS_HARI) return { error: "rentang_terlalu_panjang" };
  return { dari, sampai };
}

// Nilai = jumlah x modal produk SAAT INI (stock_mutations tidak menyimpan modal).
export const BATAS_BARIS = 2000;
export const SQL_BARANG_RUSAK = `SELECT m.id, m.created_at, m.product_id,
    COALESCE(m.product_name, p.name) AS product_name, m.quantity::float8 AS qty,
    COALESCE(p.modal, 0)::float8 AS modal, m.source
  FROM stock_mutations m
  LEFT JOIN products p ON p.id = m.product_id
  WHERE m.type = 'OUT'
    AND m.source ~* $3
    AND m.created_at >= ($1::date)::timestamp AT TIME ZONE 'Asia/Jakarta'
    AND m.created_at < ($2::date + 1)::timestamp AT TIME ZONE 'Asia/Jakarta'
  ORDER BY m.created_at DESC, m.id DESC
  LIMIT ${BATAS_BARIS}`;

// "Penyesuaian Stok (OUT) - Barang rusak/kedaluwarsa: busuk (Monitor Stok) - oleh Dika"
// -> { keterangan: "busuk", oleh: "Dika" }
export function uraiSumber(source) {
  let s = String(source || "").replace(/^Penyesuaian Stok \((?:IN|OUT)\) - /, "");
  let oleh = "";
  const m = s.match(/ - oleh (.+)$/);
  if (m) { oleh = m[1].trim(); s = s.slice(0, m.index); }
  s = s.replace(/\s*\(Monitor Stok\)\s*$/, "");
  if (s.startsWith(LABEL_RUSAK)) s = s.slice(LABEL_RUSAK.length).replace(/^:\s*/, "");
  return { keterangan: s.trim(), oleh };
}

// Baris DB -> { baris, total_qty, total_nilai, per_produk (urut nilai terbesar) }.
export function ringkasRusak(rows) {
  const baris = (rows || []).map(r => {
    const qty = Number(r.qty) || 0;
    const modal = Number(r.modal) || 0;
    const u = uraiSumber(r.source);
    return {
      id: r.id, created_at: r.created_at, product_id: r.product_id, product_name: r.product_name,
      qty, modal, nilai: Math.round(qty * modal), keterangan: u.keterangan, oleh: u.oleh,
    };
  });
  const per = new Map();
  for (const b of baris) {
    const key = String(b.product_id);
    const x = per.get(key) || { product_id: b.product_id, product_name: b.product_name, qty: 0, nilai: 0, kali: 0 };
    x.qty = Math.round((x.qty + b.qty) * 1e6) / 1e6;
    x.nilai += b.nilai;
    x.kali += 1;
    per.set(key, x);
  }
  return {
    baris,
    total_qty: Math.round(baris.reduce((a, b) => a + b.qty, 0) * 1e6) / 1e6,
    total_nilai: baris.reduce((a, b) => a + b.nilai, 0),
    tanpa_modal: baris.filter(b => !(b.modal > 0)).length,
    // Hasil dipotong di BATAS_BARIS -> total belum lengkap, layar memberi tahu.
    terpotong: baris.length >= BATAS_BARIS,
    per_produk: [...per.values()].sort((a, b) => b.nilai - a.nilai || b.qty - a.qty),
  };
}
