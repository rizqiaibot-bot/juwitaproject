// ============================================================
// Pindahkan foto produk base64 (products.imageicon = "data:image/...")
// menjadi file statis di PRODUCT_PHOTO_DIR, kolom diganti URL file.
// Foto > 150 KB diperkecil (maks 800 px, JPEG) dengan ffmpeg.
//
// Pakai (di VPS, folder /var/www/juwita-api):
//   node --env-file=/home/juwita/.juwita-one-api.env scripts/pindah-foto-produk.mjs           (DRY-RUN)
//   node --env-file=/home/juwita/.juwita-one-api.env scripts/pindah-foto-produk.mjs --apply   (eksekusi)
//
// Aman diulang: hanya baris yang masih base64 yang diproses; UPDATE memakai
// syarat imageicon masih sama (tidak menimpa foto yang baru diedit orang).
// Backup kolom dulu sebelum --apply (pg_dump -t products).
// Hanya kolom imageicon yang diubah; stok/harga/Shopee tidak disentuh.
// ============================================================
import { pool } from "../src/db.js";
import { storeImageDataUrl, parseImageDataUrl, PHOTO_DIR } from "../src/product-photo.js";

const APPLY = process.argv.includes("--apply");

async function main() {
  const { rows: ids } = await pool.query(
    "SELECT id FROM products WHERE imageicon LIKE 'data:image/%' ORDER BY id"
  );
  console.log(`${ids.length} produk masih berfoto base64. Folder: ${PHOTO_DIR}. Mode: ${APPLY ? "APPLY" : "DRY-RUN"}`);
  let done = 0, skipped = 0, failed = 0, bytesBefore = 0, bytesAfter = 0;
  for (const { id } of ids) {
    const { rows } = await pool.query("SELECT imageicon FROM products WHERE id = $1", [id]);
    const old = rows[0] && rows[0].imageicon;
    const parsed = parseImageDataUrl(old);
    if (!parsed) { skipped++; continue; }
    bytesBefore += old.length;
    if (!APPLY) { done++; continue; }
    try {
      const stored = await storeImageDataUrl(old);
      if (!stored) { skipped++; continue; }
      const r = await pool.query(
        "UPDATE products SET imageicon = $1 WHERE id = $2 AND imageicon = $3",
        [stored.url, id, old]
      );
      if (r.rowCount === 1) { done++; bytesAfter += stored.bytes; }
      else skipped++;
    } catch (err) {
      failed++;
      console.error(`produk ${id} gagal: ${err.message}`);
    }
    if ((done + skipped + failed) % 50 === 0) console.log(`  ...${done + skipped + failed}/${ids.length}`);
  }
  const mb = (n) => (n / 1048576).toFixed(1) + " MB";
  console.log(`Selesai. diproses=${done} dilewati=${skipped} gagal=${failed}`);
  console.log(`Ukuran base64 di DB: ${mb(bytesBefore)}${APPLY ? ` -> file total ${mb(bytesAfter)}` : ""}`);
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => pool.end());
