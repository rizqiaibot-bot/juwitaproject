import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://fake:fake@127.0.0.1:5432/fake";
const { keputusanStatus, sinkronStatusAntrean } = await import("../workers/shopee-import-orders.mjs");

test("keputusan status: dikirim lewat Shopee keluar gudang apa pun status gudang", () => {
  for (const w of ["Baru", "Diambil", "Dipick", "Packing", "Siap Kirim"]) {
    assert.equal(keputusanStatus("SHIPPED", w, true), "dikirim", w);
    assert.equal(keputusanStatus("TO_CONFIRM_RECEIVE", w, false), "dikirim", w);
  }
  assert.equal(keputusanStatus("COMPLETED", "Baru", false), "dikirim");
});

test("keputusan status: PROCESSED hanya bila belum diatur aplikasi & belum dikemas", () => {
  assert.equal(keputusanStatus("PROCESSED", "Baru", false), "cek_resi");
  assert.equal(keputusanStatus("PROCESSED", "Dipick", false), "cek_resi");
  assert.equal(keputusanStatus("PROCESSED", "Baru", true), "tetap");
  assert.equal(keputusanStatus("PROCESSED", "Siap Kirim", false), "tetap");
  assert.equal(keputusanStatus("READY_TO_SHIP", "Baru", false), "tetap");
});

test("keputusan status: batal ditandai, status akhir tidak disentuh", () => {
  assert.equal(keputusanStatus("CANCELLED", "Baru", false), "batal");
  assert.equal(keputusanStatus("IN_CANCEL", "Siap Kirim", true), "batal");
  assert.equal(keputusanStatus("SHIPPED", "Dikirim", false), "tetap");
  assert.equal(keputusanStatus("CANCELLED", "Batal", false), "tetap");
});

test("sinkronStatusAntrean: memperbarui gudang sesuai status Shopee (db palsu)", async () => {
  const antrean = [
    { orderid: "ORD-1", wmsstatus: "Siap Kirim", resi: "R1", mid: 1, mp_order_id: "SN1", shop_id: "111", app_atur: true },
    { orderid: "ORD-2", wmsstatus: "Baru", resi: "-", mid: 2, mp_order_id: "SN2", shop_id: "111", app_atur: false },
    { orderid: "ORD-3", wmsstatus: "Baru", resi: "-", mid: 3, mp_order_id: "SN3", shop_id: "111", app_atur: false },
    { orderid: "ORD-4", wmsstatus: "Baru", resi: "-", mid: 4, mp_order_id: "SN4", shop_id: "111", app_atur: false },
    { orderid: "ORD-5", wmsstatus: "Baru", resi: "-", mid: 5, mp_order_id: "SN5", shop_id: "111", app_atur: false },
  ];
  const status = { SN1: "SHIPPED", SN2: "PROCESSED", SN3: "READY_TO_SHIP", SN4: "CANCELLED", SN5: "PROCESSED" };
  const updates = [];
  const dibatalkan = [];
  const db = {
    async query(sql, params) {
      if (/FROM orders o JOIN marketplace_orders/.test(sql)) return { rows: antrean };
      if (/UPDATE orders SET wmsstatus = 'Dikirim'/.test(sql)) updates.push(params);
      return { rows: [] };
    },
  };
  const r = await sinkronStatusAntrean(db, {
    getDetail: async (shop, sns) => sns.map((sn) => ({ order_sn: sn, order_status: status[sn] })),
    kembalikanStok: async (db, r) => { dibatalkan.push(r.orderid); return { produk: [9] }; },
    getResi: async (shop, sn) => (sn === "SN2" ? { ok: true, tracking_number: "SPX123", carrier: "SPX Instant" } : { ok: false }),
  });
  assert.equal(r.dikirim, 2);
  assert.equal(r.batal, 1);
  assert.deepEqual(updates.map((u) => u[3]).sort(), ["ORD-1", "ORD-2"]);
  const u2 = updates.find((u) => u[3] === "ORD-2");
  assert.equal(u2[0], "SPX123");
  assert.deepEqual(dibatalkan, ["ORD-4"]);
});
