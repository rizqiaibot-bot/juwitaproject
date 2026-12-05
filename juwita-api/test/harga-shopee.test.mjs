import test from "node:test";
import assert from "node:assert/strict";
import { hargaRetail, hargaGrosir, batasRugi, bersih, hargaSasaran, TOKO_RETAIL, TOKO_GROSIR } from "../src/harga-shopee-rumus.js";
import { sapu, bacaMode } from "../src/harga-shopee-otomatis.js";

test("rumus retail/grosir/batas rugi sama dengan hitungan acuan (komisi 6,75%)", () => {
  // (kasir x isi + 1.250) / 0,8325, dibulatkan ke atas Rp100
  assert.equal(hargaRetail(49000), 60400);
  assert.equal(hargaRetail(18000), 23200);
  assert.equal(batasRugi(46000), 56800);
  // grosir = max(retail - 1.500, lantai separuh untung)
  assert.equal(hargaGrosir(49000, 46000), 58900);
  assert.equal(hargaGrosir(18000, 13000), 21700);
  // untung tipis: lantai separuh untung menang atas retail - 1.500
  assert.equal(hargaGrosir(10000, 9500), 13300);
  assert.ok(hargaGrosir(10000, 9500) >= batasRugi(9500));
});

test("komisi kategori lain menaikkan harga; bersih retail = untung kasir (dibulatkan ke atas)", () => {
  assert.ok(hargaRetail(20000, 1, 10) > hargaRetail(20000, 1, 6.75));
  const h = hargaRetail(30000);
  const b = bersih(h, 25000);
  assert.ok(b >= 5000 && b < 5000 + 100, "bersih " + b);
});

test("hargaSasaran menahan data janggal & perubahan ekstrem", () => {
  assert.equal(hargaSasaran({ channel: TOKO_RETAIL, modal: 0, kasir: 10000 }).tahan, "modal kosong");
  assert.equal(hargaSasaran({ channel: TOKO_RETAIL, modal: 10000, kasir: 10000 }).tahan, "harga kasir tidak di atas modal");
  assert.equal(hargaSasaran({ channel: "pos", modal: 1000, kasir: 2000 }).tahan, "channel bukan Shopee");
  assert.match(hargaSasaran({ channel: TOKO_RETAIL, modal: 40000, kasir: 49000, kini: 30000 }).tahan, /naik lebih dari 60%/);
  assert.match(hargaSasaran({ channel: TOKO_RETAIL, modal: 4000, kasir: 4900, kini: 60000 }).tahan, /turun lebih dari 30%/);
  assert.deepEqual(hargaSasaran({ channel: TOKO_GROSIR, modal: 46000, kasir: 49000, kini: 58000 }), { harga: 58900 });
  assert.deepEqual(hargaSasaran({ channel: TOKO_RETAIL, modal: 46000, kasir: 49000, komisi: null }), { harga: 60400 });
});

// Pool palsu: mencatat query, menjawab sesuai isi.
function poolPalsu({ mode, baris, logLama = false }) {
  const q = [];
  return {
    q,
    async query(sql, params) {
      q.push({ sql, params });
      if (/FROM harga_shopee_setelan/.test(sql)) return { rows: mode ? [{ nilai: mode }] : [] };
      if (/FROM harga_shopee_aturan a/.test(sql)) return { rows: baris };
      if (/SELECT 1 FROM harga_shopee_log/.test(sql)) return { rows: logLama ? [{}] : [] };
      return { rows: [], rowCount: 1 };
    },
  };
}
const produk = (x = {}) => ({ product_id: 7, komisi: null, modal: 46000, kasir: 49000, s1: 59000, s2: 58900, n1: 1, ok1: 1, n2: 1, ok2: 1, ...x });

test("mode mati (atau tabel belum ada): tidak membaca produk, tidak mengirim", async () => {
  const pool = poolPalsu({ mode: null, baris: [produk()] });
  let kirim = 0;
  const h = await sapu({ pool, syncPriceOne: async () => { kirim++; return { ok: true }; }, jedaMs: 0 });
  assert.equal(h.mode, "mati"); assert.equal(kirim, 0); assert.equal(pool.q.length, 1);
  assert.equal(await bacaMode({ query: async () => { throw new Error("relation does not exist"); } }), "mati");
});

test("mode simulasi: mencatat, tidak mengubah product_prices, tidak mengirim", async () => {
  const pool = poolPalsu({ mode: "simulasi", baris: [produk()] });
  let kirim = 0;
  const h = await sapu({ pool, syncPriceOne: async () => { kirim++; return { ok: true }; }, jedaMs: 0 });
  assert.equal(h.simulasi, 1); assert.equal(kirim, 0);
  assert.ok(!pool.q.some((x) => /INSERT INTO product_prices|UPDATE product_prices/.test(x.sql)));
  assert.ok(pool.q.some((x) => /INSERT INTO harga_shopee_log/.test(x.sql) && x.params[6] === "simulasi" && x.params[5] === 60400));
});

test("mode hidup: hanya channel yang berbeda dikirim; gagal -> harga dikembalikan", async () => {
  const pool = poolPalsu({ mode: "hidup", baris: [produk()] });
  const dikirim = [];
  const h = await sapu({ pool, syncPriceOne: async (id, ch) => { dikirim.push([id, ch]); return { ok: true }; }, jedaMs: 0 });
  assert.deepEqual(dikirim, [[7, TOKO_RETAIL]]); // grosir sudah 58.900 = rumus
  assert.equal(h.dikirim, 1);
  const pool2 = poolPalsu({ mode: "hidup", baris: [produk()] });
  const h2 = await sapu({ pool: pool2, syncPriceOne: async () => ({ ok: false, error: "error_rate_limit" }), jedaMs: 0 });
  assert.equal(h2.gagal, 1);
  assert.ok(pool2.q.some((x) => /UPDATE product_prices SET price/.test(x.sql) && x.params[2] === 59000));
  assert.ok(pool2.q.some((x) => /INSERT INTO harga_shopee_log/.test(x.sql) && x.params[6] === "gagal"));
});

test("mode hidup: paket / listing ganda dilewati, data janggal ditahan, batas kiriman dipatuhi", async () => {
  const baris = [produk({ product_id: 1, n1: 2, n2: 2 }), produk({ product_id: 2, ok1: 0, ok2: 0 }), produk({ product_id: 3, modal: 0 }),
    produk({ product_id: 4 }), produk({ product_id: 5 }), produk({ product_id: 6 })];
  baris.splice(3, 0, produk({ product_id: 9, retail: false }));
  const pool = poolPalsu({ mode: "hidup", baris });
  const dikirim = [];
  const h = await sapu({ pool, syncPriceOne: async (id) => { dikirim.push(id); return { ok: true }; }, batas: 2, jedaMs: 0 });
  assert.deepEqual(dikirim, [4, 5]);
  assert.equal(h.ditahan, 2); // produk 3: dua channel, modal kosong
});
