// TES Rekap Penjualan (index.html): tutup buku 23.00 (transaksi 23.00-23.59 masuk hari berikutnya,
// dulu hilang dari rekap Harian), laba di mode Bulanan, tabel Rincian per Hari.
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

const FUNGSI = ["rekapTanggalOps", "rekapPenjualanPeriodOrders", "rekapPenjualanPeriodOrdersAll", "rekapChannelValue",
  "rekapChannelMatch", "rekapCusKhusus", "rekapBukanBatal", "rekapPeriodeToggleWrap", "rekapPeriodeModeChange",
  "renderRekapPenjualan", "rekapPerHariHead", "rekapPerHariRowsHtml", "renderRekapPerHari", "rekapBukaHarian",
  "rekapPotonganKedaluwarsa", "rekapPenjualanCetakHtml", "rekapPenjualanPeriodLabel", "rekapChannelLabel"];

function buatCtx(orders, items, potongan) {
  const el = {};
  const ctx = {
    document: { getElementById: (id) => (el[id] ||= { innerText: "", textContent: "", innerHTML: "", value: "", style: {}, classList: { contains: () => false } }) },
    fmtOrderDate: (o) => o.date,
    fmtRekapWib: (o) => o.date,
    escHtml: (s) => String(s),
    rekapChannelBadge: () => "",
    initRekapPenjualanControls() {},
    rekapPenjualanNowYM: () => ({ y: "2026", m: 11, date: "2026-12-05" }),
    renderRekapPosBreakdown() {}, renderRekapPosKasir() {}, renderRekapProduk() {}, renderRekapKas() {},
    renderRekapDetailPage() {}, loadRekapPotonganShopee() {},
    el,
  };
  vm.createContext(ctx);
  vm.runInContext(`var ordersData = ${JSON.stringify(orders)}; var orderItemsData = ${JSON.stringify(items)};
    var products = [{ id: 1, modal: 6000 }];
    var rekapPenjualanMode = "bulan", rekapPotonganShopee = ${JSON.stringify(potongan)}, rekapRefundShopee = {},
      rekapPotonganDiminta = {}, rekapPotonganInfo = {}, rekapProdukRows = [], rekapPerHariRows = [], rekapPerHariLabels = [],
      rekapKasData = { tanggal: "", rows: [], error: "" }, rekapDetailSorted = [], rekapDetailPage = 1, ordersLastSyncLabel = "-";
    var REKAP_BIAYA_PACKING = 2000, REKAP_BIAYA_KARYAWAN_SHOPEE = 150000, REKAP_CUSTOMER_KHUSUS = ["JUWITA JATI KRAMAT"];
    var REKAP_BULAN_NAMES = ["Januari","Februari","Maret","April","Mei","Juni","Juli","Agustus","September","Oktober","November","Desember"];
    ${FUNGSI.map(ambilFungsi).join("\n")}`, ctx);
  el.rekapChannel = { value: "semua", style: {} };
  el.rekapPenjualanBulan = { value: "11", style: {} };
  el.rekapPenjualanTahun = { value: "2026", style: {} };
  el.rekapPeriodeMode = { value: "bulan", style: {} };
  el.rekapTanggal = { value: "2026-12-04", style: {} };
  return ctx;
}

