// Riwayat Akuntansi per tanggal (WIB) — dipakai halaman Akuntansi & Rekap Kas Tunai.
// Sebelumnya layar menarik N transaksi TERAKHIR (200 / 1.000). Dengan ±300 penjualan
// POS per hari, 1.000 baris hanya ±3 hari: rekap kas tanggal lama jadi kosong/salah,
// dan pengeluaran laci tenggelam di antara Penjualan POS. Endpoint ini menyaring
// di server berdasarkan tanggal WIB, jenis, dan akun.

const TGL = /^\d{4}-\d{2}-\d{2}$/;
export const MAKS_HARI = 62;
export const MAKS_BARIS = 5000;

// jenis -> syarat SQL (tanpa parameter pengguna)
const JENIS = {
  semua: null,
  manual: "t.type <> 'POS_SALE'",          // semua kecuali Penjualan POS otomatis
  keluar: "t.type = 'OUT'",
  masuk: "t.type = 'IN'",
  pindah: "t.type IN ('TRANSFER','PIUTANG_PAYMENT')",
  pos: "t.type = 'POS_SALE'",
};

function tglValid(s) {
  if (!TGL.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function selisihHari(a, b) {
  return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
}

// searchParams: URLSearchParams. Hasil: { dari, sampai, jenis, akun } atau { error }.
export function parseRiwayatQuery(sp) {
  const dari = String(sp.get("dari") || "").trim();
  const sampai = String(sp.get("sampai") || dari).trim();
  if (!tglValid(dari) || !tglValid(sampai)) return { error: "tanggal_tidak_valid" };
  const jarak = selisihHari(dari, sampai);
  if (jarak < 0) return { error: "rentang_terbalik" };
  if (jarak >= MAKS_HARI) return { error: "rentang_terlalu_panjang" };
  const jenis = String(sp.get("jenis") || "semua").trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(JENIS, jenis)) return { error: "jenis_tidak_valid" };
  const akun = String(sp.get("akun") || "").trim().toUpperCase();
  if (akun && !/^[A-Z_]{1,32}$/.test(akun)) return { error: "akun_tidak_valid" };
  return { dari, sampai, jenis, akun: akun || null };
}

// Batas tanggal memakai jam WIB: [dari 00:00 WIB, sampai+1 00:00 WIB).
export function sqlRiwayat(q) {
  const params = [q.dari, q.sampai];
  const syarat = [
    "t.trx_date >= ($1::date)::timestamp AT TIME ZONE 'Asia/Jakarta'",
    "t.trx_date < ($2::date + 1)::timestamp AT TIME ZONE 'Asia/Jakarta'",
  ];
  if (JENIS[q.jenis]) syarat.push(JENIS[q.jenis]);
  if (q.akun) {
    params.push(q.akun);
    syarat.push(`(t.akun_dari = (SELECT id FROM accounting_accounts WHERE code = $${params.length})
      OR t.akun_ke = (SELECT id FROM accounting_accounts WHERE code = $${params.length}))`);
  }
  const text = `SELECT t.id, t.trx_date, t.type, t.keterangan, t.amount, t.akun_dari, t.akun_ke,
      t.ref_type, t.ref_id, t.created_by, t.created_at, u.full_name AS dicatat_oleh
    FROM accounting_transactions t
    LEFT JOIN app_users u ON u.id = t.created_by
    WHERE ${syarat.join(" AND ")}
    ORDER BY t.trx_date DESC, t.id DESC
    LIMIT ${MAKS_BARIS + 1}`;
  return { text, params };
}

// Ringkasan sederhana untuk kepala tabel: uang masuk/keluar nyata (pindah akun tidak dihitung).
export function ringkasRiwayat(rows) {
  let masuk = 0, keluar = 0, pindah = 0;
  for (const r of rows) {
    const n = Number(r.amount) || 0;
    if (r.type === "IN" || r.type === "POS_SALE") masuk += n;
    else if (r.type === "OUT") keluar += n;
    else pindah += n;
  }
  return { jumlah: rows.length, masuk, keluar, pindah };
}
