// TES menu Bantuan (index.html) + isi tutorial/bantuan.json. Fungsi diekstrak dari index.html asli.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const HTML = fs.readFileSync(new URL("../../index.html", import.meta.url), "utf8");
const DATA = JSON.parse(fs.readFileSync(new URL("../../tutorial/bantuan.json", import.meta.url), "utf8"));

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
vm.runInContext(["bantuanUrlAman", "bantuanSaring", "bantuanKelompok"].map(ambilFungsi).join("\n"), ctx);

const CONTOH = [
  { id: "a", bagian: "Kasir", judul: "Bayar tunai", halaman: ["pos"], langkah: ["Klik Uang Pas"] },
  { id: "b", bagian: "Gudang", judul: "Packing", halaman: ["proses-pesanan"], kata_kunci: ["shopee"] },
  { id: "c", bagian: "Kasir", judul: "Tutup buku", halaman: ["rekap-penjualan", "pos"] },
  { id: "rusak" }
];

test("url media hanya dari /tutorial/ sendiri", () => {
  assert.equal(ctx.bantuanUrlAman("/tutorial/kasir-dasar.mp4"), "/tutorial/kasir-dasar.mp4");
  assert.equal(ctx.bantuanUrlAman("kasir-dasar.jpg"), "/tutorial/kasir-dasar.jpg");
  assert.equal(ctx.bantuanUrlAman("javascript:alert(1)"), "");
  assert.equal(ctx.bantuanUrlAman("https://contoh.com/x.mp4"), "");
  assert.equal(ctx.bantuanUrlAman("/tutorial/../index.html"), "");
  assert.equal(ctx.bantuanUrlAman('/tutorial/a"b.jpg'), "");
  assert.equal(ctx.bantuanUrlAman(null), "");
});

test("saring per halaman & kata kunci (semua kata wajib ada)", () => {
  assert.deepEqual(Array.from(ctx.bantuanSaring(CONTOH, { halaman: "pos" }), t => t.id), ["a", "c"]);
  assert.deepEqual(Array.from(ctx.bantuanSaring(CONTOH, { kata: "SHOPEE" }), t => t.id), ["b"]);
  assert.deepEqual(Array.from(ctx.bantuanSaring(CONTOH, { kata: "uang pas" }), t => t.id), ["a"]);
  assert.deepEqual(Array.from(ctx.bantuanSaring(CONTOH, { kata: "uang shopee" }), t => t.id), []);
  assert.equal(ctx.bantuanSaring(CONTOH, {}).length, 3, "tanpa judul dibuang");
  assert.equal(ctx.bantuanSaring(null, {}).length, 0);
});

test("hasil cari: cocok di judul/kata kunci lebih dulu, seri = urutan asli", () => {
  const D = [
    { id: "dasar", judul: "Transaksi kasir", langkah: ["Pastikan tidak salah pilih metode bayar"] },
    { id: "lain", judul: "Diskon", langkah: ["salah pilih barang? hapus"] },
    { id: "khusus", judul: "Kasir salah pilih metode bayar", kata_kunci: ["qris"] },
  ];
  assert.deepEqual(Array.from(ctx.bantuanSaring(D, { kata: "salah pilih" }), t => t.id), ["khusus", "dasar", "lain"]);
  assert.deepEqual(Array.from(ctx.bantuanSaring(D, { kata: "" }), t => t.id), ["dasar", "lain", "khusus"]);
});

test("kelompok per bagian, urutan kemunculan pertama", () => {
  const g = ctx.bantuanKelompok(ctx.bantuanSaring(CONTOH, {}));
  assert.deepEqual(Array.from(g, x => x.bagian), ["Kasir", "Gudang"]);
  assert.equal(g[0].isi.length, 2);
});

test("bantuan.json valid: id unik, halaman ada di index.html, media aman", () => {
  assert.ok(Array.isArray(DATA.tutorial) && DATA.tutorial.length > 0);
  const id = new Set();
  for (const t of DATA.tutorial) {
    assert.ok(t.id && t.judul && t.bagian, "id/judul/bagian wajib: " + JSON.stringify(t).slice(0, 60));
    assert.ok(!id.has(t.id), "id dobel: " + t.id); id.add(t.id);
    assert.ok(Array.isArray(t.langkah) && t.langkah.length > 0, "langkah kosong: " + t.id);
    for (const h of t.halaman || []) assert.match(HTML, new RegExp('id="page-' + h + '"'), "halaman tidak ada: " + h);
    for (const k of ["gambar", "video", "pdf"]) if (t[k]) assert.notEqual(ctx.bantuanUrlAman(t[k]), "", k + " tidak aman: " + t.id);
  }
});