const S1 = "724153261", S2 = "1214362884";
const ORDERS = [
  { orderId: "P-1", channel: "POS1", total: 10000, payStatus: "Lunas", wmsStatus: "Selesai", date: "2026-12-03 10:00" },
  { orderId: "P-2", channel: "POS1", total: 20000, payStatus: "Lunas", wmsStatus: "Selesai", date: "2026-12-03 23:15" }, // -> 4 Des
  { orderId: "S-1", channel: "Shopee", shop_id: S1, total: 50000, payStatus: "Lunas", wmsStatus: "Dikirim", date: "2026-12-04 09:00" },
  { orderId: "S-2", channel: "Shopee", shop_id: S2, total: 30000, payStatus: "Lunas", wmsStatus: "Dikirim", date: "2026-12-04 22:59" },
  { orderId: "S-3", channel: "Shopee", shop_id: S1, total: 40000, payStatus: "Batal", wmsStatus: "Batal", date: "2026-12-04 12:00" },
  { orderId: "S-4", channel: "Shopee", shop_id: S1, total: 99000, payStatus: "Lunas", wmsStatus: "Dikirim", date: "2026-11-30 23:30" }, // -> 1 Des
  { orderId: "S-5", channel: "Shopee", shop_id: S1, total: 77000, payStatus: "Lunas", wmsStatus: "Dikirim", date: "2026-12-31 23:40" }, // -> Januari
];
const ITEMS = [{ orderid: "P-1", product_id: 1, qty: 1 }, { orderid: "S-1", product_id: 1, qty: 5 }];

test("rekapTanggalOps: 23.00 ke atas masuk hari berikutnya, termasuk ganti bulan/tahun", () => {
  const c = buatCtx([], [], {});
  assert.equal(c.rekapTanggalOps({ date: "2026-12-03 22:59" }), "2026-12-03");
  assert.equal(c.rekapTanggalOps({ date: "2026-12-03 23:00" }), "2026-12-04");
  assert.equal(c.rekapTanggalOps({ date: "2026-11-30 23:30" }), "2026-12-01");
  assert.equal(c.rekapTanggalOps({ date: "2026-12-31 23:59" }), "2027-01-01");
  assert.equal(c.rekapTanggalOps({ date: "2026-12-04" }), "2026-12-04");
});

test("Harian: transaksi 23.15 kemarin ikut hari ini (dulu hilang)", () => {
  const c = buatCtx(ORDERS, ITEMS, {});
  c.rekapPenjualanMode = "hari";
  const ids = c.rekapPenjualanPeriodOrdersAll().map((o) => o.orderId).sort();
  assert.deepEqual(JSON.parse(JSON.stringify(ids)), ["P-2", "S-1", "S-2", "S-3"]);
  c.el.rekapTanggal.value = "2026-12-03";
  assert.equal(c.rekapPenjualanPeriodOrdersAll().map((o) => o.orderId).join(), "P-1");
});

test("Bulanan: jumlah semua Harian = Bulanan; laba & rincian per hari", () => {
  const c = buatCtx(ORDERS, ITEMS, { "S-1": 8000, "S-2": 5000 });
  c.renderRekapPenjualan();
  // Desember: P-1, P-2, S-1, S-2, S-4 (S-3 batal, S-5 masuk Januari).
  assert.equal(c.el.rekapTransaksi.innerText, 5);
  assert.equal(c.el.rekapOmzet.innerText, (10000 + 20000 + 50000 + 30000 + 99000).toLocaleString("id-ID"));
  assert.equal(c.el.rekapPerHariSection.style.display, "");
  const hari = JSON.parse(JSON.stringify(c.rekapPerHariRows.map((h) => [h.tanggal, h.transaksi, h.omzet])));
  assert.deepEqual(hari, [["2026-12-01", 1, 99000], ["2026-12-03", 1, 10000], ["2026-12-04", 3, 100000]]);
  // 4 Des: modal 5x6000, potongan 13000, packing 2x2000, karyawan 2 toko aktif.
  const h4 = c.rekapPerHariRows[2];
  assert.equal(h4.karyawan, 300000);
  assert.equal(h4.laba, 100000 - 30000 - 13000 - 4000 - 300000);
  // Total karyawan bulan: S1 aktif 1 & 4 Des (2 hari), S2 aktif 4 Des (1 hari).
  assert.equal(c.el.rekapKaryawan.innerText, (450000).toLocaleString("id-ID"));
  const labaHari = c.rekapPerHariRows.reduce((s, h) => s + h.laba, 0);
  assert.equal(c.el.rekapLaba.innerText, labaHari.toLocaleString("id-ID"));
  // Tabel per hari bisa diklik ke Harian; cetak Bulanan ikut memuat rincian per hari.
  assert.match(c.el.rekapPerHariBody.innerHTML, /rekapBukaHarian\('2026-12-04'\)/);
  assert.match(c.rekapPenjualanCetakHtml(), /Rincian per Hari/);
});

