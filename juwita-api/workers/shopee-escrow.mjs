// ============================================================
// Worker: tarik rincian pendapatan & potongan Shopee (get_escrow_detail) ke tabel shopee_escrow.
// HANYA BACA ke Shopee. Perintah Abi 2 Des 2026 (laporan laba per transaksi).
// Pakai:
//   node --env-file=... workers/shopee-escrow.mjs --date 2026-12-02     (pesanan dibuat tanggal itu, WIB)
//   node --env-file=... workers/shopee-escrow.mjs --sn 261202XXXX         (satu pesanan, untuk uji)
//   node --env-file=... workers/shopee-escrow.mjs --refresh-open          (perbarui yang belum final, 14 hari)
//   node --env-file=... workers/shopee-escrow.mjs --baru                  (hanya pesanan 3 hari terakhir yang BELUM punya data;
//                                                                          ringan, untuk cron tiap 5 menit agar potongan cepat tampil - Dika 4 Des)
// ============================================================
import pg from "pg";
import { getEscrowDetail, listOrderSns, listConnectedShopIds } from "../src/shopee.js";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const n = (v) => (v == null || v === "" || Number.isNaN(Number(v)) ? 0 : Number(v));

async function targets() {
  const sn = arg("--sn");
  if (sn) return (await pool.query("SELECT mp_order_id, shop_id, order_status FROM marketplace_orders WHERE mp_order_id=$1", [sn])).rows;
  if (process.argv.includes("--baru")) {
    return (await pool.query(`SELECT m.mp_order_id, m.shop_id, m.order_status FROM marketplace_orders m
      LEFT JOIN shopee_escrow e ON e.order_sn = m.mp_order_id
      WHERE m.created_at > now() - interval '3 days' AND m.order_status NOT IN ('UNPAID','CANCELLED','IN_CANCEL')
        AND e.order_sn IS NULL ORDER BY m.created_at`)).rows;
  }
  if (process.argv.includes("--refresh-open")) {
    return (await pool.query(`SELECT m.mp_order_id, m.shop_id, m.order_status FROM marketplace_orders m
      LEFT JOIN shopee_escrow e ON e.order_sn = m.mp_order_id
      WHERE m.created_at > now() - interval '14 days' AND m.order_status NOT IN ('UNPAID','CANCELLED','IN_CANCEL')
        AND (e.order_sn IS NULL OR e.final_escrow = false) ORDER BY m.created_at`)).rows;
  }
  const d = arg("--date");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d || "")) throw new Error("pakai --date YYYY-MM-DD, --sn, atau --refresh-open");
  return (await pool.query(`SELECT mp_order_id, shop_id, order_status FROM marketplace_orders
    WHERE (created_at AT TIME ZONE 'Asia/Jakarta')::date = $1::date
      AND order_status NOT IN ('UNPAID','CANCELLED','IN_CANCEL') ORDER BY created_at`, [d])).rows;
}

async function simpan(row, resp) {
  const inc = resp.order_income || {};
  const items = (inc.items || []).map((it) => ({
    item_id: it.item_id, model_id: it.model_id, name: it.item_name,
    qty: n(it.quantity_purchased),
    harga: n(it.discounted_price) || n(it.selling_price) || n(it.original_price),
  }));
  // Barang yang di-refund/dikembalikan sebagian: Shopee tetap mencantumkannya di items.
  // Cocokkan nilai seller_return_refund ke kombinasi barang, tandai refund:true (tidak dihitung modalnya).
  const refundAmt = Math.abs(n(inc.seller_return_refund));
  if (refundAmt > 0 && items.length > 1 && items.length <= 12) {
    let pilih = null;
    for (let mask = 1; mask < (1 << items.length) && !pilih; mask++) {
      let s = 0; for (let k = 0; k < items.length; k++) if (mask & (1 << k)) s += items[k].harga; // harga = nilai baris (sudah x qty)
      if (Math.abs(s - refundAmt) < 1) pilih = mask;
    }
    if (pilih) items.forEach((it, k) => { if (pilih & (1 << k)) it.refund = true; });
    else items.forEach((it) => { it.refund_tak_cocok = true; });
  }
  const f = {
    escrow_amount: n(inc.escrow_amount),
    original_price: n(inc.original_price),
    order_selling_price: n(inc.order_selling_price) || items.filter((i) => !i.refund).reduce((s, i) => s + i.harga, 0),
    seller_discount: n(inc.seller_discount),
    voucher_from_seller: n(inc.voucher_from_seller),
    coins_cashback_seller: n(inc.coins_cashback_amount || inc.seller_coin_cash_back),
    commission_fee: n(inc.commission_fee),
    service_fee: n(inc.service_fee),
    seller_transaction_fee: n(inc.seller_transaction_fee),
    buyer_paid_shipping_fee: n(inc.buyer_paid_shipping_fee),
    actual_shipping_fee: n(inc.actual_shipping_fee),
    shopee_shipping_rebate: n(inc.shopee_shipping_rebate),
    reverse_shipping_fee: n(inc.reverse_shipping_fee),
  };
  // biaya lain = biaya proses pesanan, PPh, dll: selisih yang tidak masuk kolom di atas
  f.biaya_lain = Math.round(f.order_selling_price - f.voucher_from_seller - f.commission_fee - f.service_fee - f.seller_transaction_fee
    - (f.actual_shipping_fee - f.buyer_paid_shipping_fee - f.shopee_shipping_rebate) - f.reverse_shipping_fee - f.escrow_amount);
  const final = row.order_status === "COMPLETED";
  await pool.query(`INSERT INTO shopee_escrow (order_sn, shop_id, order_status, final_escrow, escrow_amount, original_price,
      order_selling_price, seller_discount, voucher_from_seller, coins_cashback_seller, commission_fee, service_fee,
      seller_transaction_fee, buyer_paid_shipping_fee, actual_shipping_fee, shopee_shipping_rebate, reverse_shipping_fee,
      biaya_lain, items, raw, fetched_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$20,$18,$19,now())
    ON CONFLICT (order_sn) DO UPDATE SET order_status=EXCLUDED.order_status, final_escrow=EXCLUDED.final_escrow,
      escrow_amount=EXCLUDED.escrow_amount, original_price=EXCLUDED.original_price, order_selling_price=EXCLUDED.order_selling_price,
      seller_discount=EXCLUDED.seller_discount, voucher_from_seller=EXCLUDED.voucher_from_seller,
      coins_cashback_seller=EXCLUDED.coins_cashback_seller, commission_fee=EXCLUDED.commission_fee,
      service_fee=EXCLUDED.service_fee, seller_transaction_fee=EXCLUDED.seller_transaction_fee,
      buyer_paid_shipping_fee=EXCLUDED.buyer_paid_shipping_fee, actual_shipping_fee=EXCLUDED.actual_shipping_fee,
      shopee_shipping_rebate=EXCLUDED.shopee_shipping_rebate, reverse_shipping_fee=EXCLUDED.reverse_shipping_fee, biaya_lain=EXCLUDED.biaya_lain,
      items=EXCLUDED.items, raw=EXCLUDED.raw, fetched_at=now()`,
    [row.mp_order_id, String(row.shop_id), row.order_status, final, f.escrow_amount, f.original_price,
      f.order_selling_price, f.seller_discount, f.voucher_from_seller, f.coins_cashback_seller, f.commission_fee,
      f.service_fee, f.seller_transaction_fee, f.buyer_paid_shipping_fee, f.actual_shipping_fee,
      f.shopee_shipping_rebate, f.reverse_shipping_fee, JSON.stringify(items), JSON.stringify(row.tanggal ? { ...resp, _tanggal: row.tanggal } : resp), f.biaya_lain]);
}

