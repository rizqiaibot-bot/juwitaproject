// HARGA SHOPEE OTOMATIS: harga Shopee mengikuti rumus setiap modal / harga kasir berubah.
// Cara kerja: "sapuan" berkala membandingkan harga sasaran (rumus) dengan harga channel di product_prices
// untuk produk yang DIDAFTARKAN (tabel harga_shopee_aturan, mode='rumus'). Yang berbeda -> diperbaiki.
// Produk yang tidak didaftarkan / mode='tangan' TIDAK PERNAH disentuh (ayam & ikan, paket, promo, dll.).
// Mode kerja (tabel harga_shopee_setelan, kunci 'mode'):
//   mati     : tidak melakukan apa-apa (bawaan)
//   simulasi : hanya mencatat apa yang AKAN diubah (tidak menyentuh harga, tidak mengirim ke Shopee)
//   hidup    : simpan harga ke product_prices lalu kirim ke Shopee (syncPriceOne); gagal -> harga dikembalikan
// pool & syncPriceOne disuntikkan supaya bisa diuji tanpa DB / Shopee.
import { hargaSasaran, SETELAN_BAWAAN, TOKO_RETAIL, TOKO_GROSIR } from "./harga-shopee-rumus.js";

const CHANNELS = [TOKO_RETAIL, TOKO_GROSIR];
const MODE_SAH = new Set(["mati", "simulasi", "hidup"]);

export async function bacaMode(pool) {
  try {
    const { rows } = await pool.query("SELECT nilai FROM harga_shopee_setelan WHERE kunci = 'mode'");
    const m = rows.length ? String(rows[0].nilai) : "mati";
    return MODE_SAH.has(m) ? m : "mati";
  } catch {
    return "mati"; // tabel belum ada (migrasi belum jalan) -> mati
  }
}

export async function setMode(pool, mode, oleh) {
  if (!MODE_SAH.has(mode)) throw new Error("mode tidak sah");
  await pool.query(
    `INSERT INTO harga_shopee_setelan (kunci, nilai, diubah_oleh, diubah_pada) VALUES ('mode', $1, $2, now())
     ON CONFLICT (kunci) DO UPDATE SET nilai = EXCLUDED.nilai, diubah_oleh = EXCLUDED.diubah_oleh, diubah_pada = now()`,
    [mode, oleh || null]
  );
  return mode;
}

