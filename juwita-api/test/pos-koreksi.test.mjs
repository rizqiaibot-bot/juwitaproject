import test from "node:test";
import assert from "node:assert/strict";
import { canKoreksi, parseKoreksiBody, planKoreksi, refundInfo, wibDate } from "../src/pos-koreksi.js";

// Kasus nyata ORD-20261202-544: Dimsum Mix 51 qty 2 seharusnya 1.
const ORDER = { total: 140000, subtotal: 140000, diskon: 0, bayar: 150000, kembalian: 10000 };
const ROWS = [
  { id: 6744, product_id: 178, product_name: "Dimsum Mix 51", qty: "2", price: 33000, subtotal: 66000 },
  { id: 6745, product_id: 756, product_name: "Sosis", qty: "1", price: 74000, subtotal: 74000 },
];

test("parseKoreksiBody: alasan wajib minimal 5 huruf", () => {
  assert.equal(parseKoreksiBody({ alasan: "  sal ", items: [{ id: 1, qty: 0 }] }).error, "invalid_reason");
  assert.equal(parseKoreksiBody({ alasan: "salah input", items: [] }).error, "invalid_items");
  assert.equal(parseKoreksiBody({ alasan: "salah input", items: [{ id: 1, qty: -1 }] }).error, "invalid_qty");
  assert.equal(parseKoreksiBody({ alasan: "salah input", items: [{ id: 1, qty: 0 }, { id: 1, qty: 0 }] }).error, "invalid_items");
  const ok = parseKoreksiBody({ alasan: "salah  input qty", items: [{ id: "6744", qty: "1" }] });
  assert.deepEqual(ok, { alasan: "salah input qty", items: [{ id: "6744", qty: 1 }] });
});

test("planKoreksi: ORD-544 qty 2->1, total & kembalian dihitung ulang, bayar tetap", () => {
  const p = planKoreksi(ORDER, ROWS, [{ id: "6744", qty: 1 }]);
  assert.equal(p.total_baru, 107000);
  assert.equal(p.selisih, 33000);
  assert.equal(p.kembalian_baru, 43000);
  assert.deepEqual(p.lines.map((l) => [l.id, l.qty_baru, l.kembali, l.subtotal_baru]), [[6744, 1, 1, 33000]]);
  assert.equal(p.sebelum.length, 2);
  assert.equal(p.sesudah.length, 2);
});

test("planKoreksi: hapus baris, tolak hapus semua, tolak tanpa perubahan", () => {
  const p = planKoreksi(ORDER, ROWS, [{ id: "6745", qty: 0 }]);
  assert.equal(p.total_baru, 66000);
  assert.equal(p.sesudah.length, 1);
  assert.equal(p.lines[0].kembali, 1);
  assert.equal(planKoreksi(ORDER, ROWS, [{ id: "6744", qty: 0 }, { id: "6745", qty: 0 }]).error, "all_removed");
  assert.equal(planKoreksi(ORDER, ROWS, [{ id: "6744", qty: 2 }]).error, "no_change");
  assert.equal(planKoreksi(ORDER, ROWS, [{ id: "999", qty: 0 }]).error, "item_not_found");
});

test("planKoreksi: qty desimal (barang timbang) dan diskon", () => {
  const rows = [
    { id: 1, product_id: 1, product_name: "Ayam kg", qty: "1.5", price: 40000, subtotal: 60000 },
    { id: 2, product_id: 2, product_name: "Telur", qty: "1", price: 30000, subtotal: 30000 },
  ];
  const p = planKoreksi({ total: 85000, diskon: 5000, bayar: 85000, kembalian: 0 }, rows, [{ id: "1", qty: 1.25 }]);
  assert.equal(p.lines[0].kembali, 0.25);
  assert.equal(p.subtotal_baru, 80000);
  assert.equal(p.total_baru, 75000);
  assert.equal(p.kembalian_baru, 10000);
});

test("refundInfo: tunai dari laci, QRIS refund manual, split utamakan tunai", () => {
  assert.deepEqual(refundInfo("cash", 33000), { account: "CASH", pesan: "Kembalikan Rp33.000 ke pembeli (tunai dari laci)" });
  assert.equal(refundInfo("qris", 5000).account, "QRIS");
  assert.match(refundInfo("qris", 5000).pesan, /^Refund manual Rp5\.000/);
  assert.equal(refundInfo("split: qris 50.000 cash 57.000", 1000).account, "CASH");
  assert.equal(refundInfo("transfer", 1000).account, null);
});

test("canKoreksi: owner/penjualan boleh; kasir hanya transaksinya sendiri hari ini", () => {
  const now = new Date("2026-12-02T08:00:00Z"); // 15.00 WIB
  const order = { kasir: "Eva", date: wibDate(now) + " 15:01" };
  const menus = (list) => (m) => list.includes(m);
  assert.equal(canKoreksi({ name: "Abi" }, order, { isOwner: true, now }), true);
  assert.equal(canKoreksi({ name: "Dika" }, order, { hasMenu: menus(["penjualan"]), now }), true);
  assert.equal(canKoreksi({ name: "eva " }, order, { hasMenu: menus(["pos"]), now }), true);
  assert.equal(canKoreksi({ name: "Rina" }, order, { hasMenu: menus(["pos"]), now }), false);
  assert.equal(canKoreksi({ name: "Eva" }, { ...order, date: "2026-12-01 15:01" }, { hasMenu: menus(["pos"]), now }), false);
  assert.equal(canKoreksi({ name: "Eva" }, order, { hasMenu: menus([]), now }), false);
});

