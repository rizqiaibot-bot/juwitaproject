// TES Riwayat Akuntansi per tanggal + daftar Pengeluaran Rutin (index.html, diekstrak asli).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { parseRiwayatQuery, sqlRiwayat, ringkasRiwayat } from "../src/akuntansi-riwayat.js";

const sp = (q) => new URLSearchParams(q);

test("parseRiwayatQuery: tanggal wajib & valid, sampai default = dari, batas rentang", () => {
  assert.deepEqual(parseRiwayatQuery(sp("dari=2026-12-04")), { dari: "2026-12-04", sampai: "2026-12-04", jenis: "semua", akun: null });
  assert.equal(parseRiwayatQuery(sp("")).error, "tanggal_tidak_valid");
  assert.equal(parseRiwayatQuery(sp("dari=2026-02-30")).error, "tanggal_tidak_valid");
  assert.equal(parseRiwayatQuery(sp("dari=2026-12-05&sampai=2026-12-01")).error, "rentang_terbalik");
  assert.equal(parseRiwayatQuery(sp("dari=2026-01-01&sampai=2026-12-31")).error, "rentang_terlalu_panjang");
  assert.equal(parseRiwayatQuery(sp("dari=2026-12-01&jenis=hapus")).error, "jenis_tidak_valid");
  assert.equal(parseRiwayatQuery(sp("dari=2026-12-01&akun=cash';--")).error, "akun_tidak_valid");
  assert.equal(parseRiwayatQuery(sp("dari=2026-12-01&akun=cash")).akun, "CASH");
});

test("sqlRiwayat: batas WIB, jenis & akun sebagai syarat; nilai pengguna lewat parameter", () => {
  const a = sqlRiwayat({ dari: "2026-12-01", sampai: "2026-12-03", jenis: "keluar", akun: "CASH" });
  assert.deepEqual(a.params, ["2026-12-01", "2026-12-03", "CASH"]);
  assert.match(a.text, /\(\$2::date \+ 1\)::timestamp AT TIME ZONE 'Asia\/Jakarta'/);
  assert.match(a.text, /t\.type = 'OUT'/);
  assert.match(a.text, /code = \$3/);
  const b = sqlRiwayat({ dari: "2026-12-01", sampai: "2026-12-01", jenis: "semua", akun: null });
  assert.deepEqual(b.params, ["2026-12-01", "2026-12-01"]);
  assert.doesNotMatch(b.text, /t\.type (=|<>|IN)/);
});

test("ringkasRiwayat: masuk = IN + POS, keluar = OUT, transfer/piutang terpisah", () => {
  assert.deepEqual(ringkasRiwayat([
    { type: "POS_SALE", amount: 100 }, { type: "IN", amount: 5 }, { type: "OUT", amount: 30 },
    { type: "TRANSFER", amount: 7 }, { type: "PIUTANG_PAYMENT", amount: 3 },
  ]), { jumlah: 5, masuk: 105, keluar: 30, pindah: 10 });
});

// ---- Pengeluaran Rutin (fungsi asli dari index.html) ----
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
vm.runInContext("const ACC_RUTIN_GESER_JAM = 4;\n" +
  ["accOpTanggal", "accJamWib", "accRutinKunci", "accRutinShift", "accRutinDaftar", "accRutinJamTeks"].map(ambilFungsi).join("\n"), ctx);

// jam WIB -> ISO UTC
const w = (tgl, jam) => new Date(Date.parse(tgl + "T" + jam + ":00+07:00")).toISOString();
const out = (tgl, jam, ket, amount, extra) => Object.assign({ type: "OUT", trx_date: w(tgl, jam), keterangan: ket, amount, akun_dari: 1, akun_ke: null, ref_type: null }, extra || {});

const RIWAYAT = [
  out("2026-12-02", "22:30", "GAJI SONI", 150000), out("2026-12-03", "22:46", "GAJI SONI", 150000), out("2026-12-04", "22:44", "gaji  soni", 150000),
  out("2026-12-02", "23:31", "LISTRIK", 400000), out("2026-12-03", "22:50", "LISTRIK", 400000), out("2026-12-04", "22:48", "LISTRIK", 400000),
  out("2026-12-05", "22:10", "LISTRIK", 400000),                          // sudah dicatat hari ini
  out("2026-12-03", "13:15", "gaji mas jupan", 150000), out("2026-12-04", "10:39", "gaji mas jupan", 150000),
  out("2026-12-03", "12:07", "bayar shn broiler", 1186000),               // sekali -> bukan rutin
  out("2026-12-03", "23:51", "ALFAMART", 50000), out("2026-12-05", "01:04", "ALFAMART", 106500), // 01.04 = malam 4 Des
  out("2026-12-03", "22:00", "KOREKSI", 1000, { ref_type: "pos_koreksi" }), out("2026-12-04", "22:00", "KOREKSI", 1000, { ref_type: "pos_koreksi" }),
  out("2026-12-03", "22:00", "SETOR BCA", 1000, { akun_dari: 3 }), out("2026-12-04", "22:00", "SETOR BCA", 1000, { akun_dari: 3 }),
];

test("accRutinDaftar: rutin = >=2 hari lain; kunci abaikan huruf besar/spasi; otomatis/akun lain dilewati", () => {
  const d = ctx.accRutinDaftar(RIWAYAT, 1, w("2026-12-05", "22:40"));
  assert.equal(JSON.stringify(d.map((x) => x.kunci)), JSON.stringify(["GAJI MAS JUPAN", "GAJI SONI", "LISTRIK", "ALFAMART"]));
  const by = Object.fromEntries(d.map((x) => [x.kunci, x]));
  assert.equal(by["GAJI SONI"].keterangan, "gaji  soni".trim());
  assert.equal(by["GAJI SONI"].hari, 3);
  assert.equal(by["ALFAMART"].hari, 2);                // 3 Des 23.51 + 5 Des 01.04 (= hari operasional 4 Des)
  assert.equal(by["ALFAMART"].amount, 106500);         // nominal terakhir
  assert.equal(by["LISTRIK"].sudah, true);
  // shift malam sekarang: yang malam & belum dicatat dicentang; pagi & sudah tidak
  assert.equal(by["GAJI SONI"].centang, true);
  assert.equal(by["LISTRIK"].centang, false);
  assert.equal(by["GAJI MAS JUPAN"].shift, "pagi");
  assert.equal(by["GAJI MAS JUPAN"].centang, false);
});

test("accRutinDaftar: pagi hari mencentang shift pagi; jam 01.00 masih hari operasional kemarin", () => {
  const pagi = Object.fromEntries(ctx.accRutinDaftar(RIWAYAT, 1, w("2026-12-05", "10:30")).map((x) => [x.kunci, x]));
  assert.equal(pagi["GAJI MAS JUPAN"].centang, true);
  assert.equal(pagi["GAJI SONI"].centang, false);
  assert.equal(ctx.accOpTanggal(w("2026-12-05", "01:04")), "2026-12-04");
  assert.equal(ctx.accOpTanggal(w("2026-12-05", "04:00")), "2026-12-05");
  assert.equal(ctx.accRutinJamTeks(ctx.accJamWib(w("2026-12-05", "01:30"))), "01.30");
});
