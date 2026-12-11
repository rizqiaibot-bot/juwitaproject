// TES cetak ulang struk kasir dari Daftar Penjualan (permintaan Dika 11 Des 09.47).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const HTML = fs.readFileSync(new URL("../../index.html", import.meta.url), "utf8");
function ambilFungsi(nama) {
  const awal = HTML.indexOf("function " + nama + "(");
  assert.notEqual(awal, -1, "tidak ditemukan: " + nama);
  let i = HTML.indexOf("{", awal), dalam = 0;
  for (; i < HTML.length; i++) {
    if (HTML[i] === "{") dalam++;
    else if (HTML[i] === "}" && --dalam === 0) break;
  }
  return HTML.slice(awal, i + 1);
}
const ctx = { escHtml: (s) => String(s), fmtOrderDate: (o) => o.date, JUWITA_TOKO: { telp: "082163134233" } };
vm.createContext(ctx);
vm.runInContext(`${ambilFungsi("strukRow")}\n${ambilFungsi("isPosOrder")}\n${ambilFungsi("strukUlangHtml")}`, ctx);

test("struk ulang: barang, diskon barang, total, bayar/kembalian, kasir", () => {
  const o = { orderId: "ORD-1", date: "11/12", channel: "POS1", customer: "Walk-in", total: 21000,
    payment_method: "cash", bayar: 50000, kembalian: 29000, kasir: "Eva" };
  const h = ctx.strukUlangHtml(o, [
    { product_name: "Nugget", qty: 2, price: 8000, subtotal: 15000 },
    { product_name: "Ayam", qty: 0.5, price: 12000, subtotal: 6000 },
  ]);
  assert.match(h, /CETAK ULANG/);
  assert.match(h, /Eva/);
  assert.match(h, /8\.000 x 2/);
  assert.match(h, /12\.000\/kg x 0,5 kg/);
  assert.match(h, /Diskon<\/span><span class="s">-1\.000/);
  assert.match(h, /TOTAL<\/span><span class="v">21\.000/);
  assert.match(h, /Kembalian<\/span><span class="v">29\.000/);
  assert.match(h, /CASH/);
});

test("tombol Struk hanya untuk transaksi kasir POS", () => {
  assert.equal(ctx.isPosOrder({ channel: "POS2" }), true);
  assert.equal(ctx.isPosOrder({ channel: "Shopee" }), false);
});
