// Catatan pembeli dicetak di label resi Shopee (Dika 7 Des): posisi di bawah teks terakhir, gagal -> PDF asli.
import test from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, PDFName } from "pdf-lib";
import { cetakCatatanDiLabel, lowestTextY, bersihkanCatatan } from "../src/label-catatan.js";

// Meniru label Shopee (pdfcpu): sumbu Y dibalik lewat cm, teks diletakkan dengan Tm di dalam q/Q bersarang.
const isiShopee = (yBawah) => Buffer.from(
  ".24 0 0 -.24 0 419.04 cm\nq\n3.1171286 0 0 3.1171286 0 0 cm\nBT\n/F1 9 Tf\n1 0 0 -1 7.5 100 Tm\n<0014> Tj\nET\nQ\n" +
  `q\n3.1171286 0 0 3.1171286 0 0 cm\nBT\n/F1 9 Tf\n1 0 0 -1 7.5 ${yBawah} Tm\n(Pesan: 123) Tj\n0 -12 Td\nET\nQ\n` +
  "q 1 0 0 1 0 0 cm 0 0 10 10 re f Q\n");

async function buatLabel(yBawah) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([297.12, 419.04]);
  const st = doc.context.flateStream(isiShopee(yBawah));
  page.node.set(PDFName.of("Contents"), doc.context.register(st));
  return Buffer.from(await doc.save());
}

test("lowestTextY: memperhitungkan cm bersarang & q/Q", () => {
  const y = lowestTextY(isiShopee(343));
  assert.ok(Math.abs(y - (419.04 - 343 * 3.1171286 * 0.24)) < 0.01, String(y));
});

test("catatan dicetak di bawah teks terakhir, PDF tetap 1 halaman", async () => {
  const asli = await buatLabel(343);
  const r = await cetakCatatanDiLabel(asli, "Tolong dibungkus rapi 🙏\nterima kasih");
  assert.equal(r.dicetak, true, r.alasan);
  const doc = await PDFDocument.load(r.pdf);
  assert.equal(doc.getPageCount(), 1);
  assert.notDeepEqual(r.pdf, asli);
});

test("tanpa catatan / tidak ada ruang / PDF rusak -> PDF asli apa adanya", async () => {
  const asli = await buatLabel(343);
  for (const note of [null, "", "  ", "🙏🙏"]) {
    const r = await cetakCatatanDiLabel(asli, note);
    assert.equal(r.dicetak, false); assert.equal(r.pdf, asli);
  }
  const penuh = await buatLabel(555); // teks terakhir sudah di dasar halaman
  const r2 = await cetakCatatanDiLabel(penuh, "kirim cepat");
  assert.equal(r2.dicetak, false); assert.equal(r2.alasan, "tidak_ada_ruang"); assert.equal(r2.pdf, penuh);
  const rusak = Buffer.from("bukan pdf");
  const r3 = await cetakCatatanDiLabel(rusak, "kirim cepat");
  assert.equal(r3.dicetak, false); assert.equal(r3.pdf, rusak);
});

test("bersihkanCatatan: emoji & baris baru dibuang, huruf biasa tetap", () => {
  assert.equal(bersihkanCatatan("Jangan  dibanting 🙏\r\nmakasih é"), "Jangan dibanting makasih é");
});
