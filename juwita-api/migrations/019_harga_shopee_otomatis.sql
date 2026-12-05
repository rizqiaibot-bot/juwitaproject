-- 019: Harga Shopee otomatis (rumus v1, 5 Des 2026). HANYA menambah 3 tabel baru; tidak mengubah tabel/data lama.
-- Bawaan mode = 'mati' -> setelah migrasi TIDAK ADA yang berubah sampai mode diganti lewat aplikasi.
-- Rollback: 019_harga_shopee_otomatis_rollback.sql
CREATE TABLE IF NOT EXISTS harga_shopee_aturan (
  product_id   bigint PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  mode         text NOT NULL DEFAULT 'rumus' CHECK (mode IN ('rumus', 'tangan')),
  komisi       numeric(5,2),              -- % komisi kategori Shopee; NULL = bawaan 6,75
  catatan      text,
  diubah_pada  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS harga_shopee_setelan (
  kunci        text PRIMARY KEY,
  nilai        text NOT NULL,
  diubah_oleh  text,
  diubah_pada  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO harga_shopee_setelan (kunci, nilai, diubah_oleh) VALUES ('mode', 'mati', 'migrasi 019')
ON CONFLICT (kunci) DO NOTHING;

CREATE TABLE IF NOT EXISTS harga_shopee_log (
  id           bigserial PRIMARY KEY,
  waktu        timestamptz NOT NULL DEFAULT now(),
  product_id   bigint NOT NULL,
  channel      text NOT NULL,
  modal        numeric,
  harga_kasir  numeric,
  harga_lama   numeric,
  harga_baru   numeric,
  status       text NOT NULL,             -- terkirim / gagal / ditahan / simulasi
  keterangan   text,
  sumber       text
);
CREATE INDEX IF NOT EXISTS harga_shopee_log_produk ON harga_shopee_log (product_id, channel, waktu DESC);
CREATE INDEX IF NOT EXISTS harga_shopee_log_waktu ON harga_shopee_log (waktu DESC);
