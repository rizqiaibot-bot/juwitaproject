// Rincian potongan Shopee per pesanan dari order_income (get_escrow_detail),
// disusun seperti "Informasi Pembayaran" di Seller Centre (permintaan Dika 3 Des 18.33).
// Biaya Platform = komisi + biaya proses pesanan; Gratis Ongkir XTRA dll = service_fee; Pajak = withholding_tax.
const n = (v) => (v == null || v === "" || Number.isNaN(Number(v)) ? 0 : Number(v));

export function rincianPotongan(inc, { final = false } = {}) {
  if (!inc || typeof inc !== "object") return null;
  const subtotal = n(inc.order_selling_price) || n(inc.order_discounted_price);
  const penghasilan = n(inc.escrow_amount_after_adjustment) || n(inc.escrow_amount);
  const ongkir = n(inc.actual_shipping_fee) - n(inc.buyer_paid_shipping_fee) - n(inc.shopee_shipping_rebate) + n(inc.reverse_shipping_fee);
  const baris = [
    ["Biaya Platform", n(inc.commission_fee) + n(inc.seller_order_processing_fee)],
    ["Biaya Layanan (Gratis Ongkir XTRA dll)", n(inc.service_fee)],
    ["Biaya Transaksi", n(inc.seller_transaction_fee)],
    ["Voucher Toko", n(inc.voucher_from_seller)],
    ["Ongkir ditanggung penjual", ongkir],
    ["Pajak", n(inc.withholding_tax)],
  ];
  const tercatat = baris.reduce((s, b) => s + b[1], 0);
  const lain = Math.round(subtotal - penghasilan - tercatat);
  if (Math.abs(lain) >= 1) baris.push([lain > 0 ? "Biaya Lainnya" : "Penyesuaian", lain]);
  return {
    subtotal,
    potongan: baris.filter((b) => Math.round(b[1]) !== 0).map(([label, nilai]) => ({ label, nilai: Math.round(nilai) })),
    total_potongan: Math.round(subtotal - penghasilan),
    penghasilan: Math.round(penghasilan),
    final,
  };
}

// Refund/pengembalian dana Shopee per pesanan (Dika 3 Des 22.59: jangan masuk rekap/laba).
// items = shopee_escrow.items (harga = nilai baris, refund:true bila barangnya diketahui),
// refund = |seller_return_refund|. Kembalikan { nilai, barang: [{ item_id, frac }] }:
// frac = bagian baris yang di-refund (1 = seluruh baris). Bila barangnya tidak diketahui,
// refund dibagi rata ke semua baris sesuai nilainya.
export function rincianRefund(items, refund) {
  const nilai = Math.round(Math.abs(n(refund)));
  const list = Array.isArray(items) ? items : [];
  if (!nilai || !list.length) return null;
  const tandai = list.filter((it) => it && it.refund);
  if (tandai.length) return { nilai, barang: tandai.map((it) => ({ item_id: it.item_id, frac: 1 })) };
  const total = list.reduce((s, it) => s + n(it && it.harga), 0);
  const frac = total > 0 ? Math.min(1, nilai / total) : 1;
  return { nilai, barang: list.map((it) => ({ item_id: it && it.item_id, frac })) };
}
