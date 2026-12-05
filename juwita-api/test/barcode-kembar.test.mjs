// TES barcode kembar (index.html): scan kasir tidak lagi diam-diam mengambil produk pertama bila
// satu barcode dipakai >1 produk; form produk memberi tahu barcode dobel; Daftar Produk bisa
// menyaring produk berbarcode kembar; produk baru tanpa barcode tidak diberi barcode acak.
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

const PRODUK = [
  { id: 172, name: "NEW GALAXSY KULIT DIMSUM 1kg (9cm)", barcode: "2000000001579", price: 37000, stock: 0 },
  { id: 122, name: "SUMPIT SETIA ABADI", barcode: "2000000001579 ", price: 11400, stock: 8 },
  { id: 5, name: "SOSIS", barcode: "8991111111111", price: 10000, stock: 3 },
  { id: 6, name: "TANPA BARCODE", barcode: "", price: 1000, stock: 1 },
  { id: 7, name: "TANPA BARCODE 2", barcode: null, price: 1000, stock: 1 },
  { id: 1, name: "MAKARONI", barcode: "8888900322062", price: 24000, stock: 1 },
  { id: 4, name: "KULIT DIMSUM BULAT", barcode: "8888900322062", price: 15000, stock: 12 },
];

function buatCtx() {
  const el = {};
  const ctx = {
    document: { getElementById: (id) => (el[id] ||= { value: "", textContent: "", innerHTML: "", style: {}, classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } } }) },
    products: PRODUK,
    el,
  };
  vm.createContext(ctx);
  vm.runInContext(`var editingProductId = null, catalogHanyaKembar = false, catalogFiltered = [], catalogPage = 1;
    function renderCatalogPage() {}
    ${ambilFungsi("normBarcode")}
    ${ambilFungsi("produkDenganBarcode")}
    ${ambilFungsi("produkBarcodeKembar")}
    ${ambilFungsi("cekBarcodeFormProduk")}
    ${ambilFungsi("toggleCatalogKembar")}
    ${ambilFungsi("renderCatalogTable")}`, ctx);
  return ctx;
}

test("produkDenganBarcode: semua produk dengan barcode sama (spasi diabaikan), kosong tidak cocok", () => {
  const c = buatCtx();
  assert.deepEqual([...c.produkDenganBarcode("2000000001579", PRODUK).map((p) => p.id)], [172, 122]);
  assert.deepEqual([...c.produkDenganBarcode(" 8991111111111 ", PRODUK).map((p) => p.id)], [5]);
  assert.equal(c.produkDenganBarcode("", PRODUK).length, 0);
  assert.equal(c.produkDenganBarcode(null, PRODUK).length, 0);
  // kecualikan produk yang sedang diedit
  assert.deepEqual([...c.produkDenganBarcode("2000000001579", PRODUK, "172").map((p) => p.id)], [122]);
});

test("produkBarcodeKembar: hanya barcode >1 produk, berurutan per barcode lalu id", () => {
  const c = buatCtx();
  assert.deepEqual([...c.produkBarcodeKembar(PRODUK).map((p) => p.id)], [122, 172, 1, 4]);
});

test("form produk: info muncul bila barcode dipakai produk lain, tidak untuk dirinya sendiri", () => {
  const c = buatCtx();
  c.el.newProdBarcode = { value: "8888900322062" };
  assert.equal(c.cekBarcodeFormProduk().length, 2);
  assert.match(c.el.newProdBarcodeInfo.textContent, /MAKARONI \(#1\)/);
  assert.equal(c.el.newProdBarcodeInfo.style.display, "");
  vm.runInContext("editingProductId = 5", c);
  c.el.newProdBarcode.value = "8991111111111";
  assert.equal(c.cekBarcodeFormProduk().length, 0);
  assert.equal(c.el.newProdBarcodeInfo.style.display, "none");
});

test("Daftar Produk: tombol Barcode kembar menyaring & bisa digabung pencarian", () => {
  const c = buatCtx();
  c.renderCatalogTable();
  assert.equal(vm.runInContext("catalogFiltered.length", c), PRODUK.length);
  assert.match(c.el.catalogKembarLabel.textContent, /Barcode kembar \(2\)/);
  c.toggleCatalogKembar();
  assert.deepEqual([...vm.runInContext("catalogFiltered.map(p => p.id)", c)], [122, 172, 1, 4]);
  c.el.catalogSearch.value = "dimsum";
  c.renderCatalogTable();
  assert.deepEqual([...vm.runInContext("catalogFiltered.map(p => p.id)", c)], [172, 4]);
  c.toggleCatalogKembar();
  assert.equal(vm.runInContext("catalogFiltered.length", c), 2); // pencarian dimsum di semua produk
});

test("scan kasir: barcode kembar membuka pilihan, bukan produk pertama", () => {
  const i = HTML.indexOf('document.getElementById("scanInput").addEventListener("keydown"');
  const blok = HTML.slice(i, i + 3500);
  assert.match(blok, /produkDenganBarcode\(val, products\)/);
  assert.match(blok, /pilihBarcodeBuka\(val, samaBarcode\)/);
  assert.doesNotMatch(blok, /products\.find\(p => p\.barcode && p\.barcode === val\)/);
});

test("produk baru tanpa barcode tidak diberi barcode acak 899...", () => {
  assert.doesNotMatch(HTML, /"899" \+ String\(Math\.floor\(Math\.random/);
  assert.match(HTML, /barcode: barcode \|\| null,/);
});

// Tinjau 5 Des: 151 produk punya barcode iPOS "20..." 13 digit (bentuk barcode timbangan Precio).
// Dulu scan selalu dibaca sebagai timbangan -> "PLU 00000 tidak ditemukan" (contoh uji 2000000001579 pun gagal).
test("barcode produk berawalan 20 tidak dibaca sebagai barcode timbangan; barcode timbangan asli tetap terbaca", () => {
  const c = {};
  vm.createContext(c);
  vm.runInContext([ambilFungsi("normBarcode"), ambilFungsi("produkDenganBarcode"), ambilFungsi("parsePrecioBarcode"),
    ambilFungsi("precioBilaBukanBarcodeProduk")].join("\n"), c);
  const list = [{ id: 122, barcode: "2000000001579" }, { id: 172, barcode: "2000000001579" }, { id: 9, plu: "10022", barcode: null }];
  assert.equal(c.precioBilaBukanBarcodeProduk("2000000001579", list), null);
  assert.equal(c.produkDenganBarcode("2000000001579", list).length, 2, "lanjut ke jendela pilih barcode kembar");
  const t = c.precioBilaBukanBarcodeProduk("2010022002409", list);
  assert.equal(t.plu, "10022");
  assert.equal(t.weightGrams, 240);
  const scan = HTML.slice(HTML.indexOf('getElementById("scanInput").addEventListener("keydown"'));
  assert.match(scan.slice(0, 600), /precioBilaBukanBarcodeProduk\(val, products\)/);
});
