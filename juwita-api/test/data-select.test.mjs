// TES pilihan kolom data API (?select=) + lapisan sb di index.html (makeLocalDb).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { parseSelectCols, kolomDariDaftar, MAKS_KOLOM } from "../src/data-select.js";

test("parseSelectCols: kosong/* = bawaan, daftar dirapikan, nama aneh/terlarang/di luar daftar ditolak", () => {
  assert.equal(parseSelectCols(null), null);
  assert.equal(parseSelectCols(""), null);
  assert.equal(parseSelectCols("*"), null);
  assert.equal(parseSelectCols(" , "), null);
  assert.equal(parseSelectCols("id,stock"), "id, stock");
  assert.equal(parseSelectCols(" id , stock ,id"), "id, stock");
  assert.deepEqual(parseSelectCols("id,stock;drop table x"), { error: "invalid_column" });
  assert.deepEqual(parseSelectCols("count(*)"), { error: "invalid_column" });
  assert.deepEqual(parseSelectCols("id,*"), { error: "invalid_column" });
  assert.deepEqual(parseSelectCols("password_hash", { forbidden: new Set(["password_hash"]) }), { error: "invalid_column" });
  const izin = kolomDariDaftar("id, phone, full_name");
  assert.equal(parseSelectCols("id,full_name", { allowed: izin }), "id, full_name");
  assert.deepEqual(parseSelectCols("id,menus", { allowed: izin }), { error: "invalid_column" });
  const banyak = Array.from({ length: MAKS_KOLOM + 1 }, (_, i) => "k" + i).join(",");
  assert.deepEqual(parseSelectCols(banyak), { error: "too_many_columns" });
});

// makeLocalDb diekstrak dari index.html asli; apiFetch tiruan mencatat URL.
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
function buatSb(jawab) {
  const ctx = { url: [], jawab };
  vm.createContext(ctx);
  vm.runInContext(`async function apiFetch(u, o) { url.push((o && o.method ? o.method + " " : "") + u); return jawab(u, o); }
    ${ambilFungsi("makeLocalDb")}; var sb = makeLocalDb();`, ctx);
  return ctx;
}
const ok = (data) => ({ ok: true, status: 200, data: { data } });

test("sb.select('id,stock') mengirim ?select= (Monitor Stok); select() / select('*') tetap tanpa select", async () => {
  const c = buatSb(() => ok([{ id: 1, stock: 2 }]));
  const r = await vm.runInContext(`sb.from('products').select('id, stock').order('id', { ascending: true }).range(0, 4999)`, c);
  assert.deepEqual(r.data, [{ id: 1, stock: 2 }]);
  assert.equal(c.url[0], "/api/data/products?order=id&dir=asc&select=id%2Cstock&limit=5000&offset=0");
  await vm.runInContext(`sb.from('products').select('*').order('id', { ascending: true }).range(0, 4999)`, c);
  assert.equal(c.url[1], "/api/data/products?order=id&dir=asc&limit=5000&offset=0");
  await vm.runInContext(`sb.from('orders').select().eq('orderid', 'ORD-1')`, c);
  assert.equal(c.url[2], "/api/data/orders?orderid=ORD-1");
});

test("sb: insert(...).select() / update tidak membawa select; server lama (500) diulang tanpa select", async () => {
  const c = buatSb((u) => (u.includes("select=") ? { ok: false, status: 500, data: { error: "internal_error" } } : ok([{ id: 9 }])));
  await vm.runInContext(`sb.from('products').insert({ name: 'X' }).select().single()`, c);
  assert.equal(c.url[0], "POST /api/data/products");
  await vm.runInContext(`sb.from('products').update({ stock: 1 }).eq('id', 3)`, c);
  assert.equal(c.url[1], "PATCH /api/data/products?id=3");
  const r = await vm.runInContext(`sb.from('products').select('id').order('id', { ascending: false }).limit(1)`, c);
  assert.equal(r.error, null);
  assert.deepEqual(r.data, [{ id: 9 }]);
  assert.deepEqual(c.url.slice(2), [
    "/api/data/products?order=id&dir=desc&select=id&limit=1",
    "/api/data/products?order=id&dir=desc&limit=1",
  ]);
  // Sesudah server terbukti menolak select: tarikan berikutnya langsung tanpa select (1 permintaan, bukan 2).
  await vm.runInContext(`sb.from('products').select('id,stock').order('id', { ascending: true })`, c);
  assert.deepEqual(c.url.slice(4), ["/api/data/products?order=id&dir=asc"]);
  // 500 yang tetap 500 tanpa select = galat server biasa: tidak menandai select mati.
  const e = buatSb(() => ({ ok: false, status: 500, data: { error: "internal_error" } }));
  await vm.runInContext(`sb.from('products').select('id,stock')`, e);
  e.jawab = (u) => ok([{ id: 1, stock: 1 }]);
  await vm.runInContext(`sb.from('products').select('id,stock')`, e);
  assert.equal(e.url[2], "/api/data/products?select=id%2Cstock");
  // Galat lain (403) tidak diulang.
  const d = buatSb(() => ({ ok: false, status: 403, data: { error: "forbidden" } }));
  const g = await vm.runInContext(`sb.from('products').select('id,stock')`, d);
  assert.equal(g.error.message, "forbidden");
  assert.equal(d.url.length, 1);
});

test("tarik pesanan 'light' tetap semua kolom (layar memakai order_time/diskon/subtotal)", () => {
  assert.match(ambilFungsi("fetchAllOrdersLight"), /\.select\('\*'\)/);
  assert.match(ambilFungsi("fetchAllOrderItemsLight"), /\.select\('\*'\)/);
  assert.match(ambilFungsi("refreshStokLight"), /\.select\('id,stock'\)/);
});
