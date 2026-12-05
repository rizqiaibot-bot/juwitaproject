// TES Daftar Penjualan (index.html): filter POS 2 / Semua POS, halaman tidak loncat ke 1 saat
// data disegarkan (polling 30 dtk), total Rp hasil filter, pesanan tersimpan tanpa nama.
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

function buatCtx(orders) {
  const el = {};
  const ctx = {
    document: { getElementById: (id) => (el[id] ||= { innerText: "", textContent: "", innerHTML: "", value: "" }) },
    shopeeInfoCache: new Map(),
    fmtOrderDate: (o) => o.date,
    renderPenjualanPage() { ctx.halamanDirender = ctx.penjualanPage; },
    el,
  };
  vm.createContext(ctx);
  vm.runInContext(`var ordersData = ${JSON.stringify(orders)}; var filterStatus = "all", filterChannel = "all",
    filterWmsStatus = "all", filterSearchText = "", penjDateFrom = "", penjDateTo = "";
    var penjualanFilteredSorted = [], penjualanPage = 1, penjualanTotalRp = 0;
    ${ambilFungsi("rekapBukanBatal")}
    ${ambilFungsi("penjualanFilterBerubah")}
    ${ambilFungsi("renderPenjualanTable")}`, ctx);
  return ctx;
}

const ORDERS = [];
for (let i = 1; i <= 50; i++) ORDERS.push({ orderId: "P1-" + i, channel: "POS1", total: 1000, payStatus: "Lunas", wmsStatus: "Selesai", customer: "Walk-in Customer", date: "2026-12-04 10:" + String(i).padStart(2, "0") });
for (let i = 1; i <= 30; i++) ORDERS.push({ orderId: "P2-" + i, channel: "POS2", total: 2000, payStatus: "Lunas", wmsStatus: "Selesai", customer: "Walk-in Customer", date: "2026-12-04 11:" + String(i).padStart(2, "0") });
ORDERS.push({ orderId: "S-1", channel: "Shopee", shop_id: "724153261", total: 5000, payStatus: "Batal", wmsStatus: "Batal", customer: "x", date: "2026-12-04 12:00" });
ORDERS.push({ orderId: "S-2", channel: "Shopee", shop_id: "724153261", total: 7000, payStatus: "Lunas", wmsStatus: "Dikirim", customer: "y", date: "2026-12-04 12:01" });

test("filter POS 2 dan Semua POS", () => {
  const c = buatCtx(ORDERS);
  c.filterChannel = "POS2"; c.penjualanFilterBerubah();
  assert.equal(c.penjualanFilteredSorted.length, 30);
  assert.equal(c.penjualanTotalRp, 60000);
  c.filterChannel = "POS"; c.penjualanFilterBerubah();
  assert.equal(c.penjualanFilteredSorted.length, 80);
  c.filterChannel = "POS1"; c.penjualanFilterBerubah();
  assert.equal(c.penjualanFilteredSorted.length, 50);
});

test("total Rp tidak menghitung pesanan Batal", () => {
  const c = buatCtx(ORDERS);
  c.filterChannel = "Shopee1"; c.penjualanFilterBerubah();
  assert.equal(c.penjualanFilteredSorted.length, 2);
  assert.equal(c.penjualanTotalRp, 7000);
  assert.equal(c.el["stat-batal"].innerText, 1);
});

test("segarkan data (polling) tidak mengembalikan ke halaman 1; ubah filter -> halaman 1", () => {
  const c = buatCtx(ORDERS);
  c.renderPenjualanTable();
  c.penjualanPage = 3;
  c.renderPenjualanTable();
  assert.equal(c.halamanDirender, 3);
  c.filterSearchText = "P2-"; c.penjualanFilterBerubah();
  assert.equal(c.halamanDirender, 1);
});

test("pesanan tersimpan tanpa nama tidak lagi tercatat 'Tanpa Nama'", () => {
  const saveCart = ambilFungsi("saveCart");
  assert.doesNotMatch(saveCart, /\|\|\s*"Tanpa Nama"/);
  assert.match(ambilFungsi("restoreSavedOrder"), /!== "Tanpa Nama"/);
});

test("pilihan channel POS 2 ada di filter", () => {
  assert.match(HTML, /<option value="POS2">POS 2<\/option>/);
});

// Tinjau 5 Des: aturan batal harus sama dengan Rekap (status bayar ATAU gudang "Batal").
test("total Rp juga membuang pesanan yang batal di gudang saja (sama dengan Rekap)", () => {
  const c = buatCtx(ORDERS.concat([{ orderId: "S-3", channel: "Shopee", shop_id: "724153261", total: 9000, payStatus: "Lunas", wmsStatus: "Batal", customer: "z", date: "2026-12-04 12:02" }]));
  c.filterChannel = "Shopee1"; c.penjualanFilterBerubah();
  assert.equal(c.penjualanFilteredSorted.length, 3);
  assert.equal(c.penjualanTotalRp, 7000);
});
