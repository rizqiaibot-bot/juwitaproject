-- Rollback 013: hapus listing bundling (isi > 1) lalu kembalikan aturan 1 listing per produk per toko.
BEGIN;
DELETE FROM product_shopee_mapping WHERE isi > 1;
DROP INDEX IF EXISTS uq_product_shopee_mapping_product_shop_isi;
DROP INDEX IF EXISTS uq_product_shopee_mapping_product_shop_satuan;
ALTER TABLE product_shopee_mapping DROP CONSTRAINT IF EXISTS chk_product_shopee_mapping_isi;
ALTER TABLE product_shopee_mapping ADD CONSTRAINT uq_product_shopee_mapping_product_shop UNIQUE (product_id, shop_id);
ALTER TABLE product_shopee_mapping DROP COLUMN IF EXISTS isi;
COMMIT;
