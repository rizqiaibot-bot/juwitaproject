-- 020: hak akses aplikasi (juwita_app) untuk 3 tabel harga Shopee otomatis (lupa di 019). Tidak mengubah data.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.harga_shopee_aturan TO juwita_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.harga_shopee_setelan TO juwita_app;
GRANT SELECT, INSERT ON public.harga_shopee_log TO juwita_app;
GRANT USAGE, SELECT ON SEQUENCE public.harga_shopee_log_id_seq TO juwita_app;
