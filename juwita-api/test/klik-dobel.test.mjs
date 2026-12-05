// TES: tombol yang sudah punya onclick="fn()" tidak boleh dipasangi addEventListener("click", ...) lagi
// (5 Des: Input Berat > Tambahkan ke Keranjang jalan 2x -> toast merah "Pilih produk dahulu" setelah berhasil).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const html = fs.readFileSync(new URL("../../index.html", import.meta.url), "utf8");

test("tidak ada tombol ber-onclick yang juga dipasangi listener click", () => {
  const punyaOnclick = new Set();
  for (const m of html.matchAll(/<[a-z]+[^>]*\bid="([^"]+)"[^>]*>/g)) if (/\bonclick="/.test(m[0])) punyaOnclick.add(m[1]);
  const dobel = [...html.matchAll(/getElementById\("([^"]+)"\)\.addEventListener\("click"/g)].map(m => m[1]).filter(id => punyaOnclick.has(id));
  assert.deepEqual(dobel, []);
});

test("Input Berat: wmAdd hanya lewat onclick tombol", () => {
  assert.match(html, /id="wmAdd"[^>]*onclick="wmAdd\(\)"/);
  assert.doesNotMatch(html, /getElementById\("wmAdd"\)\.addEventListener/);
});
