// TES barang rusak / kedaluwarsa: alasan baku edit stok + laporan nilai (5 Des 2026).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { alasanPenyesuaian, stokDasarBasi, ringkasPerubahan, SQL_PERUBAHAN_TERAKHIR, parseRusakQuery, uraiSumber, ringkasRusak, POLA_RUSAK } from "../src/barang-rusak.js";

test("alasanPenyesuaian: jenis baku, rusak wajib keluar, lainnya wajib keterangan, tanpa jenis = cara lama", () => {
  assert.deepEqual(alasanPenyesuaian(undefined, "Koreksi opname", "in", false), { reason: null });
  assert.deepEqual(alasanPenyesuaian("fisik", "", "in", true), { reason: "Koreksi stok fisik (Monitor Stok)" });
  assert.deepEqual(alasanPenyesuaian("fisik", " rak  depan ", "out", true), { reason: "Koreksi stok fisik: rak depan (Monitor Stok)" });
  assert.deepEqual(alasanPenyesuaian("rusak", "busuk", "out", true), { reason: "Barang rusak/kedaluwarsa: busuk (Monitor Stok)" });
  assert.deepEqual(alasanPenyesuaian("RUSAK", "", "out", false), { reason: "Barang rusak/kedaluwarsa" });
  assert.equal(alasanPenyesuaian("rusak", "x", "in", true).error, "rusak_harus_keluar");
  assert.equal(alasanPenyesuaian("lainnya", "  ", "in", true).error, "invalid_reason");
  assert.deepEqual(alasanPenyesuaian("lainnya", "untuk lutfi", "out", true), { reason: "untuk lutfi (Monitor Stok)" });
  assert.equal(alasanPenyesuaian("hilang", "", "out", true).error, "invalid_kategori");
});

test("POLA_RUSAK: format baru + alasan lama exp/rusak; koreksi biasa & kemas ulang tidak", () => {
  const re = new RegExp(POLA_RUSAK.replace("\\m", "\\b").replace("\\M", "\\b"), "i");
  assert.ok(re.test("Penyesuaian Stok (OUT) - Barang rusak/kedaluwarsa: busuk (Monitor Stok) - oleh Dika"));
  assert.ok(re.test("Penyesuaian Stok (OUT) - exp date (Monitor Stok) - oleh Titin"));
  assert.ok(re.test("Penyesuaian Stok (OUT) - koreksi (exp) (Monitor Stok) - oleh Dika"));
  // Data asli 5 Des 08.40: "ED" (expired date) dulu terlewat dari laporan.
  assert.ok(re.test("Penyesuaian Stok (OUT) - ED (Monitor Stok) - oleh Dika"));
  assert.ok(re.test("Penyesuaian Stok (OUT) - expired (Monitor Stok) - oleh Titin"));
  assert.ok(!re.test("Penyesuaian Stok (OUT) - Koreksi stok fisik sudah habis (Monitor Stok) - oleh Eddy"));
  assert.ok(!re.test("Penyesuaian Stok (OUT) - koreksi expedisi (Monitor Stok) - oleh Dika"));
  assert.ok(!re.test("Penyesuaian Stok (OUT) - Koreksi stok fisik (Monitor Stok) - oleh Dika"));
  assert.ok(!re.test("Penyesuaian Stok (OUT) - PERPINDAHAN STOK DARI INDUK KE SHOPEE (Monitor Stok) - oleh Dika"));
  assert.ok(!re.test("Penyesuaian Stok (OUT) - Koreksi stok fisik (Monitor Stok) - oleh Basir"));
  assert.ok(!re.test("Penyesuaian Stok (IN) - Barang rusak/kedaluwarsa - oleh Dika"));
  // Nama pelaku tidak ikut dicocokkan (tinjau 12.30): "oleh Ed" bukan "ED".
  assert.ok(!re.test("Penyesuaian Stok (OUT) - Koreksi stok fisik (Monitor Stok) - oleh Ed"));
  assert.ok(!re.test("Penyesuaian Stok (OUT) - Koreksi stok fisik - oleh Rusak Basi"));
  assert.ok(re.test("Penyesuaian Stok (OUT) - koreksi (exp) (Monitor Stok) - oleh Ed"));
});