test("tombol ?, menu Bantuan, tombol bar kasir ada", () => {
  assert.match(HTML, /id="bantuanFab"/);
  assert.match(HTML, /data-bantuan-nav="1"/);
  assert.match(HTML, /class="pb-btn" onclick="bukaBantuan\(\)"/);
  assert.match(HTML, /classList\.toggle\("bantuan-login", !!currentUser\)/);
});

test("cari tulisan label Proses Pesanan -> tutorial prioritas-kurir paling atas", () => {
  // Staf mengetik tulisan yang mereka lihat di label (pqBatasTeks): "Atur pickup dalam ...", "Lewat batas kirim ...".
  assert.match(HTML, /"Atur pickup dalam "/);
  assert.match(HTML, /"Lewat batas kirim "/);
  for (const k of ["batas kirim", "atur pickup", "lewat batas kirim", "terlambat", "telat kirim", "pickup"]) {
    assert.equal(ctx.bantuanSaring(DATA.tutorial, { kata: k })[0]?.id, "prioritas-kurir", "kata: " + k);
  }
  const t = DATA.tutorial.find(x => x.id === "prioritas-kurir");
  assert.match(t.catatan, /2 jam/); // ambang merah = 2 jam di pqBatasTeks
  assert.match(HTML, /sisa < 2 \* 3600000/);
  assert.match(t.catatan, /6 jam/);
  assert.match(HTML, /sisa < 6 \* 3600000/);
});

test("mulai-di-sini: paling atas di menu Bantuan, tidak merebut hasil cari umum, tampilan yang dirujuk masih ada", () => {
  assert.equal(DATA.tutorial[0].id, "mulai-di-sini"); // bagian pertama = "Mulai di sini"
  const t = DATA.tutorial[0];
  assert.deepEqual(t.halaman, []); // bukan tutorial halaman tertentu (tombol ? tetap membuka tutorial halaman itu)
  assert.equal(ctx.bantuanSaring(DATA.tutorial, { kata: "login" })[0]?.id, "mulai-di-sini");
  for (const k of ["keluar", "uang keluar", "masuk", "barang masuk", "produk baru", "reset password"]) {
    assert.notEqual(ctx.bantuanSaring(DATA.tutorial, { kata: k })[0]?.id, "mulai-di-sini", "kata: " + k);
  }
  const s = t.langkah.join(" ") + " " + t.catatan;
  assert.match(HTML, /id="phoneLoginHp"/); assert.match(HTML, /id="phoneLoginPassToggle"/);
  assert.match(HTML, /id="mobileToggleBtn"/);
  assert.match(HTML, /Versi baru Juwita One tersedia/); assert.match(s, /Versi baru Juwita One tersedia/);
  assert.match(HTML, />Muat Ulang</);
  assert.match(HTML, /btn\.textContent = "Logout";\s*btn\.onclick = doLogout;/); // chip kanan atas
  assert.match(HTML, /posMenuClose\(\);doLogout\(\)/); // Menu kasir > Logout
  assert.match(HTML, /Sesi login \(JWT\) berlaku 12 jam/); assert.match(s, /12 jam/);
  assert.match(HTML, /isi keranjang tidak hilang/);
  // tombol menu kasir bertuliskan NAMA kasir, bukan "Menu" (posBarUser diganti nama depan)
  assert.match(HTML, /\$\("posBarUser"\)\.textContent = nm \? nm\.split\(" "\)\[0\]/);
  assert.doesNotMatch(s, /tombol Menu garis tiga/); assert.match(s, /garis tiga bertuliskan nama depanmu/);
  // keranjang hanya di memori (tidak di localStorage): login ulang aman, MUAT ULANG menghapusnya
  assert.doesNotMatch(HTML, /localStorage\.setItem\([^)]*cart/i);
  assert.match(t.catatan, /Jangan muat ulang halaman/);
  // judul tutorial yang disebut di daftar baca hari pertama masih ada
  for (const j of ["Transaksi kasir", "Bayar QRIS, EDC, Transfer", "Salah input setelah transaksi", "Tutup buku", "Proses pesanan Shopee",
    "urutan prioritas kurir", "Barang datang", "koreksi stok", "Barang rusak", "Tambah produk", "Hutang ke supplier", "Pengeluaran"]) {
    assert.ok(DATA.tutorial.some(x => x.judul.toLowerCase().includes(j.toLowerCase())), "judul tidak ada: " + j);
  }
});