if (process.argv.includes("--ulang-raw")) {
  const r = await pool.query("SELECT order_sn AS mp_order_id, shop_id, order_status, raw FROM shopee_escrow WHERE raw IS NOT NULL");
  for (const x of r.rows) await simpan(x, x.raw);
  console.log(`ulang-raw: ${r.rows.length} pesanan dihitung ulang`);
  await pool.end(); process.exit(0);
}
// Mode periode lama: ambil daftar pesanan langsung dari Shopee per hari (WIB), lalu rincian escrow.
//   --shopee-dari 2026-11-01 --sampai 2026-11-30
if (arg("--shopee-dari")) {
  const dari = arg("--shopee-dari"), sampai = arg("--sampai") || dari;
  const sudah = new Set((await pool.query("SELECT order_sn FROM shopee_escrow WHERE final_escrow")).rows.map((r) => r.order_sn));
  const shops = await listConnectedShopIds();
  let ok = 0, gagal = 0, lewat = 0;
  for (let d = new Date(dari + "T00:00:00+07:00"); d <= new Date(sampai + "T00:00:00+07:00"); d = new Date(d.getTime() + 86400000)) {
    const tgl = new Date(d.getTime() + 7 * 3600000).toISOString().slice(0, 10);
    const t0 = Math.floor(d.getTime() / 1000), t1 = t0 + 86399;
    let hari = 0;
    for (const shop of shops) {
      const res = await listOrderSns(shop, t0, t1);
      if (!res.ok) { console.error("gagal daftar", shop, tgl, res.error, res.message || ""); gagal++; continue; }
      for (const o of res.list) {
        if (["UNPAID", "CANCELLED", "IN_CANCEL"].includes(o.order_status)) continue;
        if (sudah.has(o.order_sn)) { lewat++; continue; }
        const row = { mp_order_id: o.order_sn, shop_id: shop, order_status: o.order_status, tanggal: tgl };
        const out = await getEscrowDetail(shop, o.order_sn);
        if (out.ok) { await simpan(row, out.response); ok++; hari++; }
        else { gagal++; console.error("gagal", o.order_sn, out.error, out.message || ""); }
        await sleep(200);
      }
    }
    console.log(`${tgl}: ${hari} pesanan disimpan`);
  }
  console.log(`shopee-dari: simpan ${ok}, sudah ada ${lewat}, gagal ${gagal}`);
  await pool.end(); process.exit(0);
}
const rows = await targets();
let ok = 0, gagal = 0;
for (const r of rows) {
  const out = await getEscrowDetail(r.shop_id, r.mp_order_id);
  if (out.ok) { await simpan(r, out.response); ok++; }
  else { gagal++; console.error("gagal", r.mp_order_id, out.error, out.message || ""); }
  await sleep(250);
}
console.log(`shopee-escrow: ${rows.length} pesanan, simpan ${ok}, gagal ${gagal}`);
await pool.end();
process.exit(0);
