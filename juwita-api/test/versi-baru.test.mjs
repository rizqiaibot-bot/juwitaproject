// TES pemberitahuan "versi baru" (index.html). Fungsi diekstrak dari index.html asli.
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
vm.runInContext(ambilFungsi("tandaVersiDariHeader") + "\n" + ambilFungsi("versiBerubah") + "\n" + ambilFungsi("halamanLebihLama"), ctx);

test("tanda versi: gabungan Last-Modified + ETag, W/ dibuang", () => {
  assert.equal(ctx.tandaVersiDariHeader("Fri, 04 Dec 2026 04:18:09 GMT", '"6b123f01-d5c79"'),
    'Fri, 04 Dec 2026 04:18:09 GMT|"6b123f01-d5c79"');
  assert.equal(ctx.tandaVersiDariHeader("X", 'W/"abc"'), ctx.tandaVersiDariHeader("X", '"abc"'));
  assert.equal(ctx.tandaVersiDariHeader(null, null), null);
  assert.equal(ctx.tandaVersiDariHeader("", ""), null);
});

test("versi berubah hanya bila dua tanda ada & beda", () => {
  assert.equal(ctx.versiBerubah("a|1", "a|1"), false);
  assert.equal(ctx.versiBerubah("a|1", "b|2"), true);
  assert.equal(ctx.versiBerubah(null, "b|2"), false);
  assert.equal(ctx.versiBerubah("a|1", null), false);
});

test("spanduk & tombol ada di index.html", () => {
  assert.match(HTML, /id="versiBaruBar"/);
  assert.match(HTML, /onclick="muatUlangVersiBaru\(\)"/);
  assert.match(HTML, /method: "HEAD", cache: "no-store"/);
});

test("halaman lebih tua dari server (tab dibuka tersembunyi / deploy saat memuat) = basi", () => {
  // document.lastModified = jam lokal "MM/DD/YYYY hh:mm:ss"; header = HTTP-date GMT.
  const doc = (ms) => { const d = new Date(ms), p = (n) => String(n).padStart(2, "0");
    return `${p(d.getMonth() + 1)}/${p(d.getDate())}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };
  const t = Date.parse("Sat, 05 Dec 2026 03:18:22 GMT");
  assert.equal(ctx.halamanLebihLama(doc(t), "Sat, 05 Dec 2026 03:18:22 GMT"), false); // sama
  assert.equal(ctx.halamanLebihLama(doc(t - 3600e3), "Sat, 05 Dec 2026 03:18:22 GMT"), true); // deploy 1 jam sesudah halaman
  assert.equal(ctx.halamanLebihLama(doc(t + 60e3), "Sat, 05 Dec 2026 03:18:22 GMT"), false); // tanpa header: jam muat > header
  assert.equal(ctx.halamanLebihLama(doc(t), null), false);
  assert.equal(ctx.halamanLebihLama("", "Sat, 05 Dec 2026 03:18:22 GMT"), false);
});

test("cek pertama tidak dilewati saat tab tersembunyi; spanduk memakai tanda basi", () => {
  assert.match(HTML, /if \(sudahTampil \|\| \(document\.hidden && tandaAwal\)\) return;/);
  assert.match(HTML, /basi = halamanLebihLama\(document\.lastModified, kini\.lm\)/);
  assert.match(HTML, /\(basi \|\| versiBerubah\(tandaAwal, kini\.tanda\)\)/);
});