test("stokDasarBasi: hitung fisik dgn stok layar basi ditolak; rusak (relatif) & klien lama lolos", () => {
  assert.equal(stokDasarBasi(10, 10, "fisik"), false);
  assert.equal(stokDasarBasi(10, 8, "fisik"), true);          // ada penjualan 2 di sela
  assert.equal(stokDasarBasi("62.860", 62.86, "lainnya"), false);
  assert.equal(stokDasarBasi(123.78999999999999, "123.78999999999999", "fisik"), false);
  assert.equal(stokDasarBasi(-7, -7, "fisik"), false);        // stok minus tetap bisa dikoreksi
  assert.equal(stokDasarBasi(0, 0.285, "fisik"), true);
  assert.equal(stokDasarBasi(10, 8, "rusak"), false);         // dibuang N = benar walau stok berubah
  assert.equal(stokDasarBasi(10, 8, " RUSAK "), false);
  assert.equal(stokDasarBasi(undefined, 8, "fisik"), false);  // klien lama / halaman Penyesuaian Stok
  assert.equal(stokDasarBasi(null, 8, undefined), false);
  assert.equal(stokDasarBasi("", 8, "fisik"), false);
  assert.equal(stokDasarBasi("abc", 8, "fisik"), false);
  assert.equal(stokDasarBasi(true, 8, "fisik"), false);
  assert.equal(stokDasarBasi(10, 8, undefined), true);        // tanpa kategori pun dicek bila dikirim
});

test("parseRusakQuery: tanggal valid, maks 93 hari", () => {
  const sp = (o) => new URLSearchParams(o);
  assert.deepEqual(parseRusakQuery(sp({ dari: "2026-12-01", sampai: "2026-12-05" })), { dari: "2026-12-01", sampai: "2026-12-05" });
  assert.deepEqual(parseRusakQuery(sp({ dari: "2026-12-05" })), { dari: "2026-12-05", sampai: "2026-12-05" });
  assert.equal(parseRusakQuery(sp({ dari: "2026-12-32" })).error, "tanggal_tidak_valid");
  assert.equal(parseRusakQuery(sp({ dari: "2026-12-05", sampai: "2026-12-01" })).error, "rentang_terbalik");
  assert.equal(parseRusakQuery(sp({ dari: "2026-01-01", sampai: "2026-12-01" })).error, "rentang_terlalu_panjang");
});

test("uraiSumber + ringkasRusak: keterangan, pencatat, nilai modal, urut per barang", () => {
  assert.deepEqual(uraiSumber("Penyesuaian Stok (OUT) - Barang rusak/kedaluwarsa: busuk (Monitor Stok) - oleh Dika"), { keterangan: "busuk", oleh: "Dika" });
  assert.deepEqual(uraiSumber("Penyesuaian Stok (OUT) - exp date (Monitor Stok) - oleh Titin"), { keterangan: "exp date", oleh: "Titin" });
  const r = ringkasRusak([
    { id: 3, product_id: 7, product_name: "BLP (POS)", qty: 0.87, modal: 38000, source: "Penyesuaian Stok (OUT) - Barang rusak/kedaluwarsa: rijek (Monitor Stok) - oleh Nabila" },
    { id: 2, product_id: 9, product_name: "Sosis", qty: 10, modal: 0, source: "Penyesuaian Stok (OUT) - koreksi (exp) (Monitor Stok) - oleh Dika" },
    { id: 1, product_id: 7, product_name: "BLP (POS)", qty: 1, modal: 38000, source: "Penyesuaian Stok (OUT) - Barang rusak/kedaluwarsa (Monitor Stok) - oleh Dika" },
  ]);
  assert.equal(r.baris[0].nilai, 33060);
  assert.equal(r.total_nilai, 71060);
  assert.equal(r.total_qty, 11.87);
  assert.equal(r.tanpa_modal, 1);
  assert.equal(r.per_produk[0].product_id, 7);
  assert.equal(r.per_produk[0].kali, 2);
  assert.equal(r.per_produk[0].qty, 1.87);
  assert.equal(r.terpotong, false);
  assert.deepEqual(ringkasRusak([]), { baris: [], total_qty: 0, total_nilai: 0, tanpa_modal: 0, terpotong: false, per_produk: [] });
  const banyak = Array.from({ length: 2000 }, (_, i) => ({ id: i, product_id: 1, qty: 1, modal: 1, source: "" }));
  assert.equal(ringkasRusak(banyak).terpotong, true);
});

