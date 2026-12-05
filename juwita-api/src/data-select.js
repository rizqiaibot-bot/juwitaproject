// Pilihan kolom untuk GET /api/data/<tabel>?select=id,stock (sb.from(t).select("id,stock") di index.html).
// Dulu parameter ini tidak ada: Monitor Stok yang hanya butuh id+stock tiap 15 detik tetap menerima
// SEMUA kolom produk (±610 KB mentah / 123 KB gzip per tarikan, 1.289x sehari).
// Hasil: null = pakai kolom bawaan; string = daftar kolom aman untuk SQL; { error } = tolak 400.
const NAMA = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
export const MAKS_KOLOM = 40;

export function parseSelectCols(raw, { forbidden = new Set(), allowed = null } = {}) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (s === "" || s === "*") return null;
  const cols = [...new Set(s.split(",").map((c) => c.trim()).filter(Boolean))];
  if (!cols.length) return null;
  if (cols.length > MAKS_KOLOM) return { error: "too_many_columns" };
  for (const c of cols) {
    if (!NAMA.test(c) || forbidden.has(c)) return { error: "invalid_column" };
    if (allowed && !allowed.has(c)) return { error: "invalid_column" };
  }
  return cols.join(", ");
}

// "id, phone, email" -> Set(["id","phone","email"]) untuk tabel yang kolom bacanya dibatasi.
export function kolomDariDaftar(daftar) {
  return new Set(String(daftar || "").split(",").map((c) => c.trim()).filter(Boolean));
}
