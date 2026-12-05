// TES ALUR spanduk "Versi baru" (index.html): blok <script> asli dijalankan di vm dengan document/fetch tiruan.
// Melengkapi versi-baru.test.mjs (yang hanya menguji fungsi murni + pola teks).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const HTML = fs.readFileSync(new URL("../../index.html", import.meta.url), "utf8");

function ambilSkripVersi() {
  const tanda = HTML.indexOf("PEMBERITAHUAN VERSI BARU");
  assert.notEqual(tanda, -1);
  const awal = HTML.indexOf("<script>", tanda) + "<script>".length;
  const akhir = HTML.indexOf("</script>", awal);
  return HTML.slice(awal, akhir);
}
const SKRIP = ambilSkripVersi();

// document.lastModified = jam lokal "MM/DD/YYYY hh:mm:ss"
function docLm(ms) {
  const d = new Date(ms), p = (n) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}/${p(d.getDate())}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
const T0 = Date.parse("Sat, 05 Dec 2026 03:18:22 GMT");
const httpDate = (ms) => new Date(ms).toUTCString();

function buatTab({ hidden, halamanLm, server }) {
  const bar = { style: { display: "none" } };
  const pendengar = { load: [], visibilitychange: [] };
  let jam = T0 + 5000, hitungHead = 0;
  const document = {
    hidden,
    lastModified: halamanLm,
    getElementById: (id) => (id === "versiBaruBar" ? bar : null),
    addEventListener: (ev, fn) => { (pendengar[ev] ||= []).push(fn); },
  };
  const FakeDate = class extends Date { static now() { return jam; } };
  const ctx = {
    document,
    location: { protocol: "https:", pathname: "/", reload() {} },
    window: { addEventListener: (ev, fn) => { (pendengar[ev] ||= []).push(fn); } },
    setInterval: () => 0,
    confirm: () => true,
    Date: FakeDate,
    String, Number, isFinite, Array,
    fetch: async (url, opt) => {
      assert.equal(opt.method, "HEAD");
      hitungHead++;
      const h = { "last-modified": server.lm, etag: server.etag };
      return { ok: true, headers: { get: (k) => h[k] ?? null } };
    },
  };
  ctx.window.muatUlangVersiBaru = undefined;
  vm.createContext(ctx);
  vm.runInContext(SKRIP, ctx);
  const tunggu = () => new Promise((r) => setImmediate(r));
  return {
    bar, server, ctx,
    get head() { return hitungHead; },
    majuMs(ms) { jam += ms; },
    async muat() { pendengar.load.forEach((f) => f()); await tunggu(); await tunggu(); },
    async lihat() { document.hidden = false; pendengar.visibilitychange.forEach((f) => f()); await tunggu(); await tunggu(); },
    async sembunyi() { document.hidden = true; pendengar.visibilitychange.forEach((f) => f()); await tunggu(); },
    tampil() { return bar.style.display === "flex"; },
    nanti() { ctx.window.tutupVersiBaru(); },
  };
}

test("tab dibuka tersembunyi, deploy SEBELUM cek pertama -> spanduk muncul saat dilihat (bukan saat tersembunyi)", async () => {
  const tab = buatTab({ hidden: true, halamanLm: docLm(T0), server: { lm: httpDate(T0 + 3600e3), etag: 'W/"baru"' } });
  await tab.muat();
  assert.equal(tab.head, 1, "cek pertama harus jalan walau tersembunyi");
  assert.equal(tab.tampil(), false, "jangan tampil di tab tersembunyi");
  await tab.lihat();
  assert.equal(tab.tampil(), true);
});

test("tab tersembunyi, deploy SESUDAH cek pertama -> spanduk saat dilihat (tanda berubah)", async () => {
  const tab = buatTab({ hidden: true, halamanLm: docLm(T0), server: { lm: httpDate(T0), etag: 'W/"lama"' } });
  await tab.muat();
  tab.server.lm = httpDate(T0 + 600e3); tab.server.etag = 'W/"baru"';
  await tab.lihat();
  assert.equal(tab.tampil(), true);
});

test("tanpa deploy: tidak ada spanduk, termasuk setelah bolak-balik tab", async () => {
  const tab = buatTab({ hidden: false, halamanLm: docLm(T0), server: { lm: httpDate(T0), etag: 'W/"sama"' } });
  await tab.muat();
  await tab.sembunyi();
  await tab.lihat();
  assert.equal(tab.tampil(), false);
});

test("server tanpa Last-Modified (hanya ETag): document.lastModified = jam muat -> tidak spanduk palsu", async () => {
  const tab = buatTab({ hidden: false, halamanLm: docLm(T0 + 5000), server: { lm: null, etag: '"x"' } });
  await tab.muat();
  await tab.lihat();
  assert.equal(tab.tampil(), false);
});

test("deploy saat halaman dimuat (tab terlihat) -> spanduk di cek pertama; Nanti = diam 30 menit lalu muncul lagi", async () => {
  const tab = buatTab({ hidden: false, halamanLm: docLm(T0), server: { lm: httpDate(T0 + 10e3), etag: 'W/"baru"' } });
  await tab.muat();
  assert.equal(tab.tampil(), true);
  tab.nanti();
  assert.equal(tab.tampil(), false);
  tab.majuMs(29 * 60e3);
  await tab.lihat();
  assert.equal(tab.tampil(), false, "masih dalam 30 menit");
  tab.majuMs(2 * 60e3);
  await tab.lihat();
  assert.equal(tab.tampil(), true, "setelah 30 menit diingatkan lagi");
});

test("tab tersembunyi tidak terus menembak HEAD setelah cek pertama", async () => {
  const tab = buatTab({ hidden: true, halamanLm: docLm(T0), server: { lm: httpDate(T0), etag: 'W/"a"' } });
  await tab.muat();
  await tab.sembunyi();
  await tab.sembunyi();
  assert.equal(tab.head, 1);
});
