// ============================================================
// Modul Shopee lokal — pengganti Edge Function cloud lama.
// Kredensial partner dibaca dari env (SHOPEE_PARTNER_ID/KEY untuk Shopee 1,
// SHOPEE2_PARTNER_ID/KEY untuk Shopee 2),
// access_token/refresh_token dari marketplace_credentials (PostgreSQL lokal),
// daftar toko dari marketplace_config (PostgreSQL lokal).
// Tidak menyimpan/me-log secret.
// ============================================================
import { pool } from "./db.js";

const SHOPEE_API_URL = "https://partner.shopeemobile.com";
const FETCH_TIMEOUT_MS = 15000;

function env(name) {
  return process.env[name] || "";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Throttle antar-listing agar tidak membanjiri rate limit Shopee.
// SHOPEE_THROTTLE_MS (default 150ms); 0 = nonaktif.
async function throttle() {
  const ms = process.env.SHOPEE_THROTTLE_MS != null ? Number(process.env.SHOPEE_THROTTLE_MS) : 150;
  if (ms > 0) await sleep(ms);
}

// Kill switch: SHOPEE_STOCK_PUSH=0 mematikan SEMUA pengiriman stok ke Shopee
// (manual, realtime, maupun worker/cron) tanpa mengubah data lokal. Dipakai
// saat stok Shopee harus dipastikan TIDAK tersentuh sama sekali.
function stockPushDisabled() {
  return String(process.env.SHOPEE_STOCK_PUSH || "1") === "0";
}

async function signShopee(partnerId, partnerKey, path, timestamp, accessToken = "", shopId = "") {
  const base = partnerId + path + timestamp + accessToken + shopId;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(partnerKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(base));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function fetchJson(url, options = {}) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    return { res, body: await res.json().catch(() => ({})) };
  } finally {
    clearTimeout(t);
  }
}

// Kredensial partner PER TOKO — Shopee 1 dan Shopee 2 adalah partner account
// yang BERBEDA. Shopee 1 memakai SHOPEE_PARTNER_ID/KEY + SHOPEE_SHOP_ID,
// Shopee 2 memakai SHOPEE2_PARTNER_ID/KEY + SHOPEE2_SHOP_ID.
function partnerForShop(shopId) {
  const sid = String(shopId || "");
  const s1 = env("SHOPEE_SHOP_ID");
  const s2 = env("SHOPEE2_SHOP_ID");
  if (s2 && sid === s2) {
    const id = env("SHOPEE2_PARTNER_ID");
    const key = env("SHOPEE2_PARTNER_KEY");
    if (id && key) return { partner_id: id, partner_key: key };
  }
  if (s1 && sid === s1) {
    const id = env("SHOPEE_PARTNER_ID");
    const key = env("SHOPEE_PARTNER_KEY");
    if (id && key) return { partner_id: id, partner_key: key };
  }
  // Fallback bila SHOPEE_SHOP_ID/SHOPEE2_SHOP_ID tidak diset di env.
  if (sid === "1214362884") {
    const id = env("SHOPEE2_PARTNER_ID");
    const key = env("SHOPEE2_PARTNER_KEY");
    if (id && key) return { partner_id: id, partner_key: key };
  }
  const id = env("SHOPEE_PARTNER_ID");
  const key = env("SHOPEE_PARTNER_KEY");
  if (id && key) return { partner_id: id, partner_key: key };
  return { partner_id: "", partner_key: "" };
}

async function loadAccounts() {
  const { rows } = await pool.query(
    "SELECT shop_id, shop_name FROM marketplace_config WHERE platform = 'shopee' AND connection_status = 'connected' AND shop_id IS NOT NULL ORDER BY id"
  );
  return rows
    .map((r) => {
      const { partner_id, partner_key } = partnerForShop(r.shop_id);
      if (!partner_id || !partner_key) return null;
      return {
        shop_id: String(r.shop_id),
        shop_name: r.shop_name || null,
        partner_id,
        partner_key,
      };
    })
    .filter(Boolean);
}

// Toko Shopee 1 (default). Form produk lama menyimpan Item ID Shopee 1 di kolom
// legacy products.shopee_item_id, bukan di product_shopee_mapping. Kolom itu
// diperlakukan sebagai mapping Shopee 1 selama mapping toko tersebut belum ada,
// supaya stok produk lama ikut tersinkron tanpa perlu migrasi/isi ulang data.
export const DEFAULT_SHOP_ID_FALLBACK = "724153261";

function defaultShopId() {
  return String(env("SHOPEE_SHOP_ID") || DEFAULT_SHOP_ID_FALLBACK);
}

async function loadProductMappings(productId) {
  const { rows } = await pool.query(
    "SELECT shop_id, shopee_item_id, isi FROM product_shopee_mapping WHERE product_id = $1",
    [productId]
  );
  const shop1 = defaultShopId();
  const mappedShop1 = rows.some(
    (r) => String(r.shop_id) === shop1 && r.shopee_item_id != null
  );
  if (!mappedShop1) {
    const { rows: legacy } = await pool.query(
      "SELECT shopee_item_id FROM products WHERE id = $1 AND shopee_item_id IS NOT NULL LIMIT 1",
      [productId]
    );
    if (legacy.length && legacy[0].shopee_item_id != null) {
      rows.push({ shop_id: shop1, shopee_item_id: legacy[0].shopee_item_id, legacy: true });
    }
  }
  return rows;
}

// Toko yang SENGAJA diputus (tombol Disconnect). Listing-nya dilewati tanpa
// dihitung gagal dan tanpa membuat catatan antrean apa pun.
async function loadDisconnectedShopIds() {
  const { rows } = await pool.query(
    "SELECT shop_id FROM marketplace_config WHERE platform = 'shopee' AND connection_status = 'disconnected'"
  );
  return new Set(rows.map((r) => String(r.shop_id)));
}

async function loadToken(shopId) {
  const { rows } = await pool.query(
    "SELECT access_token, refresh_token FROM marketplace_credentials WHERE shop_id = $1 LIMIT 1",
    [shopId]
  );
  const r = rows[0];
  if (!r) return { access_token: null, refresh_token: null };
  return { access_token: r.access_token || null, refresh_token: r.refresh_token || null };
}