// Tampilan: stokEditDelta diekstrak dari index.html asli.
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
function delta(jenis, qty, ket, stok = 10) {
  const nilai = { stokEditQty: qty, stokEditReason: ket };
  const ctx = {
    productById: (id) => (id === 5 ? { id: 5, name: "BLP (POS)", stock: stok, modal: 38000 } : null),
    formatStockQty: (n) => String(n),
    document: { getElementById: (id) => (id === "stokEditModal" ? { dataset: { pid: "5", jenis } } : { value: nilai[id] }) },
  };
  vm.createContext(ctx);
  vm.runInContext(ambilFungsi("stokEditDelta") + ";globalThis.hasil = stokEditDelta();", ctx);
  return ctx.hasil;
}

test("UI stokEditDelta: rusak = jumlah dibuang (keluar), fisik = stok baru, lainnya wajib alasan", () => {
  const r = delta("rusak", "0,87", "busuk");
  assert.equal(r.direction, "out"); assert.equal(r.qty, "0.87"); assert.equal(r.after, 9.13); assert.equal(r.jenis, "rusak");
  assert.match(delta("rusak", "11", "").error, /lebih besar dari stok/);
  assert.match(delta("rusak", "0", "").error, /lebih dari 0/);
  const f = delta("fisik", "12", "");
  assert.equal(f.direction, "in"); assert.equal(f.qty, "2"); assert.equal(f.ket, "");
  assert.match(delta("fisik", "10", "").error, /sama dengan/);
  assert.match(delta("lainnya", "8", "").error, /Alasan wajib/);
  assert.equal(delta("lainnya", "8", "untuk lutfi").direction, "out");
});

test("UI: tombol Barang Rusak & kirim kategori ke server", () => {
  assert.ok(HTML.includes('onclick="openBarangRusak()"'));
  assert.ok(HTML.includes('kategori: x.jenis, reason: x.ket, dari: "monitor_stok", stok_dasar: x.before'));
  assert.ok(HTML.includes("/api/persediaan/barang-rusak?dari="));
});

