-- 018: tanggal pesanan untuk pesanan lama yang ditarik langsung dari Shopee (tidak ada di marketplace_orders)-- 1) hitungan dobel: marketplace_orders & product_shopee_mapping bisa >1 baris per pesanan/listing -> ambil 1 (LATERAL LIMIT 1)
-- 2) uang diterima 0 karena Shopee belum mengeluarkan angka -> status MENUNGGU SHOPEE, laba NULL (bukan rugi)
-- 3) kolom status_laba: RUGI / TIPIS (<5%) / MODAL KOSONG / MENUNGGU SHOPEE / OK
-- Rollback: jalankan ulang bagian view di 015_shopee_escrow.sql
DROP VIEW IF EXISTS v_laba_transaksi;
DROP VIEW IF EXISTS v_laba_shopee_order;
DROP VIEW IF EXISTS v_laba_shopee_item;

CREATE VIEW v_laba_shopee_item AS
SELECT e.order_sn, e.shop_id, mo.internal_order_id, COALESCE(mo.created_at, (e.raw->>'_tanggal')::date::timestamptz) AS created_at,
       (it->>'item_id')::bigint AS item_id, it->>'name' AS nama_listing,
       m.product_id, p.name AS produk,
       (it->>'qty')::numeric AS qty, COALESCE(m.isi,1) AS isi, p.modal,
       (it->>'harga')::numeric AS nilai_jual,
       CASE WHEN e.escrow_amount > 0 AND e.order_selling_price > 0
            THEN e.escrow_amount * (it->>'harga')::numeric / e.order_selling_price END AS bersih_alokasi,
       CASE WHEN m.product_id IS NULL OR COALESCE(p.modal,0) = 0 THEN NULL
            ELSE (it->>'qty')::numeric * COALESCE(m.isi,1) * p.modal END AS hpp
FROM shopee_escrow e
CROSS JOIN LATERAL jsonb_array_elements(e.items) it
LEFT JOIN LATERAL (SELECT internal_order_id, created_at FROM marketplace_orders x
                   WHERE x.mp_order_id = e.order_sn ORDER BY x.created_at LIMIT 1) mo ON true
LEFT JOIN LATERAL (SELECT product_id, isi FROM product_shopee_mapping x
                   WHERE x.shop_id = e.shop_id AND x.shopee_item_id = (it->>'item_id')::bigint
                   ORDER BY x.product_id LIMIT 1) m ON true
LEFT JOIN products p ON p.id = m.product_id
WHERE NOT COALESCE((it->>'refund')::boolean, false);

CREATE VIEW v_laba_shopee_order AS
SELECT e.order_sn, e.shop_id, mo.internal_order_id, COALESCE(mo.created_at, (e.raw->>'_tanggal')::date::timestamptz) AS created_at, e.order_status, e.final_escrow,
       e.order_selling_price, e.seller_discount, e.voucher_from_seller,
       e.commission_fee, e.service_fee, e.seller_transaction_fee, e.biaya_lain,
       (e.actual_shipping_fee - e.buyer_paid_shipping_fee - e.shopee_shipping_rebate) AS ongkir_ditanggung,
       NULLIF(e.escrow_amount,0) AS escrow_amount,
       h.hpp, h.baris_tanpa_modal,
       CASE WHEN h.baris_tanpa_modal = 0 AND e.escrow_amount > 0 AND NOT h.refund_tak_cocok THEN e.escrow_amount - h.hpp END AS laba,
       CASE WHEN h.baris_tanpa_modal = 0 AND e.escrow_amount > 0 AND e.order_selling_price > 0
            THEN round(100 * (e.escrow_amount - h.hpp) / e.order_selling_price, 1) END AS margin_persen,
       CASE WHEN e.escrow_amount <= 0 THEN 'MENUNGGU SHOPEE'
            WHEN h.refund_tak_cocok THEN 'PERLU DICEK'
            WHEN h.baris_tanpa_modal > 0 THEN 'MODAL KOSONG'
            WHEN e.escrow_amount - h.hpp < 0 THEN 'RUGI'
            WHEN e.order_selling_price > 0 AND (e.escrow_amount - h.hpp) / e.order_selling_price < 0.05 THEN 'TIPIS'
            ELSE 'OK' END AS status_laba
FROM shopee_escrow e
LEFT JOIN LATERAL (SELECT internal_order_id, created_at FROM marketplace_orders x
                   WHERE x.mp_order_id = e.order_sn ORDER BY x.created_at LIMIT 1) mo ON true
LEFT JOIN LATERAL (
  SELECT COALESCE(sum(hpp),0) AS hpp, count(*) FILTER (WHERE hpp IS NULL) AS baris_tanpa_modal,
         EXISTS (SELECT 1 FROM jsonb_array_elements(e.items) z WHERE (z->>'refund_tak_cocok')::boolean) AS refund_tak_cocok
  FROM v_laba_shopee_item i WHERE i.order_sn = e.order_sn
) h ON true;

CREATE VIEW v_laba_transaksi AS
SELECT o.orderid, o.channel, o.date AS tanggal, o.kasir, o.payment_method,
       o.subtotal AS omzet_barang,
       COALESCE(o.diskon,0) AS diskon_nota,
       0::numeric AS komisi, 0::numeric AS biaya_layanan, 0::numeric AS biaya_transaksi, 0::numeric AS biaya_lain,
       0::numeric AS ongkir_ditanggung,
       o.total AS pendapatan_bersih,
       h.hpp, h.baris_tanpa_modal,
       CASE WHEN h.baris_tanpa_modal = 0 THEN o.total - h.hpp END AS laba,
       CASE WHEN h.baris_tanpa_modal = 0 AND o.subtotal > 0 THEN round(100 * (o.total - h.hpp) / o.subtotal, 1) END AS margin_persen,
       CASE WHEN h.baris_tanpa_modal > 0 THEN 'MODAL KOSONG'
            WHEN o.total - h.hpp < 0 THEN 'RUGI'
            WHEN o.subtotal > 0 AND (o.total - h.hpp) / o.subtotal < 0.05 THEN 'TIPIS'
            ELSE 'OK' END AS status_laba,
       true AS final
FROM orders o
LEFT JOIN LATERAL (
  SELECT COALESCE(sum(i.qty * p.modal) FILTER (WHERE COALESCE(p.modal,0) > 0),0) AS hpp,
         count(*) FILTER (WHERE COALESCE(p.modal,0) = 0) AS baris_tanpa_modal
  FROM order_items i LEFT JOIN products p ON p.id = i.product_id WHERE i.orderid = o.orderid
) h ON true
WHERE o.channel LIKE 'POS%' AND COALESCE(o.paystatus,'') <> 'Batal' AND COALESCE(o.wmsstatus,'') <> 'Batal'
UNION ALL
SELECT COALESCE(v.internal_order_id, v.order_sn), 'Shopee ' || v.shop_id, v.created_at::text, NULL, 'shopee',
       v.order_selling_price,
       v.seller_discount + v.voucher_from_seller,
       v.commission_fee, v.service_fee, v.seller_transaction_fee, v.biaya_lain, v.ongkir_ditanggung,
       v.escrow_amount, v.hpp, v.baris_tanpa_modal, v.laba, v.margin_persen, v.status_laba, v.final_escrow
FROM v_laba_shopee_order v;

GRANT SELECT ON v_laba_shopee_item, v_laba_shopee_order, v_laba_transaksi TO juwita_app;
