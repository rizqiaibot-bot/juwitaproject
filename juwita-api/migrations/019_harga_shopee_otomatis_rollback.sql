-- Rollback 019: hapus 3 tabel harga Shopee otomatis (harga di product_prices & Shopee TIDAK berubah).
DROP TABLE IF EXISTS harga_shopee_log;
DROP TABLE IF EXISTS harga_shopee_setelan;
DROP TABLE IF EXISTS harga_shopee_aturan;