test("cari 'laci' -> tutorial laci kasir paling atas (dulu kasir-bayar-nontunai menang seri: ringkasnya menyebut 'kas laci')", () => {
  assert.equal(ctx.bantuanSaring(DATA.tutorial, { kata: "laci" })[0]?.id, "catat-pengeluaran-laci");
});

test("kata cari umum kasir/staf -> tutorial yang tepat paling atas (uji 90 kata, 5 Des 12.50)", () => {
  // Dulu: "shopee" -> Tutup buku, "rusak" -> Koreksi stok, "po" -> Transaksi kasir (cocok "pos"),
  // "laporan"/"printer"/"void"/"stok habis"/"telur" -> kosong. Skor kini: kata utuh +1, kata di judul +2.
  const harap = {
    shopee: "pesanan-shopee-alur", rusak: "barang-rusak", po: "terima-barang-po", nota: "terima-barang-po",
    "barang masuk": "terima-barang-po", laporan: "rekap-channel-kas", "laporan penjualan": "rekap-channel-kas",
    "tutup kasir": "rekap-channel-kas", "tutup toko": "rekap-channel-kas", printer: "kasir-dasar", "print struk": "kasir-dasar",
    void: "kasir-koreksi", "batal transaksi": "kasir-koreksi", "hapus barang": "kasir-koreksi", "stok habis": "koreksi-stok",
    telur: "kasir-timbang", password: "mulai-di-sini", "lupa password": "mulai-di-sini", "reset password": "kelola-akun-karyawan",
    "ganti password": "kelola-akun-karyawan", laci: "catat-pengeluaran-laci", qris: "kasir-bayar-nontunai", login: "mulai-di-sini",
    ed: "barang-rusak", edc: "kasir-bayar-nontunai", // "ED" = sebutan staf untuk kedaluwarsa (alasan barang rusak live)
  };
  for (const [k, id] of Object.entries(harap)) {
    assert.equal(ctx.bantuanSaring(DATA.tutorial, { kata: k })[0]?.id, id, "kata: " + k);
  }
  // karakter khusus regex di kotak cari tidak membuat error
  for (const k of ["tombol ?", "(", "a+b", "[x"]) assert.doesNotThrow(() => ctx.bantuanSaring(DATA.tutorial, { kata: k }));
  assert.equal(ctx.bantuanSaring(DATA.tutorial, { kata: "tombol ?" })[0]?.id, "mulai-di-sini");
});

test("rekap-channel-kas: teks cetak sesuai isi cetakan Harian (d5770bc: channel POS berhenti di Per Kasir; channel lain lengkap)", () => {
  const t = DATA.tutorial.find(x => x.id === "rekap-channel-kas");
  const s = t.langkah.join(" ");
  assert.match(s, /Harian channel POS[^.]*Per Kasir/); assert.match(s, /Detail Transaksi hanya tampil di layar/);
  assert.match(s, /Channel Shopee 1\/2 dicetak sampai Rincian per Produk/); assert.match(s, /Semua dan Cus Jati Kramat tetap dicetak lengkap/);
  assert.match(HTML, /const cetakTrx = cetakRinci && \["s1", "s2"\]/);
  // Daftar channel di teks = pilihan di layar (dulu "Cus Jati Kramat" tidak disebut).
  const opsi = [...HTML.match(/<select id="rekapChannel"[^>]*>([\s\S]*?)<\/select>/)[1].matchAll(/<option value="[^"]*">([^<]+)</g)].map(m => m[1]);
  assert.equal(t.langkah.find(x => x.startsWith("Channel:")), "Channel: " + opsi.join(" / ") + ". Layar dan cetakan ikut pilihan ini.");
  // Ditemukan lewat cari (tidak harus nomor 1: tutorial Piutang pelanggan juga menyebut Jati Kramat).
  assert.ok(ctx.bantuanSaring(DATA.tutorial, { kata: "jati kramat" }).some(x => x.id === "rekap-channel-kas"));
  assert.match(HTML, /const cetakRinci = showDetail && rekapChannelValue\(\) !== "pos";/);
  assert.match(HTML, /onclick="printRekapPenjualan\(\)"[^>]*><i class="fas fa-print"><\/i> Print</);
  assert.match(s, /Unduh PDF/); assert.match(HTML, /onclick="unduhRekapPdf\(\)"[^>]*><i class="fas fa-file-pdf"><\/i> Unduh PDF</);
});
