// ============================================================
// Worker lokal: Shopee IMPORT orders (marketplace_orders → orders)
// VPS. Jalankan via systemd timer (setelah pull).
//   DATABASE_URL         (dari .juwita-one-api.env)
//   SHOPEE_PARTNER_ID, SHOPEE_PARTNER_KEY, SHOPEE_SHOP_ID
//   SHOPEE2_PARTNER_ID, SHOPEE2_PARTNER_KEY, SHOPEE2_SHOP_ID
//   (dari .juwita-shopee.env)
// ============================================================
// Idempoten: 1 mp_order_id hanya menghasilkan 1 orders.
//   - Satu run pada satu waktu (pg_try_advisory_lock).
//   - Baris marketplace_orders di-lock (FOR UPDATE) lalu dicek ulang:
//     internal_order_id sudah terisi → dilewati (tidak potong stok lagi).
//   - Update akhir bersyarat (internal_order_id IS NULL).
//   - orders.orderid PK (nomor dibuat ulang via SAVEPOINT bila bentrok).
// Harga jual Shopee: harga di pesanan (model_discounted_price); cadangan product_prices
// (channel 'shopee:<shop_id>'), BUKAN products.price.
// wmsstatus awal = "Baru" (masuk Picking, BUKAN langsung Siap Kirim).
// Stok: products.stock = stock - qty (relatif, row di-lock, qty dijumlah per
// produk) + stock_mutations (OUT, langsung terminal) — sekali per order, satu
// transaksi. Pengiriman stok ke Shopee memakai nilai TERBARU products.stock.
// Order status dibatalkan/cancelled → TIDAK diimport.
// Order 'failed' (mis. produk belum dimapping) dicoba ulang otomatis setelah
// status terbaru diambil dari Shopee; tanpa status terbaru → tidak diimport.
// ============================================================
import pg from "pg";
import { pathToFileURL } from "node:url";
import { orderDayStamp, insertWithUniqueOrderId, lockOrderDay } from "../src/order-id.js";
import { syncProductsStockTunggu as syncProductsStock, getShopeeResi } from "../src/shopee.js";
import { shopeeCustomerName } from "../src/customer-name.js";

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error("DATABASE_URL wajib di-set");

const DRY_RUN = process.env.DRY_RUN === "1" || process.argv.includes("--dry-run");
const DRY_RUN_PER_SHOP = Number(process.env.DRY_RUN_LIMIT) || 5;
// Order 'failed' hanya dicoba ulang bila dibuat dalam N hari terakhir.
const RETRY_FAILED_DAYS = Number(process.env.IMPORT_RETRY_FAILED_DAYS) || 7;
// Order 'failed' yang dibuat SEBELUM fitur retry aktif tidak dicoba ulang
// otomatis (mungkin sudah ditangani manual → risiko potong stok ganda).
const RETRY_FAILED_SINCE = process.env.IMPORT_RETRY_FAILED_SINCE || "2026-10-31T00:00:00+07:00";
// Kunci advisory: mencegah dua run import berjalan bersamaan.
export const IMPORT_LOCK_KEY = 745300101;

// max 3: 1 koneksi pemegang advisory lock + 1 transaksi import + 1 query biasa.
export const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 3 });

const SHOPEE_API_URL = "https://partner.shopeemobile.com";
const REQUEST_TIMEOUT_MS = 10000;
const MAX_RETRIES = 2;
const RETRYABLE_STATUSES = [500, 502, 503, 504];

const CANCELLED_STATUSES = new Set(["CANCELLED", "IN_CANCEL", "FAILED", "TO_RETURN"]);
// Pesanan READY_TO_SHIP selalu diimpor. Pesanan yang SUDAH diatur/dikirim di
// Seller Centre (PROCESSED/SHIPPED/...) diimpor HANYA bila dibuat setelah
// go-live (stok awal = opname iPOS 1 Des 03.00 WIB): stoknya belum terpotong
// di mana pun. Pesanan sebelum itu sudah tercatat di iPOS -> diabaikan agar
// tidak terpotong dua kali. Gudang: tarik resi (syncResiDariShopee) lalu
// mengeluarkannya dari antrean karena resinya sudah ada.
const IMPORT_STATUSES = new Set(["READY_TO_SHIP"]);
const LATE_IMPORT_STATUSES = new Set(["PROCESSED", "RETRY_SHIP", "SHIPPED", "TO_CONFIRM_RECEIVE", "COMPLETED"]);
// 2026-12-01 03:00 WIB = 2026-11-30T20:00:00Z
export const GOLIVE_UNIX = Number(process.env.SHOPEE_IMPORT_SINCE_UNIX) || 1796068800;
export function shouldImportShopeeStatus(status, createTime = 0, goliveUnix = GOLIVE_UNIX) {
  const st = String(status || "").toUpperCase();
  if (IMPORT_STATUSES.has(st)) return true;
  return LATE_IMPORT_STATUSES.has(st) && Number(createTime) >= goliveUnix;
}// sync_status marketplace_orders yang boleh diimport (failed = retry).
const IMPORTABLE_SYNC_STATUSES = new Set(["pending", "failed"]);

const ACCOUNTS = [
  { label: "toko_1", partner_id: process.env.SHOPEE_PARTNER_ID || "", partner_key: process.env.SHOPEE_PARTNER_KEY || "", shop_id: process.env.SHOPEE_SHOP_ID || "" },
  { label: "toko_2", partner_id: process.env.SHOPEE2_PARTNER_ID || "", partner_key: process.env.SHOPEE2_PARTNER_KEY || "", shop_id: process.env.SHOPEE2_SHOP_ID || "" },
];

