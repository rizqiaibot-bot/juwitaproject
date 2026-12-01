import test from "node:test";
import assert from "node:assert/strict";
import { usableName, shopeeCustomerName, aggregateCustomers } from "../src/customer-name.js";

test("shopeeCustomerName: nama penerima label didahulukan, bukan username", () => {
  assert.equal(shopeeCustomerName({ buyer_user_name: "budi_shop88", recipient_address: { name: "Budi Santoso" } }), "Budi Santoso");
  // Nama disamarkan penuh -> username
  assert.equal(shopeeCustomerName({ buyer_user_name: "budi_shop88", recipient_address: { name: "****" } }), "budi_shop88");
  assert.equal(shopeeCustomerName({}), "Marketplace Customer");
  assert.equal(shopeeCustomerName(null), "Marketplace Customer");
});

test("usableName: rapikan spasi, kosong/bintang -> ''", () => {
  assert.equal(usableName("  Budi   Santoso "), "Budi Santoso");
  assert.equal(usableName("B***i"), "B***i"); // samaran sebagian tetap dipakai
  for (const v of [null, undefined, "", "  ", "****", "-"]) assert.equal(usableName(v), "");
});

test("aggregateCustomers: kelompok per username Shopee, nama penerima terbaru", () => {
  const out = aggregateCustomers([
    { channel: "Shopee", customer: "budi_shop88", total: 50000, ts: "2026-11-20 10:00", recipient_name: "Budi", buyer_username: "budi_shop88", phone: "62811" },
    { channel: "Shopee", customer: "budi_shop88", total: 70000, ts: "2026-11-30 09:00", recipient_name: "Budi Santoso", buyer_username: "BUDI_shop88", phone: "62822" },
    { channel: "POS1", customer: "Walk-in Customer", total: 10000, ts: "2026-11-30 12:00" },
    { channel: "POS2", customer: "Tanpa Nama", total: 5000, ts: "2026-11-29 12:00" },
    { channel: "POS1", customer: "Bu Ani", total: 30000, ts: "2026-11-28 12:00" },
    { channel: "WhatsApp", customer: "bu ani", total: 40000, ts: "2026-11-29 08:00" },
  ]);
  assert.equal(out.length, 3);
  const budi = out[0];
  assert.equal(budi.nama, "Budi Santoso");
  assert.equal(budi.username, "budi_shop88");
  assert.equal(budi.total, 120000);
  assert.equal(budi.transaksi, 2);
  assert.equal(budi.terakhir, "2026-11-30 09:00");
  assert.equal(budi.kontak, "62822");
  const ani = out[1];
  assert.equal(ani.total, 70000);
  assert.deepEqual(ani.channels, ["POS1", "WhatsApp"]);
  assert.equal(ani.nama, "bu ani"); // nama dari transaksi terbaru
  const umum = out[2];
  assert.equal(umum.umum, true);
  assert.equal(umum.transaksi, 2);
});
