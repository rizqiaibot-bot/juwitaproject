-- 015: Rincian pendapatan & potongan Shopee per pesanan (perintah Abi 2 Des 2026).
-- Diisi oleh workers/shopee-escrow.mjs dari /api/v2/payment/get_escrow_detail (HANYA BACA ke Shopee).
-- Laba dihitung di view v_laba_shopee_order / v_laba_shopee_item memakai modal produk saat ini.
-- Idempotent. Rollback: 015_shopee_escrow_rollback.sql
CREATE TABLE IF NOT EXISTS shopee_escrow (
  order_sn               text PRIMARY KEY,
  shop_id                text NOT NULL,
  order_status           text,
  final_escrow           boolean NOT NULL DEFAULT false,  -- true bila pesanan sudah COMPLETED (angka final)
  escrow_amount          numeric NOT NULL DEFAULT 0,      -- uang bersih yang diterima penjual
  original_price         numeric NOT NULL DEFAULT 0,      -- harga barang sebelum diskon
  order_selling_price    numeric NOT NULL DEFAULT 0,      -- harga barang setelah diskon penjual
  seller_discount        numeric NOT NULL DEFAULT 0,
  voucher_from_seller    numeric NOT NULL DEFAULT 0,
  coins_cashback_seller  numeric NOT NULL DEFAULT 0,
  commission_fee         numeric NOT NULL DEFAULT 0,
  service_fee            numeric NOT NULL DEFAULT 0,
  seller_transaction_fee numeric NOT NULL DEFAULT 0,
  buyer_paid_shipping_fee numeric NOT NULL DEFAULT 0,
  actual_shipping_fee    numeric NOT NULL DEFAULT 0,
  shopee_shipping_rebate numeric NOT NULL DEFAULT 0,
  reverse_shipping_fee   numeric NOT NULL DEFAULT 0,
  biaya_lain             numeric NOT NULL DEFAULT 0,      -- selisih yang tidak terpetakan (cek raw)
  items                  jsonb NOT NULL DEFAULT '[]',     -- [{item_id, model_id, qty, harga}]
  raw                    jsonb,
  fetched_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_shopee_escrow_fetched ON shopee_escrow (fetched_at);

-- Per barang: HPP = qty x isi x modal; potongan dibagi prorata nilai barang.
CREATE OR REPLACE VIEW v_laba_shopee_item AS
SELECT e.order_sn, e.shop_id, mo.internal_order_id, mo.created_at,
       (it->>'item_id')::bigint AS item_id, it->>'name' AS nama_listing,
       m.product_id, p.name AS produk,
       (it->>'qty')::numeric AS qty, COALESCE(m.isi,1) AS isi, p.modal,
       (it->>'harga')::numeric AS nilai_jual,
       CASE WHEN e.order_selling_price > 0
            THEN e.escrow_amount * (it->>'harga')::numeric / e.order_selling_price END AS bersih_alokasi,
       CASE WHEN m.product_id IS NULL OR COALESCE(p.modal,0) = 0 THEN NULL
            ELSE (it->>'qty')::numeric * COALESCE(m.isi,1) * p.modal END AS hpp
FROM shopee_escrow e
CROSS JOIN LATERAL jsonb_array_elements(e.items) it
LEFT JOIN marketplace_orders mo ON mo.mp_order_id = e.order_sn
LEFT JOIN product_shopee_mapping m ON m.shop_id = e.shop_id AND m.shopee_item_id = (it->>'item_id')::bigint
LEFT JOIN products p ON p.id = m.product_id;

CREATE OR REPLACE VIEW v_laba_shopee_order AS
SELECT e.order_sn, e.shop_id, mo.internal_order_id, mo.created_at, e.order_status, e.final_escrow,
       e.order_selling_price, e.seller_discount, e.voucher_from_seller,
       e.commission_fee, e.service_fee, e.seller_transaction_fee,
       (e.actual_shipping_fee - e.buyer_paid_shipping_fee - e.shopee_shipping_rebate) AS ongkir_ditanggung,
       e.escrow_amount,
       h.hpp, h.baris_tanpa_modal,
       CASE WHEN h.baris_tanpa_modal = 0 THEN e.escrow_amount - h.hpp END AS laba,
       CASE WHEN h.baris_tanpa_modal = 0 AND e.order_selling_price > 0
            THEN round(100 * (e.escrow_amount - h.hpp) / e.order_selling_price, 1) END AS margin_persen
FROM shopee_escrow e
LEFT JOIN marketplace_orders mo ON mo.mp_order_id = e.order_sn
LEFT JOIN LATERAL (
  SELECT COALESCE(sum(hpp),0) AS hpp, count(*) FILTER (WHERE hpp IS NULL) AS baris_tanpa_modal
  FROM v_laba_shopee_item i WHERE i.order_sn = e.order_sn
) h ON true;

-- SATU TABEL SEMUA TRANSAKSI (kasir + Shopee): omzet, potongan, bersih, HPP, laba, margin.
-- Kasir: potongan = diskon nota (diskon per barang sudah masuk subtotal baris). Biaya EDC/QRIS belum dicatat (0).
-- Shopee: dari shopee_escrow; NULL bila rincian belum ditarik.
CREATE OR REPLACE VIEW v_laba_transaksi AS
SELECT o.orderid, o.channel, o.date AS tanggal, o.kasir, o.payment_method,
       o.subtotal AS omzet_barang,
       COALESCE(o.diskon,0) AS diskon_nota,
       0::numeric AS komisi, 0::numeric AS biaya_layanan, 0::numeric AS biaya_transaksi, 0::numeric AS ongkir_ditanggung,
       o.total AS pendapatan_bersih,
       h.hpp, h.baris_tanpa_modal,
       CASE WHEN h.baris_tanpa_modal = 0 THEN o.total - h.hpp END AS laba,
       CASE WHEN h.baris_tanpa_modal = 0 AND o.subtotal > 0 THEN round(100 * (o.total - h.hpp) / o.subtotal, 1) END AS margin_persen,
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
       v.commission_fee, v.service_fee, v.seller_transaction_fee, v.ongkir_ditanggung,
       v.escrow_amount, v.hpp, v.baris_tanpa_modal, v.laba, v.margin_persen, v.final_escrow
FROM v_laba_shopee_order v;