function accountForShop(shopId) {
  for (const a of ACCOUNTS) {
    if (a.shop_id && String(a.shop_id) === String(shopId) && a.partner_id) return a;
  }
  return null;
}

function channelForShop(shopId) {
  return "shopee:" + String(shopId);
}

async function signShopee(partnerId, partnerKey, path, timestamp, accessToken = "", shopId = "") {
  const base = partnerId + path + timestamp + accessToken + shopId;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(partnerKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(base));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function fetchWithRetry(url, options = {}, retries = MAX_RETRIES) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      const res = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(t);
      if (res.ok) return res;
      if (RETRYABLE_STATUSES.includes(res.status) && attempt < retries) { lastError = new Error(`HTTP ${res.status}`); continue; }
      const body = await res.text();
      throw new Error(`HTTP ${res.status}: ${body}`);
    } catch (err) {
      lastError = err.name === "AbortError" ? new Error("timeout") : err;
      if (attempt >= retries) throw lastError;
    }
  }
  throw lastError;
}

async function loadToken(shopId) {
  const { rows } = await pool.query(
    "SELECT access_token, refresh_token FROM marketplace_credentials WHERE shop_id = $1 LIMIT 1",
    [String(shopId)]
  );
  const r = rows[0];
  if (!r) return { access_token: null, refresh_token: null };
  return { access_token: r.access_token || null, refresh_token: r.refresh_token || null };
}