async function refreshToken(acc, shopId, refreshTokenValue) {
  const timestamp = Math.floor(Date.now() / 1000);
  const path = "/api/v2/auth/access_token/get";
  const sign = await signShopee(acc.partner_id, acc.partner_key, path, timestamp);
  const params = new URLSearchParams({ partner_id: acc.partner_id, timestamp: String(timestamp), sign });
  const { res, body } = await fetchJson(`${SHOPEE_API_URL}${path}?${params}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refresh_token: refreshTokenValue, shop_id: Number(shopId), partner_id: Number(acc.partner_id) }),
  });
  if (!res.ok || body.error || !body.access_token) {
    return { error: body.error || body.message || "refresh failed", access_token: null };
  }
  await pool.query(
    `INSERT INTO marketplace_credentials (shop_id, platform, access_token, refresh_token, updated_at)
     VALUES ($1, 'shopee', $2, $3, now())
     ON CONFLICT (shop_id) DO UPDATE SET access_token = EXCLUDED.access_token, refresh_token = EXCLUDED.refresh_token, updated_at = now()`,
    [shopId, body.access_token, body.refresh_token || refreshTokenValue]
  );
  return { error: null, access_token: body.access_token };
}

function isAuthError(text) {
  const lower = String(text || "").toLowerCase();
  return lower.includes("token") || lower.includes("auth");
}

async function ensureToken(acc) {
  const { access_token, refresh_token } = await loadToken(acc.shop_id);
  if (access_token) return { access_token, refresh_token };
  if (refresh_token) {
    const r = await refreshToken(acc, acc.shop_id, refresh_token);
    if (r.access_token) return { access_token: r.access_token, refresh_token };
  }
  return { access_token: null, refresh_token: null };
}

async function getShopInfo(acc, accessToken) {
  const timestamp = Math.floor(Date.now() / 1000);
  const path = "/api/v2/shop/get_shop_info";
  const sign = await signShopee(acc.partner_id, acc.partner_key, path, timestamp, accessToken, acc.shop_id);
  const params = new URLSearchParams({ partner_id: acc.partner_id, timestamp: String(timestamp), sign, shop_id: acc.shop_id, access_token: accessToken });
  return fetchJson(`${SHOPEE_API_URL}${path}?${params}`);
}

// Akun untuk (re)connect — tidak difilter connection_status agar toko yang
// sedang 'disconnected' bisa disambungkan lagi dengan token tersimpan.
async function loadAccountForConnect(shopId) {
  if (!shopId) return (await loadAccounts())[0] || null;
  const { rows } = await pool.query(
    "SELECT shop_id, shop_name FROM marketplace_config WHERE platform = 'shopee' AND shop_id = $1 LIMIT 1",
    [String(shopId)]
  );
  if (!rows[0]) return null;
  const { partner_id, partner_key } = partnerForShop(rows[0].shop_id);
  return { shop_id: String(rows[0].shop_id), shop_name: rows[0].shop_name || null, partner_id, partner_key };
}

// Koneksi: get_shop_info (dengan access_token).
export async function connectShop(shopId) {
  const acc = await loadAccountForConnect(shopId);
  if (!acc) return { ok: false, error: "toko Shopee tidak ditemukan" };
  if (!acc.partner_id) return { ok: false, error: "kredensial partner Shopee belum di-set" };
  const { access_token, refresh_token } = await ensureToken(acc);
  if (!access_token) return { ok: false, error: "access_token Shopee tidak tersedia" };

  let token = access_token;
  let { res, body } = await getShopInfo(acc, token);
  if (isAuthError(body?.error || body?.message) && refresh_token) {
    const r = await refreshToken(acc, acc.shop_id, refresh_token);
    if (r.access_token) {
      token = r.access_token;
      ({ res, body } = await getShopInfo(acc, token));
    }
  }

  const ok = res.ok && !body.error;
  await pool.query(
    "UPDATE marketplace_config SET connection_status = $1, last_sync_at = now() WHERE shop_id = $2",
    [ok ? "connected" : "error", acc.shop_id]
  );
  if (ok) scheduleStockReconcile(acc.shop_id);
  return { ok, shop_name: body.shop_name || body.response?.shop_name || acc.shop_name, error: body.error || body.message, reconcile_started: ok };
}

// Setelah toko tersambung lagi: kirim stok TERBARU dari products.stock ke
// seluruh listing valid toko itu (background, tidak menahan response Connect).
// Tidak ada antrean mutasi yang dipakai/dibuat.
// Jeda 5 detik: UI marketplace sudah menjalankan rekonsiliasi bertahap setelah
// Connect; jeda ini menghindari perebutan lock. Bila UI tidak berjalan, proses
// background ini tetap menyelesaikan rekonsiliasi.
export function scheduleStockReconcile(shopId = null) {
  if (stockPushDisabled() || process.env.NODE_ENV === "test") return;
  const t = setTimeout(() => {
    syncStock(shopId).catch((e) => {
      console.error("rekonsiliasi stok setelah Connect gagal:", e.message);
    });
  }, 5000);
  if (t && typeof t.unref === "function") t.unref();
}

// Putus sementara: connection_status = 'disconnected'. Semua sync (stok, harga,
// order, produk) memakai loadAccounts() yang hanya mengambil toko 'connected',
// jadi toko ini otomatis dilewati. Token & mapping TIDAK dihapus agar bisa
// connect lagi tanpa authorize ulang.
export async function disconnectShop(shopId) {
  if (!shopId) return { ok: false, error: "shop_id wajib diisi" };
  const r = await pool.query(
    "UPDATE marketplace_config SET connection_status = 'disconnected' WHERE platform = 'shopee' AND shop_id = $1",
    [String(shopId)]
  );
  if (!r.rowCount) return { ok: false, error: "toko Shopee tidak ditemukan" };
  return { ok: true, shop_id: String(shopId), connection_status: "disconnected" };
}

async function getOrderList(acc, accessToken, timeFrom, timeTo, offset) {
  const ts = Math.floor(Date.now() / 1000);
  const path = "/api/v2/order/get_order_list";
  const sign = await signShopee(acc.partner_id, acc.partner_key, path, ts, accessToken, acc.shop_id);
  const p = new URLSearchParams({ partner_id: acc.partner_id, timestamp: String(ts), sign, shop_id: acc.shop_id, access_token: accessToken, time_range_field: "create_time", time_from: String(timeFrom), time_to: String(timeTo), page_size: "100", pagination_offset: String(offset), order_status: "READY_TO_SHIP" });
  const { body } = await fetchJson(`${SHOPEE_API_URL}${path}?${p}`);
  if (body.error) return { error: body.error, message: body.message, list: [], hasMore: false };
  return { error: null, message: null, list: body.response?.order_list || [], hasMore: !!body.response?.more };
}

async function getOrderDetailBatch(acc, accessToken, orderSns) {
  const ts2 = Math.floor(Date.now() / 1000);
  const dpath = "/api/v2/order/get_order_detail";
  const dsign = await signShopee(acc.partner_id, acc.partner_key, dpath, ts2, accessToken, acc.shop_id);
  const dp = new URLSearchParams({ partner_id: acc.partner_id, timestamp: String(ts2), sign: dsign, shop_id: acc.shop_id, access_token: accessToken, order_sn_list: orderSns.join(","), response_optional_fields: "buyer_user_name,total_amount" });
  const dres = await fetchJson(`${SHOPEE_API_URL}${dpath}?${dp}`);
  return dres;
}

// Pull orders — tulis ke marketplace_orders.
export async function pullOrders(shopId) {
  const accounts = await loadAccounts();
  const targets = shopId ? accounts.filter((a) => a.shop_id === String(shopId)) : accounts;
  let inserted = 0;
  const now = Math.floor(Date.now() / 1000);
  const timeFrom = now - 24 * 3600;
  for (const acc of targets) {
    if (!acc.partner_id) continue;
    const { access_token, refresh_token } = await ensureToken(acc);
    if (!access_token) continue;
    let token = access_token;
    let offset = 0, hasMore = true;
    while (hasMore) {
      let list = await getOrderList(acc, token, timeFrom, now, offset);
      if (list.error && refresh_token && isAuthError(list.error + " " + (list.message || ""))) {
        const r = await refreshToken(acc, acc.shop_id, refresh_token);
        if (r.access_token) {
          token = r.access_token;
          list = await getOrderList(acc, token, timeFrom, now, offset);
        }
      }
      if (list.error) break;
      const sns = list.list.map((o) => o.order_sn).filter(Boolean);
      hasMore = list.hasMore;
      offset += list.list.length;
      if (!sns.length) break;
      for (let i = 0; i < sns.length; i += 50) {
        const batch = sns.slice(i, i + 50);
        let dres = await getOrderDetailBatch(acc, token, batch);
        if (dres.body?.error && refresh_token && isAuthError(dres.body.error + " " + (dres.body.message || ""))) {
          const r = await refreshToken(acc, acc.shop_id, refresh_token);
          if (r.access_token) {
            token = r.access_token;
            dres = await getOrderDetailBatch(acc, token, batch);
          }
        }
        for (const d of dres.body?.response?.order_list || []) {
          const mp = d.order_sn;
          if (!mp) continue;
          const r = await pool.query(
            `INSERT INTO marketplace_orders (platform, shop_id, mp_order_id, customer_name, total, order_status, sync_status, raw_payload)
             VALUES ('shopee',$1,$2,$3,$4,$5,'pending',$6) ON CONFLICT (platform, shop_id, mp_order_id) DO NOTHING`,
            [acc.shop_id, mp, d.buyer_user_name || null, Math.round(parseFloat(d.total_amount) || 0), d.order_status || "READY_TO_SHIP", JSON.stringify(d)]
          );
          if (r.rowCount) inserted++;
        }
      }
    }
  }
  return { inserted };
}

// --- Product pull: cocokkan listing Shopee ke produk PUSAT via SKU, tulis mapping ---
async function getItemListPage(acc, accessToken, offset) {
  const ts = Math.floor(Date.now() / 1000);
  const path = "/api/v2/product/get_item_list";
  const sign = await signShopee(acc.partner_id, acc.partner_key, path, ts, accessToken, acc.shop_id);
  const p = new URLSearchParams({
    partner_id: acc.partner_id, timestamp: String(ts), sign,
    shop_id: acc.shop_id, access_token: accessToken,
    offset: String(offset), page_size: "100", item_status: "NORMAL",
  });
  const { body } = await fetchJson(`${SHOPEE_API_URL}${path}?${p}`, { method: "GET" });
  if (body.error) return { error: String(body.error), message: body.message || "", item: [], hasMore: false, nextOffset: null };
  const resp = body.response || {};
  return { error: null, message: null, item: resp.item || [], hasMore: !!resp.has_next_page, nextOffset: resp.next_offset };
}

async function getItemBaseInfoTeam(acc, accessToken, itemIds) {
  const ts = Math.floor(Date.now() / 1000);
  const path = "/api/v2/product/get_item_base_info";
  const sign = await signShopee(acc.partner_id, acc.partner_key, path, ts, accessToken, acc.shop_id);
  const p = new URLSearchParams({
    partner_id: acc.partner_id, timestamp: String(ts), sign,
    shop_id: acc.shop_id, access_token: accessToken,
    item_id_list: itemIds.join(","),
  });
  const { body } = await fetchJson(`${SHOPEE_API_URL}${path}?${p}`, { method: "GET" });
  if (body.error) return { error: String(body.error), message: body.message || "", item_list: [] };
  return { error: null, message: null, item_list: (body.response && body.response.item_list) || [] };
}

// Kumpulkan semua item_id (paginasi).
async function collectItemIds(acc, accessToken) {
  const ids = [];
  let offset = 0;
  for (let guard = 0; guard < 500; guard++) {
    const resp = await getItemListPage(acc, accessToken, offset);
    if (resp.error) return { error: resp.error, message: resp.message, ids };
    for (const it of resp.item) {
      if (it && it.item_id != null) ids.push(Number(it.item_id));
    }
    if (!resp.hasMore || resp.item.length === 0) return { error: null, ids };
    offset = resp.nextOffset != null ? Number(resp.nextOffset) : offset + resp.item.length;
  }
  return { error: null, ids };
}

// Pull produk: cocokkan listing Shopee → produk PUSAT (by SKU pusat), lalu upsert
// product_shopee_mapping. TIDAK membuat produk baru, TIDAK menyentuh stok/harga/order.
// Mapping yang sudah ada TIDAK diubah/dihapus (hanya menambah mapping baru).
export async function pullProducts(shopId) {
  const accounts = await loadAccounts();
  const targets = shopId ? accounts.filter((a) => a.shop_id === String(shopId)) : accounts;
  const norm = (v) => String(v == null ? "" : v).trim().toLowerCase();

  let fetched = 0, matched = 0, unmatched = 0, skipped = 0, inserted = 0, failed = 0, resynced = 0;
  const unmatchedItems = [];
  const accountResults = [];
  const stockSyncResults = [];

  for (const acc of targets) {
    if (!acc.partner_id) {
      accountResults.push({ shop_id: acc.shop_id, error: "kredensial partner Shopee belum di-set" });
      failed++;
      continue;
    }
    const { access_token, refresh_token } = await ensureToken(acc);
    if (!access_token) {
      accountResults.push({ shop_id: acc.shop_id, error: "access_token Shopee tidak tersedia" });
      failed++;
      continue;
    }
    let token = access_token;

    // 1. Kumpulkan item_id (paginasi), refresh token bila error auth.
    let collected = await collectItemIds(acc, token);
    if (collected.error && refresh_token && isAuthError(collected.error + " " + (collected.message || ""))) {
      const r = await refreshToken(acc, acc.shop_id, refresh_token);
      if (r.access_token) { token = r.access_token; collected = await collectItemIds(acc, token); }
    }
    if (collected.error) {
      accountResults.push({ shop_id: acc.shop_id, error: collected.error + (collected.message ? ": " + collected.message : "") });
      failed++;
      continue;
    }

    // 2. Ambil base info per batch (maks 50).
    const allItems = [];
    let baseFailed = null;
    for (let i = 0; i < collected.ids.length; i += 50) {
      const batch = collected.ids.slice(i, i + 50);
      let baseResp = await getItemBaseInfoTeam(acc, token, batch);
      if (baseResp.error && refresh_token && isAuthError(baseResp.error + " " + (baseResp.message || ""))) {
        const r = await refreshToken(acc, acc.shop_id, refresh_token);
        if (r.access_token) { token = r.access_token; baseResp = await getItemBaseInfoTeam(acc, token, batch); }
      }
      if (baseResp.error) { baseFailed = baseResp.error + (baseResp.message ? ": " + baseResp.message : ""); break; }
      for (const it of baseResp.item_list) allItems.push(it);
    }
    if (baseFailed) {
      accountResults.push({ shop_id: acc.shop_id, error: baseFailed });
      failed++;
      continue;
    }

    // 3. Indeks produk pusat (sku / shopee_sku) + mapping shop ini.
    //    SKU ambigu (satu SKU menunjuk 2 produk) ditandai dan DIABAIKAN
    //    agar mapping tidak salah produk → stok salah di satu toko.
    const { rows: prodRows } = await pool.query("SELECT id, sku, shopee_sku FROM products");
    const bySku = new Map();
    const ambiguousSku = new Set();
    for (const p of prodRows) {
      for (const key of [norm(p.sku), norm(p.shopee_sku)]) {
        if (!key) continue;
        if (bySku.has(key) && bySku.get(key).id !== p.id) {
          ambiguousSku.add(key);
        } else if (!bySku.has(key)) {
          bySku.set(key, p);
        }
      }
    }
    for (const key of ambiguousSku) bySku.delete(key);
    const { rows: mapRows } = await pool.query(
      "SELECT id, product_id, shopee_item_id FROM product_shopee_mapping WHERE shop_id = $1",
      [acc.shop_id]
    );
    const mapByItemId = new Set();
    const mapByProductId = new Set();
    for (const m of mapRows) {
      if (m.shopee_item_id != null) mapByItemId.add(String(m.shopee_item_id));
      if (m.product_id != null) mapByProductId.add(String(m.product_id));
    }

    // 4. Cocokkan & tambahkan mapping baru (tanpa mengubah mapping lama).
    const newMappings = [];
    for (const item of allItems) {
      fetched++;
      const itemId = item && item.item_id != null ? Number(item.item_id) : null;
      if (itemId == null) continue;
      const itemSku = String((item && item.item_sku) || "").trim();
      const nsku = norm(itemSku);

      if (mapByItemId.has(String(itemId))) { matched++; continue; }        // sudah ter-map
      const product = nsku ? (bySku.get(nsku) || null) : null;
      if (!product) {
        unmatched++;
        if (unmatchedItems.length < 50) unmatchedItems.push({ shop_id: acc.shop_id, shopee_item_id: itemId, item_sku: itemSku || null, item_name: (item && item.item_name) || "" });
        continue;
      }
      const productId = Number(product.id);
      if (mapByProductId.has(String(productId))) { skipped++; continue; }   // produk sudah punya listing di shop ini

      try {
        const { rowCount } = await pool.query(
          `INSERT INTO product_shopee_mapping (product_id, shop_id, shopee_item_id, shopee_sku)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (shop_id, shopee_item_id) DO NOTHING`,
          [productId, acc.shop_id, itemId, itemSku || null]
        );
        if (rowCount) {
          inserted++;
          mapByItemId.add(String(itemId));
          mapByProductId.add(String(productId));
          matched++;
          // Mapping baru (mis. toko kedua baru terhubung): langsung kirim
          // stok pusat saat ini agar tidak selisih dengan toko lain.
          newMappings.push({ productId, shopId: acc.shop_id });
        } else {
          skipped++;
        }
      } catch (e) {
        failed++;
      }
    }

    // 5. Stok tutup ke listing yang BARU ter-map pada putaran ini.
    for (const nm of newMappings) {
      try {
        const sr = await syncStockOne(nm.productId, nm.shopId);
        if (sr.ok) resynced++;
        else failed++;
        stockSyncResults.push({ product_id: nm.productId, shop_id: nm.shopId, stock: sr.stock ?? null, ok: !!sr.ok, error: sr.error || null });
      } catch (e) {
        failed++;
        stockSyncResults.push({ product_id: nm.productId, shop_id: nm.shopId, ok: false, error: (e && e.message) || "sync error" });
      }
    }

    accountResults.push({ shop_id: acc.shop_id, shop_name: acc.shop_name || null, listings: allItems.length });
  }

  return {
    success: failed === 0,
    shop_id: shopId || "all",
    fetched,
    matched,
    unmatched,
    skipped,
    failed,
    inserted,
    updated: 0,
    resynced,
    stock_sync: stockSyncResults,
    unmatched_items: unmatchedItems,
    accountResults,
  };
}

// Catat keberhasilan/kegagalan sinkronisasi per toko/listing ke activity_log.
// Gagal mencatat TIDAK boleh menggagalkan sinkronisasi.
async function logActivity(entry) {
  try {
    await pool.query(
      `INSERT INTO activity_log (event_type, direction, platform, shop_id, product_id, product_name, qty_after, reference_id, status, error_message, created_at)
       VALUES ($1, 'OUT', 'shopee', $2, $3, $4, $5, $6, $7, $8, now())`,
      [
        entry.event_type || "STOCK_SYNC",
        entry.shop_id || null,
        entry.product_id ?? null,
        entry.product_name || null,
        entry.qty_after ?? null,
        entry.shopee_item_id != null ? String(entry.shopee_item_id) : null,
        entry.status || "failed",
        entry.error_message || null,
      ]
    );
  } catch (e) {
    // abaikan — logging tidak boleh memutus sinkronisasi
  }
}

// Satu kunci advisory untuk semua push stok massal (syncStock & reconcileStock,
// dari worker maupun endpoint manual) agar dua proses tidak saling menimpa
// listing Shopee dengan nilai stok yang sudah basi.
const STOCK_PUSH_LOCK_KEY = 745300102;

async function withStockPushLock(fn) {
  const client = await pool.connect();
  let locked = false;
  try {
    const { rows } = await client.query("SELECT pg_try_advisory_lock($1) AS ok", [STOCK_PUSH_LOCK_KEY]);
    locked = !!(rows[0] && rows[0].ok);
    if (!locked) return { busy: true };
    return { busy: false, value: await fn() };
  } finally {
    if (locked) await client.query("SELECT pg_advisory_unlock($1)", [STOCK_PUSH_LOCK_KEY]).catch(() => {});
    client.release();
  }
}

// Stok terkini dibaca tepat sebelum dikirim (bukan dari snapshot awal batch).
async function currentStock(productId) {
  const { rows } = await pool.query("SELECT stock FROM products WHERE id = $1", [productId]);
  return rows.length ? Math.max(0, Math.floor(Number(rows[0].stock))) : null;
}

// Konteks push: akun toko connected + daftar toko yang sengaja diputus.
async function loadPushContext() {
  const accounts = await loadAccounts();
  const accountByShop = {};
  for (const a of accounts) accountByShop[String(a.shop_id)] = a;
  const disconnected = await loadDisconnectedShopIds();
  return { accountByShop, disconnected };
}

// Produk yang BELUM punya listing Shopee valid. Hanya dilaporkan: stok tidak
// dikirim dan mapping TIDAK dibuat otomatis (SKU ambigu tidak boleh ditebak).
async function loadUnlinkedProducts(limit = 20) {
  const base = `FROM products p
     WHERE p.shopee_item_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM product_shopee_mapping m
          WHERE m.product_id = p.id AND m.shopee_item_id IS NOT NULL
       )`;
  const { rows: countRows } = await pool.query(`SELECT count(*)::int AS count ${base}`);
  const count = Number(countRows[0] && countRows[0].count) || 0;
  if (count === 0) return { count: 0, sample: [] };
  const { rows } = await pool.query(
    `SELECT p.id, p.name, p.stock ${base} ORDER BY p.id LIMIT $1`,
    [limit]
  );
  return { count, sample: rows };
}

// Kirim stok terkini SATU produk ke semua listing valid miliknya.
// - TIDAK menyentuh products.stock, harga, mapping, atau listing Shopee selain stok.
// - Toko disconnected dilewati tanpa log failed dan tanpa antrean.
// - Produk tanpa mapping dilaporkan unlinked, bukan dikirimi stok.
// - Kegagalan TIDAK disimpan sebagai antrean retry: rekonsiliasi berikutnya
//   mengirim ulang nilai TERBARU dari products.stock.
async function pushProductToMappings(product, mappings, ctx, opts = {}) {
  const dryRun = !!opts.dryRun;
  const shopId = opts.shopId ? String(opts.shopId) : null;
  const productId = Number(product.id);
  const productName = product.name || null;
  const stock = Math.max(0, Math.floor(Number(product.stock) || 0));
  const stockPusat = stock;

  const all = (mappings || []).filter((m) => m && m.shopee_item_id != null);
  if (all.length === 0) {
    return {
      product_id: productId, product_name: productName, stock,
      ok: false, unlinked: true, skipped: true, synced: 0, failed: 0, attempted: 0,
      error: "tanpa mapping Shopee", results: [],
    };
  }

  const targets = all.filter(
    (m) => (!shopId || String(m.shop_id) === shopId) && !ctx.disconnected.has(String(m.shop_id))
  );
  if (targets.length === 0) {
    return {
      product_id: productId, product_name: productName, stock,
      ok: true, unlinked: false, skipped: true, synced: 0, failed: 0, attempted: 0,
      error: "toko Shopee disconnected", results: [],
    };
  }

  let synced = 0, failed = 0;
  const results = [];
  for (const mp of targets) {
    const targetShop = String(mp.shop_id);
    const acc = ctx.accountByShop[targetShop];
    // Bundling: listing paket isi N hanya bisa dijual sebanyak floor(stok / N).
    const isiMp = Math.max(1, Number(mp.isi) || 1);
    const stock = Math.floor(stockPusat / isiMp);
    const fail = async (error) => {
      failed++;
      results.push({ product_id: productId, product_name: productName, shop_id: targetShop, shopee_item_id: mp.shopee_item_id, stock, ok: false, error });
      if (!dryRun) {
        await logActivity({ shop_id: targetShop, product_id: productId, product_name: productName, qty_after: stock, shopee_item_id: mp.shopee_item_id, status: "failed", error_message: error });
      }
    };

    if (!acc || !acc.partner_id) { await fail("akun Shopee tidak tersedia"); continue; }

    const { access_token, refresh_token } = await ensureToken(acc);
    if (!access_token) { await fail("access_token Shopee tidak tersedia"); continue; }

    let r;
    if (dryRun) {
      r = { ok: true, error: null };
    } else {
      await throttle();
      let token = access_token;
      r = await updateStockOne(acc, token, mp.shopee_item_id, stock);
      // Refresh token HANYA untuk error autentikasi, bukan error non-auth.
      if (!r.ok && refresh_token && isAuthError(r.error)) {
        const rr = await refreshToken(acc, acc.shop_id, refresh_token);
        if (rr.access_token) {
          token = rr.access_token;
          r = await updateStockOne(acc, token, mp.shopee_item_id, stock);
        }
      }
    }

    if (r.ok) {
      synced++;
      results.push({ product_id: productId, product_name: productName, shop_id: targetShop, shopee_item_id: mp.shopee_item_id, stock, ok: true });
      // Tidak log sukses berulang: activity_log fokus pada kegagalan.
    } else {
      await fail(r.error || "shopee_error");
    }
  }

  return {
    product_id: productId, product_name: productName, stock,
    ok: failed === 0, unlinked: false, skipped: false, synced, failed,
    attempted: targets.length, error: failed ? "sebagian listing gagal" : null, results,
  };
}

// Kirim stok terkini untuk sekumpulan product_id (checkout POS, penerimaan PO,
// penyesuaian stok, import order Shopee). Tidak membaca antrean stock_mutations.
// Kirim stok dan TUNGGU bila kunci sedang dipakai proses lain (busy).
// syncProductsStock mengembalikan {busy:true, synced:0} tanpa galat saat kunci
// dipakai; pemanggil batch (worker impor, kembalikan stok batal) wajib mengulang
// agar stok Shopee tidak tertinggal.
export async function syncProductsStockTunggu(productIds, opts = {}) {
  const maxMs = opts.maxWaitMs ?? 180000;
  const jeda = opts.jedaMs ?? 2000;
  const t0 = Date.now();
  let r;
  for (;;) {
    r = await syncProductsStock(productIds, opts);
    if (!r || !r.busy || Date.now() - t0 > maxMs) return r;
    await sleep(jeda);
  }
}
export async function syncProductsStock(productIds, opts = {}) {
  const ids = [...new Set(
    (Array.isArray(productIds) ? productIds : [productIds])
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id) && id > 0)
  )];
  const empty = { synced: 0, failed: 0, skipped: 0, unlinked: 0, busy: false, results: [], products: [] };
  if (!ids.length) return empty;
  if (stockPushDisabled()) return { ...empty, disabled: true };

  const run = async () => {
    const ctx = await loadPushContext();
    const out = { ...empty, results: [], products: [] };
    for (const id of ids) {
      const { rows } = await pool.query("SELECT id, name, stock FROM products WHERE id = $1 LIMIT 1", [id]);
      if (!rows.length) { out.skipped++; continue; } // produk sudah dihapus
      const mappings = await loadProductMappings(id);
      const r = await pushProductToMappings(rows[0], mappings, ctx, { dryRun: !!opts.dryRun });
      out.synced += r.synced;
      out.failed += r.failed;
      if (r.unlinked) out.unlinked++;
      if (r.skipped) out.skipped++;
      out.results.push(...r.results);
      out.products.push({ product_id: r.product_id, product_name: r.product_name, stock: r.stock, unlinked: r.unlinked, skipped: r.skipped, ok: r.ok });
    }
    return out;
  };

  if (opts.dryRun) return run();
  const r = await withStockPushLock(run);
  if (r.busy) return { ...empty, busy: true };
  return r.value;
}

// Antrean push realtime IN-PROCESS (bukan tabel DB): perubahan beruntun untuk
// produk yang sama digabung dan selalu mengirim nilai TERBARU products.stock.
const pendingStockPush = new Set();
let stockPushDrain = null;

export function scheduleStockPush(productIds) {
  if (stockPushDisabled() || process.env.REALTIME_STOCK_PUSH === "0" || process.env.NODE_ENV === "test") return;
  for (const id of (Array.isArray(productIds) ? productIds : [productIds])) {
    const n = Number(id);
    if (Number.isInteger(n) && n > 0) pendingStockPush.add(n);
  }
  if (stockPushDrain) return;
  stockPushDrain = (async () => {
    await sleep(25); // gabungkan beberapa perubahan dalam satu request
    let attempts = 0;
    while (pendingStockPush.size) {
      const ids = [...pendingStockPush];
      pendingStockPush.clear();
      const r = await syncProductsStock(ids).catch((e) => {
        console.error("stock push realtime gagal:", e.message);
        return { failed: ids.length };
      });
      if (r && r.busy) {
        // Rekonsiliasi lain sedang berjalan; ulangi setelah jeda singkat.
        for (const id of ids) pendingStockPush.add(id);
        if (++attempts > 60) {
          console.error("stock push realtime: kunci masih dipakai 30 detik, antrean dicoba lagi");
          break;
        }
        await sleep(500);
        continue;
      }
      attempts = 0;
    }
  })().catch((e) => console.error("stock push realtime error:", e.message))
    .finally(() => {
      stockPushDrain = null;
      if (pendingStockPush.size) scheduleStockPush([]);
    });
}

// Rekonsiliasi stok penuh: kirim products.stock TERBARU ke seluruh listing
// valid di semua toko connected, bertahap (batchLimit) + throttle. Tidak
// memakai stok lama dari antrean mutasi. Dipakai saat Connect/manual.
export async function syncStock(shopId, opts = {}) {
  const empty = { shop_id: shopId || "all", synced: 0, failed: 0, skipped: 0, unlinked_count: 0, unlinked_products: [], batches: 0, results: [] };
  if (stockPushDisabled()) return { ...empty, disabled: true };
  const dryRun = !!opts.dryRun;

  const run = async () => {
    let cursor = opts.cursor != null ? Number(opts.cursor) : null;
    let hasMore = true;
    let batches = 0;
    const out = { ...empty, results: [] };
    while (hasMore) {
      const r = await reconcileStockUnlocked(shopId, {
        cursor,
        dryRun,
        batchLimit: opts.batchLimit,
        includeUnlinked: cursor == null,
      });
      out.synced += r.synced;
      out.failed += r.failed;
      out.skipped += r.skipped;
      if (cursor == null) {
        out.unlinked_count = r.unlinked_count || 0;
        out.unlinked_products = r.unlinked_products || [];
      }
      out.results.push(...r.results);
      cursor = r.next_cursor;
      hasMore = r.hasMore;
      batches++;
      if (batches > 100000) { console.error("syncStock: guard batch tercapai"); break; }
    }
    out.batches = batches;
    out.dry_run = dryRun;
    return out;
  };

  if (dryRun) return run();
  const r = await withStockPushLock(run);
  if (r.busy) return { ...empty, busy: true, dry_run: false };
  return r.value;
}

// Kirim stok SATU produk ke SEMUA mapping Shopee-nya (test/verifikasi manual).
export async function syncStockForProduct(productId, opts = {}) {
  if (stockPushDisabled()) return { ok: false, error: "push stok Shopee dimatikan (SHOPEE_STOCK_PUSH=0)" };
  const run = async () => {
    const ctx = await loadPushContext();
    const { rows } = await pool.query("SELECT id, name, stock FROM products WHERE id = $1 LIMIT 1", [productId]);
    if (!rows.length) return { ok: false, error: "produk tidak ditemukan" };
    const mappings = await loadProductMappings(productId);
    const r = await pushProductToMappings(rows[0], mappings, ctx, { dryRun: !!opts.dryRun });
    return {
      ok: r.ok && !r.unlinked,
      skipped: r.skipped,
      unlinked: r.unlinked,
      error: r.error,
      product_id: r.product_id,
      product_name: r.product_name,
      stock: r.stock,
      results: r.results,
    };
  };
  if (opts.dryRun) return run();
  const r = await withStockPushLock(run);
  if (r.busy) return { ok: false, busy: true, error: "sinkronisasi stok lain sedang berjalan" };
  return r.value;
}

// Rekonsiliasi penuh: kirim products.stock TERBARU ke SEMUA listing ter-mapping
// untuk SEMUA produk. Memaksa listing Shopee mengikuti stok POS (idempotent
// overwrite) setelah disconnect/Connect atau dipicu manual, tanpa membaca
// antrean stock_mutations sama sekali.
//
// Batas batch: tiap panggilan memproses maks. batchLimit listing (default 200)
// agar tidak membanjiri rate limit Shopee. Jika masih ada listing tersisa,
// hasMore=true + next_cursor di-set agar pemanggil melanjutkan batch berikutnya;
// jangan anggap rekonsiliasi selesai selama hasMore masih true.
const RECONCILE_BATCH_LIMIT_DEFAULT = 200;

export async function reconcileStock(shopId, opts = {}) {
  if (stockPushDisabled()) {
    return {
      shop_id: shopId || "all", synced: 0, failed: 0, skipped: 0, listings_processed: 0,
      unlinked_count: 0, unlinked_products: [],
      hasMore: false, next_cursor: null, results: [], disabled: true,
    };
  }
  if (opts.dryRun) return reconcileStockUnlocked(shopId, opts);
  const r = await withStockPushLock(() => reconcileStockUnlocked(shopId, opts));
  if (r.busy) {
    return {
      shop_id: shopId || "all", synced: 0, failed: 0, skipped: 0, listings_processed: 0,
      unlinked_count: 0, unlinked_products: [],
      hasMore: false, next_cursor: null, busy: true, dry_run: false, results: [],
    };
  }
  return r.value;
}

async function reconcileStockUnlocked(shopId, opts = {}) {
  const ctx = await loadPushContext();

  const batchLimit = Number(opts.batchLimit ?? process.env.RECONCILE_BATCH_LIMIT) || RECONCILE_BATCH_LIMIT_DEFAULT;
  const cursor = opts.cursor != null ? Number(opts.cursor) : null;
  const dryRun = !!opts.dryRun;

  const params = [];
  // Produk dianggap punya target bila punya baris mapping ATAU Item ID legacy
  // Shopee 1 (products.shopee_item_id) tanpa baris mapping.
  const where = ["(m.product_id IS NOT NULL OR p.shopee_item_id IS NOT NULL)"];
  if (shopId) {
    params.push(String(shopId));
    if (String(shopId) === defaultShopId()) {
      where.push(`(m.shop_id = $${params.length} OR p.shopee_item_id IS NOT NULL)`);
    } else {
      where.push(`m.shop_id = $${params.length}`);
    }
  }
  if (cursor != null) { params.push(cursor); where.push(`p.id > $${params.length}`); }
  const whereSql = `WHERE ${where.join(" AND ")}`;
  const limitParam = params.length + 1;

  // Ambil satu "halaman" produk (setiap produk ≤2 listing), +1 untuk deteksi sisa.
  const { rows: products } = await pool.query(
    `SELECT DISTINCT p.id, p.name, p.stock
     FROM products p
     LEFT JOIN product_shopee_mapping m ON m.product_id = p.id
     ${whereSql}
     ORDER BY p.id
     LIMIT $${limitParam}`,
    [...params, batchLimit + 1]
  );
  const hasMoreProducts = products.length > batchLimit;
  const page = hasMoreProducts ? products.slice(0, batchLimit) : products;

  let synced = 0, failed = 0, skipped = 0, listingsProcessed = 0;
  const results = [];
  let lastCompletedProductId = cursor; // id produk terakhir yang SEMUA listing-nya tuntas
  let hasMore = hasMoreProducts;

  for (const p of page) {
    // Baca ulang: halaman produk bisa dibaca beberapa menit sebelum giliran
    // produk ini dikirim (throttle), sementara POS/Shopee terus berjualan.
    const fresh = await currentStock(p.id);
    const stock = fresh != null ? fresh : Math.max(0, Math.floor(Number(p.stock)));

    const mappings = await loadProductMappings(p.id);
    const targetCount = mappings.filter(
      (mp) => mp.shopee_item_id != null &&
        (!shopId || String(mp.shop_id) === String(shopId)) &&
        !ctx.disconnected.has(String(mp.shop_id))
    ).length;

    if (targetCount === 0) {
      // Tidak ada mapping valid / semua toko diputus: stok TIDAK dikirim.
      skipped++;
      lastCompletedProductId = p.id;
      continue;
    }

    // Jangan mulai produk bila kuota listing habis (agar satu produk tidak
    // diproses separuh; produk ini diproses utuh di batch berikutnya).
    if (listingsProcessed > 0 && listingsProcessed + targetCount > batchLimit) {
      hasMore = true;
      break;
    }

    lastCompletedProductId = p.id;
    const r = await pushProductToMappings(
      { id: p.id, name: p.name, stock },
      mappings,
      ctx,
      { dryRun, shopId }
    );
    synced += r.synced;
    failed += r.failed;
    listingsProcessed += r.attempted;
    results.push(...r.results);
  }

  // Produk tanpa mapping: hanya dilaporkan pada batch pertama, tidak dikirimi.
  let unlinked_count = 0;
  let unlinked_products = [];
  if (opts.includeUnlinked && cursor == null) {
    const u = await loadUnlinkedProducts(20);
    unlinked_count = u.count;
    unlinked_products = u.sample;
  }

  return {
    shop_id: shopId || "all",
    synced, failed, skipped,
    listings_processed: listingsProcessed,
    unlinked_count,
    unlinked_products,
    hasMore,
    next_cursor: hasMore ? lastCompletedProductId : null,
    dry_run: dryRun,
    results,
  };
}

// Stock sync SATU produk + SATU shop (dipakai untuk test/verifikasi manual).
// Kirim products.stock ke shopee_item_id milik shop tersebut saja.
export async function syncStockOne(productId, shopId) {
  if (stockPushDisabled()) return { ok: false, error: "push stok Shopee dimatikan (SHOPEE_STOCK_PUSH=0)" };
  const accounts = await loadAccounts();
  const acc = accounts.find((a) => a.shop_id === String(shopId));
  if (!acc || !acc.partner_id) return { ok: false, error: "akun Shopee tidak tersedia" };

  const { rows: prods } = await pool.query("SELECT id, name, stock FROM products WHERE id = $1 LIMIT 1", [productId]);
  if (!prods.length) return { ok: false, error: "produk tidak ditemukan" };

  const maps = await loadProductMappings(productId);
  const mp = maps.find((m) => String(m.shop_id) === String(shopId) && m.shopee_item_id != null && (Number(m.isi) || 1) === 1);
  if (!mp) return { ok: false, error: "belum ada mapping Shopee" };

  const shopeeItemId = mp.shopee_item_id;
  const stock = Math.max(0, Math.floor(Number(prods[0].stock)));

  const { access_token, refresh_token } = await ensureToken(acc);
  if (!access_token) return { ok: false, error: "access_token Shopee tidak tersedia" };

  let r = await updateStockOne(acc, access_token, shopeeItemId, stock);
  if (!r.ok && refresh_token && isAuthError(r.error)) {
    const rr = await refreshToken(acc, acc.shop_id, refresh_token);
    if (rr.access_token) r = await updateStockOne(acc, rr.access_token, shopeeItemId, stock);
  }

  return {
    ok: r.ok,
    error: r.error,
    product_id: Number(productId),
    product_name: prods[0].name,
    shop_id: String(shopId),
    shopee_item_id: shopeeItemId,
    stock,
  };
}

async function getModelList(acc, accessToken, itemId) {
  const ts = Math.floor(Date.now() / 1000);
  const path = "/api/v2/product/get_model_list";
  const sign = await signShopee(acc.partner_id, acc.partner_key, path, ts, accessToken, acc.shop_id);
  const p = new URLSearchParams({ partner_id: acc.partner_id, timestamp: String(ts), sign, shop_id: acc.shop_id, access_token: accessToken, item_id: String(itemId) });
  const { body } = await fetchJson(`${SHOPEE_API_URL}${path}?${p}`, { method: "GET" });
  if (body.error) return { error: String(body.error || body.message || "shopee_error"), models: [] };
  return { error: null, models: (body.response && body.response.model) || [] };
}

async function getItemBaseInfo(acc, accessToken, itemId) {
  const ts = Math.floor(Date.now() / 1000);
  const path = "/api/v2/product/get_item_base_info";
  const sign = await signShopee(acc.partner_id, acc.partner_key, path, ts, accessToken, acc.shop_id);
  const p = new URLSearchParams({ partner_id: acc.partner_id, timestamp: String(ts), sign, shop_id: acc.shop_id, access_token: accessToken, item_id_list: String(itemId) });
  const { body } = await fetchJson(`${SHOPEE_API_URL}${path}?${p}`, { method: "GET" });
  if (body.error) return { error: String(body.error || body.message || "shopee_error"), item: null };
  const item = (body.response && body.response.item_list && body.response.item_list[0]) || null;
  return { error: null, item };
}

// Ambil lokasi seller_stock (location_id) dari stock_info_v2; fallback "".
function sellerLocations(stockInfo) {
  const seller = (stockInfo && Array.isArray(stockInfo.seller_stock) && stockInfo.seller_stock) || [];
  if (seller.length) {
    const locs = seller.map((s) => s.location_id || "").filter(Boolean);
    if (locs.length) return locs;
  }
  return [""];
}

async function updateStockOne(acc, accessToken, itemId, qtyAfter) {
  const stock = Math.max(0, Math.floor(Number(qtyAfter)));

  // Shopee sekarang wajib pakai seller_stock (dengan location_id) untuk 1-tier
  // maupun 2-tier (variasi). normal_stock sudah tidak diterima.
  // Item tanpa variasi bisa membuat get_model_list mengembalikan error (bukan
  // daftar model kosong) — jangan langsung gagal, fallback ke model_id 0.
  const ml = await getModelList(acc, accessToken, itemId);
  const models = ml.error ? [] : (ml.models || []);

  let stockList;
  if (models.length > 0) {
    stockList = models.map((m) => {
      const locs = sellerLocations(m.stock_info_v2);
      return { model_id: Number(m.model_id), seller_stock: locs.map((location_id) => ({ stock, location_id })) };
    });
  } else {
    const info = await getItemBaseInfo(acc, accessToken, itemId);
    if (info.error) return { ok: false, error: info.error };
    const locs = sellerLocations(info.item && info.item.stock_info_v2);
    stockList = [{ model_id: 0, seller_stock: locs.map((location_id) => ({ stock, location_id })) }];
  }

  const ts = Math.floor(Date.now() / 1000);
  const path = "/api/v2/product/update_stock";
  const sign = await signShopee(acc.partner_id, acc.partner_key, path, ts, accessToken, acc.shop_id);
  const auth = new URLSearchParams({ partner_id: acc.partner_id, timestamp: String(ts), sign, shop_id: acc.shop_id, access_token: accessToken });
  const { res, body } = await fetchJson(`${SHOPEE_API_URL}${path}?${auth}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ item_id: Number(itemId), stock_list: stockList }),
  });
  if (!res.ok) return { ok: false, error: "HTTP " + res.status };
  if (body.error) return { ok: false, error: String(body.error || body.message || "shopee_error") };
  const failures = body.response && Array.isArray(body.response.failure_list) ? body.response.failure_list : [];
  if (failures.length > 0) {
    const reason = (failures[0] && failures[0].failed_reason) || "failed";
    return { ok: false, error: "failure_list: " + reason };
  }
  return { ok: true, error: null };
}

