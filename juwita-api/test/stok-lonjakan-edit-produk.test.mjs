// TES (index.html) penjaga stok:
// 1. konfirmasiLonjakanStok (bbb1cb5, live 5 Des): salah ketik "22.565" kg -> 22565 wajib dikonfirmasi.
//    Kasus diambil dari data live stock_mutations 1-5 Des.
// 2. stokProdukDiubah (tinjau 5 Des 10.07): Edit Produk dulu SELALU mengirim stok (angka saat form dibuka)
//    -> penjualan yang terjadi sementara itu terhapus diam-diam (data live: KECAP 3263 2->3, Tofu 1782 26->27,
//    KULIT (POS) 1794 15,065->15,565 tepat setelah penjualan POS). Kini stok hanya dikirim bila kotaknya diubah.
// Fungsi diekstrak dari index.html asli.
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

function buatCtx() {
  const ctx = { ditanya: [], jawab: true };
  ctx.confirm = (m) => { ctx.ditanya.push(m); return ctx.jawab; };
  vm.createContext(ctx);
  vm.runInContext(ambilFungsi("formatStockQty") + ambilFungsi("konfirmasiLonjakanStok") + ambilFungsi("stokProdukDiubah") + ambilFungsi("stokBasiEditProduk"), ctx);
  return ctx;
}

test("lonjakan: salah ketik live (22.565 kg, Pak Den 18000) wajib dikonfirmasi; batal = tidak disimpan", () => {
  const c = buatCtx();
  c.jawab = false;
  assert.equal(c.konfirmasiLonjakanStok(42.565, 22565), false);
  assert.equal(c.konfirmasiLonjakanStok(0, 18000), false);
  assert.equal(c.konfirmasiLonjakanStok("0", 18000), false, "stok awal berupa teks (dataset form) tetap terbaca");
  assert.equal(c.ditanya.length, 3);
  assert.match(c.ditanya[0], /KOMA/);
});

test("lonjakan: hitung fisik wajar (data live) tidak ditanya", () => {
  const c = buatCtx();
  for (const [b, a] of [[0, 26], [0, 97], [21, 100], [-5, 25], [40, 160], [9, 30], [3, 45], [0, 50]]) {
    assert.equal(c.konfirmasiLonjakanStok(b, a), true, b + " -> " + a);
  }
  assert.equal(c.ditanya.length, 0);
});

test("lonjakan: stok minus memakai dasar 1 (−58 -> 80 ditanya), turun tidak pernah ditanya", () => {
  const c = buatCtx();
  c.konfirmasiLonjakanStok(-58, 80);
  assert.equal(c.ditanya.length, 1);
  c.konfirmasiLonjakanStok(22565, 22.565);
  assert.equal(c.ditanya.length, 1);
});

test("edit produk: stok tidak diubah = tidak dikirim (penjualan sementara tidak terhapus)", () => {
  const c = buatCtx();
  assert.equal(c.stokProdukDiubah("2", "2"), false);
  assert.equal(c.stokProdukDiubah("15.065", "15.065"), false);
  assert.equal(c.stokProdukDiubah("15.065", "15.0650"), false, "beda tulisan, angka sama");
  assert.equal(c.stokProdukDiubah("-1", "-1"), false, "stok minus tidak disentuh (dulu ditolak server invalid_stock -> nama gagal disimpan)");
  assert.equal(c.stokProdukDiubah("", ""), false, "stok null");
});

test("edit produk: stok diubah = dikirim; kosong/minus/bukan angka ditolak", () => {
  const c = buatCtx();
  assert.deepEqual({ ...c.stokProdukDiubah("2", "5") }, { stok: 5 });
  assert.deepEqual({ ...c.stokProdukDiubah("-1", "0") }, { stok: 0 });
  assert.deepEqual({ ...c.stokProdukDiubah(undefined, "7.5") }, { stok: 7.5 });
  assert.equal(c.stokProdukDiubah("2", ""), null);
  assert.equal(c.stokProdukDiubah("2", "-3"), null);
  assert.equal(c.stokProdukDiubah("2", "abc"), null);
});

test("edit produk & tambah produk memakai penjaga di jalur simpan", () => {
  const i = HTML.indexOf('document.getElementById("addProductForm").addEventListener("submit"');
  const blok = HTML.slice(i, i + 9000);
  assert.match(blok, /stokProdukDiubah\(stockEl\.dataset\.awal, stockEl\.value\)/);
  assert.match(blok, /stokBasiEditProduk\(dasarStok, stokKini\)/);
  assert.match(blok, /if \(!konfirmasiLonjakanStok\(dasarStok, ubahStok\.stok\)\) return;\s*updates\.stock = ubahStok\.stok;/);
  // cek stok server dilakukan SEBELUM update dan hanya bila stok diubah
  const iCek = blok.indexOf("select('*').eq('id', editingProductId).maybeSingle()");
  assert.ok(iCek > blok.indexOf("if (ubahStok) {") && iCek < blok.indexOf("sb.from('products').update(updates)"));
  assert.doesNotMatch(blok, /updates\.stock = stockValue/);
  assert.match(blok, /if \(!konfirmasiLonjakanStok\(0, stock\)\) return;/);
  assert.match(ambilFungsi("editProduct"), /stockInput\.dataset\.awal = stockInput\.value/);
  assert.match(ambilFungsi("resetProductForm"), /delete el\.dataset\.awal/);
});

