// TES: teks Bantuan tambah-produk ("Stok Awal 100 atau lebih ... konfirmasi") harus sesuai ambang
// konfirmasiLonjakanStok di index.html. Bila ambang diubah, teks tutorial ikut diperbarui.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const HTML = fs.readFileSync(new URL("../../index.html", import.meta.url), "utf8");
const BANTUAN = JSON.parse(fs.readFileSync(new URL("../../tutorial/bantuan.json", import.meta.url), "utf8"));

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

test("Stok Awal Tambah Produk: konfirmasi mulai tepat 100 (sesuai teks Bantuan)", () => {
  let ditanya = 0;
  const ctx = { confirm: () => { ditanya++; return false; }, formatStockQty: String, Number, Math };
  vm.createContext(ctx);
  vm.runInContext(ambilFungsi("konfirmasiLonjakanStok"), ctx);
  assert.equal(ctx.konfirmasiLonjakanStok(0, 99.999), true);
  assert.equal(ditanya, 0);
  assert.equal(ctx.konfirmasiLonjakanStok(0, 100), false);
  assert.equal(ditanya, 1);
  // Tambah Produk memanggil dengan stok sebelum = 0
  assert.match(HTML, /konfirmasiLonjakanStok\(0, stock\)/);

  const t = (Array.isArray(BANTUAN) ? BANTUAN : Object.values(BANTUAN).find(Array.isArray)).find((x) => x && x.id === "tambah-produk");
  assert.ok(t, "tutorial tambah-produk ada");
  assert.match(t.catatan, /Stok Awal 100 atau lebih: aplikasi minta konfirmasi/);
  assert.match(t.catatan, /Gudang > Monitor Stok > ikon pensil/);
  // Monitor Stok memang punya tombol pensil Edit stok
  assert.match(HTML, /onclick="openStokEdit\(\$\{Number\(p\.id\)\}\)" title="Edit stok"/);
});