// Price sync: harga per channel (product_prices) → update_price Shopee.
export async function syncPrice(shopId) {
  const accounts = await loadAccounts();
  const channelByShop = { "724153261": "shopee:724153261", "1214362884": "shopee:1214362884" };
  const targets = shopId ? accounts.filter((a) => a.shop_id === String(shopId)) : accounts;
  let synced = 0, failed = 0, skipped = 0;
  for (const acc of targets) {
    const channel = channelByShop[acc.shop_id];
    if (!channel) continue;
    const { access_token, refresh_token } = await ensureToken(acc);
    if (!access_token) { failed++; continue; }
    let token = access_token;
    // Mapping WAJIB milik toko yang sama dengan channel harga: harga Shopee 1
    // tidak boleh dikirim ke listing Shopee 2 (dan sebaliknya).
    const { rows } = await pool.query(
      `SELECT pp.product_id, pp.price, pm.shopee_item_id
       FROM product_prices pp
       JOIN product_shopee_mapping pm ON pm.product_id = pp.product_id AND pm.shop_id = $2
       WHERE pp.channel = $1 AND pm.shopee_item_id IS NOT NULL AND pp.price IS NOT NULL AND pm.isi = 1
       ORDER BY pp.product_id LIMIT 200`,
      [channel, String(acc.shop_id)]
    );
    for (const r of rows) {
      let res = await updatePriceOne(acc, token, r.shopee_item_id, r.price);
      if (!res.ok && !res.skipped && refresh_token) {
        const rr = await refreshToken(acc, acc.shop_id, refresh_token);
        if (rr.access_token) {
          token = rr.access_token;
          res = await updatePriceOne(acc, token, r.shopee_item_id, r.price);
        }
      }
      if (res.ok) synced++; else if (res.skipped) skipped++; else failed++;
    }
  }
  return { synced, failed, skipped };
}

