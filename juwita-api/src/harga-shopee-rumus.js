// RUMUS HARGA SHOPEE JUWITA v1 (disetujui pihak Juwita 5 Des 2026; perintah Pak Ahmad).
// Murni hitungan, tanpa DB / jaringan -> mudah diuji. Sumber angka: potongan nyata Shopee 1-3 Des 2026.
//   potongan = komisi kategori (umumnya 6,75%) + biaya layanan 9,5% + pajak 0,5% + biaya proses Rp1.250 per pesanan
//   RETAIL  (Shopee 1) : uang bersih per barang = harga kasir          -> (kasir x isi + 1.250) / pembagi
//   GROSIR  (Shopee 2) : retail - Rp1.500, tetapi uang bersih minimal modal + separuh untung kasir
//   BATAS RUGI         : (modal x isi + 1.250) / pembagi
//   pembagi = 1 - (komisi + 10) / 100 ; dibulatkan KE ATAS ke Rp100.
export const SETELAN_BAWAAN = Object.freeze({
  komisi: 6.75,        // % komisi kategori bila produk tidak punya angka sendiri
  layanan: 9.5,        // % biaya layanan (Gratis Ongkir XTRA dll), kedua toko, sejak 1 Des 2026
  pajak: 0.5,          // %
  proses: 1250,        // Rp per pesanan
  selisihGrosir: 1500, // Rp grosir lebih murah daripada retail
  bulat: 100,          // pembulatan ke atas
  naikMaks: 0.6,       // pengaman: perubahan di atas +60% ditahan untuk dicek manusia
  turunMaks: 0.3,      // pengaman: perubahan di bawah -30% ditahan
});

export const TOKO_RETAIL = "shopee:724153261";
export const TOKO_GROSIR = "shopee:1214362884";

export function pembagi(komisi, s = SETELAN_BAWAAN) {
  return 1 - (Number(komisi) + s.layanan + s.pajak) / 100;
}

function atas(x, s) {
  return Math.ceil(Math.round(x * 100) / 100 / s.bulat) * s.bulat;
}

export function batasRugi(modal, isi = 1, komisi = SETELAN_BAWAAN.komisi, s = SETELAN_BAWAAN) {
  return atas((modal * isi + s.proses) / pembagi(komisi, s), s);
}

export function hargaRetail(kasir, isi = 1, komisi = SETELAN_BAWAAN.komisi, s = SETELAN_BAWAAN) {
  return atas((kasir * isi + s.proses) / pembagi(komisi, s), s);
}

export function hargaGrosir(kasir, modal, isi = 1, komisi = SETELAN_BAWAAN.komisi, s = SETELAN_BAWAAN) {
  const lantai = atas(((modal + (kasir - modal) / 2) * isi + s.proses) / pembagi(komisi, s), s);
  return Math.max(hargaRetail(kasir, isi, komisi, s) - s.selisihGrosir, lantai);
}

// Untung bersih per listing terjual (anggap 1 listing per pesanan).
export function bersih(harga, modal, isi = 1, komisi = SETELAN_BAWAAN.komisi, s = SETELAN_BAWAAN) {
  return Math.round(harga * pembagi(komisi, s) - s.proses - modal * isi);
}

// Harga sasaran satu channel Shopee. Hasil: { harga } atau { tahan: "alasan" }.
// kini = harga channel itu sekarang di aplikasi (boleh null) -> dipakai pengaman perubahan ekstrem.
export function hargaSasaran({ channel, modal, kasir, komisi, kini }, s = SETELAN_BAWAAN) {
  const m = Number(modal), k = Number(kasir);
  const kom = komisi == null || komisi === "" ? s.komisi : Number(komisi);
  if (!(m > 0)) return { tahan: "modal kosong" };
  if (!(k > 0)) return { tahan: "harga kasir kosong" };
  if (k <= m) return { tahan: "harga kasir tidak di atas modal" };
  if (!(kom >= 0 && kom < 40)) return { tahan: "komisi tidak wajar" };
  let harga;
  if (channel === TOKO_RETAIL) harga = hargaRetail(k, 1, kom, s);
  else if (channel === TOKO_GROSIR) harga = hargaGrosir(k, m, 1, kom, s);
  else return { tahan: "channel bukan Shopee" };
  const lama = Number(kini);
  if (lama > 0) {
    const nisbah = harga / lama;
    if (nisbah > 1 + s.naikMaks) return { harga, tahan: "naik lebih dari " + Math.round(s.naikMaks * 100) + "% (cek modal/harga kasir)" };
    if (nisbah < 1 - s.turunMaks) return { harga, tahan: "turun lebih dari " + Math.round(s.turunMaks * 100) + "% (cek modal/harga kasir)" };
  }
  return { harga };
}
