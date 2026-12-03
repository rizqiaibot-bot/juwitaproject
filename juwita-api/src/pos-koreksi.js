// ============================================================
// Koreksi transaksi POS (arahan Abi 2 Des 15.46, permintaan Dika 15.07).
// ============================================================
// Ubah qty (naik/turun), hapus baris (qty 0), dan TAMBAH barang (untuk ganti
// barang yang salah input: barang salah qty 0 + tambah barang benar; permintaan
// Dika 3 Des 08.03). Harga barang tambahan = harga jual produk saat ini.
// Kembalian dihitung ulang; bila total naik melebihi bayar, bayar dianggap
// ditambah pembeli (bayar = total baru). Setiap koreksi wajib beralasan dan tercatat di activity_log
// (event_type 'POS_KOREKSI') supaya waktu audit kelihatan siapa pelakunya.
// Logika murni (tanpa DB) di sini agar bisa dites; eksekusi di server.js.
// ============================================================
import { mapPosPayment } from "./accounting-pos.js";

export const KOREKSI_ALASAN_MIN = 5;
export const KOREKSI_ALASAN_MAX = 300;
const QTY_RE = /^\d+(?:\.\d{1,3})?$/;

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

// Tanggal WIB "YYYY-MM-DD" dari Date.
export function wibDate(now = new Date()) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Jakarta", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
}

// Boleh mengoreksi: owner / punya menu penjualan; atau kasir pembuat
// transaksi (nama sama, punya menu pos) di hari yang sama.
// `hasMenu(menu)` = cek menu yang sudah ada (checkMenuAccess di server).
export function canKoreksi(user, order, { isOwner = false, hasMenu = () => false, now = new Date() } = {}) {
  if (!user) return false;
  if (isOwner || hasMenu("penjualan")) return true;
  if (!hasMenu("pos")) return false;
  const nama = String(user.name || "").trim().toLowerCase();
  const kasir = String((order && order.kasir) || "").trim().toLowerCase();
  if (!nama || nama !== kasir) return false;
  return String((order && order.date) || "").slice(0, 10) === wibDate(now);
}

// Validasi isi permintaan: { alasan, items: [{ id, qty }], tambah: [{ product_id, qty }] }.
export function parseKoreksiBody(data) {
  if (!data || typeof data !== "object") return { error: "invalid_request" };
  const alasan = typeof data.alasan === "string" ? data.alasan.replace(/\s+/g, " ").trim() : "";
  if (alasan.length < KOREKSI_ALASAN_MIN) {
    return { error: "invalid_reason", message: `Alasan wajib diisi (minimal ${KOREKSI_ALASAN_MIN} huruf)` };
  }
  if (alasan.length > KOREKSI_ALASAN_MAX) {
    return { error: "invalid_reason", message: `Alasan terlalu panjang (maks ${KOREKSI_ALASAN_MAX} huruf)` };
  }
  const rawItems = data.items == null ? [] : data.items;
  const rawTambah = data.tambah == null ? [] : data.tambah;
  if (!Array.isArray(rawItems) || !Array.isArray(rawTambah) || rawItems.length > 200 || rawTambah.length > 50 ||
      (!rawItems.length && !rawTambah.length)) {
    return { error: "invalid_items", message: "Tidak ada baris yang dikoreksi" };
  }
  const items = [];
  const seen = new Set();
  for (const it of rawItems) {
    const id = String(it && it.id != null ? it.id : "");
    const qtyText = typeof (it && it.qty) === "number" ? String(it.qty) : String((it && it.qty) || "").trim();
    if (!/^[1-9]\d*$/.test(id) || seen.has(id)) return { error: "invalid_items", message: "Baris tidak valid" };
    if (!QTY_RE.test(qtyText)) return { error: "invalid_qty", message: "Qty harus angka 0 atau lebih (maks 3 desimal)" };
    seen.add(id);
    items.push({ id, qty: Number(qtyText) });
  }
  const tambah = [];
  const seenP = new Set();
  for (const it of rawTambah) {
    const pid = String(it && it.product_id != null ? it.product_id : "");
    const qtyText = typeof (it && it.qty) === "number" ? String(it.qty) : String((it && it.qty) || "").trim();
    if (!/^[1-9]\d*$/.test(pid) || seenP.has(pid)) return { error: "invalid_items", message: "Barang tambahan tidak valid" };
    if (!QTY_RE.test(qtyText) || !(Number(qtyText) > 0)) return { error: "invalid_qty", message: "Qty barang tambahan harus lebih dari 0" };
    seenP.add(pid);
    tambah.push({ product_id: pid, qty: Number(qtyText) });
  }
  if (!tambah.length) return { alasan, items };
  return { alasan, items, tambah };
}

