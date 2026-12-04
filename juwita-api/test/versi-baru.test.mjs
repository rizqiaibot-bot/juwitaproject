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
vm.runInContext(ambilFungsi("tandaVersiDariHeader") + "\n" + ambilFungsi("versiBerubah"), ctx);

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