test("klik tanggal di Rincian per Hari membuka rekap Harian tanggal itu", () => {
  const c = buatCtx(ORDERS, ITEMS, {});
  c.renderRekapPenjualan();
  c.rekapBukaHarian("2026-12-03");
  assert.equal(c.rekapPenjualanMode, "hari");
  assert.equal(c.el.rekapTanggal.value, "2026-12-03");
  assert.equal(c.el.rekapPerHariSection.style.display, "none");
  assert.equal(c.el.rekapTransaksi.innerText, 1);
});

test("cetak/PDF Harian channel POS cukup sampai Per Kasir (tanpa Rincian per Produk & Detail Transaksi)", () => {
  const c = buatCtx(ORDERS, ITEMS, {});
  c.rekapPenjualanMode = "hari";
  c.el.rekapChannel.value = "pos";
  const html = c.rekapPenjualanCetakHtml();
  assert.match(html, /Breakdown Pembayaran POS/);
  assert.match(html, /Per Kasir \(POS\)<\/h3>[\s\S]*<\/table>$/);
  assert.doesNotMatch(html, /Rincian per Produk|Detail Transaksi/);
});

test("cetak/PDF Harian channel Shopee cukup sampai Rincian per Produk (tanpa Detail Transaksi)", () => {
  for (const ch of ["s1", "s2"]) {
    const c = buatCtx(ORDERS, ITEMS, {});
    vm.runInContext(`rekapPenjualanMode = "hari";
      rekapDetailSorted = [{ orderId: "T-1", total: 1000, payStatus: "Lunas", date: "2026-12-04 10:00" }];
      function rekapProdukRowsHtml() { return "<tr><td>BARIS-PRODUK</td></tr>"; }`, c);
    c.el.rekapChannel.value = ch;
    const html = c.rekapPenjualanCetakHtml();
    assert.match(html, /Rincian per Produk[\s\S]*BARIS-PRODUK<\/td><\/tr><\/tbody><\/table>$/, ch);
    assert.doesNotMatch(html, /Detail Transaksi|T-1/, ch);
  }
});

test("cetak/PDF Harian channel Semua & Jati Kramat tetap lengkap (laba per produk + semua transaksi, bukan hanya halaman layar)", () => {
  for (const ch of ["semua", "jk"]) {
    const c = buatCtx(ORDERS, ITEMS, {});
    vm.runInContext(`rekapPenjualanMode = "hari";
      rekapDetailSorted = Array.from({ length: 25 }, (_, i) => ({ orderId: "T-" + i, total: 1000, payStatus: "Lunas", date: "2026-12-04 10:00" }));
      function rekapProdukRowsHtml() { return "<tr><td>BARIS-PRODUK</td></tr>"; }`, c);
    c.el.rekapChannel.value = ch;
    const html = c.rekapPenjualanCetakHtml();
    assert.match(html, /Per Kasir \(POS\)[\s\S]*Rincian per Produk[\s\S]*BARIS-PRODUK[\s\S]*Detail Transaksi/, ch);
    assert.equal((html.match(/<td><strong>T-\d+<\/strong><\/td>/g) || []).length, 25, ch);
  }
  // Bulanan tidak berubah: tanpa rincian produk/detail, dengan Rincian per Hari.
  const b = buatCtx(ORDERS, ITEMS, {});
  b.el.rekapChannel.value = "s1";
  const hb = b.rekapPenjualanCetakHtml();
  assert.match(hb, /Rincian per Hari/);
  assert.doesNotMatch(hb, /Rincian per Produk|Detail Transaksi|Per Kasir/);
});