// Hitung hasil koreksi. order: {total, subtotal, diskon, bayar, kembalian};
// rows: order_items [{id, product_id, product_name, qty, price, subtotal}];
// tambah: barang baru yang sudah dicari di DB [{product_id, name, price, qty}].
// Hasil: { error, message } atau rencana lengkap untuk dieksekusi + dicatat.
// lines[].kembali > 0 = stok kembali (IN), < 0 = stok keluar (OUT).
export function planKoreksi(order, rows, changes, tambah = []) {
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  const want = new Map();
  for (const c of changes) {
    const row = byId.get(c.id);
    if (!row) return { error: "item_not_found", message: "Baris tidak ada di transaksi ini" };
    const lama = Number(row.qty);
    if (c.qty > lama && !(lama > 0)) return { error: "qty_increase", message: `Qty ${row.product_name} tidak bisa dinaikkan` };
    if (c.qty !== lama) want.set(c.id, c.qty);
  }
  if (!want.size && !tambah.length) return { error: "no_change", message: "Tidak ada qty yang berubah" };

  const sebelum = [];
  const sesudah = [];
  const lines = [];
  for (const r of rows) {
    const id = String(r.id);
    const lama = Number(r.qty);
    const baru = want.has(id) ? want.get(id) : lama;
    const price = Number(r.price) || 0;
    sebelum.push({ id: r.id, product_id: r.product_id, nama: r.product_name, qty: lama, harga: price, subtotal: Number(r.subtotal) || 0 });
    // Prorata dari subtotal lama agar diskon per barang ikut terbawa (bukan harga x qty).
    const subLama = Number(r.subtotal) || 0;
    const subtotalBaru = want.has(id) ? (lama > 0 ? Math.round(subLama * baru / lama) : 0) : subLama;
    if (baru > 0) sesudah.push({ id: r.id, product_id: r.product_id, nama: r.product_name, qty: baru, harga: price, subtotal: subtotalBaru });
    if (want.has(id)) {
      lines.push({
        id: r.id, product_id: r.product_id, product_name: r.product_name,
        qty_lama: lama, qty_baru: baru, kembali: round3(lama - baru), subtotal_baru: subtotalBaru,
      });
    }
  }
  const baru = [];
  for (const t of tambah) {
    const harga = Math.round(Number(t.price) || 0);
    if (!(harga > 0)) return { error: "no_price", message: `Harga jual ${t.name} belum diisi` };
    const subtotal = Math.round(harga * t.qty);
    baru.push({ product_id: t.product_id, product_name: t.name, qty: t.qty, price: harga, subtotal, kembali: -t.qty });
    sesudah.push({ id: null, product_id: t.product_id, nama: t.name, qty: t.qty, harga, subtotal, tambah: true });
  }
  if (!sesudah.length) {
    return { error: "all_removed", message: "Semua barang dihapus = pembatalan transaksi, bukan koreksi. Hubungi owner." };
  }

  const diskon = Number(order.diskon) || 0;
  const totalLama = Number(order.total) || 0;
  const subtotalBaru = sesudah.reduce((s, r) => s + r.subtotal, 0);
  const totalBaru = Math.max(0, subtotalBaru - diskon);
  const bayar = Number(order.bayar) || 0;
  const kembalianBaru = bayar > 0 ? Math.max(0, bayar - totalBaru) : Number(order.kembalian) || 0;
  const bayarBaru = bayar > 0 && totalBaru > bayar ? totalBaru : bayar;
  return {
    lines, baru, sebelum, sesudah,
    bayar_baru: bayarBaru,
    subtotal_baru: subtotalBaru,
    total_lama: totalLama,
    total_baru: totalBaru,
    selisih: totalLama - totalBaru,
    kembalian_lama: Number(order.kembalian) || 0,
    kembalian_baru: kembalianBaru,
  };
}

// Akun pengembalian uang + pesan untuk kasir. Split: utamakan tunai.
// selisih < 0 = total naik -> pembeli menambah bayar.
export function refundInfo(paymentMethod, selisih) {
  const { legs } = mapPosPayment(paymentMethod, Math.abs(selisih));
  const accounts = legs.map((l) => l.account);
  const account = accounts.includes("CASH") ? "CASH" : (accounts[0] || null);
  const rp = "Rp" + Math.round(Math.abs(selisih)).toLocaleString("id-ID");
  let pesan = "";
  if (selisih > 0) {
    if (account === "CASH") pesan = `Kembalikan ${rp} ke pembeli (tunai dari laci)`;
    else if (account === "RECEIVABLE") pesan = `Piutang pembeli berkurang ${rp}`;
    else pesan = `Refund manual ${rp} ke pembeli (${String(paymentMethod || "-").toUpperCase()})`;
  } else if (selisih < 0) {
    if (account === "CASH") pesan = `Tagih kekurangan ${rp} ke pembeli (tunai masuk laci)`;
    else if (account === "RECEIVABLE") pesan = `Piutang pembeli bertambah ${rp}`;
    else pesan = `Tagih kekurangan ${rp} ke pembeli (${String(paymentMethod || "-").toUpperCase()})`;
  }
  return { account, pesan };
}
