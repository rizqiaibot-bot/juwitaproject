import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://fake:fake@127.0.0.1:5432/fake";
const { syncResiDariShopee } = await import("../workers/shopee-import-orders.mjs");

function fakeDb(rows) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("FROM orders o JOIN marketplace_orders")) return { rows };
      return { rows: [] };
    },
  };
}

const resiDari = (map) => async (shop, sn) => (map[sn] ? { ok: true, tracking_number: map[sn], carrier: "SPX Instant" } : { ok: false, error: "belum_diatur" });

test("resi dari Shopee + tidak diatur aplikasi + status awal -> keluar gudang (Dikirim), stok tidak disentuh", async () => {
  const db = fakeDb([{ orderid: "ORD-1", wmsstatus: "Baru", mp_order_id: "SN1", shop_id: "724153261", app_atur: false }]);
  const r = await syncResiDariShopee(db, { getResi: resiDari({ SN1: "SPXID1" }) });
  assert.equal(r.resi, 1);
  assert.equal(r.keluar, 1);
  const upd = db.calls.find((c) => c.sql.includes("UPDATE orders"));
  assert.match(upd.sql, /wmsstatus = 'Dikirim'/);
  assert.deepEqual(upd.params, ["SPXID1", "SPX Instant", "ORD-1"]);
  assert.equal(db.calls.some((c) => /products|stock_mutations/.test(c.sql)), false);
});

test("resi diatur dari aplikasi -> hanya salin resi, tetap di gudang", async () => {
  const db = fakeDb([{ orderid: "ORD-2", wmsstatus: "Dipick", mp_order_id: "SN2", shop_id: "724153261", app_atur: true }]);
  const r = await syncResiDariShopee(db, { getResi: resiDari({ SN2: "SPXID2" }) });
  assert.equal(r.resi, 1);
  assert.equal(r.keluar, 0);
  const upd = db.calls.find((c) => c.sql.includes("UPDATE orders"));
  assert.doesNotMatch(upd.sql, /wmsstatus/);
});

test("status Packing/Siap Kirim tidak dikeluarkan walau resi ada", async () => {
  const db = fakeDb([{ orderid: "ORD-3", wmsstatus: "Packing", mp_order_id: "SN3", shop_id: "1214362884", app_atur: false }]);
  const r = await syncResiDariShopee(db, { getResi: resiDari({ SN3: "GK-1" }) });
  assert.equal(r.keluar, 0);
  assert.equal(r.resi, 1);
});

test("belum ada resi di Shopee -> tidak ada perubahan", async () => {
  const db = fakeDb([{ orderid: "ORD-4", wmsstatus: "Baru", mp_order_id: "SN4", shop_id: "724153261", app_atur: false }]);
  const r = await syncResiDariShopee(db, { getResi: resiDari({}) });
  assert.equal(r.resi, 0);
  assert.equal(db.calls.some((c) => c.sql.includes("UPDATE orders")), false);
});

test("SHOPEE_RESI_SYNC=0 mematikan", async () => {
  process.env.SHOPEE_RESI_SYNC = "0";
  try {
    const r = await syncResiDariShopee(fakeDb([]), {});
    assert.equal(r.disabled, true);
  } finally { delete process.env.SHOPEE_RESI_SYNC; }
});

test("belum ada resi tapi kurir diketahui -> kurir diisi (prioritas gudang)", async () => {
  const db = fakeDb([{ orderid: "ORD-5", wmsstatus: "Baru", mp_order_id: "SN5", shop_id: "724153261", app_atur: false }]);
  const r = await syncResiDariShopee(db, { getResi: async () => ({ ok: false, error: "belum_diatur", carrier: "SPX Instant Prioritas" }) });
  assert.equal(r.resi, 0);
  const upd = db.calls.find((c) => c.sql.includes("UPDATE orders SET courier"));
  assert.deepEqual(upd.params, ["SPX Instant Prioritas", "ORD-5"]);
});
