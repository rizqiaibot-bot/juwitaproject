-- 014: Pelanggan order Shopee LAMA = nama penerima di label Shopee (permintaan 1 Des 2026).
-- Order baru sudah otomatis (workers/shopee-import-orders.mjs -> shopeeCustomerName).
-- Hanya mengubah order yang customer-nya masih = username Shopee (nilai bawaan import lama),
-- dan hanya bila nama penerima tidak kosong / tidak disamarkan penuh ("****").
-- Idempotent. Rollback: 014_orders_customer_nama_label_rollback.sql
UPDATE orders o
SET customer = btrim(m.raw_payload->'recipient_address'->>'name')
FROM marketplace_orders m
WHERE m.internal_order_id = o.orderid
  AND o.channel = 'Shopee'
  AND o.customer = m.raw_payload->>'buyer_user_name'
  AND btrim(COALESCE(m.raw_payload->'recipient_address'->>'name', '')) !~ '^[*\s.-]*$';
