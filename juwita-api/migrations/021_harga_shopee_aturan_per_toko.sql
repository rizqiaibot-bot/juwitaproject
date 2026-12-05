-- 021: aturan harga Shopee otomatis PER TOKO (satu produk bisa otomatis di Shopee 1 tetapi ditahan di Shopee 2, mis. listing promo).
-- Hanya menambah 2 kolom di tabel baru (019). Rollback: ALTER TABLE harga_shopee_aturan DROP COLUMN retail, DROP COLUMN grosir;
ALTER TABLE harga_shopee_aturan ADD COLUMN IF NOT EXISTS retail boolean NOT NULL DEFAULT true;  -- Shopee 1 (724153261)
ALTER TABLE harga_shopee_aturan ADD COLUMN IF NOT EXISTS grosir boolean NOT NULL DEFAULT true;  -- Shopee 2 (1214362884)
