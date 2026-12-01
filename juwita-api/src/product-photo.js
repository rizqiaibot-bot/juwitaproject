// Foto produk disimpan sebagai FILE, bukan base64 di kolom products.imageicon.
//
// Latar (30 Nov 2026): 582 produk menyimpan foto base64 di imageicon, total ±72 MB.
// Daftar produk diambil dengan select('*'), jadi setiap POS/Katalog dibuka
// browser mengunduh semua foto itu sekaligus dan tidak bisa di-cache -> lambat.
//
// Sekarang: data:image/... yang masuk lewat API ditulis ke PRODUCT_PHOTO_DIR
// (dilayani nginx sebagai file statis) dan kolom diisi URL-nya.
// Nama file = hash isi, jadi isi sama -> file sama, dan aman di-cache lama.
// Foto besar diperkecil dengan ffmpeg bila tersedia; bila gagal, file asli dipakai.

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export const PHOTO_DIR = process.env.PRODUCT_PHOTO_DIR || "/var/www/html/img/produk";
export const PHOTO_BASE_URL = (process.env.PRODUCT_PHOTO_BASE_URL || "https://juwita.biz.id/img/produk").replace(/\/+$/, "");
// Di atas batas ini foto diperkecil ke sisi terpanjang PHOTO_MAX_DIM px.
export const PHOTO_RESIZE_ABOVE_BYTES = 80 * 1024;
export const PHOTO_MAX_DIM = 600;
// Thumbnail grid/keranjang POS: <dir>/tn/<nama>.jpg (frontend: productThumbSrc).
export const THUMB_DIM = 240;

const EXT_BY_MIME = { jpeg: "jpg", jpg: "jpg", png: "png", webp: "webp", gif: "gif" };

// "data:image/jpeg;base64,...." -> { ext, buf } ; selain itu null.
export function parseImageDataUrl(value) {
  if (typeof value !== "string") return null;
  const m = /^data:image\/(jpeg|jpg|png|webp|gif);base64,/i.exec(value.slice(0, 40));
  if (!m) return null;
  const b64 = value.slice(m[0].length).replace(/\s+/g, "");
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  const buf = Buffer.from(b64, "base64");
  if (buf.length < 16) return null;
  return { ext: EXT_BY_MIME[m[1].toLowerCase()], buf };
}

function runFfmpeg(args, timeoutMs) {
  return new Promise((resolve) => {
    execFile("ffmpeg", args, { timeout: timeoutMs }, (err) => resolve(!err));
  });
}

// Perkecil ke JPEG maks maxDim px. Kembalikan buffer baru bila lebih kecil, selain itu null.
export async function shrinkImage(buf, ext, maxDim = PHOTO_MAX_DIM, quality = 4) {
  if (ext === "gif") return null;
  const work = path.join(tmpdir(), `jw-foto-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const inFile = `${work}-in.${ext}`;
  const outFile = `${work}-out.jpg`;
  try {
    await writeFile(inFile, buf);
    const scale = `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`;
    const ok = await runFfmpeg(
      ["-hide_banner", "-loglevel", "error", "-y", "-i", inFile, "-vf", scale, "-frames:v", "1", "-q:v", String(quality), outFile],
      20000
    );
    if (!ok) return null;
    const out = await readFile(outFile);
    return out.length > 0 && out.length < buf.length ? out : null;
  } catch {
    return null;
  } finally {
    await rm(inFile, { force: true }).catch(() => {});
    await rm(outFile, { force: true }).catch(() => {});
  }
}

// Simpan satu data URL sebagai file; kembalikan URL publiknya.
export async function storeImageDataUrl(value, opts = {}) {
  const parsed = parseImageDataUrl(value);
  if (!parsed) return null;
  const dir = opts.dir || PHOTO_DIR;
  const baseUrl = (opts.baseUrl || PHOTO_BASE_URL).replace(/\/+$/, "");
  let { buf, ext } = parsed;
  if (opts.resize !== false && buf.length > PHOTO_RESIZE_ABOVE_BYTES) {
    const smaller = await shrinkImage(buf, ext);
    if (smaller) { buf = smaller; ext = "jpg"; }
  }
  const base = `p-${createHash("sha1").update(buf).digest("hex").slice(0, 20)}`;
  const name = `${base}.${ext}`;
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(path.join(dir, name), buf, { flag: "wx", mode: 0o644 });
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
  }
  // Thumbnail (boleh gagal: frontend jatuh ke foto asli).
  if (opts.thumb !== false) {
    const tn = await shrinkImage(buf, ext, THUMB_DIM, 6);
    if (tn) {
      try {
        await mkdir(path.join(dir, "tn"), { recursive: true });
        await writeFile(path.join(dir, "tn", `${base}.jpg`), tn, { flag: "wx", mode: 0o644 });
      } catch (err) {
        if (err.code !== "EEXIST") console.error("thumbnail foto produk gagal:", err.message);
      }
    }
  }
  return { url: `${baseUrl}/${name}`, bytes: buf.length };
}

// Untuk tulis products (POST per baris / PATCH): ganti imageicon base64 dengan URL file.
// Gagal menulis file tidak boleh menggagalkan simpan produk: base64 dibiarkan.
export async function externalizeProductPhoto(row, opts = {}) {
  if (!row || typeof row !== "object") return false;
  if (!parseImageDataUrl(row.imageicon)) return false;
  try {
    const stored = await storeImageDataUrl(row.imageicon, opts);
    if (!stored) return false;
    row.imageicon = stored.url;
    return true;
  } catch (err) {
    console.error("simpan foto produk ke file gagal, base64 dipertahankan:", err.message);
    return false;
  }
}
