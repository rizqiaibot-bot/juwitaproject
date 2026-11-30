-- 013: Bundling listing Shopee (paket isi N) — 30 Nov 2026, atas perintah Pak Ahmad.
-- Satu listing Shopee boleh berisi N satuan produk POS (mis. Indomie paket 5 = 5 x Indomie).
-- * kolom isi (default 1 = satuan, perilaku lama tidak berubah)
-- * satu produk boleh punya beberapa listing per toko asalkan isinya berbeda
--   (satuan isi=1 tetap maksimal satu per produk per toko)
-- Efek di kode: pesanan memotong stok qty x isi; stok yang dikirim ke listing = floor(stok / isi);
-- sinkron harga hanya untuk listing isi=1.
BEGIN;
ALTER TABLE product_shopee_mapping ADD COLUMN IF NOT EXISTS isi integer NOT NULL DEFAULT 1;
ALTER TABLE product_shopee_mapping DROP CONSTRAINT IF EXISTS chk_product_shopee_mapping_isi;
ALTER TABLE product_shopee_mapping ADD CONSTRAINT chk_product_shopee_mapping_isi CHECK (isi >= 1 AND isi <= 1000);
ALTER TABLE product_shopee_mapping DROP CONSTRAINT IF EXISTS uq_product_shopee_mapping_product_shop;
CREATE UNIQUE INDEX IF NOT EXISTS uq_product_shopee_mapping_product_shop_satuan
  ON product_shopee_mapping (product_id, shop_id) WHERE isi = 1;
CREATE UNIQUE INDEX IF NOT EXISTS uq_product_shopee_mapping_product_shop_isi
  ON product_shopee_mapping (product_id, shop_id, isi);
COMMIT;
