import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseImageDataUrl, storeImageDataUrl, externalizeProductPhoto } from "../src/product-photo.js";

// PNG 1x1 piksel
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const DATA_URL = `data:image/png;base64,${PNG_B64}`;

test("parseImageDataUrl: hanya data:image base64 yang valid", () => {
  const p = parseImageDataUrl(DATA_URL);
  assert.equal(p.ext, "png");
  assert.ok(p.buf.length > 16);
  assert.equal(parseImageDataUrl("https://cf.shopee.co.id/file/abc"), null);
  assert.equal(parseImageDataUrl("fa-box"), null);
  assert.equal(parseImageDataUrl(null), null);
  assert.equal(parseImageDataUrl("data:text/html;base64,PHNjcmlwdD4="), null);
  assert.equal(parseImageDataUrl("data:image/png;base64,@@@"), null);
});

test("storeImageDataUrl: tulis file bernama hash, isi sama -> file sama", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "jw-foto-test-"));
  try {
    const opts = { dir, baseUrl: "https://contoh.test/img/produk/", resize: false, thumb: false };
    const a = await storeImageDataUrl(DATA_URL, opts);
    const b = await storeImageDataUrl(DATA_URL, opts);
    assert.match(a.url, /^https:\/\/contoh\.test\/img\/produk\/p-[0-9a-f]{20}\.png$/);
    assert.equal(a.url, b.url);
    const files = await readdir(dir);
    assert.equal(files.length, 1);
    const disk = await readFile(path.join(dir, files[0]));
    assert.equal(disk.toString("base64"), PNG_B64);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("externalizeProductPhoto: ganti base64 jadi URL, nilai lain tidak disentuh", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "jw-foto-test-"));
  try {
    const opts = { dir, baseUrl: "https://contoh.test/img", resize: false, thumb: false };
    const row = { name: "Naget", imageicon: DATA_URL };
    assert.equal(await externalizeProductPhoto(row, opts), true);
    assert.match(row.imageicon, /^https:\/\/contoh\.test\/img\/p-/);
    const url = { imageicon: "https://cf.shopee.co.id/file/abc" };
    assert.equal(await externalizeProductPhoto(url, opts), false);
    assert.equal(url.imageicon, "https://cf.shopee.co.id/file/abc");
    const none = { name: "x" };
    assert.equal(await externalizeProductPhoto(none, opts), false);
    assert.deepEqual(none, { name: "x" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("externalizeProductPhoto: gagal tulis file -> base64 dipertahankan", async () => {
  const row = { imageicon: DATA_URL };
  // Folder tidak bisa dibuat (di bawah file biasa)
  const ok = await externalizeProductPhoto(row, { dir: path.join(process.execPath, "tidak-bisa"), resize: false, thumb: false });
  assert.equal(ok, false);
  assert.equal(row.imageicon, DATA_URL);
});