async function updatePriceOne(acc, accessToken, itemId, price) {
  // Item 2-tier (variasi) wajib kirim model_id per model; 1-tier cukup original_price.
  const ml = await getModelList(acc, accessToken, itemId);
  if (ml.error) return { ok: false, error: ml.error };

  // product_prices hanya menyimpan SATU harga per channel. Listing yang harga
  // variasinya berbeda-beda tidak boleh diratakan diam-diam → dilewati.
  if (ml.models.length > 1) {
    const distinct = new Set(ml.models.map((m) => Number(m.price_info && m.price_info[0] && m.price_info[0].original_price)));
    if (distinct.size > 1) return { ok: false, skipped: true, error: "harga variasi berbeda, tidak diratakan" };
  }

  const n = Number(price);
  const priceList = ml.models.length > 0
    ? ml.models.map((m) => ({ model_id: Number(m.model_id), original_price: n }))
    : [{ original_price: n }];

  const ts = Math.floor(Date.now() / 1000);
  const path = "/api/v2/product/update_price";
  const sign = await signShopee(acc.partner_id, acc.partner_key, path, ts, accessToken, acc.shop_id);
  const p = new URLSearchParams({ partner_id: acc.partner_id, timestamp: String(ts), sign, shop_id: acc.shop_id, access_token: accessToken });
  const { res, body } = await fetchJson(`${SHOPEE_API_URL}${path}?${p}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ item_id: Number(itemId), price_list: priceList }),
  });
  if (!res.ok) return { ok: false, error: "HTTP " + res.status };
  if (body.error) return { ok: false, error: String(body.error || "shopee_error") };
  if (body.response && Array.isArray(body.response.failure_list) && body.response.failure_list.length > 0) {
    const reason = (body.response.failure_list[0] && body.response.failure_list[0].failed_reason) || "failed";
    return { ok: false, error: "failure_list: " + reason };
  }
  return { ok: true, error: null };
}

// Price sync SATU produk + SATU channel Shopee (dipanggil setelah Simpan harga).
// Tidak menyentuh produk lain dan tidak sync seluruh product_prices.
export async function syncPriceOne(productId, channel) {
  const channelByShop = { "shopee:724153261": "724153261", "shopee:1214362884": "1214362884" };
  const shopId = channelByShop[channel];
  if (!shopId) return { ok: false, skipped: true, error: "channel bukan Shopee" };

  if ((await loadDisconnectedShopIds()).has(shopId)) return { ok: false, skipped: true, error: "toko Shopee disconnected" };
  const accounts = await loadAccounts();
  const acc = accounts.find((a) => a.shop_id === shopId);
  if (!acc || !acc.partner_id) return { ok: false, error: "akun Shopee tidak tersedia" };

  const { rows: maps } = await pool.query(
    "SELECT shopee_item_id FROM product_shopee_mapping WHERE product_id = $1 AND shop_id = $2 AND isi = 1 LIMIT 1",
    [productId, shopId]
  );
  if (!maps.length || maps[0].shopee_item_id == null) return { ok: false, error: "belum ada mapping Shopee" };

  const { rows: prices } = await pool.query(
    "SELECT price FROM product_prices WHERE product_id = $1 AND channel = $2 LIMIT 1",
    [productId, channel]
  );
  if (!prices.length || prices[0].price == null) return { ok: false, error: "harga tidak ditemukan" };
  const price = Number(prices[0].price);

  const { access_token, refresh_token } = await ensureToken(acc);
  if (!access_token) return { ok: false, error: "access_token Shopee tidak tersedia" };

  let r = await updatePriceOne(acc, access_token, maps[0].shopee_item_id, price);
  if (!r.ok && !r.skipped && refresh_token) {
    const rr = await refreshToken(acc, acc.shop_id, refresh_token);
    if (rr.access_token) r = await updatePriceOne(acc, rr.access_token, maps[0].shopee_item_id, price);
  }
  return { ok: r.ok, skipped: !!r.skipped, error: r.ok ? null : r.error };
}

// ============================================================
// PENGIRIMAN, RESI & LABEL RESMI (AWB) SHOPEE
// Sama dengan "Atur Pengiriman" + "Cetak Label" di Seller Centre, lewat API:
//   1) order/get_order_detail      -> kurir (shipping_carrier) + package_number
//   2) logistics/get_tracking_number -> resi; kosong = pengiriman belum diatur
//   3) logistics/get_shipping_parameter + ship_order (pickup / dropoff /
//      non-integrated) -> mengatur pengiriman; resi terbit dari kurir
//   4) logistics/create_shipping_document -> get_shipping_document_result
//      (READY) -> download_shipping_document = PDF label resi
// SHOPEE_SHIP_PUSH=0 mematikan langkah 3 (mengatur pengiriman). Langkah lain
// hanya membaca / membuat dokumen untuk pesanan yang sudah diatur.
// SHOPEE_SHIP_METHOD=dropoff memilih dropoff bila Shopee menawarkan pickup & dropoff.
// ============================================================
function shipmentPushDisabled() {
  return String(process.env.SHOPEE_SHIP_PUSH || "1") === "0";
}

const LABEL_POLL_MS = process.env.SHOPEE_LABEL_POLL_MS != null ? Number(process.env.SHOPEE_LABEL_POLL_MS) : 1500;

async function fetchRaw(url, options = {}) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const contentType = String((res.headers && res.headers.get && res.headers.get("content-type")) || "");
    const buf = Buffer.from(await res.arrayBuffer());
    let json = null;
    if (contentType.includes("json") || buf.subarray(0, 1).toString() === "{") {
      try { json = JSON.parse(buf.toString("utf8")); } catch { json = null; }
    }
    return { res, contentType, buf, json };
  } finally {
    clearTimeout(t);
  }
}

// Panggilan API level toko: tanda tangan + token; sekali refresh token bila error auth.
// ctx = { token, refresh_token } (token diperbarui di tempat bila di-refresh).
async function shopRequest(acc, ctx, method, path, { query = {}, body = null, raw = false } = {}) {
  let out = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ts = Math.floor(Date.now() / 1000);
    const sign = await signShopee(acc.partner_id, acc.partner_key, path, ts, ctx.token, acc.shop_id);
    const p = new URLSearchParams({
      partner_id: acc.partner_id, timestamp: String(ts), sign,
      shop_id: acc.shop_id, access_token: ctx.token, ...query,
    });
    const url = `${SHOPEE_API_URL}${path}?${p}`;
    const opts = method === "POST"
      ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) }
      : {};
    if (raw) {
      out = await fetchRaw(url, opts);
    } else {
      const r = await fetchJson(url, opts);
      out = { res: r.res, json: r.body || {} };
    }
    const j = out.json || {};
    if (j.error && attempt === 0 && ctx.refresh_token && isAuthError(String(j.error) + " " + (j.message || ""))) {
      const rr = await refreshToken(acc, acc.shop_id, ctx.refresh_token);
      if (rr.access_token) { ctx.token = rr.access_token; continue; }
    }
    return out;
  }
  return out;
}

function apiError(out, fallback) {
  const j = (out && out.json) || {};
  if (j.error) return { error: String(j.error), message: j.message || "" };
  if (out && out.res && !out.res.ok) return { error: "HTTP " + out.res.status, message: fallback || "" };
  return null;
}

// Rincian pendapatan & potongan satu pesanan (get_escrow_detail). HANYA BACA.
// Dipakai workers/shopee-escrow.mjs untuk tabel shopee_escrow (laporan laba).
// Daftar pesanan langsung dari Shopee (HANYA BACA) untuk laporan laba periode lama.
export async function listConnectedShopIds() {
  return (await loadAccounts()).map((a) => String(a.shop_id));
}
export async function listOrderSns(shopId, timeFrom, timeTo) {
  const sc = await shopContext(shopId);
  if (sc.error) return { ok: false, error: sc.error, list: [] };
  const list = [];
  let cursor = "";
  for (let i = 0; i < 200; i++) {
    const out = await shopRequest(sc.acc, sc.ctx, "GET", "/api/v2/order/get_order_list", {
      query: { time_range_field: "create_time", time_from: String(timeFrom), time_to: String(timeTo),
               page_size: "100", cursor, response_optional_fields: "order_status" },
    });
    const err = apiError(out);
    if (err) return { ok: false, ...err, list };
    const r = out.json.response || {};
    for (const o of r.order_list || []) list.push({ order_sn: o.order_sn, order_status: o.order_status });
    if (!r.more) break;
    cursor = r.next_cursor || "";
  }
  return { ok: true, list };
}

export async function getEscrowDetail(shopId, orderSn) {
  if (!shopId || !orderSn) return { ok: false, error: "order_sn/toko tidak tersedia" };
  const sc = await shopContext(shopId);
  if (sc.error) return { ok: false, error: sc.error };
  const out = await shopRequest(sc.acc, sc.ctx, "GET", "/api/v2/payment/get_escrow_detail", {
    query: { order_sn: String(orderSn) },
  });
  const err = apiError(out);
  if (err) return { ok: false, ...err };
  return { ok: true, response: out.json.response || {} };
}

async function shopContext(shopId) {
  const accounts = await loadAccounts();
  const acc = accounts.find((a) => a.shop_id === String(shopId));
  if (!acc || !acc.partner_id) return { error: "toko Shopee disconnected / akun tidak tersedia" };
  const { access_token, refresh_token } = await ensureToken(acc);
  if (!access_token) return { error: "token Shopee tidak tersedia" };
  return { acc, ctx: { token: access_token, refresh_token } };
}

async function shopeeOrderShipInfo(acc, ctx, orderSn) {
  const out = await shopRequest(acc, ctx, "GET", "/api/v2/order/get_order_detail", {
    query: { order_sn_list: String(orderSn), response_optional_fields: "shipping_carrier,package_list" },
  });
  const err = apiError(out);
  if (err) return err;
  const list = (out.json.response && out.json.response.order_list) || [];
  const o = list[0];
  if (!o) return { error: "order_not_found", message: "Pesanan tidak ditemukan di Shopee" };
  const pkgs = Array.isArray(o.package_list) ? o.package_list : [];
  const pkg = pkgs[0] || {};
  // package_number HANYA untuk pesanan yang dipecah (split, >1 paket). Untuk pesanan
  // utuh Shopee menolak: "Please don't request with package_number for this unsplit order."
  const split = pkgs.length > 1 || o.split_up === true;
  return {
    error: null,
    order_status: o.order_status || "",
    carrier: o.shipping_carrier || pkg.shipping_carrier || "",
    package_number: split ? (pkg.package_number || "") : "",
  };
}

async function shopeeTrackingNumber(acc, ctx, orderSn, packageNumber) {
  const query = { order_sn: String(orderSn) };
  if (packageNumber) query.package_number = String(packageNumber);
  const out = await shopRequest(acc, ctx, "GET", "/api/v2/logistics/get_tracking_number", { query });
  const err = apiError(out);
  if (err) return { ...err, tracking_number: "" };
  return { error: null, tracking_number: String((out.json.response && out.json.response.tracking_number) || "") };
}

// Susun payload ship_order dari jawaban get_shipping_parameter.
export function buildShipOrderPayload(resp, resi, opts = {}) {
  const needed = (resp && resp.info_needed) || {};
  const preferDropoff = String(opts.method || process.env.SHOPEE_SHIP_METHOD || "").toLowerCase() === "dropoff";
  const hasPickup = needed.pickup != null;
  const hasDropoff = needed.dropoff != null;
  if (needed.non_integrated != null) {
    if (!resi) return { error: "resi wajib untuk channel non-integrated (kurir sendiri)" };
    return { payload: { non_integrated: { tracking_number: resi } } };
  }
  const useDropoff = hasDropoff && (!hasPickup || preferDropoff);
  if (hasPickup && !useDropoff) {
    const pickup = resp.pickup || {};
    const list = Array.isArray(pickup.address_list) ? pickup.address_list : [];
    const addr = list.find((a) => Array.isArray(a.address_flag) && a.address_flag.includes("pickup_address"))
      || list.find((a) => Array.isArray(a.address_flag) && a.address_flag.includes("default_address"))
      || list[0];
    if (!addr || addr.address_id == null) return { error: "tidak ada alamat pickup di Shopee", needs_manual: true };
    const slots = Array.isArray(addr.time_slot_list) && addr.time_slot_list.length
      ? addr.time_slot_list
      : (Array.isArray(pickup.time_slot_list) ? pickup.time_slot_list : []);
    const slot = slots[0] || {};
    const p = { address_id: addr.address_id };
    if (slot.pickup_time_id) p.pickup_time_id = String(slot.pickup_time_id);
    return { payload: { pickup: p }, method: "pickup" };
  }
  if (useDropoff) {
    const req = Array.isArray(needed.dropoff) ? needed.dropoff : [];
    const d = {};
    if (req.includes("branch_id")) {
      const branches = (resp.dropoff && Array.isArray(resp.dropoff.branch_list)) ? resp.dropoff.branch_list : [];
      if (!branches[0] || branches[0].branch_id == null) return { error: "cabang dropoff tidak tersedia", needs_manual: true };
      d.branch_id = branches[0].branch_id;
    }
    if (req.includes("sender_real_name")) d.sender_real_name = process.env.SHOPEE_SENDER_NAME || "Juwita Fresh & Frozen";
    if (req.includes("tracking_no")) {
      if (!resi) return { error: "resi wajib untuk dropoff channel ini", needs_manual: true };
      d.tracking_no = resi;
    }
    return { payload: { dropoff: d }, method: "dropoff" };
  }
  return { error: "info_needed tidak dikenali", needs_manual: true };
}

// Atur pengiriman (ship_order). Tidak dipanggil bila resi sudah ada.
async function arrangeShipment(acc, ctx, orderSn, resi, packageNumber) {
  const query = { order_sn: String(orderSn) };
  if (packageNumber) query.package_number = String(packageNumber);
  const par = await shopRequest(acc, ctx, "GET", "/api/v2/logistics/get_shipping_parameter", { query });
  const perr = apiError(par);
  if (perr) return { ok: false, ...perr };
  const built = buildShipOrderPayload(par.json.response || {}, resi);
  if (built.error) return { ok: false, error: built.error, needs_manual: !!built.needs_manual };
  const body = { order_sn: String(orderSn), ...built.payload };
  if (packageNumber) body.package_number = String(packageNumber);
  const ship = await shopRequest(acc, ctx, "POST", "/api/v2/logistics/ship_order", { body });
  const serr = apiError(ship);
  if (serr) return { ok: false, ...serr };
  return { ok: true, method: built.method || "non_integrated" };
}

// Push pengiriman order Shopee (dipanggil setelah aksi 'Kirim' di Gudang).
// Gagal push TIDAK membatalkan status 'Dikirim' lokal. Bila resi sudah ada
// (pengiriman sudah diatur, mis. lewat cetak label), tidak mengatur ulang.
export async function pushShipment(shopId, orderSn, resi) {
  if (!shopId || !orderSn) return { ok: false, error: "order_sn/toko tidak tersedia" };
  const sc = await shopContext(shopId);
  if (sc.error) return { ok: false, error: sc.error };
  const { acc, ctx } = sc;
  const info = await shopeeOrderShipInfo(acc, ctx, orderSn);
  const pkg = info.error ? "" : info.package_number;
  const trk = await shopeeTrackingNumber(acc, ctx, orderSn, pkg);
  if (trk.tracking_number) {
    return { ok: true, already: true, tracking_number: trk.tracking_number, carrier: info.carrier || "" };
  }
  if (shipmentPushDisabled()) {
    return { ok: false, error: "push pengiriman ke Shopee dimatikan (SHOPEE_SHIP_PUSH=0)" };
  }
  const ar = await arrangeShipment(acc, ctx, orderSn, resi, pkg);
  if (!ar.ok) return ar;
  const after = await shopeeTrackingNumber(acc, ctx, orderSn, pkg);
  return { ok: true, method: ar.method, tracking_number: after.tracking_number || "", carrier: info.carrier || "" };
}

// Kurir instan/sameday: mengatur pengiriman = driver langsung dipanggil.
export function isInstantCarrier(name) {
  return /instant|sameday|same day|gosend|go-send|grab|prioritas/i.test(String(name || ""));
}

// Pastikan pesanan punya resi: baca resi; bila kosong dan opts.arrange, atur
// pengiriman (ship_order) lalu tunggu resi terbit.
// opts.noInstant: jangan atur pengiriman untuk kurir instan (driver dipanggil nanti).
async function ensureTracking(acc, ctx, orderSn, opts = {}) {
  const tries = opts.tries != null ? opts.tries : 6;
  const info = await shopeeOrderShipInfo(acc, ctx, orderSn);
  if (info.error) return { ok: false, error: info.error, message: info.message, step: "detail_pesanan" };
  const pkg = info.package_number;
  if (["CANCELLED", "IN_CANCEL", "UNPAID", "TO_RETURN"].includes(info.order_status)) {
    return { ok: false, error: "status_pesanan", message: `Status pesanan di Shopee: ${info.order_status}`, step: "detail_pesanan", carrier: info.carrier };
  }

  let arranged = false;
  let trk = await shopeeTrackingNumber(acc, ctx, orderSn, pkg);
  if (!trk.tracking_number) {
    if (!opts.arrange) {
      return { ok: false, error: "belum_diatur", message: "Pengiriman belum diatur di Shopee", carrier: info.carrier, step: "resi" };
    }
    if (shipmentPushDisabled()) {
      return { ok: false, error: "push pengiriman ke Shopee dimatikan (SHOPEE_SHIP_PUSH=0)", step: "atur_pengiriman" };
    }
    if (opts.noInstant && info.order_status === "READY_TO_SHIP" && isInstantCarrier(info.carrier)) {
      return {
        ok: false, error: "kurir_instan", carrier: info.carrier, step: "atur_pengiriman",
        message: `Kurir instan (${info.carrier}): driver dipanggil saat "Mulai Packing & Cetak Resi".`,
      };
    }
    if (info.order_status === "READY_TO_SHIP") {
      const ar = await arrangeShipment(acc, ctx, orderSn, opts.resi || "", pkg);
      if (!ar.ok) return { ...ar, carrier: info.carrier, step: "atur_pengiriman" };
      arranged = true;
    }
    for (let i = 0; i < tries && !trk.tracking_number; i++) {
      if (LABEL_POLL_MS > 0) await sleep(LABEL_POLL_MS);
      trk = await shopeeTrackingNumber(acc, ctx, orderSn, pkg);
    }
    if (!trk.tracking_number) {
      return {
        ok: false, error: "resi_belum_terbit", arranged, carrier: info.carrier, step: "resi",
        message: "Pengiriman sudah diatur, tetapi resi belum terbit dari kurir. Coba lagi 1-2 menit.",
      };
    }
  }
  return { ok: true, tracking_number: trk.tracking_number, carrier: info.carrier, arranged, package_number: pkg };
}

// Ambil / atur resi saja (tanpa unduh label). Dipakai otomatis saat "Selesai Ambil".
export async function getShopeeResi(shopId, orderSn, opts = {}) {
  if (!shopId || !orderSn) return { ok: false, error: "order_sn/toko tidak tersedia" };
  const sc = await shopContext(shopId);
  if (sc.error) return { ok: false, error: sc.error, step: "akun" };
  const r = await ensureTracking(sc.acc, sc.ctx, orderSn, opts);
  delete r.package_number;
  return r;
}

// Kode pickup Shopee (mis. "4WEQ", tampil di samping No. Pesanan di Seller Centre;
// dipakai kurir instan saat ambil paket). Hanya membaca: get_tracking_number
// dengan response_optional_fields=pickup_code. Kosong bila Shopee tidak memberi.
export async function getShopeePickupCode(shopId, orderSn) {
  if (!shopId || !orderSn) return { ok: false, error: "order_sn/toko tidak tersedia" };
  const sc = await shopContext(shopId);
  if (sc.error) return { ok: false, error: sc.error };
  const out = await shopRequest(sc.acc, sc.ctx, "GET", "/api/v2/logistics/get_tracking_number", {
    query: { order_sn: String(orderSn), response_optional_fields: "pickup_code" },
  });
  const err = apiError(out);
  if (err) return { ok: false, ...err };
  const r = out.json.response || {};
  return { ok: true, pickup_code: String(r.pickup_code || ""), tracking_number: String(r.tracking_number || "") };
}

// Ambil label resi resmi (PDF) untuk satu pesanan Shopee.
// opts.arrange=true: bila pengiriman belum diatur, atur dulu (ship_order) lalu
// tunggu resi terbit. Mengembalikan { ok, pdf, tracking_number, carrier, arranged }.
export async function getShopeeShippingLabel(shopId, orderSn, opts = {}) {
  if (!shopId || !orderSn) return { ok: false, error: "order_sn/toko tidak tersedia" };
  const sc = await shopContext(shopId);
  if (sc.error) return { ok: false, error: sc.error, step: "akun" };
  const { acc, ctx } = sc;
  const tries = opts.tries != null ? opts.tries : 6;
  const et = await ensureTracking(acc, ctx, orderSn, opts);
  if (!et.ok) return et;
  const tracking = et.tracking_number;
  const pkg = et.package_number;
  const arranged = et.arranged;
  const info = { carrier: et.carrier };
  const orderRef = { order_sn: String(orderSn) };
  if (pkg) orderRef.package_number = String(pkg);

  // Jenis dokumen yang disarankan Shopee (umumnya THERMAL_AIR_WAYBILL).
  let docType = "THERMAL_AIR_WAYBILL";
  const par = await shopRequest(acc, ctx, "POST", "/api/v2/logistics/get_shipping_document_parameter", {
    body: { order_list: [orderRef] },
  });
  const parRes = !apiError(par) && par.json.response && Array.isArray(par.json.response.result_list) ? par.json.response.result_list[0] : null;
  // Printer toko = thermal 100x150 mm. Shopee kadang MENYARANKAN NORMAL_AIR_WAYBILL (A4,
  // label kecil di pojok -> tercetak terpotong/tidak penuh). Pilih THERMAL bila boleh.
  const selectable = parRes && Array.isArray(parRes.selectable_shipping_document_type)
    ? parRes.selectable_shipping_document_type.map(String) : [];
  const prefer = process.env.SHOPEE_LABEL_DOC_TYPE || "THERMAL_AIR_WAYBILL";
  if (selectable.includes(prefer)) docType = prefer;
  else if (parRes && parRes.suggest_shipping_document_type) docType = parRes.suggest_shipping_document_type;

  const docOrder = { ...orderRef, shipping_document_type: docType };
  const created = await shopRequest(acc, ctx, "POST", "/api/v2/logistics/create_shipping_document", {
    body: { order_list: [{ ...docOrder, tracking_number: tracking }] },
  });
  const cerr = apiError(created);
  if (cerr) return { ok: false, ...cerr, tracking_number: tracking, carrier: info.carrier, arranged, step: "buat_dokumen" };
  const cRes = created.json.response && Array.isArray(created.json.response.result_list) ? created.json.response.result_list[0] : null;
  // fail_error "sudah dibuat" tidak menghentikan: lanjut cek hasil dokumen.
  const createFail = cRes && cRes.fail_error ? { error: String(cRes.fail_error), message: cRes.fail_message || "" } : null;

  let status = "";
  let lastFail = null;
  for (let i = 0; i < Math.max(tries, 1) + 2; i++) {
    const r = await shopRequest(acc, ctx, "POST", "/api/v2/logistics/get_shipping_document_result", {
      body: { order_list: [docOrder] },
    });
    const rerr = apiError(r);
    if (rerr) { lastFail = rerr; break; }
    const row = r.json.response && Array.isArray(r.json.response.result_list) ? r.json.response.result_list[0] : null;
    status = String((row && row.status) || "");
    if (row && row.fail_error) lastFail = { error: String(row.fail_error), message: row.fail_message || "" };
    if (status === "READY" || status === "FAILED") break;
    if (LABEL_POLL_MS > 0) await sleep(LABEL_POLL_MS);
  }
  if (status !== "READY") {
    const f = lastFail || createFail || { error: "dokumen_belum_siap", message: "Label resi belum siap dari Shopee. Coba lagi sebentar." };
    return { ok: false, ...f, tracking_number: tracking, carrier: info.carrier, arranged, step: "hasil_dokumen" };
  }

  const dl = await shopRequest(acc, ctx, "POST", "/api/v2/logistics/download_shipping_document", {
    body: { shipping_document_type: docType, order_list: [orderRef] },
    raw: true,
  });
  const isPdf = dl.buf && dl.buf.subarray(0, 4).toString() === "%PDF";
  if (!isPdf) {
    const derr = apiError(dl) || { error: "bukan_pdf", message: "Shopee tidak mengirim file PDF" };
    return { ok: false, ...derr, tracking_number: tracking, carrier: info.carrier, arranged, step: "unduh_dokumen" };
  }
  return { ok: true, pdf: dl.buf, tracking_number: tracking, carrier: info.carrier, doc_type: docType, arranged };
}
