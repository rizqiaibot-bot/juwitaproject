import test from "node:test";
import assert from "node:assert/strict";
import { blokAksiBatalShopee, cekBatalKembaliRak, isBatalShopee, kembalikanStokPesananShopee } from "../src/shopee-batal.js";

test("blokAksiBatalShopee: kemas/kirim ditolak untuk pesanan batal, aksi lain & status normal boleh", () => {
  for (const a of ["pick", "packing", "pack", "ship"]) {
    assert.match(blokAksiBatalShopee(a, "CANCELLED"), /DIBATALKAN/, a);
    assert.match(blokAksiBatalShopee(a, "in_cancel"), /mengajukan/, a);
  }
  assert.equal(blokAksiBatalShopee("claim", "CANCELLED"), null);
  assert.equal(blokAksiBatalShopee("unclaim", "CANCELLED"), null);
  for (const st of ["READY_TO_SHIP", "PROCESSED", "", null, undefined]) assert.equal(blokAksiBatalShopee("ship", st), null);
  assert.equal(isBatalShopee("TO_RETURN"), true);
});

test("cekBatalKembaliRak: hanya Shopee CANCELLED yang belum berstatus akhir", () => {
  assert.deepEqual(cekBatalKembaliRak("Shopee", "Siap Kirim", "CANCELLED"), { ok: true });
  assert.deepEqual(cekBatalKembaliRak("Shopee", "Dipick", "CANCELLED"), { ok: true });
  assert.deepEqual(cekBatalKembaliRak("Shopee", "Batal", "CANCELLED"), { ok: true, already: true });
  assert.equal(cekBatalKembaliRak("Shopee", "Dikirim", "CANCELLED").ok, false);
  assert.equal(cekBatalKembaliRak("Shopee", "Siap Kirim", "IN_CANCEL").ok, false);
  assert.equal(cekBatalKembaliRak("Shopee", "Siap Kirim", "PROCESSED").ok, false);
  assert.equal(cekBatalKembaliRak("POS1", "Selesai", "CANCELLED").ok, false);
});

function dbPalsu({ sudah = false, keluar = [], stok = {} } = {}) {
  const log = [];
  return {
    log,
    async query(sql, params) {
      log.push([sql.replace(/\s+/g, " ").trim(), params]);
      if (/SELECT 1 FROM stock_mutations/.test(sql)) return { rows: sudah ? [{ "?column?": 1 }] : [] };
      if (/SUM\(quantity\)/.test(sql)) return { rows: keluar };
      if (/FROM products WHERE id/.test(sql)) return { rows: [{ id: params[0], name: "P" + params[0], stock: stok[params[0]] ?? 0 }] };
      return { rows: [] };
    },
  };
}

test("kembalikanStokPesananShopee: stok kembali sebanyak potongan impor, mutasi IN bersumber Batal Shopee", async () => {
  const db = dbPalsu({ keluar: [{ product_id: 95, qty: "2" }, { product_id: 82, qty: "1" }], stok: { 95: 5, 82: 0 } });
  const produk = await kembalikanStokPesananShopee(db, { orderid: "ORD-1", mp_order_id: "SN1" });
  assert.deepEqual(produk, [95, 82]);
  const ins = db.log.filter(([s]) => s.startsWith("INSERT INTO stock_mutations"));
  assert.equal(ins.length, 2);
  assert.deepEqual(ins[0][1], [95, "P95", 2, 5, 7, "Batal Shopee: SN1 (ORD-1)"]);
  assert.equal(db.log.find(([s]) => /SUM\(quantity\)/.test(s))[1][0], "Shopee: SN1");
});

test("kembalikanStokPesananShopee: idempoten (sudah pernah dikembalikan -> tidak menambah stok)", async () => {
  const db = dbPalsu({ sudah: true, keluar: [{ product_id: 95, qty: 2 }] });
  assert.deepEqual(await kembalikanStokPesananShopee(db, { orderid: "ORD-1", mp_order_id: "SN1" }), []);
  assert.equal(db.log.some(([s]) => s.startsWith("UPDATE products")), false);
});
