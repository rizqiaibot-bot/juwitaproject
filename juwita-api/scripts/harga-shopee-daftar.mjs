// Mendaftarkan produk ke harga Shopee otomatis + mengganti mode. Dijalankan di VPS dengan env layanan, HANYA atas perintah Pak Ahmad.
//   node scripts/harga-shopee-daftar.mjs daftar <berkas.json>   berkas: [{product_id, mode:"rumus"|"tangan", komisi, catatan, retail, grosir}]
//   node scripts/harga-shopee-daftar.mjs mode <mati|simulasi|hidup>
//   node scripts/harga-shopee-daftar.mjs ringkasan
//   node scripts/harga-shopee-daftar.mjs selisih            (daftar yang akan diubah; tidak mengubah apa pun)
import fs from "fs";
const { pool } = await import("../src/db.js");
const { setMode, ringkasan, cariSelisih } = await import("../src/harga-shopee-otomatis.js");
const [apa, arg] = process.argv.slice(2);
try {
  if (apa === "daftar") {
    const d = JSON.parse(fs.readFileSync(arg, "utf8"));
    let n = 0;
    for (const r of d) {
      const mode = r.mode === "tangan" ? "tangan" : "rumus";
      const kom = r.komisi == null || r.komisi === "" ? null : Number(r.komisi);
      const q = await pool.query(
        `INSERT INTO harga_shopee_aturan (product_id, mode, komisi, catatan, retail, grosir)
         SELECT $1, $2, $3, $4, $5, $6 WHERE EXISTS (SELECT 1 FROM products WHERE id = $1)
         ON CONFLICT (product_id) DO UPDATE SET mode = EXCLUDED.mode, komisi = EXCLUDED.komisi, catatan = EXCLUDED.catatan, retail = EXCLUDED.retail, grosir = EXCLUDED.grosir, diubah_pada = now()`,
        [Number(r.product_id), mode, kom, r.catatan || null, r.retail !== false, r.grosir !== false]);
      n += q.rowCount;
    }
    console.log("terdaftar/diperbarui:", n, "dari", d.length);
  } else if (apa === "mode") {
    console.log("mode:", await setMode(pool, arg, "skrip (perintah Pak Ahmad)"));
  } else if (apa === "selisih") {
    const s = await cariSelisih(pool);
    console.log(JSON.stringify({ jumlah: s.length, ditahan: s.filter((x) => x.tahan).length, contoh: s.slice(0, 40) }));
  } else {
    console.log(JSON.stringify(await ringkasan(pool)));
  }
} finally {
  await pool.end();
}
