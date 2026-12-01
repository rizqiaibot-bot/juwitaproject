-- Rollback 014: kembalikan customer order Shopee ke username Shopee.
UPDATE orders o
SET customer = m.raw_payload->>'buyer_user_name'
FROM marketplace_orders m
WHERE m.internal_order_id = o.orderid
  AND o.channel = 'Shopee'
  AND COALESCE(m.raw_payload->>'buyer_user_name', '') <> ''
  AND o.customer = btrim(m.raw_payload->'recipient_address'->>'name');
