// ============================================================
// Pesanan Shopee yang DIBATALKAN pembeli setelah barang diambil/dikemas
// (inisiatif 5 Des 2026; bukti: ORD-20261203-442/-499, ORD-20261204-140/-250/-285
// batal di Shopee tapi 1-2 hari tetap di tab "Serah Kurir" tanpa tanda apa pun,
// omzetnya Rp199.700 ikut rekap, stoknya tidak kembali. Notifikasi WA menyuruh
// staf "klik Batal" padahal tombolnya belum ada).
//  - Pesanan batal / sedang diajukan batal di Shopee tidak boleh lanjut
//    diambil-selesai, dikemas, atau diserahkan ke kurir (penjaga server).
//  - Tombol "Barang sudah kembali ke rak": stok dikembalikan sebanyak yang
//    dulu dipotong impor ("Shopee: <sn>"), pesanan jadi Batal. Idempoten lewat
//    mutasi "Batal Shopee: <sn>" (sama dengan pengembalian otomatis di worker).
// Logika murni + pengembalian stok bersama (dipakai server dan worker impor).
// ============================================================

// CANCELLED = final. IN_CANCEL = pembeli mengajukan batal (penjual masih bisa
// menolak di Seller Centre). TO_RETURN = retur (biasanya sudah dikirim).
export const BATAL_SHOPEE = new Set(["CANCELLED", "IN_CANCEL", "TO_RETURN"]);
export const AKSI_DIBLOK_BATAL = new Set(["pick", "packing", "pack", "ship"]);
export const STATUS_AKHIR = new Set(["Dikirim", "Selesai", "Batal"]);

export function isBatalShopee(st) {
  return BATAL_SHOPEE.has(String(st || "").toUpperCase());
}

// Pesan galat bila aksi gudang harus ditolak karena pesanan batal di Shopee; null = boleh.
export function blokAksiBatalShopee(action, mpStatus) {
  if (!AKSI_DIBLOK_BATAL.has(action) || !isBatalShopee(mpStatus)) return null;
  return String(mpStatus).toUpperCase() === "IN_CANCEL"
    ? "Pembeli mengajukan pembatalan di Shopee. Jangan dikirim dulu; cek Seller Centre (terima/tolak pembatalan)."
    : "Pesanan ini DIBATALKAN pembeli di Shopee. Jangan dikirim; kembalikan barang ke rak lalu tekan \"Barang sudah kembali ke rak\".";
}

// Boleh ditandai Batal + stok kembali? Hanya bila Shopee sudah final CANCELLED
// dan pesanan belum berstatus akhir di aplikasi.
export function cekBatalKembaliRak(channel, wmsstatus, mpStatus) {
  if (String(channel || "").toLowerCase() !== "shopee") return { ok: false, message: "Hanya untuk pesanan Shopee" };
  if (wmsstatus === "Batal") return { ok: true, already: true };
  if (STATUS_AKHIR.has(wmsstatus)) return { ok: false, message: `Pesanan sudah berstatus "${wmsstatus}"` };
  const st = String(mpStatus || "").toUpperCase();
  if (st === "IN_CANCEL") return { ok: false, message: "Pembatalan masih diajukan pembeli; selesaikan dulu di Seller Centre" };
  if (st !== "CANCELLED") return { ok: false, message: "Pesanan belum dibatalkan di Shopee" };
  return { ok: true };
}

// Kembalikan stok yang dipotong impor ("Shopee: <sn>") di dalam transaksi
// milik pemanggil (client sudah BEGIN). Idempoten. Kembalikan id produk tersentuh.
export async function kembalikanStokPesananShopee(client, { orderid, mp_order_id }) {
  const produk = [];
  const { rows: sudah } = await client.query(
    "SELECT 1 FROM stock_mutations WHERE source LIKE $1 LIMIT 1", ["Batal Shopee: " + mp_order_id + "%"]
  );
  if (sudah.length) return produk;
  const { rows: keluar } = await client.query(
    `SELECT product_id, SUM(quantity) AS qty FROM stock_mutations
      WHERE type = 'OUT' AND source = $1 GROUP BY product_id ORDER BY product_id`, ["Shopee: " + mp_order_id]
  );
  for (const k of keluar) {
    const { rows: p } = await client.query("SELECT id, name, stock FROM products WHERE id = $1 FOR UPDATE", [k.product_id]);
    if (!p.length) continue;
    const before = Number(p[0].stock) || 0, qty = Number(k.qty) || 0;
    await client.query("UPDATE products SET stock = stock + $1 WHERE id = $2", [qty, k.product_id]);
    await client.query(
      `INSERT INTO stock_mutations (product_id, product_name, type, quantity, qty_before, qty_after, source, shopee_account, sync_status)
       VALUES ($1,$2,'IN',$3,$4,$5,$6,'toko_1','synced')`,
      [k.product_id, p[0].name, qty, before, before + qty, `Batal Shopee: ${mp_order_id} (${orderid})`]
    );
    produk.push(Number(k.product_id));
  }
  return produk;
}
