import { test } from "node:test";
import assert from "node:assert/strict";
process.env.DATABASE_URL ||= "postgres://x@localhost/x";
const { buildMapping } = await import("../workers/shopee-import-orders.mjs");

const prodById = { 67: { id: 67, name: "AYAM UTUH" } };
const mappings = [{ product_id: 67, shopee_item_id: 111, isi: 1 }];

test("harga item = harga di pesanan, bukan harga channel", () => {
  const payload = { item_list: [{ item_id: 111, model_quantity_purchased: 2, model_discounted_price: 39900, model_original_price: 45000 }] };
  const { mapped } = buildMapping(payload, mappings, prodById, { 67: 38909 });
  assert.equal(mapped[0].price, 39900);
  assert.equal(mapped[0].subtotal, 79800);
});

test("payload tanpa harga -> pakai harga channel", () => {
  const payload = { item_list: [{ item_id: 111, model_quantity_purchased: 1 }] };
  const { mapped, unmapped } = buildMapping(payload, mappings, prodById, { 67: 38909 });
  assert.equal(mapped[0].price, 38909);
  assert.equal(unmapped.length, 0);
});