// Tinjau 12.30: Hitung fisik dengan stok layar basi. submitStokEdit asli dijalankan di vm dengan
// server palsu yang menjawab 409 stok_berubah bila stok_dasar != stok server.
// stokPoll = poll 15 dtk sudah mengganti p.stock diam-diam saat form terbuka (form tetap menampilkan stokLayar).
// perubahan = daftar dari server; berubahLagi = stok berubah lagi di sela konfirmasi.
async function simpan({ jenis = "fisik", qty, stokLayar = 10, stokServer, setuju = true, stokPoll, perubahan, berubahLagi, tanpaDasar = false }) {
  const p = { id: 5, name: "BLP (POS)", stock: stokLayar, modal: 38000 };
  const modal = { dataset: { pid: "5", jenis }, remove() {} };
  if (!tanpaDasar) modal.dataset.dasar = String(stokLayar);
  if (stokPoll !== undefined) p.stock = stokPoll;
  const nilai = { stokEditQty: qty, stokEditReason: "" };
  const panggil = [], toast = [], tanya = [];
  const el = {};
  const ctx = {
    productById: (id) => (id === 5 ? p : null),
    formatStockQty: (n) => String(n),
    konfirmasiLonjakanStok: () => true,
    renderMonitorStok: () => {}, renderCatalogTable: () => {}, renderProducts: () => {}, stokEditPreview: () => {},
    currentSearch: "", posCategory: "",
    showToast: (m, t) => toast.push([m, t || "ok"]),
    confirm: (m) => { tanya.push(m); return setuju; },
    apiFetch: async (url, opt) => {
      const b = opt.body; panggil.push(b);
      if (b.kategori !== "rusak" && b.stok_dasar !== undefined && Number(b.stok_dasar) !== stokServer) {
        return { ok: false, status: 409, data: { error: "stok_berubah", stock_now: stokServer, perubahan } };
      }
      if (berubahLagi !== undefined && panggil.length === 2) {
        stokServer = berubahLagi;
        return { ok: false, status: 409, data: { error: "stok_berubah", stock_now: stokServer } };
      }
      const after = b.direction === "out" ? stokServer - Number(b.quantity) : stokServer + Number(b.quantity);
      stokServer = after;
      return { ok: true, status: 200, data: { data: { stock_after: after } } };
    },
    document: {
      getElementById: (id) => {
        if (id === "stokEditModal") return modal;
        if (id in nilai) return { value: nilai[id] };
        return el[id] || (el[id] = { textContent: "", innerHTML: "", disabled: false });
      },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(ambilFungsi("stokEditDelta") + ";async " + ambilFungsi("submitStokEdit") + ";globalThis.jalan = submitStokEdit();", ctx);
  await ctx.jalan;
  return { p, panggil, toast, tanya, stokServer, el, modal };
}

test("UI submitStokEdit: stok berubah di sela -> konfirmasi, kirim ulang dari stok terbaru, stok akhir = angka hitungan", async () => {
  // Layar 10, ada penjualan 1 (server 9), staf menghitung 8.
  const a = await simpan({ qty: "8", stokLayar: 10, stokServer: 9 });
  assert.equal(a.panggil.length, 2);
  assert.equal(a.panggil[0].stok_dasar, 10);
  assert.equal(a.panggil[1].stok_dasar, 9);
  assert.equal(a.panggil[1].quantity, "1");
  assert.equal(a.stokServer, 8);            // dulu: 9 - 2 = 7 (penjualan terhapus dua kali)
  assert.equal(a.p.stock, 8);
  assert.match(a.tanya[0], /dari 10 menjadi 9[\s\S]*SESUDAH[\s\S]*stok jadi 8[\s\S]*Batal/);
  assert.equal(a.el.stokEditBefore.textContent, "9");
  // Staf menolak: tidak ada kiriman kedua, layar menampilkan stok terbaru.
  const b = await simpan({ qty: "8", stokLayar: 10, stokServer: 9, setuju: false });
  assert.equal(b.panggil.length, 1);
  assert.equal(b.stokServer, 9);
  assert.equal(b.p.stock, 9);
  // Stok server sudah sama dengan hitungan: tidak dikirim lagi, diberi tahu.
  const c = await simpan({ qty: "8", stokLayar: 10, stokServer: 8 });
  assert.equal(c.panggil.length, 1);
  assert.equal(c.stokServer, 8);
  assert.match(c.toast[0][0], /sudah berubah dari 10 menjadi 8[\s\S]*sama dengan/);
  // Penerimaan PO di sela (server 30), hitung 25 -> keluar 5 dari 30.
  const d = await simpan({ qty: "25", stokLayar: 10, stokServer: 30 });
  assert.equal(d.panggil[1].direction, "out");
  assert.equal(d.stokServer, 25);
  // Stok tidak berubah: satu kiriman, tanpa pertanyaan.
  const e = await simpan({ qty: "12", stokLayar: 10, stokServer: 10 });
  assert.equal(e.panggil.length, 1); assert.equal(e.tanya.length, 0); assert.equal(e.stokServer, 12);
  // Rusak = jumlah relatif: tidak ditolak walau stok berubah.
  const f = await simpan({ jenis: "rusak", qty: "2", stokLayar: 10, stokServer: 9 });
  assert.equal(f.panggil.length, 1); assert.equal(f.tanya.length, 0); assert.equal(f.stokServer, 7);
});

test("UI submitStokEdit: poll mengganti stok saat form terbuka -> tetap dihitung dari stok yang DILIHAT, perubahan ditanyakan", async () => {
  // Form dibuka saat stok 10, terjual 1, poll 15 dtk mengganti p.stock = 9 (form tetap menampilkan 10).
  // Dulu: dikirim keluar 1 dari 9 tanpa pertanyaan (stok_dasar 9 = server), padahal staf melihat 10.
  const a = await simpan({ qty: "8", stokLayar: 10, stokPoll: 9, stokServer: 9,
    perubahan: ["12.31 POS: ORD-20261205-07 (10 → 9)"] });
  assert.equal(a.panggil[0].stok_dasar, 10);
  assert.equal(a.panggil[0].quantity, "2");
  assert.equal(a.tanya.length, 1);
  assert.match(a.tanya[0], /sejak form dibuka:\n• 12\.31 POS: ORD-20261205-07 \(10 → 9\)\n\nOK/);
  assert.equal(a.panggil[1].stok_dasar, 9);
  assert.equal(a.stokServer, 8);
  assert.equal(a.modal.dataset.dasar, "9");
  // Batal: dasar form ikut stok terbaru, Simpan berikutnya dihitung dari 9.
  const b = await simpan({ qty: "8", stokLayar: 10, stokPoll: 9, stokServer: 9, setuju: false });
  assert.equal(b.panggil.length, 1);
  assert.equal(b.modal.dataset.dasar, "9");
  assert.equal(b.el.stokEditBefore.textContent, "9");
  // Tanpa daftar perubahan (server lama/gagal baca): tetap ditanyakan, tanpa baris "•".
  const c = await simpan({ qty: "8", stokLayar: 10, stokServer: 9 });
  assert.ok(!c.tanya[0].includes("•"));
  // Rusak tetap memakai stok terbaru (relatif): poll 9, buang 2 -> 7.
  const d = await simpan({ jenis: "rusak", qty: "2", stokLayar: 10, stokPoll: 9, stokServer: 9 });
  assert.equal(d.panggil.length, 1); assert.equal(d.stokServer, 7);
  // Form tanpa dasar (jaga-jaga): pakai p.stock seperti dulu.
  const e = await simpan({ qty: "8", stokLayar: 10, stokServer: 10, tanpaDasar: true });
  assert.equal(e.panggil[0].stok_dasar, 10); assert.equal(e.stokServer, 8);
});

test("UI submitStokEdit: stok berubah LAGI di sela konfirmasi -> tidak dikirim ketiga kali, form tampil stok terbaru", async () => {
  const a = await simpan({ qty: "8", stokLayar: 10, stokServer: 9, berubahLagi: 7 });
  assert.equal(a.panggil.length, 2);
  assert.equal(a.stokServer, 7);
  assert.equal(a.p.stock, 7);
  assert.equal(a.modal.dataset.dasar, "7");
  assert.equal(a.el.stokEditBefore.textContent, "7");
  assert.match(a.toast[a.toast.length - 1][0], /berubah lagi menjadi 7/);
});

test("ringkasPerubahan: jam WIB, sumber dipendekkan, angka sebelum -> sesudah", () => {
  assert.deepEqual(ringkasPerubahan([
    { created_at: new Date("2026-12-05T05:31:40Z"), type: "OUT", quantity: "1", qty_before: "10", qty_after: "9", source: "POS: ORD-20261205-07" },
    { created_at: "2026-12-05T17:05:00Z", type: "IN", quantity: "0.285", qty_before: null, qty_after: null, source: "Penyesuaian Stok (IN) - Koreksi stok fisik (Monitor Stok) - oleh Dika" },
    { created_at: null, type: "ADJUST", quantity: "x", source: "" },
  ]), [
    "12.31 POS: ORD-20261205-07 (10 → 9)",
    "00.05 Koreksi stok fisik - oleh Dika (+0,285)",
    "? (?)",
  ]);
  assert.equal(ringkasPerubahan(null).length, 0);
  assert.equal(ringkasPerubahan([{ created_at: new Date(), type: "OUT", quantity: "1", source: "x".repeat(80) }])[0].includes("…"), true);
  assert.match(SQL_PERUBAHAN_TERAKHIR, /product_id = \$1[\s\S]*LIMIT 3/);
});