// Tinjau 5 Des 10.58: stok SENGAJA diubah di Edit Produk = angka mutlak. Bila sementara form terbuka ada
// penjualan (data live: 14-34 "Perubahan Stok" per hari lewat Edit Produk), penjualan itu terhapus -> konfirmasi.
test("edit produk: stok server berubah sejak form dibuka = basi (konfirmasi); sama/tak terbaca = tidak", () => {
  const c = buatCtx();
  assert.equal(c.stokBasiEditProduk("26", 25), true, "terjual 1 sementara form terbuka");
  assert.equal(c.stokBasiEditProduk("15.065", "14.565"), true, "barang timbang, numeric dari server berupa teks");
  assert.equal(c.stokBasiEditProduk("-1", 3), true, "penerimaan PO saat form terbuka");
  assert.equal(c.stokBasiEditProduk("15.065", "15.065000"), false, "numeric pg berekor nol = sama");
  assert.equal(c.stokBasiEditProduk("2", 2), false);
  assert.equal(c.stokBasiEditProduk("2", null), false, "stok server gagal dibaca -> perilaku lama, tidak memblokir");
  assert.equal(c.stokBasiEditProduk("", 5), false, "stok awal kosong (null di DB)");
  assert.equal(c.stokBasiEditProduk(undefined, 5), false);
});

// Tinjau 5 Des 11.16: blok "if (ubahStok)" dijalankan di vm. Dulu Batal menyarankan "buka Edit lagi", padahal
// editProduct membaca array products lokal yang masih basi -> angka lama muncul lagi, dialog berulang.
function jalankanBlokUbahStok({ awal, ketik, server, jawab }) {
  const i = HTML.indexOf("if (ubahStok) {", HTML.indexOf('document.getElementById("addProductForm").addEventListener("submit"'));
  let j = HTML.indexOf("{", i), dalam = 0;
  for (; j < HTML.length; j++) {
    if (HTML[j] === "{") dalam++;
    else if (HTML[j] === "}" && --dalam === 0) break;
  }
  const c = buatCtx();
  c.jawab = jawab;
  c.toast = [];
  c.showToast = (m) => c.toast.push(m);
  c.digambar = 0;
  c.renderMonitorStok = c.renderCatalogTable = () => { c.digambar++; };
  c.products = [{ id: 7, stock: awal }];
  c.editingProductId = 7;
  c.name = "Tofu";
  c.stockEl = { value: ketik, dataset: { awal } };
  c.updates = {};
  c.sb = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => (server === "gagal" ? { data: null, error: { message: "x" } } : { data: { id: 7, stock: server }, error: null }) }) }) }) };
  vm.runInContext("var ubahStok = stokProdukDiubah(stockEl.dataset.awal, stockEl.value); var hasil = (async function () {" + HTML.slice(i, j + 1) + " return 'lanjut'; })();", c);
  return c.hasil.then((h) => ({ h, c }));
}

test("edit produk: Batal saat stok basi memuat stok terbaru ke form & data lokal; OK tetap simpan", async () => {
  let { h, c } = await jalankanBlokUbahStok({ awal: "26", ketik: "30", server: "25.000", jawab: false });
  assert.equal(h, undefined, "Batal = tidak lanjut simpan");
  assert.equal(c.updates.stock, undefined);
  assert.equal(c.stockEl.value, "25");
  assert.equal(c.stockEl.dataset.awal, "25");
  assert.equal(c.products[0].stock, "25.000", "buka Edit lagi menampilkan angka terbaru");
  assert.match(c.toast[0], /25/);
  assert.ok(c.digambar >= 2, "Monitor Stok & Katalog digambar ulang (poll tak akan mendeteksi perubahan lagi)");

  ({ h, c } = await jalankanBlokUbahStok({ awal: "26", ketik: "30", server: 25, jawab: true }));
  assert.equal(h, "lanjut");
  assert.equal(c.updates.stock, 30);

  ({ h, c } = await jalankanBlokUbahStok({ awal: "26", ketik: "30", server: 26, jawab: false }));
  assert.equal(h, "lanjut", "stok tidak berubah di server = tanpa dialog");
  assert.equal(c.ditanya.length, 0);
  assert.equal(c.updates.stock, 30);

  ({ h, c } = await jalankanBlokUbahStok({ awal: "26", ketik: "30", server: "gagal", jawab: false }));
  assert.equal(h, "lanjut", "stok server gagal dibaca = perilaku lama");
  assert.equal(c.updates.stock, 30);

  // lonjakan memakai stok terbaru: 2 -> 300 ditanya walau saat dibuka 50
  ({ h, c } = await jalankanBlokUbahStok({ awal: "50", ketik: "300", server: 2, jawab: true }));
  assert.equal(c.ditanya.length, 2, "dialog basi + dialog lonjakan");
});
