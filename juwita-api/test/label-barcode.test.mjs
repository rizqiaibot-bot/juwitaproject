import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

// Barcode resi di label pengiriman (index.html, blok [code128-start]..[code128-end]).
// Kode diambil dari index.html asli lalu dijalankan di sandbox vm.
const HTML = fs.readFileSync(new URL("../../index.html", import.meta.url), "utf8");
const a = HTML.indexOf("// [code128-start]");
const b = HTML.indexOf("// [code128-end]");
assert.ok(a > 0 && b > a, "blok code128 tidak ditemukan di index.html");
const ctx = {};
vm.createContext(ctx);
vm.runInContext(HTML.slice(a, b) + "\nthis.P=CODE128_PATTERNS;this.hasResi=hasResi;this.code128Values=code128Values;this.code128Svg=code128Svg;", ctx);

test("tabel pola Code128: 107 simbol, tiap simbol 11 modul (stop 13)", () => {
  assert.equal(ctx.P.length, 107);
  ctx.P.forEach((p, i) => {
    const sum = [...p].reduce((s, d) => s + Number(d), 0);
    assert.equal(sum, i === 106 ? 13 : 11, `simbol ${i} (${p})`);
    assert.equal(p.length, i === 106 ? 7 : 6, `simbol ${i} panjang`);
  });
  assert.equal(new Set(ctx.P).size, 107, "pola harus unik");
});

test("code128Values: start B, data, checksum mod 103, stop", () => {
  // "PJJ123C": 104 + 48*1 + 42*2 + 42*3 + 17*4 + 18*5 + 19*6 + 35*7 = 879 -> 879 % 103 = 55
  assert.deepEqual([...ctx.code128Values("PJJ123C")], [104, 48, 42, 42, 17, 18, 19, 35, 55, 106]);
  assert.equal(ctx.code128Values(""), null);
  assert.equal(ctx.code128Values("JX12é"), null);
});

test("code128Svg: lebar sesuai jumlah modul + quiet zone", () => {
  const resi = "JX3456789012";
  const svg = ctx.code128Svg(resi, 2, 70);
  const modules = 11 * (resi.length + 2) + 13 + 20; // start+checksum, stop, quiet 10 kiri-kanan
  assert.match(svg, new RegExp(`width="${modules * 2}"`));
  assert.ok(svg.startsWith("<svg"));
  assert.equal(ctx.code128Svg(""), "");
});

test("hasResi: kosong / '-' / null tidak dianggap resi", () => {
  assert.equal(ctx.hasResi({ resi: "JX123" }), true);
  for (const r of [null, undefined, "", " ", "-", "null"]) assert.equal(ctx.hasResi({ resi: r }), false, String(r));
  assert.equal(ctx.hasResi(null), false);
});
