// ============================================================
// Catatan pembeli Shopee dicetak di label resi resmi (permintaan Dika 7 Des 08.50, pilih A 11.08).
// Label = PDF resmi Shopee; kita hanya MENAMBAH tulisan di ruang kosong di bawah teks terakhir
// (baris "Pesan: <no pesanan>"). Posisi dicari dari isi PDF, bukan koordinat tetap, karena
// panjang daftar barang berbeda-beda. Gagal apa pun -> PDF asli dikembalikan apa adanya.
// ============================================================
import zlib from "node:zlib";

const MARGIN = 6;        // jarak tepi kiri/kanan/bawah (pt)
const GAP = 3;           // jarak dari teks terakhir (pt)
const FONT_SIZE = 8;
const LINE_H = 9.5;
const MAX_LINES = 3;

// Ambil semua byte content stream halaman (tergabung) memakai objek pdf-lib.
function pageContentBytes(lib, doc, page) {
  const { PDFArray, PDFRawStream, PDFName } = lib;
  let c = page.node.get(PDFName.of("Contents"));
  if (!c) return null;
  c = doc.context.lookup(c);
  const list = c instanceof PDFArray ? c.asArray().map((r) => doc.context.lookup(r)) : [c];
  const parts = [];
  for (const s of list) {
    if (!(s instanceof PDFRawStream)) return null;
    const f = s.dict.get(PDFName.of("Filter"));
    const fname = f ? String(f) : "";
    if (!fname) parts.push(Buffer.from(s.contents));
    else if (fname === "/FlateDecode") parts.push(zlib.inflateSync(Buffer.from(s.contents)));
    else return null;
    parts.push(Buffer.from("\n"));
  }
  return Buffer.concat(parts);
}

const mul = (a, b) => [
  a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
  a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
  a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5],
];

// Penafsir mini content stream: posisi Y (koordinat PDF, bawah = 0) teks paling bawah.
// Hanya operator posisi teks & matriks yang ditafsirkan; isi string dilewati.
export function lowestTextY(buf) {
  const s = buf.toString("latin1");
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  let tm = null, tlm = null, lead = 0;
  let nums = [];
  let minY = Infinity;
  const re = /\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]*>|\[[^\]]*\]|-?\d*\.?\d+|\/[^\s/\[\]()<>]+|[A-Za-z'"*]+/g;
  let m;
  const show = () => {
    if (!tm) return;
    const y = mul(tm, ctm)[5];
    if (y < minY) minY = y;
  };
  while ((m = re.exec(s))) {
    const t = m[0];
    const c = t.charCodeAt(0);
    if ((c >= 48 && c <= 57) || c === 45 || c === 46) { nums.push(Number(t)); continue; }
    if (c === 40 || c === 60 || c === 91 || c === 47) continue; // operand string/nama/array
    switch (t) {
      case "q": stack.push(ctm); break;
      case "Q": ctm = stack.pop() || [1, 0, 0, 1, 0, 0]; break;
      case "cm": if (nums.length >= 6) ctm = mul(nums.slice(-6), ctm); break;
      case "BT": tm = [1, 0, 0, 1, 0, 0]; tlm = tm; break;
      case "ET": tm = null; break;
      case "Tm": if (nums.length >= 6) { tm = nums.slice(-6); tlm = tm; } break;
      case "TL": if (nums.length) lead = nums[nums.length - 1]; break;
      case "Td": case "TD":
        if (tlm && nums.length >= 2) {
          const [tx, ty] = nums.slice(-2);
          if (t === "TD") lead = -ty;
          tm = mul([1, 0, 0, 1, tx, ty], tlm); tlm = tm;
        }
        break;
      case "T*": case "'": case "\"":
        if (tlm) { tm = mul([1, 0, 0, 1, 0, -lead], tlm); tlm = tm; }
        if (t !== "T*") show();
        break;
      case "Tj": case "TJ": show(); break;
      default: break;
    }
    nums = [];
  }
  return minY === Infinity ? null : minY;
}

// Huruf di luar WinAnsi (emoji, aksara lain) tidak bisa dicetak font standar -> dibuang.
export function bersihkanCatatan(note) {
  return String(note || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^\x20-\x7E -ÿ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function bungkus(text, font, size, width, maxLines) {
  const words = text.split(" ");
  const lines = [];
  let cur = "";
  for (const w of words) {
    const tryLine = cur ? cur + " " + w : w;
    if (font.widthOfTextAtSize(tryLine, size) <= width) { cur = tryLine; continue; }
    if (cur) lines.push(cur);
    cur = w;
    while (font.widthOfTextAtSize(cur, size) > width) { // kata terlalu panjang -> potong paksa
      let i = cur.length - 1;
      while (i > 1 && font.widthOfTextAtSize(cur.slice(0, i), size) > width) i--;
      lines.push(cur.slice(0, i));
      cur = cur.slice(i);
    }
  }
  if (cur) lines.push(cur);
  if (lines.length > maxLines) {
    const keep = lines.slice(0, maxLines);
    let last = keep[maxLines - 1];
    while (last && font.widthOfTextAtSize(last + "...", size) > width) last = last.slice(0, -1);
    keep[maxLines - 1] = last + "...";
    return keep;
  }
  return lines;
}

// Kembalikan { pdf, dicetak, alasan }. pdf = Buffer (asli bila tidak dicetak).
export async function cetakCatatanDiLabel(pdfBytes, note) {
  const asli = { pdf: pdfBytes, dicetak: false };
  const teks = bersihkanCatatan(note);
  if (!teks) return { ...asli, alasan: "tanpa_catatan" };
  try {
    const lib = await import("pdf-lib");
    const doc = await lib.PDFDocument.load(pdfBytes, { updateMetadata: false });
    const pages = doc.getPages();
    if (pages.length !== 1) return { ...asli, alasan: "bukan_1_halaman" };
    const page = pages[0];
    const bytes = pageContentBytes(lib, doc, page);
    if (!bytes) return { ...asli, alasan: "isi_tidak_terbaca" };
    const yText = lowestTextY(bytes);
    if (yText == null) return { ...asli, alasan: "teks_tidak_ditemukan" };
    const { width } = page.getSize();
    const box = page.getMediaBox();
    const bawah = box.y + MARGIN;
    // Baseline teks terakhir; huruf turun ±2pt di bawahnya.
    const atas = yText - 2 - GAP;
    const muat = Math.floor((atas - bawah) / LINE_H);
    if (muat < 1) return { ...asli, alasan: "tidak_ada_ruang" };
    const font = await doc.embedFont(lib.StandardFonts.HelveticaBold);
    const lines = bungkus("Catatan pembeli: " + teks, font, FONT_SIZE, width - 2 * MARGIN, Math.min(MAX_LINES, muat));
    lines.forEach((ln, i) => {
      page.drawText(ln, {
        x: box.x + MARGIN, y: atas - FONT_SIZE - i * LINE_H, size: FONT_SIZE, font, color: lib.rgb(0, 0, 0),
      });
    });
    const out = await doc.save({ useObjectStreams: false });
    return { pdf: Buffer.from(out), dicetak: true, baris: lines.length };
  } catch (err) {
    return { ...asli, alasan: "galat: " + err.message };
  }
}