test("planKoreksi: diskon per barang ikut prorata saat qty dikurangi", () => {
  const order = { total: 88000, diskon: 0, bayar: 100000, kembalian: 12000 };
  const rows = [{ id: 1, product_id: 7, product_name: "Nugget", qty: 2, price: 49000, subtotal: 88000 }];
  const p = planKoreksi(order, rows, [{ id: "1", qty: 1 }]);
  assert.equal(p.lines[0].subtotal_baru, 44000);
  assert.equal(p.total_baru, 44000);
  assert.equal(p.selisih, 44000);
  assert.equal(p.kembalian_baru, 56000);
});

// Permintaan Dika 3 Des 08.03: salah input barang -> ganti barang lewat koreksi.
test("parseKoreksiBody: tambah barang (boleh tanpa items), validasi qty & dobel", () => {
  const ok = parseKoreksiBody({ alasan: "salah barang", tambah: [{ product_id: 12, qty: "2" }] });
  assert.deepEqual(ok, { alasan: "salah barang", items: [], tambah: [{ product_id: "12", qty: 2 }] });
  assert.equal(parseKoreksiBody({ alasan: "salah barang", tambah: [{ product_id: 12, qty: 0 }] }).error, "invalid_qty");
  assert.equal(parseKoreksiBody({ alasan: "salah barang", tambah: [{ product_id: 1, qty: 1 }, { product_id: 1, qty: 1 }] }).error, "invalid_items");
  assert.equal(parseKoreksiBody({ alasan: "salah barang", items: [], tambah: [] }).error, "invalid_items");
});

test("planKoreksi: ganti barang (lama 0 + tambah baru), total naik -> tagih kurang, bayar ikut naik", () => {
  const p = planKoreksi(ORDER, ROWS, [{ id: "6745", qty: 0 }], [{ product_id: 900, name: "Bakso Panglima", price: 30000, qty: 3 }]);
  assert.equal(p.total_baru, 66000 + 90000);
  assert.equal(p.selisih, 140000 - 156000);
  assert.equal(p.kembalian_baru, 0);
  assert.equal(p.bayar_baru, 156000);
  assert.deepEqual(p.baru, [{ product_id: 900, product_name: "Bakso Panglima", qty: 3, price: 30000, subtotal: 90000, kembali: -3 }]);
  assert.equal(p.sesudah.filter((x) => x.tambah).length, 1);
  assert.equal(planKoreksi(ORDER, ROWS, [], [{ product_id: 1, name: "X", price: 0, qty: 1 }]).error, "no_price");
});

test("planKoreksi: naikkan qty -> stok keluar (kembali negatif)", () => {
  const p = planKoreksi(ORDER, ROWS, [{ id: "6744", qty: 3 }]);
  assert.equal(p.lines[0].kembali, -1);
  assert.equal(p.total_baru, 173000);
  assert.equal(p.bayar_baru, 173000);
});

test("refundInfo: total naik -> tagih kekurangan", () => {
  assert.deepEqual(refundInfo("cash", -16000), { account: "CASH", pesan: "Tagih kekurangan Rp16.000 ke pembeli (tunai masuk laci)" });
  assert.match(refundInfo("qris", -5000).pesan, /^Tagih kekurangan Rp5\.000/);
});

test("parseKoreksiBody + planKoreksi: ubah harga satuan (Dika 3 Des 22.14)", async () => {
  const { adaUbahHarga } = await import("../src/pos-koreksi.js");
  const ok = parseKoreksiBody({ alasan: "kasir salah harga", items: [{ id: "6744", qty: "2", harga: "30000" }] });
  assert.deepEqual(ok.items, [{ id: "6744", qty: 2, harga: 30000 }]);
  assert.equal(parseKoreksiBody({ alasan: "kasir salah harga", items: [{ id: 1, qty: 1, harga: "-5" }] }).error, "invalid_price");
  assert.equal(parseKoreksiBody({ alasan: "kasir salah harga", items: [{ id: 1, qty: 1, harga: "0" }] }).error, "invalid_price");
  assert.equal(adaUbahHarga(ok, ROWS), true);
  assert.equal(adaUbahHarga({ items: [{ id: "6744", qty: 1, harga: 33000 }] }, ROWS), false);
  assert.equal(adaUbahHarga({ items: [{ id: "6744", qty: 1 }] }, ROWS), false);
  // harga 33.000 -> 30.000, qty tetap 2: subtotal 60.000, total turun 6.000
  const p = planKoreksi(ORDER, ROWS, ok.items);
  assert.equal(p.total_baru, 134000);
  assert.equal(p.selisih, 6000);
  assert.deepEqual(p.lines.map((l) => [l.qty_baru, l.harga_baru, l.subtotal_baru, l.kembali]), [[2, 30000, 60000, 0]]);
  assert.equal(p.sesudah.find((x) => x.id === 6744).harga, 30000);
  // harga + qty sekaligus
  const p2 = planKoreksi(ORDER, ROWS, [{ id: "6744", qty: 1, harga: 35000 }]);
  assert.deepEqual(p2.lines.map((l) => [l.qty_baru, l.subtotal_baru, l.kembali]), [[1, 35000, 1]]);
  // harga sama = tidak ada perubahan
  assert.equal(planKoreksi(ORDER, ROWS, [{ id: "6744", qty: 2, harga: 33000 }]).error, "no_change");
});
