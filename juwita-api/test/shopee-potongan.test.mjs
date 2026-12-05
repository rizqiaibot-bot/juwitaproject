import test from "node:test";
import assert from "node:assert/strict";
import { rincianPotongan } from "../src/shopee-potongan.js";

test("cocok dengan Seller Centre (ORD-20261203-742: 139.400 -> 111.664)", () => {
  const r = rincianPotongan({ order_selling_price: 139400, commission_fee: 12546, seller_order_processing_fee: 1250,
    service_fee: 13243, withholding_tax: 697, actual_shipping_fee: 12000, shopee_shipping_rebate: 12000, escrow_amount: 111664 });
  assert.deepEqual(r.potongan, [
    { label: "Biaya Platform", nilai: 13796 },
    { label: "Biaya Layanan (Gratis Ongkir XTRA dll)", nilai: 13243 },
    { label: "Pajak", nilai: 697 },
  ]);
  assert.equal(r.total_potongan, 27736);
  assert.equal(r.penghasilan, 111664);
});

test("selisih tak terpetakan muncul sebagai Biaya Lainnya", () => {
  const r = rincianPotongan({ order_selling_price: 10000, commission_fee: 1000, escrow_amount: 8500 });
  assert.deepEqual(r.potongan.at(-1), { label: "Biaya Lainnya", nilai: 500 });
  assert.equal(rincianPotongan(null), null);
});

import { rincianRefund } from "../src/shopee-potongan.js";

test("rincianRefund: barang bertanda refund dipakai utuh", () => {
  const r = rincianRefund([{ item_id: 1, harga: 34010, refund: true }, { item_id: 2, harga: 25490 }], -34010);
  assert.deepEqual(r, { nilai: 34010, barang: [{ item_id: 1, frac: 1 }] });
});

test("rincianRefund: tanpa tanda -> dibagi rata sesuai nilai, maksimal seluruh baris", () => {
  assert.deepEqual(rincianRefund([{ item_id: 7, harga: 216000 }], -108000), { nilai: 108000, barang: [{ item_id: 7, frac: 0.5 }] });
  assert.deepEqual(rincianRefund([{ item_id: 7, harga: 50000 }], -58000).barang, [{ item_id: 7, frac: 1 }]);
});

test("rincianRefund: tanpa refund -> null", () => {
  assert.equal(rincianRefund([{ item_id: 1, harga: 1000 }], 0), null);
  assert.equal(rincianRefund([], -5000), null);
});

// Data live 261202SVX0CQ38 (tinjau 5 Des 09.40): refund penuh -> escrow 0 & order_selling_price 0.
// Potongan harus 0 (bukan seluruh harga), barangnya keluar lewat rincianRefund (frac 1).
test("refund penuh: potongan 0, barang dikeluarkan utuh lewat refund", () => {
  const inc = { order_original_price: 42400, order_seller_discount: 42400, seller_return_refund: -42400,
    buyer_total_amount: 3400, estimated_shipping_fee: 16500, escrow_amount: 0, order_selling_price: 0 };
  const r = rincianPotongan(inc);
  assert.equal(r.total_potongan, 0);
  assert.equal(r.penghasilan, 0);
  assert.deepEqual(r.potongan, []);
  assert.deepEqual(rincianRefund([{ item_id: 41121339024, harga: 42400, qty: 2 }], inc.seller_return_refund),
    { nilai: 42400, barang: [{ item_id: 41121339024, frac: 1 }] });
});