async function catat(pool, r) {
  await pool.query(
    `INSERT INTO harga_shopee_log (product_id, channel, modal, harga_kasir, harga_lama, harga_baru, status, keterangan, sumber)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [r.product_id, r.channel, r.modal, r.kasir, r.lama, r.baru, r.status, r.keterangan || null, r.sumber || "sapuan"]
  );
}

// Daftar selisih: produk terdaftar yang harga channel-nya belum sama dengan rumus.
export async function cariSelisih(pool, { productId = null } = {}) {
  const { rows } = await pool.query(
    `SELECT a.product_id, a.komisi, a.retail, a.grosir, p.modal, pos.price AS kasir, s1.price AS s1, s2.price AS s2,
            (SELECT count(*) FROM product_shopee_mapping m WHERE m.product_id = p.id AND m.shop_id = '724153261')::int AS n1,
            (SELECT count(*) FROM product_shopee_mapping m WHERE m.product_id = p.id AND m.shop_id = '724153261' AND m.isi = 1 AND m.shopee_item_id IS NOT NULL)::int AS ok1,
            (SELECT count(*) FROM product_shopee_mapping m WHERE m.product_id = p.id AND m.shop_id = '1214362884')::int AS n2,
            (SELECT count(*) FROM product_shopee_mapping m WHERE m.product_id = p.id AND m.shop_id = '1214362884' AND m.isi = 1 AND m.shopee_item_id IS NOT NULL)::int AS ok2
     FROM harga_shopee_aturan a
     JOIN products p ON p.id = a.product_id
     LEFT JOIN product_prices pos ON pos.product_id = p.id AND pos.channel = 'pos'
     LEFT JOIN product_prices s1 ON s1.product_id = p.id AND s1.channel = '${TOKO_RETAIL}'
     LEFT JOIN product_prices s2 ON s2.product_id = p.id AND s2.channel = '${TOKO_GROSIR}'
     WHERE a.mode = 'rumus' AND ($1::bigint IS NULL OR a.product_id = $1)
     ORDER BY a.product_id`,
    [productId]
  );
  const out = [];
  for (const r of rows) {
    for (const channel of CHANNELS) {
      const retail = channel === TOKO_RETAIL;
      if ((retail ? r.retail : r.grosir) === false) continue; // toko ini ditahan untuk produk ini (promo, dll.)
      // hanya produk dengan TEPAT SATU listing satuan (isi 1) di toko itu
      if ((retail ? r.n1 : r.n2) !== 1 || (retail ? r.ok1 : r.ok2) !== 1) continue;
      const kini = retail ? r.s1 : r.s2;
      const h = hargaSasaran({ channel, modal: r.modal, kasir: r.kasir, komisi: r.komisi, kini }, SETELAN_BAWAAN);
      if (h.harga != null && Number(kini) === h.harga) continue;
      if (h.harga == null && h.tahan && kini == null) continue;
      out.push({ product_id: r.product_id, channel, modal: Number(r.modal) || 0, kasir: Number(r.kasir) || 0,
        lama: kini == null ? null : Number(kini), baru: h.harga ?? null, tahan: h.tahan || null });
    }
  }
  return out;
}

// Sudah dicatat hal yang sama baru-baru ini? (supaya simulasi / tahan / gagal tidak dicatat & dicoba berulang tiap sapuan)
async function baruDicatat(pool, s, status, jam) {
  const { rows } = await pool.query(
    `SELECT 1 FROM harga_shopee_log WHERE product_id = $1 AND channel = $2 AND status = $3
       AND harga_baru IS NOT DISTINCT FROM $4 AND modal IS NOT DISTINCT FROM $5 AND harga_kasir IS NOT DISTINCT FROM $6
       AND waktu > now() - ($7 || ' hours')::interval LIMIT 1`,
    [s.product_id, s.channel, status, s.baru, s.modal, s.kasir, String(jam)]
  );
  return rows.length > 0;
}

// Satu sapuan. batas = maksimum kiriman ke Shopee per sapuan (jaga batas laju Shopee).
export async function sapu({ pool, syncPriceOne, batas = 30, sumber = "sapuan", productId = null, jedaMs = 500 } = {}) {
  const mode = await bacaMode(pool);
  const hasil = { mode, selisih: 0, dikirim: 0, gagal: 0, ditahan: 0, simulasi: 0 };
  if (mode === "mati") return hasil;
  const selisih = await cariSelisih(pool, { productId });
  hasil.selisih = selisih.length;
  for (const s of selisih) {
    if (s.tahan) {
      if (!(await baruDicatat(pool, s, "ditahan", 24))) await catat(pool, { ...s, status: "ditahan", keterangan: s.tahan, sumber });
      hasil.ditahan++;
      continue;
    }
    if (mode === "simulasi") {
      if (!(await baruDicatat(pool, s, "simulasi", 24))) await catat(pool, { ...s, status: "simulasi", sumber });
      hasil.simulasi++;
      continue;
    }
    if (hasil.dikirim + hasil.gagal >= batas) break;
    if (await baruDicatat(pool, s, "gagal", 6)) continue; // baru saja gagal dengan data yang sama -> jangan dihujani
    await pool.query(
      `INSERT INTO product_prices (product_id, channel, price) VALUES ($1,$2,$3)
       ON CONFLICT (product_id, channel) DO UPDATE SET price = EXCLUDED.price`,
      [s.product_id, s.channel, s.baru]
    );
    let r;
    try { r = await syncPriceOne(s.product_id, s.channel); } catch (e) { r = { ok: false, error: String((e && e.message) || e).slice(0, 200) }; }
    if (r && r.ok) {
      await catat(pool, { ...s, status: "terkirim", sumber });
      hasil.dikirim++;
    } else {
      if (s.lama != null) await pool.query("UPDATE product_prices SET price = $3 WHERE product_id = $1 AND channel = $2", [s.product_id, s.channel, s.lama]);
      else await pool.query("DELETE FROM product_prices WHERE product_id = $1 AND channel = $2", [s.product_id, s.channel]);
      await catat(pool, { ...s, status: "gagal", keterangan: (r && r.error) || "gagal kirim", sumber });
      hasil.gagal++;
    }
    if (jedaMs) await new Promise((x) => setTimeout(x, jedaMs));
  }
  return hasil;
}

// Ringkasan untuk halaman / pemantau.
export async function ringkasan(pool) {
  const mode = await bacaMode(pool);
  const a = await pool.query("SELECT mode, count(*)::int AS n FROM harga_shopee_aturan GROUP BY mode");
  const l = await pool.query(
    "SELECT status, count(*)::int AS n FROM harga_shopee_log WHERE waktu > now() - interval '24 hours' GROUP BY status");
  const selisih = mode === "mati" ? null : (await cariSelisih(pool)).length;
  return { mode, terdaftar: Object.fromEntries(a.rows.map((r) => [r.mode, r.n])),
    log_24jam: Object.fromEntries(l.rows.map((r) => [r.status, r.n])), selisih_sekarang: selisih };
}

// Penjadwal di dalam proses API: sapuan tiap `menit` menit; tidak tumpang-tindih.
export function mulaiPenjadwal({ pool, syncPriceOne, menit = 10 } = {}) {
  let jalan = false;
  const t = setInterval(async () => {
    if (jalan) return;
    jalan = true;
    try {
      const h = await sapu({ pool, syncPriceOne });
      if (h.dikirim || h.gagal) console.log("harga-shopee-otomatis:", JSON.stringify(h));
    } catch (e) {
      console.error("harga-shopee-otomatis gagal:", e && e.message);
    } finally {
      jalan = false;
    }
  }, menit * 60 * 1000);
  if (t.unref) t.unref();
  return t;
}
