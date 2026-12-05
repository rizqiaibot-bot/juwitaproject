// TES rekap hutang ke supplier (Data Pembelian, index.html). Fungsi diekstrak dari index.html asli.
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

const ctx = {};
vm.createContext(ctx);
vm.runInContext(ambilFungsi("beliRekapHutang"), ctx);

const PO = [
  { id: 1, supplier_id: 7, purchase_date: "2026-12-02", payment_status: "Belum", receiving_status: "Diterima" },
  { id: 2, supplier_id: 7, purchase_date: "2026-12-04", payment_status: "Sebagian", receiving_status: "Diterima" },
  { id: 3, supplier_id: 9, purchase_date: "2026-12-05", payment_status: "Belum", receiving_status: "Belum" },
  { id: 4, supplier_id: 9, purchase_date: "2026-11-20", payment_status: "Lunas", receiving_status: "Diterima" },
];
const TOTAL = { 1: 1000, 2: 500, 3: 2000, 4: 99999 };
const totalOf = (p) => TOTAL[p.id];
const dateOf = (p) => p.purchase_date;

test("hanya PO belum lunas (Belum + Sebagian) yang dihitung", () => {
  const r = ctx.beliRekapHutang(PO, totalOf, dateOf, "2026-12-05");
  assert.equal(r.total, 3500);
  assert.equal(r.count, 3);
  assert.equal(r.rows.length, 2);
});

test("per supplier: urut total terbesar, PO terlama + umur hari, PO belum diterima", () => {
  const r = ctx.beliRekapHutang(PO, totalOf, dateOf, "2026-12-05");
  assert.equal(r.rows[0].supplier_id, 9);
  assert.equal(r.rows[0].total, 2000);
  assert.equal(r.rows[0].belumTerima, 1);
  assert.equal(r.rows[0].umur, 0);
  assert.equal(r.rows[1].supplier_id, 7);
  assert.equal(r.rows[1].count, 2);
  assert.equal(r.rows[1].oldest, "2026-12-02");
  assert.equal(r.rows[1].umur, 3);
  assert.equal(r.rows[1].belumTerima, 0);
});

test("kosong / semua lunas -> nol, tanggal rusak tidak membuat error", () => {
  assert.equal(ctx.beliRekapHutang([], totalOf, dateOf, "2026-12-05").total, 0);
  const r = ctx.beliRekapHutang([{ id: 9, supplier_id: 1, purchase_date: null, payment_status: "Belum" }], () => 10, dateOf, "2026-12-05");
  assert.equal(r.total, 10);
  assert.equal(r.rows[0].oldest, "");
  assert.equal(r.rows[0].umur, null);
});

test("kartu, filter Belum Lunas, dan catatan PO ada di index.html", () => {
  assert.match(HTML, /id="beliHutangNilai"/);
  assert.match(HTML, /onclick="openBeliHutang\(\)"/);
  assert.match(HTML, /<option value="belum-lunas">/);
  assert.match(HTML, /beliPayFilter === "belum-lunas"/);
  assert.match(HTML, /renderBeliHutangKartu\(\);/);
  assert.equal((HTML.match(/\$\{p\.notes \?/g) || []).length, 2, "catatan PO tampil di detail PO & penerimaan");
});

// Tinjau 5 Des: Tandai Lunas dulu sekali klik tanpa jejak. Kini konfirmasi + jejak di catatan PO.
test("jejak status bayar ditambahkan ke catatan PO tanpa menghapus catatan lama", () => {
  const c = {};
  vm.createContext(c);
  vm.runInContext(ambilFungsi("beliCatatanBayar"), c);
  assert.equal(c.beliCatatanBayar(null, "Lunas", "Dika", "2026-12-05", "09:55"), "[Lunas 2026-12-05 09.55 oleh Dika]");
  assert.equal(
    c.beliCatatanBayar("Draf dari nota WA 06.10 - mohon dicek", "Belum", "Nabila", "2026-12-06", "10:01"),
    "Draf dari nota WA 06.10 - mohon dicek\n[Batal lunas 2026-12-06 10.01 oleh Nabila]");
  assert.equal(c.beliCatatanBayar("  ", "Lunas", "", "2026-12-05", "08:00"), "[Lunas 2026-12-05 08.00 oleh -]");
});

test("Tandai Lunas meminta konfirmasi dan menyimpan jejak di notes", () => {
  const f = ambilFungsi("beliSetPayStatus");
  assert.match(f, /if \(!confirm\(/);
  assert.match(f, /update\(\{ payment_status: status, notes \}\)/);
  assert.ok(f.indexOf("confirm(") < f.indexOf(".update("), "konfirmasi harus sebelum simpan");
});

// Tinjau 5 Des 10.1x: status bayar juga bisa diubah dari form Revisi PO (tanpa konfirmasi/jejak). "Sebagian" dulu tercatat "Batal lunas".
test("jejak status Sebagian berlabel benar", () => {
  const c = {};
  vm.createContext(c);
  vm.runInContext(ambilFungsi("beliCatatanBayar"), c);
  assert.equal(c.beliCatatanBayar("", "Sebagian", "Dika", "2026-12-05", "10:20"), "[Bayar sebagian 2026-12-05 10.20 oleh Dika]");
});

test("Revisi PO: ubah status bayar tampil di konfirmasi dan dicatat jejaknya setelah simpan berhasil", () => {
  const f = ambilFungsi("saveBeliRevisi");
  assert.match(f, /const bayarBerubah = payStatus !== \(p\.payment_status \|\| "Belum"\);/);
  assert.match(f, /"Status bayar: " \+/);
  assert.ok(f.indexOf("bayarBerubah ?") < f.indexOf("confirm(msg)"), "perubahan status bayar disebut sebelum konfirmasi");
  const simpan = f.indexOf("if (!res.ok)");
  const jejak = f.indexOf("beliCatatanBayar(p.notes, payStatus");
  assert.ok(simpan > 0 && jejak > simpan, "jejak hanya setelah revisi tersimpan");
  assert.ok(jejak < f.indexOf("await loadPembelian()"), "jejak dicatat sebelum data dimuat ulang");
});