async function refreshToken(account, shopId, refreshTokenValue) {
  const timestamp = Math.floor(Date.now() / 1000);
  const path = "/api/v2/auth/access_token/get";
  const sign = await signShopee(account.partner_id, account.partner_key, path, timestamp);
  const params = new URLSearchParams({ partner_id: account.partner_id, timestamp: String(timestamp), sign });
  const res = await fetchWithRetry(`${SHOPEE_API_URL}${path}?${params}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refresh_token: refreshTokenValue, shop_id: Number(shopId), partner_id: Number(account.partner_id) }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error || !body.access_token) {
    return { error: body.error || body.message || "refresh failed", access_token: null };
  }
  await pool.query(
    `INSERT INTO marketplace_credentials (shop_id, platform, access_token, refresh_token, updated_at)
     VALUES ($1, 'shopee', $2, $3, now())
     ON CONFLICT (shop_id) DO UPDATE SET access_token = EXCLUDED.access_token, refresh_token = EXCLUDED.refresh_token, updated_at = now()`,
    [String(shopId), body.access_token, body.refresh_token || refreshTokenValue]
  );
  return { error: null, access_token: body.access_token };
}

// get_order_detail dengan field lengkap (item_list + recipient_address) agar
// order_items & customer bisa dibangun dari raw_payload.
async function getOrderDetail(account, accessToken, orderSns) {
  const timestamp = Math.floor(Date.now() / 1000);
  const path = "/api/v2/order/get_order_detail";
  const sign = await signShopee(account.partner_id, account.partner_key, path, timestamp, accessToken, account.shop_id);
  const params = new URLSearchParams({
    partner_id: account.partner_id, timestamp: String(timestamp), sign,
    shop_id: account.shop_id, access_token: accessToken, order_sn_list: orderSns.join(","),
    response_optional_fields: "buyer_user_name,total_amount,item_list,recipient_address,shipping_carrier",
  });
  const res = await fetchWithRetry(`${SHOPEE_API_URL}${path}?${params}`, { method: "GET" });
  const body = await res.json();
  if (body.error) throw new Error(`Shopee API error: ${body.error} - ${body.message || ""}`);
  return body.response?.order_list || [];
}

// Pre-fetch detail (batch 50) untuk order yang raw_payload-nya belum punya
// item_list, dan untuk order 'failed' yang akan dicoba ulang (status di DB bisa
// sudah basi, mis. sudah dibatalkan pembeli). Detail terbaru → status_refreshed.
export async function prefetchMissingDetails(rows, allowRefresh) {
  const byShop = {};
  for (const row of rows) {
    // Semua baris diambil ulang detailnya: status yang tersimpan saat pull bisa
    // sudah basi (pull memakai ON CONFLICT DO NOTHING, status tidak diperbarui).
    (byShop[row.shop_id] = byShop[row.shop_id] || []).push(row);
  }
  for (const shopId of Object.keys(byShop)) {
    const account = accountForShop(shopId);
    if (!account) continue;
    const { access_token, refresh_token } = await loadToken(shopId);
    let token = access_token;
    if (!token && refresh_token && allowRefresh) {
      const r = await refreshToken(account, shopId, refresh_token);
      if (r.access_token) token = r.access_token;
    }
    if (!token) continue;
    const group = byShop[shopId];
    for (let i = 0; i < group.length; i += 50) {
      const batch = group.slice(i, i + 50);
      let details;
      try {
        details = await getOrderDetail(account, token, batch.map((r) => r.mp_order_id));
      } catch (e) {
        console.error(`prefetch detail gagal shop=${shopId} batch=${i}: ${e.message}`);
        continue;
      }
      const bySn = {};
      details.forEach((d) => { if (d && d.order_sn) bySn[d.order_sn] = d; });
      for (const r of batch) {
        const d = bySn[r.mp_order_id];
        if (!d) continue;
        r.raw_payload = d;
        r.order_status = d.order_status || r.order_status;
        r.status_refreshed = true;
        if (!DRY_RUN) {
          await pool.query(
            "UPDATE marketplace_orders SET raw_payload=$1, customer_name=$2, total=$3, order_status=$4 WHERE id=$5",
            [JSON.stringify(d), shopeeCustomerName(d), Math.round(parseFloat(d.total_amount) || 0), d.order_status || r.order_status, r.id]
          );
        }
      }
    }
  }
  return rows;
}

export function buildMapping(payload, mappings, prodById, priceById) {
  const items = Array.isArray(payload.item_list) ? payload.item_list : [];
  const mapByItemId = {};
  const isiByItemId = {};
  mappings.forEach((m) => {
    mapByItemId[String(m.shopee_item_id)] = m.product_id;
    isiByItemId[String(m.shopee_item_id)] = Math.max(1, Number(m.isi) || 1);
  });
  const mapped = [];
  const unmapped = [];
  for (const item of items) {
    const qtyListing = item.model_quantity_purchased || 1;
    const pid = mapByItemId[String(item.item_id)];
    // Bundling: 1 listing paket berisi `isi` satuan produk POS -> potong qty x isi.
    const isi = isiByItemId[String(item.item_id)] || 1;
    const qty = qtyListing * isi;
    const prod = pid != null ? prodById[pid] : null;
    if (!prod) {
      unmapped.push({ shopee_item_id: item.item_id, name: item.item_name || item.model_sku || String(item.item_id) });
      continue;
    }
    if (isi > 1) {
      // Harga per satuan dari harga jual listing paket di pesanan ini.
      const hargaListing = Number(item.model_discounted_price || item.model_original_price || 0);
      const price = Math.round(hargaListing / isi);
      mapped.push({ product_id: prod.id, product_name: prod.name, qty, price, subtotal: price * qty, isi, shopee_item_id: item.item_id });
      continue;
    }
    // Harga = harga jual nyata di pesanan ini (sama dengan Seller Centre);
    // harga channel hanya cadangan bila payload tidak membawa harga.
    const hargaPesanan = Number(item.model_discounted_price || item.model_original_price || 0);
    const rawPrice = hargaPesanan > 0 ? hargaPesanan : priceById[pid];
    if (rawPrice == null) {
      unmapped.push({ shopee_item_id: item.item_id, name: prod.name, reason: "harga channel belum diset" });
      continue;
    }
    const price = Math.round(Number(rawPrice) || 0);
    mapped.push({ product_id: prod.id, product_name: prod.name, qty, price, subtotal: price * qty });
  }
  return { items, mapped, unmapped };
}

async function loadMappings(shopId, itemIds) {
  if (!itemIds.length) return [];
  const { rows } = await pool.query(
    "SELECT product_id, shopee_item_id, isi FROM product_shopee_mapping WHERE shop_id = $1 AND shopee_item_id = ANY($2)",
    [String(shopId), itemIds]
  );
  return rows;
}

// Hanya untuk validasi/nama. Stok TIDAK dibaca di sini — pengurangan stok
// dilakukan relatif di dalam transaksi import (row di-lock).
async function loadProducts(productIds) {
  const uniq = [...new Set(productIds)];
  if (!uniq.length) return {};
  const { rows } = await pool.query("SELECT id, name FROM products WHERE id = ANY($1)", [uniq]);
  const map = {};
  rows.forEach((p) => { map[p.id] = p; });
  return map;
}

async function loadChannelPrices(channel, productIds) {
  const uniq = [...new Set(productIds)];
  if (!uniq.length) return {};
  const { rows } = await pool.query(
    "SELECT product_id, price FROM product_prices WHERE channel = $1 AND product_id = ANY($2)",
    [channel, uniq]
  );
  const map = {};
  rows.forEach((p) => { map[p.product_id] = p.price; });
  return map;
}

async function markFailedOrder(row, msg) {
  if (!DRY_RUN) {
    await pool.query(
      "UPDATE marketplace_orders SET sync_status='failed', error_message=$1, updated_at=now() WHERE id=$2 AND internal_order_id IS NULL",
      [msg, row.id]
    );
  }
  return { status: "failed", order_sn: row.mp_order_id, error: msg };
}

export async function importOrder(row) {
  const payload = row.raw_payload;
  if (!payload || !Array.isArray(payload.item_list)) {
    return markFailedOrder(row, "item_list tidak tersedia (prefetch detail gagal)");
  }

  // Guard status: order dibatalkan/tidak layak → tidak import.
  const st = String(payload.order_status || row.order_status || "").toUpperCase();
  if (CANCELLED_STATUSES.has(st)) {
    if (!DRY_RUN) {
      await pool.query(
        "UPDATE marketplace_orders SET sync_status='ignored', error_message=$1, updated_at=now() WHERE id=$2 AND internal_order_id IS NULL",
        ["cancelled: " + st, row.id]
      );
    }
    return { status: "ignored", order_sn: row.mp_order_id, reason: st };
  }
  if (!shouldImportShopeeStatus(st, payload.create_time)) {
    if (!DRY_RUN) {
      await pool.query(
        "UPDATE marketplace_orders SET sync_status='ignored', error_message=$1, updated_at=now() WHERE id=$2 AND internal_order_id IS NULL",
        ["sudah diproses di luar aplikasi: " + st, row.id]
      );
    }
    return { status: "ignored", order_sn: row.mp_order_id, reason: st };
  }

  const items = payload.item_list;
  if (!items.length) return markFailedOrder(row, "item_list kosong");

  const itemIds = items.map((i) => i.item_id).filter((v) => v != null);
  const mappings = await loadMappings(row.shop_id, itemIds);
  const prodById = await loadProducts(mappings.map((m) => m.product_id));
  const priceById = await loadChannelPrices(channelForShop(row.shop_id), mappings.map((m) => m.product_id));
  const { mapped, unmapped } = buildMapping(payload, mappings, prodById, priceById);

  if (unmapped.length) {
    return markFailedOrder(row, "produk belum dimapping/harga belum diset: " + JSON.stringify(unmapped));
  }
  if (!mapped.length) return markFailedOrder(row, "tidak ada item yang terpetakan");

  const total = mapped.reduce((s, i) => s + i.subtotal, 0);
  // Nama penerima di label Shopee (bukan username akun) - permintaan 1 Des.
  const customer = shopeeCustomerName(payload);
  const now = new Date();
  const todayStamp = orderDayStamp(now);
  const dateStr = now.toISOString().slice(0, 16).replace("T", " ");
  // Waktu transaksi ASLI dari Shopee (create_time, unix detik). Bukan waktu import.
  const createTime = payload.create_time ? Number(payload.create_time) : 0;
  const orderTime = createTime > 0 ? new Date(createTime * 1000) : null;

  if (DRY_RUN) {
    return {
      status: "would_import", order_sn: row.mp_order_id, shop_id: row.shop_id, status_shopee: st,
      customer, total, date: dateStr, mapped: mapped.map((m) => ({ product_id: m.product_id, product_name: m.product_name, qty: m.qty, price: m.price, subtotal: m.subtotal })),
    };
  }

  // Qty dijumlah per produk: SKU yang muncul di beberapa baris order hanya
  // dipotong sekali dengan total qty (bukan saling menimpa).
  const qtyByProduct = new Map();
  for (const m of mapped) {
    const cur = qtyByProduct.get(m.product_id) || { product_name: m.product_name, qty: 0 };
    cur.qty += Number(m.qty) || 0;
    qtyByProduct.set(m.product_id, cur);
  }
  // Urutan lock tetap (id naik) agar tidak deadlock dengan import lain.
  const productIds = [...qtyByProduct.keys()].sort((a, b) => Number(a) - Number(b));

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Lock baris order marketplace + cek ulang: run lain yang lebih dulu
    // memproses order ini sudah mengisi internal_order_id → lewati.
    const { rows: locked } = await client.query(
      "SELECT sync_status, internal_order_id FROM marketplace_orders WHERE id = $1 FOR UPDATE",
      [row.id]
    );
    const cur = locked[0];
    if (!cur || cur.internal_order_id || !IMPORTABLE_SYNC_STATUSES.has(cur.sync_status)) {
      await client.query("ROLLBACK");
      return { status: "skipped", order_sn: row.mp_order_id, reason: cur && cur.internal_order_id ? "sudah diimport" : "status " + (cur ? cur.sync_status : "hilang") };
    }

    // Lock nomor order harian dulu, baru baris produk (urutan sama dengan POS).
    await lockOrderDay(client, todayStamp);

    const { rows: lockedProducts } = await client.query(
      "SELECT id FROM products WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE",
      [productIds]
    );
    if (lockedProducts.length !== productIds.length) throw new Error("produk tidak ditemukan saat import");

    // Kurir asli dari Shopee (SPX Instant Prioritas, GoSend, Sameday, JNE Reguler, ...) agar
    // gudang bisa mendahulukan pesanan instan (permintaan Dika 1 Des). Cadangan: 'Shopee'.
    const kurir = String((payload && payload.shipping_carrier) || "").trim() || "Shopee";
    const orderId = await insertWithUniqueOrderId(client, todayStamp, (id) => client.query(
      "INSERT INTO orders (orderid, date, channel, shop_id, customer, total, paystatus, wmsstatus, courier, resi, order_time) VALUES ($1,$2,'Shopee',$3,$4,$5,'Lunas','Baru',$7,'-',$6)",
      [id, dateStr, String(row.shop_id), customer, total, orderTime, kurir]
    ));

    for (const m of mapped) {
      await client.query(
        "INSERT INTO order_items (orderid, product_id, product_name, qty, price, subtotal) VALUES ($1,$2,$3,$4,$5,$6)",
        [orderId, m.product_id, m.product_name, m.qty, m.price, m.subtotal]
      );
    }

    // Pengurangan RELATIF dari nilai terkini di DB (bukan nilai yang dibaca
    // sebelumnya), sehingga transaksi POS/penyesuaian paralel tidak hilang.
    for (const pid of productIds) {
      const { product_name, qty } = qtyByProduct.get(pid);
      const { rows: upd } = await client.query(
        "UPDATE products SET stock = stock - $1::numeric WHERE id = $2 RETURNING stock + $1::numeric AS qty_before, stock AS qty_after",
        [qty, pid]
      );
      await client.query(
        "INSERT INTO stock_mutations (product_id, product_name, type, quantity, qty_before, qty_after, source, sync_status, created_at) VALUES ($1,$2,'OUT',$3,$4,$5,$6,'synced',now())",
        [pid, product_name, qty, upd[0].qty_before, upd[0].qty_after, "Shopee: " + row.mp_order_id]
      );
    }

    const fin = await client.query(
      "UPDATE marketplace_orders SET sync_status='processed', internal_order_id=$1, error_message=NULL, updated_at=now() WHERE id=$2 AND internal_order_id IS NULL",
      [orderId, row.id]
    );
    if (fin.rowCount !== 1) throw new Error("order marketplace berubah saat import");

    await client.query("COMMIT");
    return { status: "imported", order_sn: row.mp_order_id, internal_order_id: orderId, product_ids: productIds };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    // Pakai koneksi yang sama (pool kecil). Hanya order yang belum diimport.
    await client.query(
      "UPDATE marketplace_orders SET sync_status='failed', error_message=$1, updated_at=now() WHERE id=$2 AND internal_order_id IS NULL",
      [e.message, row.id]
    ).catch((e2) => console.error("tandai failed gagal:", e2.message));
    return { status: "failed", order_sn: row.mp_order_id, error: e.message };
  } finally {
    client.release();
  }
}

export async function main() {
  // Satu run pada satu waktu (timer systemd yang tumpang tindih / run manual).
  const lockClient = await pool.connect();
  let locked = false;
  try {
    const { rows } = await lockClient.query("SELECT pg_try_advisory_lock($1) AS ok", [IMPORT_LOCK_KEY]);
    locked = !!(rows[0] && rows[0].ok);
    if (!locked) {
      console.log("shopee-import: run lain sedang berjalan, dilewati.");
      return { skipped: true };
    }
    return await runImport();
  } finally {
    if (locked) await lockClient.query("SELECT pg_advisory_unlock($1)", [IMPORT_LOCK_KEY]).catch(() => {});
    lockClient.release();
  }
}

async function runImport() {
  const { rows } = await pool.query(
    `SELECT id, shop_id, mp_order_id, raw_payload, order_status, sync_status, internal_order_id
     FROM marketplace_orders
     WHERE platform='shopee' AND internal_order_id IS NULL
       AND (sync_status='pending'
            OR (sync_status='failed' AND created_at > now() - make_interval(days => $1::int)
                AND created_at >= $2::timestamptz))
     ORDER BY created_at ASC`,
    [RETRY_FAILED_DAYS, RETRY_FAILED_SINCE]
  );

  const pendingRows = rows.filter((r) => !r.internal_order_id);
  const withItems = pendingRows.filter((r) => r.raw_payload && Array.isArray(r.raw_payload.item_list)).length;

  console.log(`shopee-import: mode=${DRY_RUN ? "DRY_RUN" : "LIVE"} pending=${pendingRows.length} (dengan item_list=${withItems}, tanpa item_list=${pendingRows.length - withItems})`);

  // Dry-run: ambil maksimal N order per shop.
  let target = pendingRows;
  if (DRY_RUN) {
    const perShop = {};
    for (const r of pendingRows) {
      (perShop[r.shop_id] = perShop[r.shop_id] || []);
      if (perShop[r.shop_id].length < DRY_RUN_PER_SHOP) perShop[r.shop_id].push(r);
    }
    target = Object.values(perShop).flat();
    console.log(`shopee-import: dry-run menampilkan hingga ${DRY_RUN_PER_SHOP} order per shop → ${target.length} order.`);
  }

  await prefetchMissingDetails(target, !DRY_RUN);

  let imported = 0, failed = 0, wouldImport = 0, ignored = 0, skipped = 0;
  const importedProductIds = new Set();
  for (const row of target) {
    // Retry order 'failed' HANYA dengan status terbaru dari Shopee; status lama
    // di DB bisa sudah dibatalkan → jangan potong stok berdasarkan data basi.
    // Impor HANYA dengan status terbaru dari Shopee (pending maupun failed);
    // tanpa status terbaru -> dilewati, dicoba lagi run berikutnya.
    if (!row.status_refreshed) {
      skipped++;
      continue;
    }
    try {
      const r = await importOrder(row);
      if (r.status === "imported") {
        imported++;
        for (const pid of r.product_ids || []) importedProductIds.add(pid);
      }
      else if (r.status === "skipped") {
        skipped++;
        console.log(`  [SKIP] ${r.order_sn}: ${r.reason}`);
      }
      else if (r.status === "would_import") {
        wouldImport++;
        console.log(`  [DRY] order_id=${r.order_sn} shop_id=${r.shop_id} status=${r.status_shopee} total=${r.total} (${r.customer})`);
        for (const m of r.mapped) {
          console.log(`        product_id=${m.product_id} qty=${m.qty} shopee_price=${m.price} subtotal=${m.subtotal} (${m.product_name})`);
        }
      } else if (r.status === "ignored") {
        ignored++;
        console.log(`  [SKIP] ${r.order_sn}: status ${r.reason}`);
      } else { failed++; console.log(`  [FAIL] ${r.order_sn}: ${r.error}`); }
    } catch (e) {
      failed++;
      console.log(`  [FAIL] ${row.mp_order_id}: ${e.message}`);
    }
  }

  if (!DRY_RUN) {
    try {
      await pool.query(
        `INSERT INTO activity_log (event_type, direction, platform, status, triggered_by, action_source, metadata)
         VALUES ('ORDER_IMPORT','IN','shopee',$1,'system','cron',$2)`,
        [failed === 0 ? "success" : "failed", JSON.stringify({ pending: pendingRows.length, imported, failed, ignored, skipped })]
      );
    } catch (e) { console.error("activity_log failed:", e.message); }
  }

  // Stok pusat sudah berubah (order Shopee memotong qty). Kirim nilai TERBARU
  // hanya untuk produk yang terdampak, ke SEMUA toko Shopee. Tidak ada antrean:
  // kalau gagal, rekonsiliasi berikutnya/Connect akan mengirim stok terkini.
  let stockSync = null;
  if (!DRY_RUN && imported > 0 && importedProductIds.size > 0) {
    try {
      stockSync = await syncProductsStock([...importedProductIds]);
    } catch (e) {
      console.error(`shopee-import: push stok setelah import gagal: ${e.message}`);
    }
  }

  console.log(`shopee-import: ${DRY_RUN ? "dry-run" : "done"} imported=${imported} would_import=${wouldImport} ignored=${ignored} skipped=${skipped} failed=${failed} (dari ${target.length} diproses)` +
    (stockSync ? ` | stok terkirim ke Shopee: synced=${stockSync.synced} failed=${stockSync.failed}${stockSync.busy ? " (busy, menyusul rekonsiliasi)" : ""}` : ""));
  return { imported, failed, ignored, skipped, would_import: wouldImport, stock_sync: stockSync };
}

// ============================================================
// PENARIK RESI (meniru "heal-tracking" Tasaji OMS): pesanan Shopee di aplikasi
// (<72 jam, belum Dikirim/Selesai/Batal) yang resinya masih kosong -> tanya
// Shopee get_tracking_number (HANYA BACA: tidak mengatur pengiriman).
//  - Resi ada -> salin ke orders.resi (+ kurir).
//  - Resi ada TAPI pengiriman tidak diatur dari aplikasi (tidak ada ORDER_RESI/
//    ORDER_SHIP/ORDER_LABEL sukses untuk pesanan ini) dan status gudang masih
//    awal (Baru/Diambil/Dipick) -> pesanan sudah diproses langsung di Shopee:
//    keluarkan dari antrean gudang (wmsstatus 'Dikirim', shipped_by penanda).
//    Stok TIDAK dikembalikan (barang memang keluar).
// Matikan: SHOPEE_RESI_SYNC=0.
// ============================================================
export async function syncResiDariShopee(db = pool, opts = {}) {
  if (String(process.env.SHOPEE_RESI_SYNC || "1") === "0") return { checked: 0, resi: 0, keluar: 0, disabled: true };
  const fetchResi = opts.getResi || getShopeeResi;
  const { rows } = await db.query(
    `SELECT o.orderid, o.wmsstatus, m.mp_order_id, m.shop_id,
            EXISTS (SELECT 1 FROM activity_log a
                     WHERE a.status = 'success' AND a.event_type IN ('ORDER_RESI','ORDER_SHIP','ORDER_LABEL')
                       AND a.metadata->>'orderid' = o.orderid) AS app_atur
       FROM orders o JOIN marketplace_orders m ON m.internal_order_id = o.orderid
      WHERE o.channel = 'Shopee'
        AND COALESCE(o.wmsstatus, '') NOT IN ('Dikirim', 'Selesai', 'Batal')
        AND COALESCE(NULLIF(o.resi, ''), '-') = '-'
        AND m.created_at > now() - interval '72 hours'
      ORDER BY o.orderid
      LIMIT $1`,
    [Number(opts.limit) || 100]
  );
  let resi = 0, keluar = 0;
  const hasil = [];
  for (const r of rows) {
    try {
      const x = await fetchResi(String(r.shop_id), String(r.mp_order_id), {});
      // Belum ada resi tapi kurir sudah diketahui -> isi kurir (untuk prioritas gudang).
      if (x && x.carrier && (!x.ok || !x.tracking_number)) {
        await db.query(
          `UPDATE orders SET courier = $1 WHERE orderid = $2 AND COALESCE(NULLIF(courier, ''), 'Shopee') IN ('Shopee', '-')`,
          [x.carrier, r.orderid]
        );
      }
      if (!x || !x.ok || !x.tracking_number) continue;
      const luar = !r.app_atur && ["Baru", "Diambil", "Dipick"].includes(r.wmsstatus);
      if (luar) {
        await db.query(
          `UPDATE orders SET resi = $1, courier = COALESCE(NULLIF($2, ''), courier), wmsstatus = 'Dikirim',
                  shipped_at = now(), shipped_by = 'Diproses di Shopee (luar aplikasi)'
            WHERE orderid = $3 AND COALESCE(wmsstatus, '') IN ('Baru', 'Diambil', 'Dipick')`,
          [x.tracking_number, x.carrier || "", r.orderid]
        );
        keluar++;
      } else {
        await db.query(
          `UPDATE orders SET resi = $1, courier = COALESCE(NULLIF($2, ''), courier)
            WHERE orderid = $3 AND COALESCE(NULLIF(resi, ''), '-') = '-'`,
          [x.tracking_number, x.carrier || "", r.orderid]
        );
      }
      resi++;
      hasil.push({ orderid: r.orderid, resi: x.tracking_number, keluar: luar });
    } catch (e) {
      console.log(`  [RESI] ${r.orderid}: ${e.message}`);
    }
  }
  if (hasil.length) {
    try {
      await db.query(
        `INSERT INTO activity_log (event_type, direction, platform, status, triggered_by, action_source, metadata)
         VALUES ('ORDER_RESI_SYNC','IN','shopee','success','system','cron',$1)`,
        [JSON.stringify({ checked: rows.length, resi, keluar, orders: hasil })]
      );
    } catch (e) { console.error("activity_log resi sync failed:", e.message); }
  }
  console.log(`shopee-import: tarik resi dicek=${rows.length} resi=${resi} keluar_gudang=${keluar}`);
  return { checked: rows.length, resi, keluar, hasil };
}

// ============================================================
// SINKRON STATUS ANTREAN GUDANG DARI SHOPEE (1 Des 2026, laporan Dika 11.46)
// Pesanan yang diproses/dikirim lewat Seller Centre tetap nongkrong di antrean
// aplikasi. Fungsi ini membaca status terbaru Shopee untuk pesanan antrean
// (<72 jam, belum Dikirim/Selesai/Batal), lalu:
//  - SHIPPED / TO_CONFIRM_RECEIVE / COMPLETED (kurir sudah ambil) -> wmsstatus
//    Dikirim (apa pun status gudang aplikasi), resi diisi bila kosong.
//  - PROCESSED (diatur di Seller Centre) & gudang masih Baru/Diambil/Dipick &
//    belum diatur aplikasi -> ambil resi; bila ada -> Dikirim (sama seperti
//    syncResiDariShopee).
//  - CANCELLED / IN_CANCEL / TO_RETURN: gudang Baru/Diambil -> stok dikembalikan
//    otomatis + Batal (kembalikanStokBatal); sudah dipick/dikemas -> dicatat
//    untuk ditindaklanjuti (barang dikembalikan ke rak dulu).
// Stok tidak diubah. Matikan: SHOPEE_STATUS_SYNC=0.
// ============================================================
export const SHIPPED_STATUSES = new Set(["SHIPPED", "TO_CONFIRM_RECEIVE", "COMPLETED"]);
export const BATAL_STATUSES = new Set(["CANCELLED", "IN_CANCEL", "TO_RETURN"]);

export function keputusanStatus(st, wmsstatus, appAtur) {
  const s = String(st || "").toUpperCase();
  const w = String(wmsstatus || "");
  if (["Dikirim", "Selesai", "Batal"].includes(w)) return "tetap";
  if (SHIPPED_STATUSES.has(s)) return "dikirim";
  if (BATAL_STATUSES.has(s)) return "batal";
  if (s === "PROCESSED" && !appAtur && ["Baru", "Diambil", "Dipick"].includes(w)) return "cek_resi";
  return "tetap";
}

export async function sinkronStatusAntrean(db = pool, opts = {}) {
  if (String(process.env.SHOPEE_STATUS_SYNC || "1") === "0") return { disabled: true };
  const fetchResi = opts.getResi || getShopeeResi;
  const fetchDetail = opts.getDetail || (async (shopId, sns) => {
    const account = accountForShop(shopId);
    if (!account) return [];
    const { access_token } = await loadToken(shopId);
    if (!access_token) return [];
    return getOrderDetail(account, access_token, sns);
  });
  const { rows } = await db.query(
    `SELECT o.orderid, o.wmsstatus, COALESCE(NULLIF(o.resi, ''), '-') AS resi, m.id AS mid, m.mp_order_id, m.shop_id,
            EXISTS (SELECT 1 FROM activity_log a
                     WHERE a.status = 'success' AND a.event_type IN ('ORDER_RESI','ORDER_SHIP','ORDER_LABEL')
                       AND a.metadata->>'orderid' = o.orderid) AS app_atur
       FROM orders o JOIN marketplace_orders m ON m.internal_order_id = o.orderid
      WHERE o.channel = 'Shopee'
        AND COALESCE(o.wmsstatus, '') NOT IN ('Dikirim', 'Selesai', 'Batal')
        AND m.created_at > now() - interval '72 hours'
      ORDER BY o.orderid LIMIT 200`
  );
  const byShop = {};
  for (const r of rows) (byShop[r.shop_id] = byShop[r.shop_id] || []).push(r);
  let dikirim = 0, batal = 0;
  const hasil = [];
  for (const shopId of Object.keys(byShop)) {
    const group = byShop[shopId];
    for (let i = 0; i < group.length; i += 50) {
      const batch = group.slice(i, i + 50);
      let details = [];
      try { details = await fetchDetail(shopId, batch.map((r) => r.mp_order_id)); }
      catch (e) { console.log(`  [STATUS] detail gagal shop=${shopId}: ${e.message}`); continue; }
      const bySn = {};
      for (const d of details || []) if (d && d.order_sn) bySn[d.order_sn] = d;
      for (const r of batch) {
        const d = bySn[r.mp_order_id];
        if (!d) continue;
        const st = String(d.order_status || "").toUpperCase();
        await db.query("UPDATE marketplace_orders SET order_status = $1 WHERE id = $2 AND order_status IS DISTINCT FROM $1", [st, r.mid]);
        const k = keputusanStatus(st, r.wmsstatus, r.app_atur);
        try {
          if (k === "dikirim" || k === "cek_resi") {
            let resi = r.resi !== "-" ? r.resi : "";
            let kurir = "";
            if (!resi) {
              const x = await fetchResi(String(shopId), String(r.mp_order_id), {});
              if (x && x.ok && x.tracking_number) { resi = x.tracking_number; kurir = x.carrier || ""; }
            }
            if (k === "cek_resi" && !resi) continue;
            await db.query(
              `UPDATE orders SET wmsstatus = 'Dikirim', resi = COALESCE(NULLIF($1, ''), resi),
                      courier = COALESCE(NULLIF($2, ''), courier), shipped_at = COALESCE(shipped_at, now()),
                      shipped_by = COALESCE(NULLIF(shipped_by, ''), $3)
                WHERE orderid = $4 AND COALESCE(wmsstatus, '') NOT IN ('Dikirim', 'Selesai', 'Batal')`,
              [resi, kurir, k === "dikirim" ? "Dikirim lewat Shopee (luar aplikasi)" : "Diproses di Shopee (luar aplikasi)", r.orderid]
            );
            dikirim++;
            hasil.push({ orderid: r.orderid, status: st, dari: r.wmsstatus, ke: "Dikirim" });
          } else if (k === "batal") {
            batal++;
            if (["Baru", "Diambil"].includes(r.wmsstatus) && (opts.kembalikanStok || kembalikanStokBatal)) {
              // Barang belum dipick/dikemas -> stok dikembalikan otomatis + gudang Batal.
              const kb = await (opts.kembalikanStok || kembalikanStokBatal)(db, r);
              hasil.push({ orderid: r.orderid, status: st, dari: r.wmsstatus, ke: "Batal", stok_kembali: kb.produk });
              console.log(`  [STATUS] ${r.orderid} (${r.mp_order_id}) ${st} -> Batal, stok dikembalikan (${kb.produk.length} produk)`);
            } else {
              hasil.push({ orderid: r.orderid, status: st, dari: r.wmsstatus, perlu_tindakan: "dibatalkan di Shopee, barang sudah dipick/dikemas: kembalikan ke rak lalu batalkan" });
              console.log(`  [STATUS] ${r.orderid} (${r.mp_order_id}) ${st} di Shopee -> PERLU DICEK (sudah ${r.wmsstatus})`);
            }
          }
        } catch (e) {
          console.log(`  [STATUS] ${r.orderid}: ${e.message}`);
        }
      }
    }
  }
  if (hasil.length) {
    try {
      await db.query(
        `INSERT INTO activity_log (event_type, direction, platform, status, triggered_by, action_source, metadata)
         VALUES ('ORDER_STATUS_SYNC','IN','shopee','success','system','cron',$1)`,
        [JSON.stringify({ dicek: rows.length, dikirim, batal, orders: hasil })]
      );
    } catch (e) { console.error("activity_log status sync gagal:", e.message); }
  }
  console.log(`shopee-import: sinkron status dicek=${rows.length} keluar_gudang=${dikirim} batal_perlu_cek=${batal}`);
  return { dicek: rows.length, dikirim, batal, hasil };
}

// Kembalikan stok pesanan Shopee yang dibatalkan sebelum barang diambil.
// Idempoten: dilewati bila sudah ada mutasi "Batal Shopee: <sn>".
export async function kembalikanStokBatal(db, r) {
  const client = db.connect ? await db.connect() : db;
  const produk = [];
  try {
    await client.query("BEGIN");
    const { rows: sudah } = await client.query(
      "SELECT 1 FROM stock_mutations WHERE source LIKE $1 LIMIT 1", ["Batal Shopee: " + r.mp_order_id + "%"]
    );
    if (!sudah.length) {
      const { rows: keluar } = await client.query(
        `SELECT product_id, SUM(quantity) AS qty FROM stock_mutations
          WHERE type = 'OUT' AND source = $1 GROUP BY product_id ORDER BY product_id`, ["Shopee: " + r.mp_order_id]
      );
      for (const k of keluar) {
        const { rows: p } = await client.query("SELECT id, name, stock FROM products WHERE id = $1 FOR UPDATE", [k.product_id]);
        if (!p.length) continue;
        const before = Number(p[0].stock) || 0, qty = Number(k.qty) || 0;
        await client.query("UPDATE products SET stock = stock + $1 WHERE id = $2", [qty, k.product_id]);
        await client.query(
          `INSERT INTO stock_mutations (product_id, product_name, type, quantity, qty_before, qty_after, source, shopee_account, sync_status)
           VALUES ($1,$2,'IN',$3,$4,$5,$6,'toko_1','synced')`,
          [k.product_id, p[0].name, qty, before, before + qty, `Batal Shopee: ${r.mp_order_id} (${r.orderid})`]
        );
        produk.push(Number(k.product_id));
      }
    }
    await client.query("UPDATE orders SET wmsstatus = 'Batal', paystatus = 'Batal' WHERE orderid = $1 AND COALESCE(wmsstatus,'') IN ('Baru','Diambil')", [r.orderid]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    if (client !== db && client.release) client.release();
  }
  if (produk.length) {
    try { await syncProductsStock(produk); } catch (e) { console.error("kirim stok batal gagal:", e.message); }
  }
  return { produk };
}
// Jalankan hanya bila dipanggil langsung (bukan saat di-import oleh test).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .then(async () => {
      if (!DRY_RUN && process.env.SKIP_RESI_SYNC !== "1") {
        try { await syncResiDariShopee(pool); } catch (e) { console.error("tarik resi gagal:", e.message); }
      }
      if (!DRY_RUN) {
        try { await sinkronStatusAntrean(pool); } catch (e) { console.error("sinkron status gagal:", e.message); }
      }
    })
    .then(() => pool.end())
    .catch((e) => { console.error("worker error:", e.message); process.exit(1); });
}
