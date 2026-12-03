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
