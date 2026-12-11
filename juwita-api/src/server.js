import http from "node:http";
import { pool } from "./db.js";
import { verifyPassword, hashPassword } from "./auth.js";
import { signAccessToken, verifyAccessToken } from "./jwt.js";
import { requireAuth } from "./middleware.js";
import {
  checkTableAccess,
  checkProductColumns,
  isOwnerUser,
  userHasAnyMenu,
  userHasMenu,
  shopeeActionAllowed,
  isAllowedEmployeeRole,
  isAllowedMenuToken,
  PRODUCT_READ_MENUS,
  PRODUCT_PRICE_READ_MENUS,
  SHOPEE_ACTION_MENUS,
  GENERAL_MENUS,
} from "./permissions.js";
import { connectShop, disconnectShop, pullOrders, pullProducts, syncStock, syncStockOne, syncPrice, syncPriceOne, reconcileStock, scheduleStockPush, scheduleStockReconcile, pushShipment, getShopeeShippingLabel, getShopeeResi, getShopeePickupCode, getEscrowDetail } from "./shopee.js";
import { rincianPotongan, rincianRefund } from "./shopee-potongan.js";
import { ringkasan as ringkasanHargaShopee, setMode as setModeHargaShopee, mulaiPenjadwal as mulaiHargaShopeeOtomatis } from "./harga-shopee-otomatis.js";
import { nextOrderNumber, formatOrderId, lockOrderDay } from "./order-id.js";
import { syncPosOrdersToAccounting } from "./accounting-pos.js";
import { adaUbahHarga, canKoreksi, parseKoreksiBody, planKoreksi, refundInfo } from "./pos-koreksi.js";
import { alasanPenyesuaian, stokDasarBasi, SQL_PERUBAHAN_TERAKHIR, ringkasPerubahan, parseRusakQuery, SQL_BARANG_RUSAK, POLA_RUSAK, ringkasRusak } from "./barang-rusak.js";
import { parseRiwayatQuery, sqlRiwayat, ringkasRiwayat, MAKS_BARIS } from "./akuntansi-riwayat.js";
import { externalizeProductPhoto } from "./product-photo.js";
import { blokAksiBatalShopee } from "./shopee-batal.js";
import { parseSelectCols, kolomDariDaftar } from "./data-select.js";
import { aggregateCustomers } from "./customer-name.js";
import { createPushRunner, pushCallbackUrl, pushPartnerKeys, pushShopIds, verifyPushSignature, parseOrderPush } from "./shopee-push.js";
import { cetakCatatanDiLabel } from "./label-catatan.js";
import { fetchMessages, submitPrompt, changesStatus, approveDeploy, cancelChanges, activity } from "./jffbot.js";

const PORT = Number(process.env.PORT || 3000);

const PRODUCT_COLUMNS = [
  "id", "name", "category", "price", "modal", "stock",
  "minstock", "maxstock", "supplier", "imageicon", "barcode",
  "shopee_item_id", "shopee_sku", "sku", "plu",
].join(", ");

const PRODUCT_PRICE_CHANNELS = ["pos", "shopee:724153261", "shopee:1214362884"];

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(body);
}

function parsePagination(url) {
  const u = new URL(url, "http://localhost");
  const rawLimit = Number(u.searchParams.get("limit"));
  const rawOffset = Number(u.searchParams.get("offset"));
  const limit =
    Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 5000) : 50;
  const offset =
    Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
  return { limit, offset };
}

function nonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function getClientIp(req) {
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.length > 0) {
    return xff.split(",")[0].trim();
  }
  return req.socket.remoteAddress || "";
}

// --- Rate limit login sederhana (in-memory, per IP) ---
const LOGIN_WINDOW_MS = 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const loginAttempts = new Map();

function isLoginRateLimited(ip) {
  const now = Date.now();
  let arr = loginAttempts.get(ip) || [];
  arr = arr.filter((t) => now - t < LOGIN_WINDOW_MS);
  if (arr.length >= LOGIN_MAX_ATTEMPTS) {
    loginAttempts.set(ip, arr);
    return true;
  }
  arr.push(now);
  loginAttempts.set(ip, arr);
  return false;
}

// --- Rate limit absen sederhana (in-memory, per user) ---
// Normal: maks 2 absen/hari; 10/menit cukup longgar untuk retry kamera.
const ATTENDANCE_WINDOW_MS = 60 * 1000;
const ATTENDANCE_MAX_ATTEMPTS = 10;
const attendanceAttempts = new Map();

function isAttendanceRateLimited(userId) {
  const key = String(userId || "");
  if (!key) return true;
  const now = Date.now();
  let arr = attendanceAttempts.get(key) || [];
  arr = arr.filter((t) => now - t < ATTENDANCE_WINDOW_MS);
  if (arr.length >= ATTENDANCE_MAX_ATTEMPTS) {
    attendanceAttempts.set(key, arr);
    return true;
  }
  arr.push(now);
  attendanceAttempts.set(key, arr);
  return false;
}

// --- Shopee Push (notifikasi realtime) — lihat src/shopee-push.js ---
const shopeePushRunner = createPushRunner();

function readRawBody(req, maxBytes) {
  return new Promise((resolve) => {
    let total = 0;
    const chunks = [];
    let done = false;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        if (!done) { done = true; resolve(null); req.destroy(); }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => { if (!done) { done = true; resolve(Buffer.concat(chunks).toString("utf8")); } });
    req.on("error", () => { if (!done) { done = true; resolve(null); } });
  });
}

// READY_TO_SHIP = siap diproses; PROCESSED = sudah diatur langsung di Seller Centre
// (impor tetap memotong stok untuk pesanan setelah go-live, lihat worker impor).
// + status lanjut: memicu sinkron status antrean (keluar gudang bila sudah dikirim lewat Seller Centre).
const PUSH_IMPORT_STATUSES = new Set(["READY_TO_SHIP", "PROCESSED", "SHIPPED", "TO_CONFIRM_RECEIVE", "COMPLETED", "CANCELLED", "IN_CANCEL"]);

// Isi push TIDAK dipercaya: push hanya "petunjuk" nomor pesanan. Data pesanan
// selalu diambil ulang dari API Shopee (pull --order-sn, bertanda tangan
// partner) sebelum diimpor. Jadi push palsu paling jauh memicu satu kali
// pengecekan pesanan toko Juwita sendiri. Tanda tangan push Shopee memakai
// "Live Push Partner Key" (konsol Shopee) -> isi SHOPEE_PUSH_KEY bila ada;
// cocok/tidak hanya dicatat.
const PUSH_HINT_MAX_PER_MIN = 120;
let pushHintWindow = { start: 0, n: 0 };

async function handleShopeePush(req, res) {
  const raw = await readRawBody(req, 256 * 1024);
  if (raw == null) return sendJson(res, 413, { error: "too_large" });
  const keys = [process.env.SHOPEE_PUSH_KEY, ...pushPartnerKeys()].filter(Boolean);
  const verified = verifyPushSignature(pushCallbackUrl(), raw, req.headers["authorization"], keys);
  // Jawab Shopee secepatnya (uji alamat callback butuh 2xx); proses di belakang.
  sendJson(res, 200, {});
  let body = null;
  try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
  const p = parseOrderPush(body);
  if (!p || !pushShopIds().has(p.shopId) || !/^[A-Za-z0-9]{6,32}$/.test(p.orderSn)) return;
  const now = Date.now();
  if (now - pushHintWindow.start > 60000) pushHintWindow = { start: now, n: 0 };
  const overLimit = ++pushHintWindow.n > PUSH_HINT_MAX_PER_MIN;
  const willImport = PUSH_IMPORT_STATUSES.has(p.status) && process.env.SHOPEE_PUSH_IMPORT !== "0" && !overLimit;
  // Diagnostik sementara: tanda tangan (bukan rahasia) + isi mentah, untuk mencocokkan rumus Shopee.
  if (!verified && process.env.SHOPEE_PUSH_DEBUG === "1") console.log(`shopee-push-debug auth=${String(req.headers["authorization"] || "")} url=${req.headers["host"] || ""}${req.url} raw=${JSON.stringify(raw)}`);
  console.log(`shopee-push: ${p.shopId} ${p.orderSn} ${p.status}${verified ? "" : " (ttd tidak terverifikasi)"}${willImport ? " -> impor" : ""}${overLimit ? " (batas per menit)" : ""}`);
  pool.query(
    `INSERT INTO activity_log (event_type, direction, platform, status, triggered_by, action_source, duration_ms, metadata)
     VALUES ('ORDER_PUSH','IN','shopee','success','system','shopee_push',0,$1)`,
    [JSON.stringify({ shop_id: p.shopId, order_sn: p.orderSn, status: p.status, import: willImport, verified })]
  ).catch((e) => console.error("shopee-push: activity_log gagal:", e.message));
  if (willImport) shopeePushRunner.add(p.shopId, p.orderSn);
}
// --- Baca body JSON dengan batas ukuran ---
function readJsonBody(req, maxBytes) {
  return new Promise((resolve) => {
    let total = 0;
    const chunks = [];
    let done = false;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        if (!done) {
          done = true;
          resolve({ error: "too_large" });
          req.destroy();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return resolve({ error: null, data: null });
      try {
        resolve({ error: null, data: JSON.parse(text) });
      } catch {
        resolve({ error: "invalid_json" });
      }
    });
    req.on("error", () => {
      if (!done) {
        done = true;
        resolve({ error: "invalid_json" });
      }
    });
  });
}

// --- Profil user aman (tanpa hash/credential) ---
function safeUser(row) {
  const role = String(row.role || "").toLowerCase();
  const isOwner = role === "owner" && row.status === "ACTIVE";
  return {
    id: row.id,
    auth_user_id: row.auth_user_id,
    phone: row.phone,
    email: row.email,
    name: row.full_name,
    role: row.role,
    roleLabel: row.role_label || row.role,
    menus: Array.isArray(row.menus) ? row.menus : [],
    status: row.status,
    privileges: isOwner
      ? ["manage_users", "manage_permissions", "manage_settings"]
      : [],
  };
}

async function handleHealth(res) {
  try {
    const { rows } = await pool.query("SELECT now() AS now");
    sendJson(res, 200, { status: "ok", db: "up", time: rows[0].now });
  } catch (err) {
    console.error("health check failed:", err.message);
    sendJson(res, 500, { error: "internal_error" });
  }
}

async function handleProducts(req, res) {
  const { limit, offset } = parsePagination(req.url);
  try {
    const data = await pool.query(
      `SELECT ${PRODUCT_COLUMNS} FROM products ORDER BY id LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    const count = await pool.query(
      "SELECT count(*)::int AS total FROM products"
    );
    sendJson(res, 200, {
      data: data.rows,
      pagination: { limit, offset, total: count.rows[0].total },
    });
  } catch (err) {
    console.error("products query failed:", err.message);
    sendJson(res, 500, { error: "internal_error" });
  }
}

async function handleProductPrices(req, res) {
  const { limit, offset } = parsePagination(req.url);
  try {
    const data = await pool.query(
      "SELECT id, product_id, channel, price FROM product_prices ORDER BY id LIMIT $1 OFFSET $2",
      [limit, offset]
    );
    const count = await pool.query(
      "SELECT count(*)::int AS total FROM product_prices"
    );
    sendJson(res, 200, {
      data: data.rows,
      pagination: { limit, offset, total: count.rows[0].total },
    });
  } catch (err) {
    console.error("product-prices query failed:", err.message);
    sendJson(res, 500, { error: "internal_error" });
  }
}

async function handleProductPricesPut(req, res) {
  const { error, data } = await readJsonBody(req, 256 * 1024);
  if (error === "too_large") {
    return sendJson(res, 413, { error: "payload_too_large" });
  }
  if (error || data == null) {
    return sendJson(res, 400, { error: "invalid_request" });
  }

  const rows = Array.isArray(data) ? data : [data];
  if (rows.length === 0 || rows.length > 10000) {
    return sendJson(res, 400, { error: "invalid_request" });
  }

  const seen = new Map();
  for (const r of rows) {
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      return sendJson(res, 400, { error: "invalid_request" });
    }

    const rawId = r.product_id;
    const idStr =
      typeof rawId === "number" && Number.isInteger(rawId) && rawId > 0
        ? String(rawId)
        : typeof rawId === "string" && /^[1-9]\d*$/.test(rawId.trim())
          ? rawId.trim()
          : null;
    if (idStr === null) {
      return sendJson(res, 400, { error: "invalid_product_id" });
    }

    const channel = r.channel;
    if (typeof channel !== "string" || !PRODUCT_PRICE_CHANNELS.includes(channel)) {
      return sendJson(res, 400, { error: "invalid_channel" });
    }

    const price = r.price;
    if (!Number.isInteger(price) || price < 0) {
      return sendJson(res, 400, { error: "invalid_price" });
    }

    seen.set(idStr + "|" + channel, { productId: idStr, channel, price });
  }

  const entries = [...seen.values()];
  try {
    const uniqueIds = [...new Set(entries.map((e) => e.productId))];
    const { rows: found } = await pool.query(
      "SELECT id FROM products WHERE id = ANY($1::bigint[])",
      [uniqueIds]
    );
    const foundIds = new Set(found.map((r) => String(r.id)));
    for (const id of uniqueIds) {
      if (!foundIds.has(id)) {
        return sendJson(res, 404, { error: "product_not_found" });
      }
    }

    await pool.query(
      `INSERT INTO product_prices (product_id, channel, price)
       SELECT * FROM unnest($1::bigint[], $2::text[], $3::numeric[])
       ON CONFLICT (product_id, channel)
       DO UPDATE SET price = EXCLUDED.price`,
      [
        entries.map((e) => e.productId),
        entries.map((e) => e.channel),
        entries.map((e) => e.price),
      ]
    );

    // Setelah tersimpan di VPS, langsung sinkronkan harga channel Shopee
    // (POS tidak dikirim ke Shopee). Gagal sync TIDAK membatalkan save.
    const syncResults = [];
    for (const e of entries) {
      if (e.channel === "pos") continue;
      try {
        const sr = await syncPriceOne(e.productId, e.channel);
        syncResults.push({ channel: e.channel, product_id: e.productId, ok: sr.ok, skipped: !!sr.skipped, error: sr.error || null });
      } catch (err) {
        syncResults.push({ channel: e.channel, product_id: e.productId, ok: false, error: (err && err.message) ? String(err.message).slice(0, 200) : "sync error" });
      }
    }

    return sendJson(res, 200, { ok: true, count: entries.length, sync: syncResults });
  } catch (err) {
    console.error("product-prices upsert failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

// ============================================================
// POTONGAN PLATFORM PER CHANNEL (analisis Laba Rugi per item)
// Nilai default dipakai bila tabel platform_cuts belum dibuat
// (migration 012 belum dijalankan). Nilai hanya memengaruhi
// perhitungan analisis; TIDAK mengubah harga/stok/transaksi.
// ============================================================
const PLATFORM_CUT_DEFAULTS = Object.freeze({
  pos: 0,
  "shopee:724153261": 19,
  "shopee:1214362884": 19,
});

async function handlePlatformCuts(req, res) {
  try {
    const { rows } = await pool.query(
      "SELECT channel, percent FROM platform_cuts"
    );
    // Default per channel selalu diisi lebih dulu; baris yang tersimpan
    // menimpa channel masing-masing. Channel yang belum ada di tabel TETAP
    // memakai default (from_defaults tidak diartikan "semua tersimpan").
    const data = {};
    for (const ch of PRODUCT_PRICE_CHANNELS) data[ch] = PLATFORM_CUT_DEFAULTS[ch];
    let stored = 0;
    for (const r of rows) {
      if (!PRODUCT_PRICE_CHANNELS.includes(r.channel)) continue;
      const n = Number(r.percent);
      if (!Number.isFinite(n) || n < 0 || n > 100) continue;
      data[r.channel] = n;
      stored++;
    }
    return sendJson(res, 200, { data, from_defaults: stored === 0 });
  } catch (err) {
    // Tabel belum ada (migration belum dijalankan): kembalikan default
    // agar tampilan Laba Rugi tetap berfungsi.
    if (err && err.code === "42P01") {
      return sendJson(res, 200, {
        data: { ...PLATFORM_CUT_DEFAULTS },
        from_defaults: true,
      });
    }
    console.error("platform-cuts query failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

// Potongan Shopee satu pesanan untuk Detail Transaksi (Dika 3 Des 18.33).
// Pakai tabel shopee_escrow bila sudah final; selain itu tanya Shopee langsung (HANYA BACA), cadangan = data tersimpan.
async function handleShopeePotongan(req, res, orderId) {
  try {
    const { rows } = await pool.query(
      `SELECT m.mp_order_id, m.shop_id, e.final_escrow, e.raw
         FROM marketplace_orders m LEFT JOIN shopee_escrow e ON e.order_sn = m.mp_order_id
        WHERE m.internal_order_id = $1 AND m.platform = 'shopee' LIMIT 1`, [orderId]);
    if (!rows.length) return sendJson(res, 404, { error: "bukan_pesanan_shopee" });
    const r = rows[0];
    let inc = r.raw && r.raw.order_income, final = !!r.final_escrow;
    if (!final) {
      const live = await Promise.race([
        getEscrowDetail(r.shop_id, r.mp_order_id).catch(() => null),
        new Promise((ok) => setTimeout(() => ok(null), 8000)),
      ]);
      if (live && live.ok && live.response && live.response.order_income) inc = live.response.order_income;
    }
    const data = rincianPotongan(inc, { final });
    if (!data) return sendJson(res, 404, { error: "belum_ada_data" });
    return sendJson(res, 200, { data: { ...data, order_sn: r.mp_order_id } });
  } catch (err) {
    console.error("shopee potongan failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

// Potongan Shopee banyak pesanan sekaligus untuk kolom POTONGAN SHOPEE di Rincian per Produk (Dika 3 Des 19.45).
// Dari tabel shopee_escrow (diperbarui tiap jam); pesanan yang belum ada datanya tidak dikembalikan.
async function handleShopeePotonganRingkas(req, res) {
  const { error, data } = await readJsonBody(req, 256 * 1024);
  const ids = data && Array.isArray(data.order_ids) ? data.order_ids.filter((x) => typeof x === "string").slice(0, 5000) : null;
  if (error || !ids) return sendJson(res, 400, { error: "invalid_request" });
  try {
    const { rows } = await pool.query(
      `SELECT m.internal_order_id, e.shop_id, e.final_escrow, e.items, e.raw->'order_income' AS inc
         FROM marketplace_orders m JOIN shopee_escrow e ON e.order_sn = m.mp_order_id
        WHERE m.platform = 'shopee' AND m.internal_order_id = ANY($1::text[])`, [ids]);
    const out = {};
    // Refund/pengembalian dana (Dika 3 Des 22.59): barang yang di-refund tidak dihitung di rekap.
    // refund[order] = { nilai, barang: [{ product_id, frac }] } (frac = bagian baris yang di-refund).
    const refund = {};
    const perluPeta = [];
    for (const r of rows) {
      const d = rincianPotongan(r.inc, { final: !!r.final_escrow });
      if (d) out[r.internal_order_id] = d.total_potongan;
      const rf = rincianRefund(r.items, r.inc && r.inc.seller_return_refund);
      if (rf) { refund[r.internal_order_id] = rf; rf.barang.forEach((b) => perluPeta.push([String(r.shop_id), String(b.item_id)])); }
    }
    if (perluPeta.length) {
      const { rows: peta } = await pool.query(
        `SELECT DISTINCT ON (shop_id, shopee_item_id) shop_id::text AS shop_id, shopee_item_id::text AS item_id, product_id
           FROM product_shopee_mapping
          WHERE (shop_id::text, shopee_item_id::text) IN (SELECT * FROM unnest($1::text[], $2::text[]))
          ORDER BY shop_id, shopee_item_id, product_id`, [perluPeta.map((x) => x[0]), perluPeta.map((x) => x[1])]);
      const ke = new Map(peta.map((p) => [p.shop_id + ":" + p.item_id, p.product_id]));
      for (const r of rows) {
        const rf = refund[r.internal_order_id];
        if (rf) rf.barang = rf.barang.map((b) => ({ product_id: ke.get(String(r.shop_id) + ":" + String(b.item_id)) ?? null, frac: b.frac }));
      }
    }
    return sendJson(res, 200, { data: out, refund });
  } catch (err) {
    console.error("shopee potongan ringkas failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

// Daftar Pelanggan (menu Penjualan): diringkas dari orders (Batal dibuang).
// Order Shopee memakai nama penerima di label (raw_payload.recipient_address.name).
async function handleCustomersList(req, res) {
  try {
    const { rows } = await pool.query(
      `SELECT o.orderid, o.channel, o.customer, o.total,
              COALESCE(to_char(o.order_time AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM-DD HH24:MI'), left(o.date, 16)) AS ts,
              m.raw_payload->'recipient_address'->>'name'  AS recipient_name,
              m.raw_payload->'recipient_address'->>'phone' AS phone,
              m.raw_payload->>'buyer_user_name'            AS buyer_username
         FROM orders o
         LEFT JOIN marketplace_orders m ON m.internal_order_id = o.orderid
        WHERE COALESCE(o.paystatus, '') <> 'Batal' AND COALESCE(o.wmsstatus, '') <> 'Batal'`
    );
    return sendJson(res, 200, { data: aggregateCustomers(rows) });
  } catch (err) {
    console.error("customers list failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

// Sidik jari data order (hemat kuota HP): klien menarik ini tiap 30 dtk (~100 byte)
// dan hanya mengunduh ulang SEMUA orders + order_items bila nilainya berubah.
// Tanpa migrasi: hitung baris + jumlah hash isi tiap baris (perubahan kolom apa pun ikut).
async function handleOrdersVersi(req, res) {
  try {
    const { rows } = await pool.query(
      `SELECT (SELECT count(*) FROM orders)::text AS o_n,
              (SELECT COALESCE(sum(hashtext(t::text)::bigint), 0) FROM orders t)::text AS o_h,
              (SELECT count(*) FROM order_items)::text AS i_n,
              (SELECT COALESCE(sum(hashtext(t::text)::bigint), 0) FROM order_items t)::text AS i_h`
    );
    const r = rows[0] || {};
    sendJson(res, 200, { versi: [r.o_n, r.o_h, r.i_n, r.i_h].join(".") });
  } catch (err) {
    console.error("orders-versi failed:", err.message);
    sendJson(res, 500, { error: "internal_error" });
  }
}

async function handlePlatformCutsPut(req, res) {
  const { error, data } = await readJsonBody(req, 16 * 1024);
  if (error || data == null || typeof data !== "object" || Array.isArray(data)) {
    return sendJson(res, 400, { error: "invalid_request" });
  }
  const cuts = (data.cuts && typeof data.cuts === "object" && !Array.isArray(data.cuts))
    ? data.cuts
    : data;

  const entries = [];
  for (const ch of PRODUCT_PRICE_CHANNELS) {
    const raw = cuts[ch];
    const n = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > 100) {
      return sendJson(res, 400, { error: "invalid_percent" });
    }
    entries.push({ channel: ch, percent: Math.round(n * 100) / 100 });
  }

  try {
    await pool.query(
      `INSERT INTO platform_cuts (channel, percent)
       SELECT * FROM unnest($1::text[], $2::numeric[])
       ON CONFLICT (channel)
       DO UPDATE SET percent = EXCLUDED.percent, updated_at = now()`,
      [entries.map((e) => e.channel), entries.map((e) => e.percent)]
    );
    const saved = {};
    entries.forEach((e) => { saved[e.channel] = e.percent; });
    return sendJson(res, 200, { ok: true, data: saved });
  } catch (err) {
    if (err && err.code === "42P01") {
      console.error("platform-cuts table missing:", err.message);
      return sendJson(res, 503, { error: "platform_cuts_table_missing" });
    }
    console.error("platform-cuts upsert failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

// --- Data API generik (whitelist tabel) ---
const DATA_TABLES = new Set([
  "products", "orders", "order_items", "karyawan",
  "warehouse_receiving", "warehouse_racks", "warehouse_opname",
  "stock_mutations", "attendance_records", "attendance_clock", "work_schedules",
  "app_users", "accounting_accounts", "accounting_transactions",
  "v_account_balance", "marketplace_config", "activity_log",
  "suppliers", "purchases", "purchase_items",
]);

// Kolom sensitif yang tidak boleh dibaca/ditulis via data API.
const FORBIDDEN_COLUMNS = new Set(["password_hash"]);

const TABLE_READ_COLUMNS = {
  app_users: "id, auth_user_id, phone, email, full_name, role, role_label, menus, status, created_at, updated_at",
};

// ============================================================
// OTORISASI DATA API (default-deny)
// Peta tabel/operasi/kolom ada di permissions.js. Owner = akses penuh.
// Non-owner dibatasi status ACTIVE (requireAuth) + menu + operasi + kolom.
// ============================================================
function checkMenuAccess(user, menu) {
  if (isOwnerUser(user)) return true;
  // Menu general (gudang) otomatis dimiliki semua karyawan aktif.
  if (GENERAL_MENUS.includes(menu)) return true;
  return userHasMenu(user, menu);
}

// Approve/batalkan perubahan JFFBOT: hanya owner atau role admin.
function jffbotApprover(user) {
  if (isOwnerUser(user)) return true;
  return String(user.role || "").toLowerCase() === "admin";
}

function tableName(pathname) {
  return pathname.replace(/^\/api\/data\//, "");
}

async function handleDataGet(req, res, table, user) {
  if (!DATA_TABLES.has(table)) return sendJson(res, 404, { error: "not_found" });
  const restrictedAttendancePhotos = table === "attendance_clock" && !canViewAttendancePhotos(user);
  const u = new URL(req.url, "http://localhost");
  const filters = [];
  const params = [];
  let idx = 1;
  for (const [k, v] of u.searchParams) {
    if (["order", "dir", "limit", "offset", "select"].includes(k)) continue;
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k)) continue;
    filters.push(`${k} = $${idx++}`);
    params.push(v);
  }
  const orderCol = u.searchParams.get("order");
  const orderDir = (u.searchParams.get("dir") || "asc").toLowerCase() === "desc" ? "DESC" : "ASC";
  const { limit, offset } = parsePagination(req.url);
  const where = filters.length ? ` WHERE ${filters.join(" AND ")}` : "";
  const order = orderCol && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(orderCol)
    ? ` ORDER BY ${orderCol} ${orderDir}`
    : "";
  // Foto presensi bukan data publik: pembaca tanpa izin hanya menerima
  // penanda ada/tidaknya foto, bukan isi data URL-nya.
  const readCols = restrictedAttendancePhotos
    ? `id, employee_id, employee_name, work_date, check_in_at, check_out_at,
       created_at, updated_at,
       (check_in_photo IS NOT NULL)  AS has_check_in_photo,
       (check_out_photo IS NOT NULL) AS has_check_out_photo`
    : (TABLE_READ_COLUMNS[table] || "*");
  // ?select=id,stock -> hanya kolom itu (tidak berlaku untuk foto presensi terbatas).
  const pilih = restrictedAttendancePhotos ? null : parseSelectCols(u.searchParams.get("select"), {
    forbidden: FORBIDDEN_COLUMNS,
    allowed: TABLE_READ_COLUMNS[table] ? kolomDariDaftar(TABLE_READ_COLUMNS[table]) : null,
  });
  if (pilih && pilih.error) return sendJson(res, 400, { error: pilih.error });
  try {
    const { rows } = await pool.query(
      `SELECT ${pilih || readCols} FROM ${table}${where}${order} LIMIT $${idx++} OFFSET $${idx++}`,
      [...params, limit, offset]
    );
    if (restrictedAttendancePhotos) {
      // Pertahanan berlapis: jangan pernah kirim kolom foto ke klien terbatas.
      for (const row of rows) {
        delete row.check_in_photo;
        delete row.check_out_photo;
      }
    }
    sendJson(res, 200, { data: rows });
  } catch (err) {
    // Kolom pilihan tidak ada di tabel (42703) = salah permintaan, bukan galat server.
    if (pilih && err && err.code === "42703") return sendJson(res, 400, { error: "invalid_column" });
    console.error(`data GET ${table} failed:`, err.message);
    sendJson(res, 500, { error: "internal_error" });
  }
}

// Tabel yang merujuk product_id (dipakai endpoint lepas mapping Shopee).
// Produk yang masih dirujuk TIDAK boleh dilepas mapping-nya.
const PRODUCT_DELETE_REFERENCES = [
  ["order_items", "riwayat transaksi"],
  ["purchase_items", "data pembelian"],
  ["stock_mutations", "mutasi stok"],
  ["warehouse_receiving", "penerimaan gudang"],
  ["warehouse_racks", "data rak"],
  ["activity_log", "log marketplace"],
  ["product_shopee_mapping", "mapping Shopee"],
];

async function productDeleteReferences(client, productId) {
  const refs = [];
  for (const [table, label] of PRODUCT_DELETE_REFERENCES) {
    // Nama tanpa schema agar mengikuti search_path yang sama dengan DELETE.
    const { rows } = await client.query("SELECT to_regclass($1) AS t", [table]);
    if (!rows[0] || !rows[0].t) continue;
    const found = await client.query(
      `SELECT count(*)::int AS count FROM ${table} WHERE product_id = $1`,
      [productId]
    );
    const count = Number(found.rows[0] && found.rows[0].count) || 0;
    if (count > 0) refs.push({ table, label, count });
  }
  return refs;
}

function productDeleteBlockMessage(refs) {
  return refs.map((r) => `${r.label} (${r.count})`).join(", ");
}

async function productTableExists(client, table) {
  const { rows } = await client.query("SELECT to_regclass($1) AS t", [table]);
  return !!(rows[0] && rows[0].t);
}

async function countProductRows(client, table, productId, extraWhere = "") {
  if (!(await productTableExists(client, table))) return 0;
  const { rows } = await client.query(
    `SELECT count(*)::int AS count FROM ${table} WHERE product_id = $1${extraWhere}`,
    [productId]
  );
  return Number(rows[0] && rows[0].count) || 0;
}

async function countActiveOrderItems(client, productId) {
  if (!(await productTableExists(client, "order_items"))) return 0;
  // Tanpa tabel orders, seluruh order_items dianggap aktif (aman: blokir).
  if (!(await productTableExists(client, "orders"))) {
    return countProductRows(client, "order_items", productId);
  }
  const { rows } = await client.query(
    `SELECT count(DISTINCT oi.orderid)::int AS count
       FROM order_items oi
       JOIN orders o ON o.orderid = oi.orderid
      WHERE oi.product_id = $1
        AND (
          COALESCE(o.wmsstatus, '') NOT IN ('Selesai', 'Batal')
          OR COALESCE(o.paystatus, '') NOT IN ('Lunas', 'Batal')
        )`,
    [productId]
  );
  return Number(rows[0] && rows[0].count) || 0;
}

// Audit sebelum hapus:
// - blockers: data yang masih aktif dan tidak boleh ditinggalkan.
// - plan: data turunan yang akan dihapus/dipertahankan (untuk konfirmasi UI).
async function auditProductDeletion(client, productId) {
  const blockers = [];

  const activeOrders = await countActiveOrderItems(client, productId);
  if (activeOrders > 0) {
    blockers.push({ table: "order_items", label: "pesanan aktif", count: activeOrders });
  }

  // stock_mutations TIDAK lagi menjadi blocker: mekanisme baru memakai
  // rekonsiliasi products.stock, jadi baris histori lama tidak menghalangi
  // penghapusan produk (histori tetap disimpan, tidak dihapus).

  // purchase_items.product_id masih NOT NULL + FK, jadi histori ini tidak bisa
  // dilepas tanpa mengubah skema. Blokir agar data pembelian tidak hilang.
  const purchaseItems = await countProductRows(client, "purchase_items", productId);
  if (purchaseItems > 0) {
    blockers.push({ table: "purchase_items", label: "data pembelian", count: purchaseItems });
  }

  const plan = {
    shopee_mappings: await countProductRows(client, "product_shopee_mapping", productId),
    product_prices: await countProductRows(client, "product_prices", productId),
    history: {
      order_items: await countProductRows(client, "order_items", productId),
      stock_mutations: await countProductRows(client, "stock_mutations", productId),
      activity_log: await countProductRows(client, "activity_log", productId),
      warehouse_receiving: await countProductRows(client, "warehouse_receiving", productId),
      warehouse_racks: await countProductRows(client, "warehouse_racks", productId),
    },
  };

  return { blockers, plan, pending_stock_sync: 0 };
}

async function deleteProductTransactional(req, res, u) {
  const id = u.searchParams.get("id");
  if (!/^[1-9]\d*$/.test(id || "")) {
    return sendJson(res, 400, { error: "invalid_product_id" });
  }
  const confirmed = ["1", "true", "yes"].includes(
    String(u.searchParams.get("confirm") || "").toLowerCase()
  );
  // Parameter "mode=local" dipertahankan agar klien lama tetap kompatibel;
  // sekarang tidak ada antrean yang perlu dibatalkan dan tidak ada request
  // ke Shopee pada jalur hapus.
  const localOnly = String(u.searchParams.get("mode") || "").toLowerCase() === "local";
  let client = null;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const { rows: existing } = await client.query(
      "SELECT id, name, coalesce(sku, '') AS sku FROM products WHERE id = $1 FOR UPDATE",
      [id]
    );
    if (existing.length === 0) {
      await client.query("ROLLBACK");
      return sendJson(res, 404, { error: "product_not_found" });
    }
    const product = existing[0];
    const { blockers, plan } = await auditProductDeletion(client, id);
    // Semua blocker yang tersisa adalah data bisnis aktif (pesanan aktif,
    // purchase_items). Antrean sinkronisasi Shopee lama tidak memblokir.
    if (blockers.length > 0) {
      await client.query("ROLLBACK");
      return sendJson(res, 409, {
        error: "product_in_use",
        message: "Produk tidak dapat dihapus karena masih terhubung dengan: " + productDeleteBlockMessage(blockers) + ".",
        references: blockers,
      });
    }

    // Tahap pratinjau: belum ada data yang diubah. UI wajib menampilkan
    // konfirmasi sebelum memanggil ulang dengan ?confirm=1.
    if (!confirmed) {
      await client.query("ROLLBACK");
      return sendJson(res, 409, {
        error: "confirmation_required",
        message: "Konfirmasi diperlukan untuk menghapus produk secara permanen.",
        product: { id: Number(product.id), name: product.name, sku: product.sku || "" },
        plan,
        local_delete_available: false,
        pending_stock_sync: 0,
      });
    }

    // Tidak ada antrean sinkronisasi yang perlu dibatalkan. Baris histori
    // stock_mutations tetap disimpan apa adanya (tidak dihapus).
    const cancelledMutations = 0;

    // Historis: pertahankan baris, lepas product_id bila kolomnya nullable.
    // order_items/activity_log/warehouse_receiving menyimpan snapshot nama
    // (activity_log juga SKU) sehingga laporan lama tetap terbaca.
    const cleared = {};
    if (await productTableExists(client, "order_items")) {
      const r = await client.query(
        `UPDATE order_items
            SET product_id = NULL,
                product_name = COALESCE(NULLIF(btrim(product_name), ''), $2)
          WHERE product_id = $1`,
        [id, product.name]
      );
      cleared.order_items = Number(r.rowCount) || 0;
    }
    if (await productTableExists(client, "activity_log")) {
      const r = await client.query(
        `UPDATE activity_log
            SET product_id = NULL,
                product_name = COALESCE(NULLIF(btrim(product_name), ''), $2),
                product_sku = COALESCE(NULLIF(btrim(product_sku), ''), $3)
          WHERE product_id = $1`,
        [id, product.name, product.sku || null]
      );
      cleared.activity_log = Number(r.rowCount) || 0;
    }
    if (await productTableExists(client, "warehouse_receiving")) {
      const r = await client.query(
        `UPDATE warehouse_receiving
            SET product_id = NULL,
                product_name = COALESCE(NULLIF(btrim(product_name), ''), $2)
          WHERE product_id = $1`,
        [id, product.name]
      );
      cleared.warehouse_receiving = Number(r.rowCount) || 0;
    }
    if (await productTableExists(client, "warehouse_racks")) {
      // Rak menyimpan penempatan saat ini (bukan histori); kosongkan agar
      // tampilan gudang tidak menunjuk produk yang sudah tidak ada.
      const r = await client.query(
        "UPDATE warehouse_racks SET product_id = NULL, filled = 0 WHERE product_id = $1",
        [id]
      );
      cleared.warehouse_racks = Number(r.rowCount) || 0;
    }

    // stock_mutations.product_id masih NOT NULL. Baris histori tidak dihapus;
    // snapshot nama/SKU diisi agar tetap terbaca setelah produk hilang.
    if (await productTableExists(client, "stock_mutations")) {
      await client.query(
        `UPDATE stock_mutations
            SET product_name = COALESCE(NULLIF(btrim(product_name), ''), $2),
                shopee_sku = COALESCE(NULLIF(btrim(shopee_sku), ''), $3)
          WHERE product_id = $1`,
        [id, product.name, product.sku || null]
      );
    }

    // Harga channel saat ini bukan histori; hapus eksplisit agar tidak
    // bergantung pada ON DELETE CASCADE.
    let removedPrices = 0;
    if (await productTableExists(client, "product_prices")) {
      const r = await client.query(
        "DELETE FROM product_prices WHERE product_id = $1",
        [id]
      );
      removedPrices = Number(r.rowCount) || 0;
    }

    // Mapping Shopee hanya dihapus di jalur yang sudah dikonfirmasi.
    // Listing di Shopee tidak disentuh; ini murni mapping lokal.
    let removedMappings = 0;
    if (await productTableExists(client, "product_shopee_mapping")) {
      const r = await client.query(
        "DELETE FROM product_shopee_mapping WHERE product_id = $1",
        [id]
      );
      removedMappings = Number(r.rowCount) || 0;
    }

    const { rows: deleted } = await client.query(
      "DELETE FROM products WHERE id = $1 RETURNING *",
      [id]
    );
    await client.query("COMMIT");
    return sendJson(res, 200, {
      data: deleted,
      deletion: {
        mode: localOnly ? "local" : "standard",
        shopee_sync_skipped: localOnly,
        // Dipertahankan untuk kompatibilitas klien lama; mekanisme baru tidak
        // pernah membatalkan antrean sehingga nilainya selalu 0.
        cancelled_stock_mutations: cancelledMutations,
        removed_shopee_mappings: removedMappings,
        removed_product_prices: removedPrices,
        cleared_references: cleared,
        preserved_history: plan.history,
        warning: localOnly
          ? "Produk dihapus dari Juwita One. Listing Shopee tidak diubah dan tidak akan menerima pembaruan stok dari produk ini."
          : null,
      },
    });
  } catch (err) {
    if (client) {
      try { await client.query("ROLLBACK"); } catch {}
    }
    if (err.code === "23503") {
      return sendJson(res, 409, {
        error: "product_in_use",
        message: "Produk tidak dapat dihapus karena masih terhubung dengan data lain.",
        references: [],
      });
    }
    console.error("data DELETE products failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  } finally {
    if (client) client.release();
  }
}

// Lepas mapping Shopee secara eksplisit (tanpa memanggil API Shopee).
// Hanya diizinkan jika SATU-SATUNYA referensi produk adalah mapping Shopee.
async function detachProductShopeeMapping(req, res, productId) {
  if (!/^[1-9]\d*$/.test(String(productId || ""))) {
    return sendJson(res, 400, { error: "invalid_product_id" });
  }
  let client = null;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const { rows: existing } = await client.query(
      "SELECT id, name FROM products WHERE id = $1 FOR UPDATE",
      [productId]
    );
    if (!existing.length) {
      await client.query("ROLLBACK");
      return sendJson(res, 404, { error: "product_not_found" });
    }

    const mappingTable = await client.query("SELECT to_regclass('product_shopee_mapping') AS t");
    if (!mappingTable.rows[0] || !mappingTable.rows[0].t) {
      await client.query("ROLLBACK");
      return sendJson(res, 404, { error: "shopee_mapping_not_found" });
    }

    const refs = await productDeleteReferences(client, productId);
    const blocking = refs.filter((r) => r.table !== "product_shopee_mapping");
    if (blocking.length > 0) {
      await client.query("ROLLBACK");
      return sendJson(res, 409, {
        error: "product_in_use",
        message: "Mapping Shopee tidak dilepas karena produk masih terhubung dengan: " + productDeleteBlockMessage(blocking) + ".",
        references: blocking,
      });
    }

    const mappingRows = refs.find((r) => r.table === "product_shopee_mapping");
    if (!mappingRows || mappingRows.count <= 0) {
      await client.query("ROLLBACK");
      return sendJson(res, 404, { error: "shopee_mapping_not_found" });
    }

    const deleted = await client.query(
      "DELETE FROM product_shopee_mapping WHERE product_id = $1",
      [productId]
    );
    // Ulangi validasi setelah mapping dihapus: jika ada referensi baru yang
    // masuk selama transaksi, rollback agar mapping tidak hilang.
    const afterDelete = await productDeleteReferences(client, productId);
    const newBlocking = afterDelete.filter((r) => r.table !== "product_shopee_mapping");
    if (newBlocking.length > 0) {
      await client.query("ROLLBACK");
      return sendJson(res, 409, {
        error: "product_in_use",
        message: "Mapping Shopee tidak dilepas karena produk masih terhubung dengan: " + productDeleteBlockMessage(newBlocking) + ".",
        references: newBlocking,
      });
    }
    // Bersihkan kolom legacy yang menyimpan listing Shopee di produk.
    await client.query(
      "UPDATE products SET shopee_item_id = NULL, shopee_sku = NULL WHERE id = $1",
      [productId]
    );
    await client.query("COMMIT");
    return sendJson(res, 200, {
      data: {
        ok: true,
        product_id: Number(productId),
        removed_mappings: Number(deleted.rowCount) || 0,
      },
    });
  } catch (err) {
    if (client) {
      try { await client.query("ROLLBACK"); } catch {}
    }
    console.error("detach product Shopee mapping failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  } finally {
    if (client) client.release();
  }
}

// Mapping Shopee PER TOKO untuk satu produk (dipakai input Item ID Shopee 2).
async function getProductShopeeMapping(req, res, productId) {
  if (!/^[1-9]\d*$/.test(String(productId || ""))) {
    return sendJson(res, 400, { error: "invalid_product_id" });
  }
  try {
    const { rows } = await pool.query(
      "SELECT shop_id, shopee_item_id FROM product_shopee_mapping WHERE product_id = $1 AND isi = 1 ORDER BY id",
      [productId]
    );
    return sendJson(res, 200, { data: rows });
  } catch (err) {
    console.error("get product Shopee mapping failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

// Set/ubah/hapus mapping produk → listing Shopee untuk SATU toko.
// Tidak mengubah products.stock; setelah tersimpan, stok pusat dikirim ke listing.
async function putProductShopeeMapping(req, res, productId) {
  if (!/^[1-9]\d*$/.test(String(productId || ""))) {
    return sendJson(res, 400, { error: "invalid_product_id" });
  }
  const { data } = await readJsonBody(req, 16 * 1024);
  const shopId = data && data.shop_id ? String(data.shop_id) : "";
  const rawItem = data ? data.shopee_item_id : null;
  const itemId = rawItem === null || rawItem === undefined || rawItem === "" ? null : String(rawItem).trim();
  if (!shopId) return sendJson(res, 400, { error: "shop_id wajib diisi" });
  if (itemId !== null && !/^[1-9]\d{0,18}$/.test(itemId)) {
    return sendJson(res, 400, { error: "Shopee Item ID harus angka" });
  }

  let client = null;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const { rows: prod } = await client.query("SELECT id FROM products WHERE id = $1 FOR UPDATE", [productId]);
    if (!prod.length) {
      await client.query("ROLLBACK");
      return sendJson(res, 404, { error: "product_not_found" });
    }
    const { rows: shop } = await client.query(
      "SELECT connection_status FROM marketplace_config WHERE platform = 'shopee' AND shop_id = $1 LIMIT 1",
      [shopId]
    );
    if (!shop.length) {
      await client.query("ROLLBACK");
      return sendJson(res, 400, { error: "toko Shopee tidak dikenal" });
    }

    if (itemId === null) {
      await client.query("DELETE FROM product_shopee_mapping WHERE product_id = $1 AND shop_id = $2 AND isi = 1", [productId, shopId]);
      await client.query("COMMIT");
      return sendJson(res, 200, { data: { ok: true, product_id: Number(productId), shop_id: shopId, shopee_item_id: null } });
    }

    // 1 listing per toko hanya boleh menunjuk 1 produk pusat.
    const { rows: taken } = await client.query(
      `SELECT m.product_id, p.name FROM product_shopee_mapping m
       LEFT JOIN products p ON p.id = m.product_id
       WHERE m.shop_id = $1 AND m.shopee_item_id = $2 AND m.product_id <> $3 LIMIT 1`,
      [shopId, itemId, productId]
    );
    if (taken.length) {
      await client.query("ROLLBACK");
      return sendJson(res, 409, {
        error: `Item ID ${itemId} sudah dipakai produk "${taken[0].name || taken[0].product_id}" di toko ini`,
      });
    }

    const { rows: existing } = await client.query(
      "SELECT id FROM product_shopee_mapping WHERE product_id = $1 AND shop_id = $2 AND isi = 1 ORDER BY id",
      [productId, shopId]
    );
    if (existing.length) {
      await client.query("UPDATE product_shopee_mapping SET shopee_item_id = $1 WHERE id = $2", [itemId, existing[0].id]);
    } else {
      await client.query(
        "INSERT INTO product_shopee_mapping (product_id, shop_id, shopee_item_id) VALUES ($1, $2, $3)",
        [productId, shopId, itemId]
      );
    }
    await client.query("COMMIT");
    client.release();
    client = null;

    // Kirim stok pusat saat ini ke listing (hanya jika toko connected).
    let stockSync = null;
    if (shop[0].connection_status === "connected") {
      try {
        stockSync = await syncStockOne(productId, shopId);
      } catch (e) {
        stockSync = { ok: false, error: (e && e.message) || "sync error" };
      }
    }
    return sendJson(res, 200, {
      data: { ok: true, product_id: Number(productId), shop_id: shopId, shopee_item_id: itemId, stock_sync: stockSync },
    });
  } catch (err) {
    if (client) {
      try { await client.query("ROLLBACK"); } catch {}
    }
    console.error("put product Shopee mapping failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  } finally {
    if (client) client.release();
  }
}

// Produk baru: pastikan channel POS punya baris harga eksplisit.
// Hanya memakai products.price yang diisi pengguna saat membuat produk.
// Channel Shopee TIDAK dibuat/diubah di sini.
async function ensureProductPosPriceWithClient(client, row) {
  const price = Number(row && row.price);
  if (!Number.isInteger(price) || price < 0) return;
  try {
    const { rows } = await client.query("SELECT to_regclass('product_prices') AS t");
    if (!rows[0] || !rows[0].t) return;
    await client.query(
      `INSERT INTO product_prices (product_id, channel, price)
       VALUES ($1, 'pos', $2)
       ON CONFLICT (product_id, channel) DO NOTHING`,
      [row.id, price]
    );
  } catch (err) {
    console.error("ensure product POS price failed:", err.message);
    throw err;
  }
}

async function ensureProductPosPrice(row) {
  try {
    return await ensureProductPosPriceWithClient(pool, row);
  } catch {
    // Perilaku lama: kegagalan harga POS tidak menggagalkan pemanggil non-transaksi.
    return undefined;
  }
}

// Catat histori perubahan stok. Status langsung terminal ('synced') karena
// tabel ini BUKAN antrean sinkronisasi lagi: pengiriman ke Shopee memakai
// rekonsiliasi stok terbaru (products.stock), tidak pernah membaca baris ini.
// TIDAK boleh ada jalur ubah products.stock yang melewati fungsi ini.
async function recordProductStockMutationWithClient(client, productId, productName, qtyBefore, qtyAfter, source) {
  if (qtyAfter === qtyBefore) return;
  const type = qtyAfter > qtyBefore ? "IN" : "OUT";
  const quantity = Math.abs(qtyAfter - qtyBefore);
  await client.query(
    `INSERT INTO stock_mutations (product_id, product_name, type, quantity, qty_before, qty_after, source, sync_status, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'synced',now())`,
    [productId, productName, type, quantity, qtyBefore, qtyAfter, source]
  );
}

async function recordProductStockMutation(productId, productName, qtyBefore, qtyAfter, source) {
  return recordProductStockMutationWithClient(pool, productId, productName, qtyBefore, qtyAfter, source);
}

// stock_mutations.product_id masih NOT NULL dan tetap menyimpan ID produk yang
// sudah dihapus. Produk baru tidak boleh memakai ulang ID itu agar histori stok
// tidak berpindah ke produk lain.
async function nextProductIdAfterHistory(requestedId) {
  const { rows } = await pool.query(
    `SELECT GREATEST(
              (SELECT COALESCE(MAX(id), 0) FROM products),
              (SELECT COALESCE(MAX(product_id), 0) FROM stock_mutations)
            ) + 1 AS next_id
      WHERE EXISTS (SELECT 1 FROM stock_mutations WHERE product_id = $1)`,
    [requestedId]
  );
  return rows.length ? Number(rows[0].next_id) : null;
}

async function handleDataWrite(req, res, table, method) {
  if (!DATA_TABLES.has(table)) return sendJson(res, 404, { error: "not_found" });
  const { error, data } = await readJsonBody(req, 2 * 1024 * 1024);
  if (error || data == null) return sendJson(res, 400, { error: "invalid_request" });

  if (method === "POST") {
    const rows = Array.isArray(data) ? data : [data];
    if (rows.length === 0) return sendJson(res, 400, { error: "invalid_request" });
    // Pencatat transaksi akuntansi diambil dari sesi, bukan dari klien: sebelumnya
    // klien mengirim auth_user_id (kosong untuk 12 dari 14 akun) -> created_by selalu NULL.
    if (table === "accounting_transactions" && req.user && req.user.id) {
      for (const r of rows) if (r && typeof r === "object") r.created_by = req.user.id;
    }
    const cols = Object.keys(rows[0]);
    if (cols.length === 0) return sendJson(res, 400, { error: "invalid_request" });
    for (const c of cols) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(c)) return sendJson(res, 400, { error: "invalid_column" });
      if (FORBIDDEN_COLUMNS.has(c)) return sendJson(res, 400, { error: "forbidden_column" });
    }
    if (table === "products" && !checkProductColumns(req.user, cols, "create")) {
      return sendJson(res, 403, { error: "forbidden" });
    }
    if (table === "products" && rows.some((r) =>
      Object.prototype.hasOwnProperty.call(r, "stock") &&
      !(r.stock !== null && r.stock !== "" && Number.isFinite(Number(r.stock)) && Number(r.stock) >= 0)
    )) {
      return sendJson(res, 400, { error: "invalid_stock" });
    }
    if (table === "products") {
      // Foto base64 -> file statis + URL (lihat product-photo.js).
      for (const row of rows) await externalizeProductPhoto(row);
      try {
        for (const row of rows) {
          if (row.id == null) continue;
          const safeId = await nextProductIdAfterHistory(row.id);
          if (safeId) row.id = safeId;
        }
      } catch (err) {
        console.error("product id history guard failed:", err.message);
        return sendJson(res, 500, { error: "internal_error" });
      }
    }
    if (table === "app_users" && rows.some((r) => String(r.role || "").toLowerCase() === "owner")) {
      return sendJson(res, 403, { error: "forbidden", message: "Role owner tidak dapat dibuat lewat API" });
    }
    const colList = cols.join(", ");
    const valueList = rows.map((r, ri) => `(${cols.map((c, i) => `$${ri * cols.length + i + 1}`).join(", ")})`).join(", ");
    const flat = rows.flatMap((r) => cols.map((c) => {
      const v = r[c];
      return (typeof v === "object" && v !== null) ? JSON.stringify(v) : v;
    }));
    let client = null;
    try {
      let inserted;
      if (table === "products") {
        client = await pool.connect();
        await client.query("BEGIN");
        const result = await client.query(
          `INSERT INTO ${table} (${colList}) VALUES ${valueList} RETURNING *`,
          flat
        );
        inserted = result.rows;
        // Produk baru + harga POS + mutasi stok awal harus satu transaksi.
        for (const row of inserted) {
          await ensureProductPosPriceWithClient(client, row);
          const initialStock = Number(row.stock) || 0;
          if (initialStock > 0) {
            await recordProductStockMutationWithClient(
              client,
              row.id,
              row.name,
              0,
              initialStock,
              "Produk Baru" + olehPelaku(req)
            );
          }
        }
        await client.query("COMMIT");
        // Kirim stok produk baru (jika sudah terhubung ke listing) sebagai nilai
        // terbaru; tanpa antrean dan tanpa menunggu worker.
        scheduleStockPush(inserted.map((row) => row.id));
      } else {
        const result = await pool.query(
          `INSERT INTO ${table} (${colList}) VALUES ${valueList} RETURNING *`,
          flat
        );
        inserted = result.rows;
      }
      sendJson(res, 200, { data: inserted });
    } catch (err) {
      if (client) {
        try { await client.query("ROLLBACK"); } catch {}
      }
      console.error(`data POST ${table} failed:`, err.message);
      sendJson(res, 500, { error: "internal_error" });
    } finally {
      if (client) client.release();
    }
    return;
  }

  // PATCH / DELETE
  const u = new URL(req.url, "http://localhost");
  const filters = [];
  const params = [];
  let idx = 1;
  for (const [k, v] of u.searchParams) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k)) continue;
    filters.push(`${k} = $${idx++}`);
    params.push(v);
  }
  if (filters.length === 0) return sendJson(res, 400, { error: "missing_filter" });
  const where = ` WHERE ${filters.join(" AND ")}`;

  if (method === "DELETE") {
    if (table === "products") {
      return deleteProductTransactional(req, res, u);
    }
    if (table === "app_users") {
      try {
        const { rows: targets } = await pool.query(
          `SELECT id, role FROM app_users${where}`,
          params
        );
        if (targets.some((r) => String(r.role || "").toLowerCase() === "owner")) {
          return sendJson(res, 403, { error: "forbidden", message: "Akun owner tidak dapat dihapus" });
        }
      } catch (err) {
        console.error(`data DELETE app_users precheck failed:`, err.message);
        return sendJson(res, 500, { error: "internal_error" });
      }
    }
    // Transaksi akuntansi POS_SALE tidak boleh dihapus (read-only dari POS).
    if (table === "accounting_transactions") {
      try {
        const { rows: targets } = await pool.query(`SELECT id, type, ref_type FROM accounting_transactions${where}`, params);
        if (targets.some((r) => r.type === "POS_SALE" || r.ref_type === "pos_koreksi")) {
          return sendJson(res, 403, { error: "forbidden", message: "Transaksi POS tidak dapat dihapus" });
        }
      } catch (err) {
        console.error(`data DELETE accounting_transactions precheck failed:`, err.message);
        return sendJson(res, 500, { error: "internal_error" });
      }
    }
    try {
      const { rows: deleted } = await pool.query(
        `DELETE FROM ${table}${where} RETURNING *`,
        params
      );
      sendJson(res, 200, { data: deleted });
    } catch (err) {
      console.error(`data DELETE ${table} failed:`, err.message);
      sendJson(res, 500, { error: "internal_error" });
    }
    return;
  }

  // PATCH
  const updates = data;
  // Pencatat transaksi akuntansi tidak boleh diganti lewat ubah (hanya diisi server saat dibuat).
  if (table === "accounting_transactions" && updates && typeof updates === "object") delete updates.created_by;
  const cols = Object.keys(updates);
  if (cols.length === 0) return sendJson(res, 400, { error: "invalid_request" });
  for (const c of cols) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(c)) return sendJson(res, 400, { error: "invalid_column" });
    if (FORBIDDEN_COLUMNS.has(c)) return sendJson(res, 400, { error: "forbidden_column" });
  }
  if (table === "products" && !checkProductColumns(req.user, cols, "update")) {
    return sendJson(res, 403, { error: "forbidden" });
  }
  if (table === "products") await externalizeProductPhoto(updates);
  if (table === "products" && Object.prototype.hasOwnProperty.call(updates, "stock")) {
    const rawStock = updates.stock;
    if (!(rawStock !== null && rawStock !== "" && Number.isFinite(Number(rawStock)) && Number(rawStock) >= 0)) {
      return sendJson(res, 400, { error: "invalid_stock" });
    }
  }
  if (table === "app_users") {
    if (String(updates.role || "").toLowerCase() === "owner") {
      return sendJson(res, 403, { error: "forbidden", message: "Role owner tidak dapat diberikan lewat API" });
    }
    try {
      const { rows: targets } = await pool.query(
        `SELECT id, role FROM app_users${where}`,
        params
      );
      const touchesProtected = ["role", "menus", "status", "phone", "password_hash"]
        .some((c) => Object.prototype.hasOwnProperty.call(updates, c));
      if (touchesProtected && targets.some((r) => String(r.role || "").toLowerCase() === "owner")) {
        return sendJson(res, 403, { error: "forbidden", message: "Akun owner tidak dapat diubah melalui API generik" });
      }
    } catch (err) {
      console.error(`data PATCH app_users precheck failed:`, err.message);
      return sendJson(res, 500, { error: "internal_error" });
    }
  }
  const setList = cols.map((c, i) => `${c} = $${idx + i}`).join(", ");

  // Perubahan products.stock lewat data API wajib mencatat mutation (pending)
  // agar worker sync mengirim stok terbaru ke SEMUA mapping Shopee produk.
  // Update stok + insert mutation harus satu transaksi.
  const trackStock = table === "products" && cols.includes("stock");
  let client = null;

  try {
    let updated;
    if (trackStock) {
      client = await pool.connect();
      await client.query("BEGIN");
      const { rows: beforeRows } = await client.query(
        `SELECT id, name, stock FROM products${where} FOR UPDATE`,
        params
      );
      const beforeMap = {};
      for (const r of beforeRows) beforeMap[String(r.id)] = r;

      const result = await client.query(
        `UPDATE ${table} SET ${setList}${where} RETURNING *`,
        [...params, ...cols.map((c) => {
          const v = updates[c];
          return (typeof v === "object" && v !== null) ? JSON.stringify(v) : v;
        })]
      );
      updated = result.rows;

      for (const row of updated) {
        const before = beforeMap[String(row.id)];
        if (!before) continue;
        const qtyBefore = Number(before.stock);
        const qtyAfter = Number(row.stock);
        await recordProductStockMutationWithClient(
          client,
          row.id,
          row.name || before.name,
          qtyBefore,
          qtyAfter,
          "Perubahan Stok" + olehPelaku(req)
        );
      }
      await client.query("COMMIT");
      // Realtime: kirim stok terbaru produk yang berubah ke semua listingnya.
      scheduleStockPush(updated.map((row) => row.id));
    } else {
      const result = await pool.query(
        `UPDATE ${table} SET ${setList}${where} RETURNING *`,
        [...params, ...cols.map((c) => {
          const v = updates[c];
          return (typeof v === "object" && v !== null) ? JSON.stringify(v) : v;
        })]
      );
      updated = result.rows;
    }

    sendJson(res, 200, { data: updated });
  } catch (err) {
    if (client) {
      try { await client.query("ROLLBACK"); } catch {}
    }
    console.error(`data PATCH ${table} failed:`, err.message);
    sendJson(res, 500, { error: "internal_error" });
  } finally {
    if (client) client.release();
  }
}

// Konflik orders_pkey dari sync_offline_order (bukan konflik idempotency).
function isOrderIdConflict(result) {
  return !!result && result.status === "conflict" &&
    String(result.message || "").startsWith("orderid sudah ada");
}

// Sinkronisasi event-driven POS → Akuntansi: dipanggil tepat setelah order
// POS berhasil di-commit. syncPosOrdersToAccounting() (src/accounting-pos.js)
// idempoten (ref_type='pos_order' + ref_id=orderid + advisory lock) sehingga
// aman dipanggil berulang, dan sekaligus memproses order POS lain yang masih
// tertinggal (rekonsiliasi). Berbeda dari fungsi SQL lama, transfer non-split
// "transfer (bri)/(bca)" ikut terpetakan ke akun bank.
// Gagal sync TIDAK membatalkan transaksi POS — error hanya dicatat; retry
// aman terjadi otomatis pada checkout berikutnya atau via tombol manual
// "Sinkron dari POS" yang tetap tersedia sebagai cadangan.
async function syncAccountingAfterPosCheckout(channel) {
  const ch = String(channel || "");
  if (ch !== "POS1" && ch !== "POS2") return null;
  try {
    const result = await syncPosOrdersToAccounting(pool);
    console.log("accounting auto-sync:", JSON.stringify(result));
    return result;
  } catch (err) {
    console.error("accounting auto-sync failed:", err.message);
    return null;
  }
}

// Nama kasir untuk orders.kasir: nama yang dikirim POS (tetap benar untuk
// transaksi offline yang dikirim belakangan), cadangan nama akun yang login.
export function posKasirName(data, user) {
  const sent = typeof (data && data.p_kasir) === "string" ? data.p_kasir.trim() : "";
  const fromUser = user && typeof user.full_name === "string" ? user.full_name.trim() : "";
  const name = sent || fromUser;
  return name ? name.slice(0, 80) : null;
}

// --- Checkout POS: panggil RPC lokal sync_offline_order ---
async function handleOrdersPost(req, res) {
  const { error, data } = await readJsonBody(req, 2 * 1024 * 1024);
  if (error || !data || typeof data !== "object") {
    return sendJson(res, 400, { error: "invalid_request" });
  }
  // orderid dibuat di client (hitungan lokal) sehingga bisa bentrok dengan
  // kasir/device lain atau order Shopee. RPC menolak tanpa menyentuh stok,
  // lalu dikirim ulang dengan nomor baru + idempotency_key SAMA (retry aman:
  // bila transaksi ini ternyata sudah masuk → already_exists). Pembuatan
  // nomor diserialkan per tanggal (lock sama dengan import Shopee).
  const m = /^ORD-([0-9]{8})-[0-9]+$/.exec(String(data.p_orderid || ""));
  let client = null;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    if (m) await lockOrderDay(client, m[1]);
    // Batas histori stok sebelum RPC. RPC sync_offline_order (belum diubah
    // tanpa migrasi) masih menulis baris 'pending'; baris BARU itu dinormalkan
    // menjadi terminal di transaksi yang sama agar tidak menjadi antrean.
    const { rows: watermarkRows } = await client.query(
      "SELECT COALESCE(MAX(id), 0) AS id FROM stock_mutations"
    );
    const mutationWatermark = Number(watermarkRows[0] && watermarkRows[0].id) || 0;
    const kasir = posKasirName(data, req.user);
    // Versi RPC 17 parameter (dengan p_kasir). Dulu memanggil versi 16 parameter
    // sehingga kolom orders.kasir selalu kosong walau frontend mengirim p_kasir.
    const callRpc = async (orderId) => {
      const { rows } = await client.query(
        `SELECT sync_offline_order($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) AS result`,
        [
          orderId, data.p_idempotency_key, data.p_date, data.p_channel,
          data.p_customer, data.p_total, data.p_paystatus, data.p_wmsstatus,
          data.p_courier, data.p_resi, data.p_payment_method, data.p_subtotal,
          data.p_diskon, data.p_bayar, data.p_kembalian, kasir, JSON.stringify(data.p_items),
        ]
      );
      return rows[0].result;
    };
    let result = await callRpc(data.p_orderid);
    let n = 0;
    for (let attempt = 0; m && attempt < 10 && isOrderIdConflict(result); attempt++) {
      n = Math.max(await nextOrderNumber(client, m[1]), n + 1);
      result = await callRpc(formatOrderId(m[1], n));
    }
    // Baris histori stok baru dari RPC bukan antrean: langsung terminal.
    const { rows: touchedStock } = await client.query(
      "SELECT DISTINCT product_id FROM stock_mutations WHERE id > $1",
      [mutationWatermark]
    );
    await client.query(
      "UPDATE stock_mutations SET sync_status = 'synced', shopee_sync_at = now() WHERE id > $1 AND sync_status = 'pending'",
      [mutationWatermark]
    );
    await client.query("COMMIT");
    // Kirim stok terbaru produk yang berubah (bukan qty lama dari baris histori).
    scheduleStockPush(touchedStock.map((r) => r.product_id));
    // Event-driven: order POS sudah tersimpan → sinkron Akuntansi segera.
    // Gagal di sini tidak membatalkan checkout (lihat helper di atas).
    await syncAccountingAfterPosCheckout(data.p_channel);
    sendJson(res, 200, { data: result });
  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.error("orders POST failed:", err.message);
    sendJson(res, 500, { error: "internal_error" });
  } finally {
    if (client) client.release();
  }
}

// --- Aksi gudang: endpoint tervalidasi (bukan update tabel orders bebas) ---
const WAREHOUSE_ORDER_ACTIONS = new Set(["claim", "unclaim", "pick", "pack", "packing", "ship"]);

// Urutan tahap gudang yang sah. Fungsi DB record_warehouse_action tidak memeriksa
// status sebelumnya, sehingga order "Baru" bisa langsung "Dikirim" (dan push ke
// Shopee) atau order terkirim bisa mundur ke "Dipick". Penjaga ini di server.
// claim = "Ambil" pesanan dari antrean (status "Diambil", petugas tercatat di picked_by);
// unclaim = kembalikan ke antrean.
export const WMS_ALLOWED_FROM = Object.freeze({
  claim: ["Baru", "Perlu Verifikasi", "Perlu Dipick"],
  unclaim: ["Diambil"],
  pick: ["Baru", "Perlu Verifikasi", "Perlu Dipick", "Diambil"],
  packing: ["Dipick", "Packing"],
  pack: ["Dipick", "Packing"],
  ship: ["Siap Kirim", "Sudah Dipacking"],
});
// Status hasil tiap aksi: bila order sudah di status ini, aksi dianggap selesai
// (klik ganda) tanpa menimpa waktu/petugas/resi dan tanpa push ulang ke Shopee.
export const WMS_TARGET = Object.freeze({ claim: "Diambil", unclaim: "Baru", pick: "Dipick", packing: "Packing", pack: "Siap Kirim", ship: "Dikirim" });
const WMS_ACTION_LABEL = { claim: "diambil", unclaim: "dikembalikan ke antrean", pick: "selesai diambil", packing: "mulai dipacking", pack: "selesai dipacking", ship: "diserahkan ke kurir" };

export function wmsCheckTransition(action, status) {
  if (status === WMS_TARGET[action] && action !== "packing") return "already";
  const allowed = WMS_ALLOWED_FROM[action];
  return allowed && allowed.includes(status) ? "ok" : "invalid";
}

const WMS_ROW_SQL = `SELECT orderid, wmsstatus, picked_at, picked_by, packed_at, packed_by,
  shipped_at, shipped_by, courier, resi FROM orders WHERE orderid = $1`;

async function handleOrdersPatch(req, res, orderId) {
  const { error, data } = await readJsonBody(req, 64 * 1024);
  if (error || !data || typeof data !== "object") {
    return sendJson(res, 400, { error: "invalid_request" });
  }
  const action = typeof data.p_action === "string" ? data.p_action : "";
  if (!WAREHOUSE_ORDER_ACTIONS.has(action)) {
    return sendJson(res, 400, { error: "invalid_action" });
  }
  const petugas = req.user && req.user.name ? String(req.user.name) : "?";
  let client = null;
  let result = null;
  try {
    // Periksa status + ubah dalam satu transaksi (baris dikunci) agar dua klik
    // bersamaan tidak saling menimpa.
    client = await pool.connect();
    await client.query("BEGIN");
    const cur = await client.query(`${WMS_ROW_SQL} FOR UPDATE`, [orderId]);
    if (!cur.rows.length) {
      await client.query("ROLLBACK");
      return sendJson(res, 404, { error: "order_not_found", message: "Order tidak ditemukan" });
    }
    const row = cur.rows[0];
    const check = wmsCheckTransition(action, row.wmsstatus);
    if (check === "already") {
      await client.query("COMMIT");
      return sendJson(res, 200, { data: { status: "ok", already: true, ...row, shopee_ship: null } });
    }
    if (check === "invalid") {
      await client.query("ROLLBACK");
      return sendJson(res, 409, {
        error: "invalid_transition",
        message: `Order ${orderId} berstatus "${row.wmsstatus}", tidak bisa ${WMS_ACTION_LABEL[action]}`,
      });
    }
    // Pesanan dibatalkan / diajukan batal di Shopee: jangan lanjut dikemas/dikirim.
    const mp = await client.query(
      "SELECT order_status FROM marketplace_orders WHERE platform = 'shopee' AND internal_order_id = $1 LIMIT 1",
      [orderId]
    );
    const blok = blokAksiBatalShopee(action, mp.rows[0] && mp.rows[0].order_status);
    if (blok) {
      await client.query("ROLLBACK");
      return sendJson(res, 409, { error: "order_batal_shopee", message: `${orderId}: ${blok}` });
    }
    if (action === "claim" || action === "unclaim") {
      const { rows } = action === "claim"
        ? await client.query(
          `UPDATE orders SET wmsstatus = 'Diambil', picked_by = $2, picked_at = NULL
            WHERE orderid = $1 RETURNING orderid, wmsstatus, picked_at, picked_by, packed_at, packed_by,
            shipped_at, shipped_by, courier, resi`,
          [orderId, petugas]
        )
        : await client.query(
          `UPDATE orders SET wmsstatus = 'Baru', picked_by = NULL, picked_at = NULL
            WHERE orderid = $1 RETURNING orderid, wmsstatus, picked_at, picked_by, packed_at, packed_by,
            shipped_at, shipped_by, courier, resi`,
          [orderId]
        );
      await client.query("COMMIT");
      return sendJson(res, 200, { data: { status: "ok", ...rows[0], shopee_ship: null } });
    }
    if (action === "packing") {
      const { rows } = await client.query(
        `UPDATE orders SET wmsstatus = 'Packing'
          WHERE orderid = $1 AND wmsstatus IN ('Dipick', 'Packing')
        RETURNING orderid, wmsstatus`,
        [orderId]
      );
      await client.query("COMMIT");
      return sendJson(res, 200, {
        data: { status: "ok", orderid: rows[0].orderid, wmsstatus: rows[0].wmsstatus },
      });
    }
    const { rows } = await client.query(
      `SELECT record_warehouse_action($1,$2,$3,$4,$5) AS result`,
      [orderId, action, petugas, data.p_courier || null, data.p_resi || null]
    );
    result = rows[0].result || {};
    await client.query("COMMIT");
  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.error("orders PATCH failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  } finally {
    if (client) client.release();
  }
  try {
    // Aksi 'ship' pada order Shopee → kirim status pengiriman + resi ke Shopee
    // (logistics/ship_order). Gagal push TIDAK membatalkan aksi lokal; hasilnya
    // dikembalikan ke UI dan dicatat di activity_log.
    let shopeeShip = null;
    if (action === "ship" && result.status === "ok" && process.env.NODE_ENV !== "test") {
      try {
        const ord = await pool.query(
          "SELECT orderid, channel, shop_id, courier, resi FROM orders WHERE orderid = $1",
          [orderId]
        );
        const o = ord.rows[0];
        if (o && String(o.channel || "").toLowerCase() === "shopee" && o.shop_id) {
          const mp = await pool.query(
            "SELECT mp_order_id FROM marketplace_orders WHERE platform = 'shopee' AND internal_order_id = $1 LIMIT 1",
            [orderId]
          );
          const orderSn = mp.rows[0] && mp.rows[0].mp_order_id;
          if (orderSn) {
            const resi = o.resi && o.resi !== "-" ? String(o.resi) : "";
            const push = await pushShipment(String(o.shop_id), String(orderSn), resi);
            shopeeShip = push;
            // Resi resmi dari Shopee/kurir menggantikan resi ketikan.
            if (push.ok && push.tracking_number) {
              await pool.query(
                "UPDATE orders SET resi = $1, courier = COALESCE(NULLIF($2, ''), courier) WHERE orderid = $3",
                [push.tracking_number, push.carrier || "", orderId]
              );
              result.resi = push.tracking_number;
              if (push.carrier) result.courier = push.carrier;
            }
            const meta = { orderid: orderId, order_sn: String(orderSn), courier: o.courier, resi };
            if (!push.ok) meta.error = push.error || ""; 
            if (!push.ok && push.message) meta.message = push.message;
            await pool.query(
              `INSERT INTO activity_log (event_type, direction, platform, status, triggered_by, action_source, metadata)
               VALUES ('ORDER_SHIP','OUT','shopee',$1,$2,'manual',$3)`,
              [push.ok ? "success" : "failed", petugas, JSON.stringify(meta)]
            );
          }
        }
      } catch (e) {
        console.error("push pengiriman ke Shopee gagal:", e.message);
        shopeeShip = { ok: false, error: "internal_error", message: e.message };
      }
    }
    return sendJson(res, 200, { data: { ...result, shopee_ship: shopeeShip } });
  } catch (err) {
    console.error("orders PATCH failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

// --- Koreksi transaksi POS (ubah qty / hapus / tambah-ganti barang) — arahan Abi 2 Des, Dika 3 Des ---
// Satu transaksi DB: order_items + orders (subtotal/total/kembalian; bayar
// naik bila total > bayar) + stok IN/OUT + baris akuntansi koreksi
// (OUT/IN, ref_type 'pos_koreksi'; POS_SALE asli tidak ditimpa) + activity_log
// 'POS_KOREKSI' berisi sebelum/sesudah. Stok Shopee dikirim setelah COMMIT.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function handlePosKoreksi(req, res, orderId) {
  const { error, data } = await readJsonBody(req, 64 * 1024);
  if (error) return sendJson(res, 400, { error: "invalid_request" });
  const parsed = parseKoreksiBody(data);
  if (parsed.error) return sendJson(res, 400, parsed);
  const user = req.user || {};
  const pelaku = normalizeAuditText(user.name) || "?";
  let client = null;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const { rows: ordRows } = await client.query(
      `SELECT orderid, channel, date, kasir, total, subtotal, diskon, bayar, kembalian,
              payment_method, paystatus, wmsstatus
         FROM orders WHERE orderid = $1 FOR UPDATE`,
      [orderId]
    );
    const order = ordRows[0];
    if (!order) {
      await client.query("ROLLBACK");
      return sendJson(res, 404, { error: "order_not_found", message: "Transaksi tidak ditemukan" });
    }
    if (order.channel !== "POS1" && order.channel !== "POS2") {
      await client.query("ROLLBACK");
      return sendJson(res, 409, { error: "not_pos", message: "Hanya transaksi POS yang bisa dikoreksi" });
    }
    if (order.paystatus === "Batal" || order.wmsstatus === "Batal") {
      await client.query("ROLLBACK");
      return sendJson(res, 409, { error: "order_cancelled", message: "Transaksi sudah batal" });
    }
    if (!canKoreksi(user, order, { isOwner: isOwnerUser(user), hasMenu: (m) => checkMenuAccess(user, m) })) {
      await client.query("ROLLBACK");
      return sendJson(res, 403, { error: "forbidden", message: "Hanya owner, menu Penjualan, atau kasir pembuat (hari yang sama)" });
    }
    const { rows: itemRows } = await client.query(
      "SELECT id, product_id, product_name, qty, price, subtotal FROM order_items WHERE orderid = $1 ORDER BY id FOR UPDATE",
      [orderId]
    );
    if (adaUbahHarga(parsed, itemRows) && !isOwnerUser(user) && !checkMenuAccess(user, "penjualan")) {
      await client.query("ROLLBACK");
      return sendJson(res, 403, { error: "forbidden_price", message: "Ubah harga hanya untuk owner / menu Penjualan" });
    }
    const tambah = [];
    if (parsed.tambah) {
      const { rows: prods } = await client.query(
        "SELECT id, name, price FROM products WHERE id = ANY($1::bigint[])",
        [parsed.tambah.map((t) => t.product_id)]
      );
      const byPid = new Map(prods.map((p) => [String(p.id), p]));
      for (const t of parsed.tambah) {
        const p = byPid.get(t.product_id);
        if (!p) {
          await client.query("ROLLBACK");
          return sendJson(res, 400, { error: "product_not_found", message: "Barang tambahan tidak ditemukan" });
        }
        tambah.push({ product_id: p.id, name: p.name, price: t.harga !== undefined ? t.harga : p.price, qty: t.qty });
      }
    }
    const plan = planKoreksi(order, itemRows, parsed.items, tambah);
    if (plan.error) {
      await client.query("ROLLBACK");
      return sendJson(res, 400, plan);
    }

    const source = `Koreksi POS: ${orderId} oleh ${pelaku} - ${parsed.alasan}`.slice(0, 500);
    const touched = [];
    // delta > 0 = stok kembali (IN), < 0 = stok keluar (OUT, tanpa clamp seperti POS).
    const gerakStok = async (productId, fallbackName, delta) => {
      if (productId == null || !delta) return;
      const { rows: pr } = await client.query(
        `SELECT id, name, stock::text AS stock, (stock + $2::numeric)::text AS stock_after
           FROM products WHERE id = $1 FOR UPDATE`,
        [productId, String(delta)]
      );
      if (!pr.length || pr[0].stock == null) return;
      await client.query("UPDATE products SET stock = $1::numeric WHERE id = $2", [pr[0].stock_after, pr[0].id]);
      await client.query(
        `INSERT INTO stock_mutations (product_id, product_name, type, quantity, qty_before, qty_after, source, sync_status, created_at)
         VALUES ($1,$2,$3,$4::numeric,$5::numeric,$6::numeric,$7,'synced',now())`,
        [pr[0].id, pr[0].name || fallbackName, delta > 0 ? "IN" : "OUT", String(Math.abs(delta)),
          pr[0].stock, pr[0].stock_after, source]
      );
      touched.push(pr[0].id);
    };
    for (const l of plan.lines) {
      if (l.qty_baru > 0) {
        await client.query("UPDATE order_items SET qty = $1, price = $2, subtotal = $3 WHERE id = $4", [l.qty_baru, l.harga_baru, l.subtotal_baru, l.id]);
      } else {
        await client.query("DELETE FROM order_items WHERE id = $1", [l.id]);
      }
      await gerakStok(l.product_id, l.product_name, l.kembali);
    }
    for (const b of plan.baru) {
      await client.query(
        "INSERT INTO order_items (orderid, product_id, product_name, qty, price, subtotal) VALUES ($1,$2,$3,$4,$5,$6)",
        [orderId, b.product_id, b.product_name, b.qty, b.price, b.subtotal]
      );
      await gerakStok(b.product_id, b.product_name, b.kembali);
    }
    await client.query(
      "UPDATE orders SET subtotal = $1, total = $2, kembalian = $3, bayar = $4 WHERE orderid = $5",
      [plan.subtotal_baru, plan.total_baru, plan.kembalian_baru, plan.bayar_baru, orderId]
    );

    // Akuntansi: hanya bila order sudah tercatat (POS_SALE). Belum tercatat →
    // sinkron berikutnya memakai orders.total yang sudah benar.
    const refund = refundInfo(order.payment_method, plan.selisih);
    let akuntansi = null;
    if (plan.selisih !== 0 && refund.account) {
      const { rows: sale } = await client.query(
        "SELECT 1 FROM accounting_transactions WHERE ref_type = 'pos_order' AND ref_id = $1 LIMIT 1",
        [orderId]
      );
      const { rows: acc } = await client.query("SELECT id FROM accounting_accounts WHERE code = $1", [refund.account]);
      if (sale.length && acc.length) {
        const { rows: ins } = await client.query(
          `INSERT INTO accounting_transactions (trx_date, type, keterangan, amount, ${plan.selisih > 0 ? "akun_dari" : "akun_ke"}, ref_type, ref_id, created_by)
           VALUES (now(), '${plan.selisih > 0 ? "OUT" : "IN"}', $1, $2, $3, 'pos_koreksi', $4, $5) RETURNING id`,
          [`Koreksi POS ${orderId} oleh ${pelaku}: ${parsed.alasan}`.slice(0, 500), Math.abs(plan.selisih), acc[0].id, orderId,
            UUID_RE.test(String(user.id || "")) ? user.id : null]
        );
        akuntansi = { id: ins[0].id, akun: refund.account, amount: plan.selisih, arah: plan.selisih > 0 ? "OUT" : "IN" };
      }
    }

    const metadata = {
      sebelum: plan.sebelum, sesudah: plan.sesudah,
      total_lama: plan.total_lama, total_baru: plan.total_baru, selisih: plan.selisih,
      kembalian_lama: plan.kembalian_lama, kembalian_baru: plan.kembalian_baru, bayar_lama: Number(order.bayar) || 0, bayar_baru: plan.bayar_baru,
      metode_bayar: order.payment_method, kasir: order.kasir, alasan: parsed.alasan,
      pelaku, pelaku_id: user.id || null, pengembalian: refund.pesan, akuntansi,
    };
    await client.query(
      `INSERT INTO activity_log (event_type, direction, platform, status, triggered_by, action_source, reference_id, metadata)
       VALUES ('POS_KOREKSI','INTERNAL','pos','success',$1,'manual',$2,$3)`,
      [`${pelaku} (${user.id || "?"})`.slice(0, 200), orderId, JSON.stringify(metadata)]
    );
    await client.query("COMMIT");
    if (touched.length) scheduleStockPush(touched);
    return sendJson(res, 200, {
      data: {
        ok: true, orderid: orderId,
        total_lama: plan.total_lama, total_baru: plan.total_baru, selisih: plan.selisih,
        kembalian_baru: plan.kembalian_baru, pengembalian: refund.pesan,
      },
    });
  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.error("koreksi POS gagal:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  } finally {
    if (client) client.release();
  }
}

// Riwayat koreksi POS untuk owner / menu penjualan (filter pelaku opsional).
async function handlePosKoreksiList(req, res, url) {
  const pelaku = (url.searchParams.get("pelaku") || "").trim();
  const params = [];
  let filter = "";
  if (pelaku) { params.push(pelaku); filter = " AND metadata->>'pelaku' = $1"; }
  try {
    const { rows } = await pool.query(
      `SELECT id, created_at, reference_id AS orderid, triggered_by, metadata->>'pelaku' AS pelaku,
              (metadata->>'selisih')::numeric AS selisih, metadata->>'alasan' AS alasan,
              metadata->>'metode_bayar' AS metode_bayar, metadata->>'kasir' AS kasir,
              metadata->'sebelum' AS sebelum, metadata->'sesudah' AS sesudah
         FROM activity_log WHERE event_type = 'POS_KOREKSI'${filter}
        ORDER BY created_at DESC LIMIT 500`,
      params
    );
    return sendJson(res, 200, { data: rows });
  } catch (err) {
    console.error("riwayat koreksi POS gagal:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

// --- Label resi resmi Shopee (PDF), sama dengan "Cetak Label" di Seller Centre ---
// arrange=1: bila pengiriman belum diatur, atur dulu (ship_order) - hanya bila
// barang sudah dipacking (atau sudah dikirim). Resi yang terbit disimpan ke orders.
const LABEL_ARRANGE_STATUSES = ["Dipick", "Packing", "Siap Kirim", "Sudah Dipacking", "Dikirim"];

// --- Ambil / atur resi Shopee tanpa unduh label (otomatis setelah "Selesai Ambil") ---
async function handleShopeeResi(req, res, orderId) {
  const { data: body } = await readJsonBody(req, 4 * 1024);
  const otomatis = !!(body && body.otomatis);
  try {
    const { rows } = await pool.query(
      "SELECT orderid, channel, shop_id, wmsstatus, courier, resi FROM orders WHERE orderid = $1",
      [orderId]
    );
    const o = rows[0];
    if (!o) return sendJson(res, 404, { error: "order_not_found", message: "Order tidak ditemukan" });
    if (String(o.channel || "").toLowerCase() !== "shopee" || !o.shop_id) {
      return sendJson(res, 400, { error: "bukan_shopee", message: "Resi Shopee hanya untuk pesanan Shopee" });
    }
    if (o.resi && o.resi !== "-") return sendJson(res, 200, { data: { ok: true, resi: o.resi, kurir: o.courier, already: true } });
    const mp = await pool.query(
      "SELECT mp_order_id FROM marketplace_orders WHERE platform = 'shopee' AND internal_order_id = $1 LIMIT 1",
      [orderId]
    );
    const orderSn = mp.rows[0] && mp.rows[0].mp_order_id;
    if (!orderSn) return sendJson(res, 409, { error: "order_sn_tidak_ada", message: "Nomor pesanan Shopee tidak ditemukan" });
    const arrange = LABEL_ARRANGE_STATUSES.includes(o.wmsstatus);
    const r = await getShopeeResi(String(o.shop_id), String(orderSn), { arrange, noInstant: otomatis });
    if (r.tracking_number) {
      await pool.query(
        "UPDATE orders SET resi = $1, courier = COALESCE(NULLIF($2, ''), courier) WHERE orderid = $3",
        [r.tracking_number, r.carrier || "", orderId]
      );
    } else if (r.carrier && (!o.courier || o.courier === "-")) {
      await pool.query("UPDATE orders SET courier = $1 WHERE orderid = $2", [r.carrier, orderId]);
    }
    const petugas = (req.user && (req.user.full_name || req.user.name)) || "?";
    await pool.query(
      `INSERT INTO activity_log (event_type, direction, platform, status, triggered_by, action_source, metadata)
       VALUES ('ORDER_RESI','IN','shopee',$1,$2,'manual',$3)`,
      [r.ok ? "success" : "failed", petugas, JSON.stringify({
        orderid: orderId, order_sn: String(orderSn), resi: r.tracking_number || "", arranged: !!r.arranged,
        step: r.step || "", error: r.ok ? "" : (r.error || ""), message: r.ok ? "" : (r.message || ""),
      })]
    ).catch(() => {});
    if (!r.ok) {
      return sendJson(res, 409, { error: r.error || "gagal", message: r.message || r.error || "gagal", step: r.step || "", kurir: r.carrier || "" });
    }
    return sendJson(res, 200, { data: { ok: true, resi: r.tracking_number, kurir: r.carrier || "", arranged: !!r.arranged } });
  } catch (err) {
    console.error("resi Shopee gagal:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

// --- Kode pickup Shopee untuk Label Isi (hanya baca) ---
async function handleShopeePickupCode(req, res, orderId) {
  try {
    const { rows } = await pool.query(
      `SELECT o.shop_id, m.mp_order_id FROM orders o
       LEFT JOIN marketplace_orders m ON m.platform = 'shopee' AND m.internal_order_id = o.orderid
       WHERE o.orderid = $1 AND lower(o.channel) = 'shopee' LIMIT 1`,
      [orderId]
    );
    const o = rows[0];
    if (!o || !o.shop_id || !o.mp_order_id) return sendJson(res, 200, { data: { pickup_code: "" } });
    const r = await getShopeePickupCode(String(o.shop_id), String(o.mp_order_id));
    if (!r.ok) return sendJson(res, 200, { data: { pickup_code: "", error: r.error || "gagal" } });
    return sendJson(res, 200, { data: { pickup_code: r.pickup_code, order_sn: String(o.mp_order_id) } });
  } catch (err) {
    console.error("kode pickup Shopee gagal:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

// Info Shopee untuk daftar Penjualan (Dika 3 Des): No. Pesanan + kode pickup
// (mis. 3WFV, sama dengan Seller Centre) per pesanan di halaman yang tampil.
// Kode pickup yang sudah ada disimpan di memori (tidak berubah); yang kosong
// dicoba lagi setelah 2 menit. Maks 30 pesanan per panggilan.
const pickupCodeCache = new Map(); // order_sn -> { code, at }
async function handleShopeeOrdersInfo(req, res, url) {
  try {
    const ids = String(url.searchParams.get("ids") || "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 30);
    if (!ids.length) return sendJson(res, 200, { data: {} });
    const { rows } = await pool.query(
      `SELECT o.orderid, o.shop_id, m.mp_order_id FROM orders o
       LEFT JOIN marketplace_orders m ON m.platform = 'shopee' AND m.internal_order_id = o.orderid
       WHERE o.orderid = ANY($1::text[]) AND lower(o.channel) = 'shopee'`,
      [ids]
    );
    const out = {};
    let i = 0;
    const kerja = async () => {
      while (i < rows.length) {
        const r = rows[i++];
        const sn = r.mp_order_id ? String(r.mp_order_id) : "";
        out[r.orderid] = { order_sn: sn, pickup_code: "" };
        if (!sn || !r.shop_id) continue;
        const c = pickupCodeCache.get(sn);
        if (c && (c.code || Date.now() - c.at < 120000)) { out[r.orderid].pickup_code = c.code; continue; }
        const p = await getShopeePickupCode(String(r.shop_id), sn).catch(() => ({ ok: false }));
        const code = p && p.ok ? String(p.pickup_code || "") : "";
        pickupCodeCache.set(sn, { code, at: Date.now() });
        out[r.orderid].pickup_code = code;
      }
    };
    await Promise.all([kerja(), kerja(), kerja(), kerja()]);
    return sendJson(res, 200, { data: out });
  } catch (err) {
    console.error("info Shopee penjualan gagal:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

async function handleShopeeLabel(req, res, orderId) {
  const u = new URL(req.url, "http://localhost");
  const wantArrange = u.searchParams.get("arrange") === "1";
  try {
    const { rows } = await pool.query(
      "SELECT orderid, channel, shop_id, wmsstatus, courier, resi FROM orders WHERE orderid = $1",
      [orderId]
    );
    const o = rows[0];
    if (!o) return sendJson(res, 404, { error: "order_not_found", message: "Order tidak ditemukan" });
    if (String(o.channel || "").toLowerCase() !== "shopee" || !o.shop_id) {
      return sendJson(res, 400, { error: "bukan_shopee", message: "Label resi Shopee hanya untuk pesanan Shopee" });
    }
    const mp = await pool.query(
      "SELECT mp_order_id, raw_payload->>'message_to_seller' AS catatan FROM marketplace_orders WHERE platform = 'shopee' AND internal_order_id = $1 LIMIT 1",
      [orderId]
    );
    const orderSn = mp.rows[0] && mp.rows[0].mp_order_id;
    if (!orderSn) return sendJson(res, 409, { error: "order_sn_tidak_ada", message: "Nomor pesanan Shopee tidak ditemukan" });
    const arrange = wantArrange && LABEL_ARRANGE_STATUSES.includes(o.wmsstatus);
    const r = await getShopeeShippingLabel(String(o.shop_id), String(orderSn), { arrange });
    if (r.tracking_number && r.tracking_number !== o.resi) {
      await pool.query(
        "UPDATE orders SET resi = $1, courier = COALESCE(NULLIF($2, ''), courier) WHERE orderid = $3",
        [r.tracking_number, r.carrier || "", orderId]
      );
    }
    const petugas = (req.user && (req.user.full_name || req.user.name)) || "?";
    const meta = {
      orderid: orderId, order_sn: String(orderSn), resi: r.tracking_number || "", arranged: !!r.arranged,
      step: r.step || "", error: r.ok ? "" : (r.error || ""), message: r.ok ? "" : (r.message || ""),
    };
    await pool.query(
      `INSERT INTO activity_log (event_type, direction, platform, status, triggered_by, action_source, metadata)
       VALUES ('ORDER_LABEL','IN','shopee',$1,$2,'manual',$3)`,
      [r.ok ? "success" : "failed", petugas, JSON.stringify(meta)]
    ).catch(() => {});
    if (!r.ok) {
      let message = r.message || r.error || "gagal";
      if (r.error === "belum_diatur" && wantArrange && !arrange) {
        message = `Pengiriman belum diatur di Shopee. Selesaikan packing dulu (status sekarang "${o.wmsstatus}").`;
      }
      return sendJson(res, 409, {
        error: r.error || "gagal", message, step: r.step || "",
        resi: r.tracking_number || "", kurir: r.carrier || "",
      });
    }
    // Catatan pembeli dicetak di bawah daftar barang (Dika 7 Des). Gagal -> PDF asli.
    const cat = await cetakCatatanDiLabel(r.pdf, mp.rows[0].catatan);
    if (!cat.dicetak && cat.alasan && cat.alasan !== "tanpa_catatan") {
      console.warn(`catatan pembeli tidak dicetak di resi ${orderId}: ${cat.alasan}`);
    }
    res.writeHead(200, {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="resi-${orderId}.pdf"`,
      "Cache-Control": "no-store",
      "X-Resi": encodeURIComponent(r.tracking_number || ""),
      "X-Kurir": encodeURIComponent(r.carrier || ""),
    });
    return res.end(cat.pdf);
  } catch (err) {
    console.error("label Shopee gagal:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

// --- Penerimaan PO (Gudang): transaksi tervalidasi + mutasi stok ---
async function handleGudangReceive(req, res, purchaseId) {
  if (!/^[1-9]\d*$/.test(String(purchaseId || ""))) {
    return sendJson(res, 400, { error: "invalid_purchase_id" });
  }
  const { error, data } = await readJsonBody(req, 256 * 1024);
  if (error || !data || typeof data !== "object" || !Array.isArray(data.items)) {
    return sendJson(res, 400, { error: "invalid_request" });
  }
  const requested = new Map();
  for (const item of data.items) {
    if (!item || typeof item !== "object") {
      return sendJson(res, 400, { error: "invalid_request" });
    }
    const itemId = String(item.purchase_item_id || "");
    const qty = Number(item.qty);
    if (!/^[1-9]\d*$/.test(itemId) || !Number.isInteger(qty) || qty <= 0) {
      return sendJson(res, 400, { error: "invalid_item" });
    }
    if (requested.has(itemId)) {
      return sendJson(res, 400, { error: "duplicate_item" });
    }
    requested.set(itemId, qty);
  }
  if (requested.size === 0) {
    return sendJson(res, 400, { error: "invalid_request" });
  }

  let client = null;
  try {
    client = await pool.connect();
    await client.query("BEGIN");

    const purchaseRes = await client.query(
      `SELECT id, po_number, receiving_status FROM purchases WHERE id = $1 FOR UPDATE`,
      [purchaseId]
    );
    if (!purchaseRes.rows.length) {
      await client.query("ROLLBACK");
      return sendJson(res, 404, { error: "purchase_not_found" });
    }
    const purchase = purchaseRes.rows[0];

    const itemsRes = await client.query(
      `SELECT id, product_id, product_name, qty, qty_received, harga_beli
         FROM purchase_items WHERE purchase_id = $1 ORDER BY id FOR UPDATE`,
      [purchaseId]
    );
    if (!itemsRes.rows.length) {
      await client.query("ROLLBACK");
      return sendJson(res, 400, { error: "purchase_has_no_items" });
    }
    const itemsById = new Map(itemsRes.rows.map((row) => [String(row.id), row]));

    const received = [];
    for (const [itemId, qty] of requested) {
      const item = itemsById.get(itemId);
      if (!item) {
        await client.query("ROLLBACK");
        return sendJson(res, 400, { error: "purchase_item_mismatch", purchase_item_id: itemId });
      }
      const remaining = Number(item.qty) - Number(item.qty_received);
      if (qty > remaining) {
        await client.query("ROLLBACK");
        return sendJson(res, 409, {
          error: "qty_exceeds_remaining",
          purchase_item_id: itemId,
          remaining,
        });
      }

      const productRes = await client.query(
        `SELECT id, name, stock FROM products WHERE id = $1 FOR UPDATE`,
        [item.product_id]
      );
      if (!productRes.rows.length) {
        await client.query("ROLLBACK");
        return sendJson(res, 404, { error: "product_not_found", product_id: item.product_id });
      }
      const product = productRes.rows[0];
      const qtyBefore = Number(product.stock) || 0;
      const qtyAfter = qtyBefore + qty;
      // Modal = harga beli terakhir, TETAPI hanya bila harga beli PO > 0.
      // Harga 0/kosong (barang bonus / lupa isi) tidak boleh menghapus modal lama.
      const modal = Number(item.harga_beli);
      if (Number.isFinite(modal) && modal > 0) {
        await client.query(
          `UPDATE products SET stock = $1, modal = $2 WHERE id = $3`,
          [qtyAfter, modal, product.id]
        );
      } else {
        await client.query(
          `UPDATE products SET stock = $1 WHERE id = $2`,
          [qtyAfter, product.id]
        );
      }
      await client.query(
        `UPDATE purchase_items SET qty_received = qty_received + $1 WHERE id = $2`,
        [qty, item.id]
      );
      await client.query(
        `INSERT INTO stock_mutations (
           product_id, product_name, type, quantity,
           qty_before, qty_after, source, sync_status, created_at
         ) VALUES ($1,$2,'IN',$3,$4,$5,$6,'synced',now())`,
        [
          product.id,
          product.name || item.product_name || null,
          qty,
          qtyBefore,
          qtyAfter,
          "Penerimaan PO " + (purchase.po_number || purchaseId) + olehPelaku(req),
        ]
      );
      received.push({
        purchase_item_id: item.id,
        product_id: product.id,
        qty,
        qty_before: qtyBefore,
        qty_after: qtyAfter,
      });
    }

    const receivedMap = new Map(received.map((r) => [String(r.purchase_item_id), r.qty]));
    const allReceived = itemsRes.rows.every((item) => {
      const added = receivedMap.get(String(item.id)) || 0;
      return Number(item.qty_received) + added >= Number(item.qty);
    });
    const someReceived = itemsRes.rows.some((item) => {
      const added = receivedMap.get(String(item.id)) || 0;
      return Number(item.qty_received) + added > 0;
    });
    const receivingStatus = allReceived ? "Diterima" : someReceived ? "Sebagian" : "Belum";

    await client.query(
      `UPDATE purchases SET receiving_status = $1 WHERE id = $2`,
      [receivingStatus, purchaseId]
    );
    await client.query("COMMIT");
    // Realtime: stok produk yang diterima langsung dikirim (nilai terbaru).
    scheduleStockPush(received.map((row) => row.product_id));
    return sendJson(res, 200, {
      data: { ok: true, purchase_id: Number(purchaseId), receiving_status: receivingStatus, received },
    });
  } catch (err) {
    if (client) {
      try { await client.query("ROLLBACK"); } catch {}
    }
    console.error("gudang receive failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  } finally {
    if (client) client.release();
  }
}

// --- Revisi PO (Pembelian): ubah kepala + item PO yang sudah tersimpan ---
// Permintaan Dika 3 Des: PO yang keliru bisa diralat. Selisih qty diterima
// langsung dikoreksi ke stok (mutasi IN/OUT "Revisi PO ...") dalam satu transaksi,
// lalu stok produk terdampak dikirim ke Shopee.
const PO_PAY_STATUS = ["Belum", "Sebagian", "Lunas"];

function parsePoRevision(data) {
  if (!data || typeof data !== "object" || !Array.isArray(data.items)) return null;
  const head = {};
  if (data.po_number != null) {
    const s = String(data.po_number).trim();
    if (!s || s.length > 60) return null;
    head.po_number = s;
  }
  if (data.supplier_id != null) {
    if (!/^[1-9]\d*$/.test(String(data.supplier_id))) return null;
    head.supplier_id = Number(data.supplier_id);
  }
  if (data.purchase_date != null) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(data.purchase_date))) return null;
    head.purchase_date = String(data.purchase_date);
  }
  if (data.payment_status != null) {
    if (!PO_PAY_STATUS.includes(data.payment_status)) return null;
    head.payment_status = data.payment_status;
  }
  const items = [];
  const seenIds = new Set();
  for (const it of data.items) {
    if (!it || typeof it !== "object") return null;
    const id = it.purchase_item_id == null || it.purchase_item_id === "" ? null : String(it.purchase_item_id);
    if (id !== null && (!/^[1-9]\d*$/.test(id) || seenIds.has(id))) return null;
    if (id !== null) seenIds.add(id);
    const productId = String(it.product_id || "");
    const qty = Number(it.qty);
    const harga = Number(it.harga_beli);
    const qtyReceived = it.qty_received == null ? null : Number(it.qty_received);
    if (!/^[1-9]\d*$/.test(productId)) return null;
    if (!Number.isInteger(qty) || qty <= 0) return null;
    if (!Number.isInteger(harga) || harga < 0) return null;
    if (qtyReceived !== null && (!Number.isInteger(qtyReceived) || qtyReceived < 0 || qtyReceived > qty)) return null;
    items.push({ id, product_id: Number(productId), qty, harga_beli: harga, qty_received: qtyReceived });
  }
  if (!items.length) return null;
  return { head, items };
}

async function handlePurchaseRevise(req, res, purchaseId, user) {
  if (!/^[1-9]\d*$/.test(String(purchaseId || ""))) {
    return sendJson(res, 400, { error: "invalid_purchase_id" });
  }
  const { error, data } = await readJsonBody(req, 256 * 1024);
  const rev = error ? null : parsePoRevision(data);
  if (!rev) return sendJson(res, 400, { error: "invalid_request" });

  let client = null;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const purchaseRes = await client.query(
      `SELECT id, po_number, receiving_status FROM purchases WHERE id = $1 FOR UPDATE`,
      [purchaseId]
    );
    if (!purchaseRes.rows.length) {
      await client.query("ROLLBACK");
      return sendJson(res, 404, { error: "purchase_not_found" });
    }
    const purchase = purchaseRes.rows[0];
    const itemsRes = await client.query(
      `SELECT id, product_id, product_name, qty, qty_received, harga_beli
         FROM purchase_items WHERE purchase_id = $1 ORDER BY id FOR UPDATE`,
      [purchaseId]
    );
    const oldById = new Map(itemsRes.rows.map((row) => [String(row.id), row]));
    for (const it of rev.items) {
      if (it.id === null) continue;
      const old = oldById.get(it.id);
      if (!old) {
        await client.query("ROLLBACK");
        return sendJson(res, 400, { error: "purchase_item_mismatch", purchase_item_id: it.id });
      }
      // Ganti produk pada baris yang sudah ada tidak boleh: hapus baris & tambah baru.
      if (Number(old.product_id) !== it.product_id) {
        await client.query("ROLLBACK");
        return sendJson(res, 400, { error: "product_change_not_allowed", purchase_item_id: it.id });
      }
    }

    const poLabel = rev.head.po_number || purchase.po_number || String(purchaseId);
    const source = "Revisi PO " + poLabel + (user && user.name ? " oleh " + String(user.name) : "");
    const changes = [];
    // Koreksi stok satu produk sebesar delta (+ masuk, - keluar).
    async function adjustStock(productId, fallbackName, delta) {
      if (!delta) return;
      const productRes = await client.query(
        `SELECT id, name, stock FROM products WHERE id = $1 FOR UPDATE`,
        [productId]
      );
      if (!productRes.rows.length) {
        const e = new Error("product_not_found");
        e.code = "PRODUCT_NOT_FOUND";
        e.productId = productId;
        throw e;
      }
      const product = productRes.rows[0];
      const qtyBefore = Number(product.stock) || 0;
      const qtyAfter = qtyBefore + delta;
      await client.query(`UPDATE products SET stock = $1 WHERE id = $2`, [qtyAfter, product.id]);
      await client.query(
        `INSERT INTO stock_mutations (
           product_id, product_name, type, quantity,
           qty_before, qty_after, source, sync_status, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,'synced',now())`,
        [product.id, product.name || fallbackName || null, delta > 0 ? "IN" : "OUT",
          Math.abs(delta), qtyBefore, qtyAfter, source]
      );
      changes.push({ product_id: product.id, delta, qty_before: qtyBefore, qty_after: qtyAfter });
    }

    // 1) Baris lama yang dihapus: stok yang sudah diterima ditarik kembali.
    const keptIds = new Set(rev.items.filter((it) => it.id !== null).map((it) => it.id));
    for (const old of itemsRes.rows) {
      if (keptIds.has(String(old.id))) continue;
      await adjustStock(old.product_id, old.product_name, -(Number(old.qty_received) || 0));
      await client.query(`DELETE FROM purchase_items WHERE id = $1`, [old.id]);
    }
    // 2) Baris diubah / baru.
    const finalItems = [];
    for (const it of rev.items) {
      const old = it.id === null ? null : oldById.get(it.id);
      const oldReceived = old ? Number(old.qty_received) || 0 : 0;
      const newReceived = it.qty_received === null ? Math.min(oldReceived, it.qty) : it.qty_received;
      const subtotal = it.qty * it.harga_beli;
      if (old) {
        await client.query(
          `UPDATE purchase_items SET qty = $1, qty_received = $2, harga_beli = $3, subtotal = $4 WHERE id = $5`,
          [it.qty, newReceived, it.harga_beli, subtotal, old.id]
        );
        await adjustStock(old.product_id, old.product_name, newReceived - oldReceived);
      } else {
        const nameRes = await client.query(`SELECT name FROM products WHERE id = $1`, [it.product_id]);
        if (!nameRes.rows.length) {
          await client.query("ROLLBACK");
          return sendJson(res, 404, { error: "product_not_found", product_id: it.product_id });
        }
        await client.query(
          `INSERT INTO purchase_items (purchase_id, product_id, product_name, qty, qty_received, harga_beli, subtotal)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [purchaseId, it.product_id, nameRes.rows[0].name, it.qty, newReceived, it.harga_beli, subtotal]
        );
        await adjustStock(it.product_id, nameRes.rows[0].name, newReceived);
      }
      // Harga beli diralat pada barang yang sudah diterima -> modal ikut diralat,
      // asal tidak ada PO lebih baru yang sudah diterima untuk produk ini.
      const priceChanged = !old || Number(old.harga_beli) !== it.harga_beli;
      if (priceChanged && it.harga_beli > 0 && newReceived > 0) {
        await client.query(
          `UPDATE products SET modal = $1 WHERE id = $2 AND NOT EXISTS (
             SELECT 1 FROM purchase_items pi WHERE pi.product_id = $2
                AND pi.purchase_id > $3 AND pi.qty_received > 0)`,
          [it.harga_beli, it.product_id, purchaseId]
        );
      }
      finalItems.push({ qty: it.qty, qty_received: newReceived });
    }

    const allReceived = finalItems.every((i) => i.qty_received >= i.qty);
    const someReceived = finalItems.some((i) => i.qty_received > 0);
    const receivingStatus = allReceived ? "Diterima" : someReceived ? "Sebagian" : "Belum";
    const sets = ["receiving_status = $1"];
    const params = [receivingStatus];
    for (const key of ["po_number", "supplier_id", "purchase_date", "payment_status"]) {
      if (rev.head[key] === undefined) continue;
      params.push(rev.head[key]);
      sets.push(`${key} = $${params.length}`);
    }
    params.push(purchaseId);
    await client.query(`UPDATE purchases SET ${sets.join(", ")} WHERE id = $${params.length}`, params);
    await client.query("COMMIT");
    const pushIds = [...new Set(changes.map((c) => c.product_id))];
    if (pushIds.length) scheduleStockPush(pushIds);
    return sendJson(res, 200, {
      data: { ok: true, purchase_id: Number(purchaseId), receiving_status: receivingStatus, stock_changes: changes },
    });
  } catch (err) {
    if (client) {
      try { await client.query("ROLLBACK"); } catch {}
    }
    if (err && err.code === "PRODUCT_NOT_FOUND") {
      return sendJson(res, 404, { error: "product_not_found", product_id: err.productId });
    }
    if (err && err.code === "23505") return sendJson(res, 409, { error: "po_number_taken" });
    console.error("purchase revise failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  } finally {
    if (client) client.release();
  }
}

// --- Mulai opname (Gudang): endpoint tervalidasi ---
async function handleGudangOpnameStart(req, res) {
  const { error, data } = await readJsonBody(req, 16 * 1024);
  if (error || !data || typeof data !== "object") {
    return sendJson(res, 400, { error: "invalid_request" });
  }
  const zone = typeof data.zone === "string" ? data.zone.trim() : "";
  if (!zone || zone.length > 120) {
    return sendJson(res, 400, { error: "invalid_zone" });
  }
  const officer = req.user && req.user.name ? String(req.user.name) : "?";
  const id = "OPN-" + Date.now().toString(36).toUpperCase() + "-" + Math.random().toString(36).slice(2, 6).toUpperCase();
  try {
    const { rows } = await pool.query(
      `INSERT INTO warehouse_opname (id, zone, officer, status)
       VALUES ($1,$2,$3,'open')
       RETURNING id, zone, officer, session_date, status, created_at`,
      [id, zone, officer]
    );
    return sendJson(res, 200, { data: rows[0] });
  } catch (err) {
    console.error("gudang opname start failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

function normalizeAuditText(value) {
  return String(value == null ? "" : value)
    .replace(/[\u0000-\u001F\u007F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// " - oleh <nama>" untuk keterangan mutasi stok (siapa yang mengubah). Kosong bila tak diketahui.
function olehPelaku(req) {
  const nama = normalizeAuditText(req && req.user && req.user.name);
  return nama ? " - oleh " + nama : "";
}

// --- Penyesuaian stok pusat (Persediaan/Pembelian/owner) ---
// Satu transaksi: update products.stock + tepat satu stock_mutations.
const MAX_STOCK_ADJUSTMENT = 1000000000000; // 1e12, batas aman API
const MAX_STOCK_DECIMALS = 6;

// Riwayat Akuntansi per tanggal WIB (+ nama pencatat). Logika di akuntansi-riwayat.js.
async function handleAkuntansiRiwayat(req, res) {
  const q = parseRiwayatQuery(new URL(req.url, "http://localhost").searchParams);
  if (q.error) return sendJson(res, 400, { error: q.error });
  try {
    const { text, params } = sqlRiwayat(q);
    const { rows } = await pool.query(text, params);
    const terpotong = rows.length > MAKS_BARIS;
    const data = terpotong ? rows.slice(0, MAKS_BARIS) : rows;
    return sendJson(res, 200, { data, ringkas: ringkasRiwayat(data), terpotong, filter: q });
  } catch (err) {
    console.error("akuntansi-riwayat:", err && err.message);
    return sendJson(res, 500, { error: "server_error" });
  }
}

// Laporan barang rusak/kedaluwarsa per tanggal WIB (dari stock_mutations, lihat barang-rusak.js).
async function handleBarangRusak(req, res) {
  const q = parseRusakQuery(new URL(req.url, "http://localhost").searchParams);
  if (q.error) return sendJson(res, 400, { error: q.error });
  try {
    const { rows } = await pool.query(SQL_BARANG_RUSAK, [q.dari, q.sampai, POLA_RUSAK]);
    return sendJson(res, 200, { data: ringkasRusak(rows), filter: q });
  } catch (err) {
    console.error("barang-rusak:", err && err.message);
    return sendJson(res, 500, { error: "server_error" });
  }
}

async function handleStockAdjustment(req, res) {
  const { error, data } = await readJsonBody(req, 64 * 1024);
  if (error || !data || typeof data !== "object") {
    return sendJson(res, 400, { error: "invalid_request" });
  }
  const productId = String(data.product_id || "");
  const direction = String(data.direction || "").toLowerCase();
  // Jenis pilihan dari Edit Stok (fisik/rusak/lainnya) -> alasan baku; tanpa jenis = alasan bebas.
  const pilihan = alasanPenyesuaian(data.kategori, data.reason, direction, data.dari === "monitor_stok");
  if (pilihan.error) return sendJson(res, 400, { error: pilihan.error });
  const reason = normalizeAuditText(pilihan.reason !== null ? pilihan.reason : data.reason);
  let quantityText = "";
  if (typeof data.quantity === "number") {
    quantityText = Number.isFinite(data.quantity) ? String(data.quantity) : "";
  } else if (typeof data.quantity === "string") {
    quantityText = data.quantity.trim();
  }
  const quantityRegex = new RegExp("^\\d+(?:\\.\\d{1," + MAX_STOCK_DECIMALS + "})?$");
  const quantity = Number(quantityText);
  if (!/^[1-9]\d*$/.test(productId)) {
    return sendJson(res, 400, { error: "invalid_product_id" });
  }
  if (direction !== "in" && direction !== "out") {
    return sendJson(res, 400, { error: "invalid_direction" });
  }
  if (!quantityRegex.test(quantityText) ||
      !Number.isFinite(quantity) ||
      quantity <= 0 ||
      quantity > MAX_STOCK_ADJUSTMENT) {
    return sendJson(res, 400, { error: "invalid_quantity" });
  }
  if (!reason || reason.length > 500) {
    return sendJson(res, 400, { error: "invalid_reason" });
  }

  const actor = normalizeAuditText(req.user && req.user.name) || "?";
  let client = null;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT id, name, stock::text AS stock,
              CASE WHEN $2 = 'in'
                   THEN (stock + $3::numeric)::text
                   ELSE (stock - $3::numeric)::text
              END AS stock_after,
              CASE WHEN $2 = 'out' AND stock - $3::numeric < 0
                   THEN true ELSE false
              END AS negative
         FROM products WHERE id = $1 FOR UPDATE`,
      [productId, direction, quantityText]
    );
    if (!rows.length) {
      await client.query("ROLLBACK");
      return sendJson(res, 404, { error: "product_not_found" });
    }
    const product = rows[0];
    if (product.stock === null || product.stock === undefined || product.stock_after === null) {
      await client.query("ROLLBACK");
      return sendJson(res, 409, { error: "invalid_stock_state" });
    }
    const stockBefore = Number(product.stock);
    const stockAfter = Number(product.stock_after);
    if (!Number.isFinite(stockBefore) || !Number.isFinite(stockAfter)) {
      await client.query("ROLLBACK");
      return sendJson(res, 409, { error: "invalid_stock_state" });
    }
    // Hitung fisik dari Monitor Stok: stok berubah sejak dilihat staf -> selisih basi, minta konfirmasi.
    if (stokDasarBasi(data.stok_dasar, stockBefore, data.kategori)) {
      let perubahan = [];
      try {
        perubahan = ringkasPerubahan((await client.query(SQL_PERUBAHAN_TERAKHIR, [productId])).rows);
      } catch (e) {
        perubahan = [];
      }
      await client.query("ROLLBACK");
      return sendJson(res, 409, {
        error: "stok_berubah",
        message: "Stok sudah berubah sejak form dibuka.",
        stock_now: stockBefore,
        perubahan,
      });
    }
    if (product.negative === true || stockAfter < 0) {
      await client.query("ROLLBACK");
      return sendJson(res, 409, {
        error: "insufficient_stock",
        message: "Stok tidak boleh negatif.",
        stock_before: stockBefore,
        quantity,
      });
    }

    await client.query(
      "UPDATE products SET stock = $1::numeric WHERE id = $2",
      [product.stock_after, product.id]
    );
    const source = "Penyesuaian Stok (" + (direction === "in" ? "IN" : "OUT") + ") - " + reason + " - oleh " + actor;
    const { rows: inserted } = await client.query(
      `INSERT INTO stock_mutations (
         product_id, product_name, type, quantity,
         qty_before, qty_after, source, sync_status, created_at
       ) VALUES ($1,$2,$3,$4::numeric,$5::numeric,$6::numeric,$7,'synced',now())
       RETURNING id`,
      [
        product.id,
        product.name || null,
        direction === "in" ? "IN" : "OUT",
        quantityText,
        product.stock,
        product.stock_after,
        source,
      ]
    );
    await client.query("COMMIT");
    // Realtime: kirim stok terbaru hasil penyesuaian ke listing Shopee.
    scheduleStockPush(product.id);
    return sendJson(res, 200, {
      data: {
        ok: true,
        product_id: product.id,
        product_name: product.name || null,
        direction,
        quantity,
        stock_before: stockBefore,
        stock_after: stockAfter,
        mutation_id: inserted[0] ? inserted[0].id : null,
        source,
      },
    });
  } catch (err) {
    if (client) {
      try { await client.query("ROLLBACK"); } catch {}
    }
    console.error("stock adjustment failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  } finally {
    if (client) client.release();
  }
}

// --- Tindak lanjut mutasi stok lama (Gudang/Persediaan) ---
// Mekanisme baru tidak punya antrean retry. Tombol ini hanya memicu pengiriman
// stok TERBARU products.stock ke listing produk tersebut, lalu menutup baris
// histori lama sebagai terminal (tidak dihapus).
async function handleStockMutationRetry(req, res, mutationId) {
  if (!/^[1-9]\d*$/.test(String(mutationId || ""))) {
    return sendJson(res, 400, { error: "invalid_mutation_id" });
  }
  try {
    const { rows } = await pool.query(
      `UPDATE stock_mutations m
          SET sync_status = 'synced', shopee_sync_at = now()
        WHERE m.id = $1 AND m.sync_status IN ('pending','failed')
          AND EXISTS (SELECT 1 FROM products p WHERE p.id = m.product_id)
        RETURNING id, product_id, sync_status`,
      [mutationId]
    );
    if (!rows.length) {
      return sendJson(res, 404, { error: "mutation_not_found_or_not_pending" });
    }
    scheduleStockPush(rows[0].product_id);
    return sendJson(res, 200, { data: { ...rows[0], pushed: "latest_stock" } });
  } catch (err) {
    console.error("stock mutation follow-up failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

// --- Employee admin (owner): buat user + reset password (password_hash lokal) ---
async function handleEmployeesPost(req, res) {
  const { error, data } = await readJsonBody(req, 64 * 1024);
  if (error || !data || typeof data !== "object") {
    return sendJson(res, 400, { error: "invalid_request" });
  }
  const action = data.action;
  try {
    if (action === "create") {
      const phone = nonEmptyString(data.phone) ? data.phone : "";
      const fullName = nonEmptyString(data.full_name) ? data.full_name : "";
      const role = nonEmptyString(data.role) ? data.role : "";
      const password = nonEmptyString(data.password) ? data.password : "";
      if (!phone || !fullName || !role || password.length < 6) {
        return sendJson(res, 400, { error: "invalid_request" });
      }
      if (!isAllowedEmployeeRole(role)) {
        return sendJson(res, 400, { error: "invalid_role" });
      }
      if (!Array.isArray(data.menus) || data.menus.length === 0) {
        return sendJson(res, 400, { error: "invalid_menus" });
      }
      const uniqueMenus = [...new Set(data.menus.map((m) => String(m)))];
      if (uniqueMenus.some((m) => !isAllowedMenuToken(m))) {
        return sendJson(res, 400, { error: "invalid_menus" });
      }
      const exists = await pool.query("SELECT id FROM app_users WHERE phone = $1", [phone]);
      if (exists.rows.length) return sendJson(res, 409, { error: "phone_exists" });
      const hash = await hashPassword(password);
      const menus = JSON.stringify(uniqueMenus);
      const { rows } = await pool.query(
        `INSERT INTO app_users (phone, full_name, role, role_label, menus, status, password_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, phone, full_name, role, role_label, menus, status`,
        [phone, fullName, role, data.role_label || role, menus, data.status || "ACTIVE", hash]
      );
      return sendJson(res, 200, { data: rows[0] });
    }
    if (action === "reset_password") {
      const id = data.id || data.auth_user_id;
      const password = nonEmptyString(data.password) ? data.password : "";
      if (!id || password.length < 6) return sendJson(res, 400, { error: "invalid_request" });
      const hash = await hashPassword(password);
      const { rows } = await pool.query(
        "UPDATE app_users SET password_hash = $1 WHERE id = $2 OR (auth_user_id IS NOT NULL AND auth_user_id = $2) RETURNING id",
        [hash, id]
      );
      if (!rows.length) return sendJson(res, 404, { error: "user_not_found" });
      return sendJson(res, 200, { data: { status: "ok" } });
    }
    return sendJson(res, 400, { error: "unknown_action" });
  } catch (err) {
    console.error("employees POST failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

// --- Kehadiran (absen kamera) ---
// Identitas diambil dari req.user (JWT → app_users), waktu dari server
// (NOW() AT TIME ZONE 'Asia/Jakarta'). Foto = data URL (base64) selfie
// langsung dari kamera. Cegah absen ganda via UNIQUE(employee_id, work_date).
//
// Geofence: absen (dengan foto maupun tanpa foto) hanya boleh dilakukan di
// area toko. Titik pusat & radius dapat diatur lewat environment, tanpa
// mengubah skema database. Validasi dilakukan di server (bukan hanya UI).
const ATTENDANCE_PHOTO_MAX = 2 * 1024 * 1024; // batas panjang string data URL

function attendanceEnvNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

const ATTENDANCE_STORE_LAT = (() => {
  const v = attendanceEnvNumber("ATTENDANCE_STORE_LAT", -6.2589796);
  return v >= -90 && v <= 90 ? v : -6.2589796;
})();

const ATTENDANCE_STORE_LNG = (() => {
  const v = attendanceEnvNumber("ATTENDANCE_STORE_LNG", 106.9813076);
  return v >= -180 && v <= 180 ? v : 106.9813076;
})();

const ATTENDANCE_STORE_RADIUS_M = (() => {
  const v = attendanceEnvNumber("ATTENDANCE_STORE_RADIUS_M", 20);
  return v > 0 && v <= 5000 ? v : 20;
})();

// Hanya akun ini yang boleh melihat ISI foto presensi (data URL).
// Default: Rizkin (owner) & Bos Warsito Broiler (HR). Bisa dioverride lewat
// ATTENDANCE_PHOTO_VIEWER_IDS (daftar UUID dipisah koma) tanpa ubah kode.
const DEFAULT_ATTENDANCE_PHOTO_VIEWER_IDS = [
  "7901fd69-9393-4fea-92d3-f6827a172a2a", // Rizkin
  "447a17c8-75c9-472e-8922-4f6a222f53f0", // Bos Warsito Broiler
];

const ATTENDANCE_PHOTO_VIEWER_IDS = new Set(
  (process.env.ATTENDANCE_PHOTO_VIEWER_IDS || DEFAULT_ATTENDANCE_PHOTO_VIEWER_IDS.join(","))
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean)
);

function canViewAttendancePhotos(user) {
  return !!user && ATTENDANCE_PHOTO_VIEWER_IDS.has(String(user.id || "").toLowerCase());
}

// Jarak permukaan bumi (meter) antara dua koordinat — rumus Haversine.
function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

// Validasi koordinat dari klien. Mengembalikan salah satu:
//   { ok:true, latitude, longitude, accuracy }
//   { ok:false, error:"location_required" }
//   { ok:false, error:"outside_store_area", distanceM, radiusM }
function normalizeAttendanceLocation(data) {
  const readNum = (v) => {
    if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
    if (typeof v === "string" && v.trim() !== "") {
      const n = Number(v);
      return Number.isFinite(n) ? n : NaN;
    }
    return NaN;
  };
  const latitude = readNum(data && data.latitude);
  const longitude = readNum(data && data.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    return { ok: false, error: "location_required" };
  }
  const accuracyRaw = readNum(data && data.accuracy);
  const accuracy = Number.isFinite(accuracyRaw) && accuracyRaw >= 0 ? accuracyRaw : null;
  const distanceM = haversineMeters(
    latitude, longitude, ATTENDANCE_STORE_LAT, ATTENDANCE_STORE_LNG
  );
  if (distanceM > ATTENDANCE_STORE_RADIUS_M) {
    return {
      ok: false,
      error: "outside_store_area",
      distanceM: Math.ceil(distanceM),
      radiusM: ATTENDANCE_STORE_RADIUS_M,
    };
  }
  return { ok: true, latitude, longitude, accuracy, distanceM };
}

// Validasi KETAT: seluruh string wajib data URL gambar + base64 murni.
// Menolak payload yang menyelipkan kutip/< > (vektor stored XSS).
const SELFIE_DATA_URL_RE = /^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

function isSelfieDataUrl(v) {
  return typeof v === "string" && SELFIE_DATA_URL_RE.test(v);
}

// Normalisasi foto absen:
//   null / undefined  → { ok:true, photo:null }  (alur "Lanjutkan Tanpa Foto")
//   data URL valid    → { ok:true, photo:<string> }
//   selain itu        → { ok:false } (invalid) / { ok:false, tooLarge:true }
// TIDAK membuat foto palsu; foto kosong tetap null.
function normalizeAttendancePhoto(raw) {
  if (raw === null || raw === undefined) return { ok: true, photo: null };
  if (typeof raw !== "string" || !SELFIE_DATA_URL_RE.test(raw)) return { ok: false };
  if (raw.length > ATTENDANCE_PHOTO_MAX) return { ok: false, tooLarge: true };
  return { ok: true, photo: raw };
}

async function handleAttendanceCheck(req, res, kind) {
  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    return sendJson(res, 415, { error: "unsupported_media_type" });
  }
  if (isAttendanceRateLimited(req.user && req.user.id)) {
    return sendJson(res, 429, { error: "too_many_attempts" });
  }
  try {
    const { error, data } = await readJsonBody(req, 3 * 1024 * 1024);
    if (error === "too_large") return sendJson(res, 413, { error: "photo_too_large" });
    if (error || !data || typeof data !== "object") return sendJson(res, 400, { error: "invalid_request" });

    // Foto boleh null (alur tanpa foto) atau data URL selfie valid.
    const norm = normalizeAttendancePhoto(data.photo);
    if (!norm.ok) {
      return sendJson(res, norm.tooLarge ? 413 : 400,
        { error: norm.tooLarge ? "photo_too_large" : "invalid_photo" });
    }
    const photo = norm.photo; // null = tanpa foto

    // Wajib berada di area toko — berlaku untuk selfie maupun tanpa foto.
    // Klien boleh mengirim angka/string; server tetap sumber kebenaran.
    const loc = normalizeAttendanceLocation(data);
    if (!loc.ok) {
      if (loc.error === "outside_store_area") {
        return sendJson(res, 422, {
          error: "outside_store_area",
          distance_m: loc.distanceM,
          radius_m: loc.radiusM,
        });
      }
      return sendJson(res, 400, { error: "location_required" });
    }

    const userId = req.user.id;
    const name = req.user.name || req.user.phone || "?";

    const { rows } = await pool.query(
      `SELECT id, check_in_at, check_out_at,
              work_date::text AS work_date
         FROM public.attendance_clock
        WHERE employee_id = $1
          AND work_date = (NOW() AT TIME ZONE 'Asia/Jakarta')::date
        LIMIT 1`,
      [userId]
    );
    let row = rows[0];
    // Shift lintas tengah malam (shift 2 / rolling): absen pulang memakai absen
    // masuk terakhir yang belum ditutup dalam ATTENDANCE_OPEN_HOURS terakhir,
    // bukan hanya baris bertanggal hari ini.
    const open = await findOpenAttendance(userId);

    if (kind === "in") {
      if (row && row.check_in_at) return sendJson(res, 409, { error: "already_checked_in" });
      if (row) {
        const upd = await pool.query(
          `UPDATE public.attendance_clock
              SET check_in_at = NOW(), check_in_photo = $2, updated_at = NOW()
            WHERE id = $1 AND check_in_at IS NULL
            RETURNING id, work_date::text AS work_date, check_in_at, check_out_at`,
          [row.id, photo]
        );
        if (!upd.rows.length) return sendJson(res, 409, { error: "already_checked_in" });
        return sendJson(res, 200, { data: upd.rows[0] });
      }
      const ins = await pool.query(
        `INSERT INTO public.attendance_clock
           (employee_id, employee_name, work_date, check_in_at, check_in_photo)
         VALUES ($1, $2, (NOW() AT TIME ZONE 'Asia/Jakarta')::date, NOW(), $3)
         ON CONFLICT (employee_id, work_date) DO NOTHING
         RETURNING id, work_date::text AS work_date, check_in_at, check_out_at`,
        [userId, name, photo]
      );
      if (!ins.rows.length) return sendJson(res, 409, { error: "already_checked_in" });
      return sendJson(res, 200, { data: ins.rows[0] });
    }

    // kind === "out"
    if (open) {
      row = open;
    } else {
      if (!row || !row.check_in_at) return sendJson(res, 409, { error: "not_checked_in" });
      if (row.check_out_at) return sendJson(res, 409, { error: "already_checked_out" });
    }
    const upd = await pool.query(
      `UPDATE public.attendance_clock
          SET check_out_at = NOW(), check_out_photo = $2, updated_at = NOW()
        WHERE id = $1 AND check_out_at IS NULL
        RETURNING id, work_date::text AS work_date, check_in_at, check_out_at`,
      [row.id, photo]
    );
    if (!upd.rows.length) return sendJson(res, 409, { error: "already_checked_out" });
    return sendJson(res, 200, { data: upd.rows[0] });
  } catch (err) {
    console.error("attendance check failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

// Konfigurasi geofence untuk UI Presensi (bukan rahasia: titik toko publik).
async function handleAttendanceConfig(req, res) {
  return sendJson(res, 200, {
    data: {
      latitude: ATTENDANCE_STORE_LAT,
      longitude: ATTENDANCE_STORE_LNG,
      radius_m: ATTENDANCE_STORE_RADIUS_M,
    },
  });
}

const ATTENDANCE_OPEN_HOURS = 18;

// Absen masuk terakhir yang belum pulang, maksimal ATTENDANCE_OPEN_HOURS jam lalu.
async function findOpenAttendance(employeeId) {
  const { rows } = await pool.query(
    `SELECT id, check_in_at, check_out_at, work_date::text AS work_date
       FROM public.attendance_clock
      WHERE employee_id = $1
        AND check_in_at IS NOT NULL
        AND check_out_at IS NULL
        AND check_in_at > NOW() - ($2::int * INTERVAL '1 hour')
      ORDER BY check_in_at DESC
      LIMIT 1`,
    [employeeId, ATTENDANCE_OPEN_HOURS]
  );
  return rows[0] || null;
}

async function handleAttendanceMe(req, res) {
  try {
    const open = await findOpenAttendance(req.user.id);
    if (open) return sendJson(res, 200, { data: open });
    const { rows } = await pool.query(
      `SELECT id, work_date::text AS work_date, check_in_at, check_out_at
         FROM public.attendance_clock
        WHERE employee_id = $1
          AND work_date = (NOW() AT TIME ZONE 'Asia/Jakarta')::date
        LIMIT 1`,
      [req.user.id]
    );
    return sendJson(res, 200, { data: rows[0] || null });
  } catch (err) {
    console.error("attendance me failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

// Rekap presensi bulanan (HR/owner). Isi foto hanya untuk akun yang berhak;
// pembaca lain tetap menerima jam + penanda ada/tidaknya foto.
// month = 0-11 (mengikuti indeks bulan di frontend).
async function handleAttendanceRekap(req, res) {
  try {
    const u = new URL(req.url, "http://localhost");
    const year = Number(u.searchParams.get("year"));
    const month = Number(u.searchParams.get("month"));
    if (!Number.isInteger(year) || year < 2000 || year > 2100 ||
        !Number.isInteger(month) || month < 0 || month > 11) {
      return sendJson(res, 400, { error: "invalid_period" });
    }
    const canSeePhotos = canViewAttendancePhotos(req.user);
    // Jangan pernah mengambil isi foto dari DB bila akun tidak berhak.
    const photoSelect = canSeePhotos
      ? "check_in_photo, check_out_photo"
      : "NULL::text AS check_in_photo, NULL::text AS check_out_photo";
    const { rows } = await pool.query(
      `SELECT employee_id, employee_name,
              work_date::text AS work_date,
              check_in_at, check_out_at,
              (check_in_photo IS NOT NULL)  AS has_check_in_photo,
              (check_out_photo IS NOT NULL) AS has_check_out_photo,
              ${photoSelect}
         FROM public.attendance_clock
        WHERE work_date >= make_date($1, $2, 1)
          AND work_date <  (make_date($1, $2, 1) + INTERVAL '1 month')
        ORDER BY work_date ASC, check_in_at ASC`,
      [year, month + 1]
    );
    const data = rows.map((r) => ({
      ...r,
      has_check_in_photo: r.has_check_in_photo ?? (r.check_in_photo != null),
      has_check_out_photo: r.has_check_out_photo ?? (r.check_out_photo != null),
      check_in_photo: canSeePhotos ? r.check_in_photo : null,
      check_out_photo: canSeePhotos ? r.check_out_photo : null,
    }));
    return sendJson(res, 200, { data, can_view_photos: canSeePhotos });
  } catch (err) {
    console.error("attendance rekap failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

// --- Shopee (pengganti Edge Function) ---
async function handleShopeeAction(req, res, action) {
  if (!Object.prototype.hasOwnProperty.call(SHOPEE_ACTION_MENUS, action)) {
    return sendJson(res, 404, { error: "unknown_action" });
  }
  if (!shopeeActionAllowed(req.user, action)) {
    return sendJson(res, 403, { error: "forbidden" });
  }
  const { data } = await readJsonBody(req, 64 * 1024);
  const shopId = data && data.shop_id ? String(data.shop_id) : "";
  try {
    if (action === "connect") {
      const r = await connectShop(shopId);
      return sendJson(res, r.ok ? 200 : 400, { data: r });
    }
    if (action === "disconnect") {
      const r = await disconnectShop(shopId);
      return sendJson(res, r.ok ? 200 : 400, { data: r });
    }
    if (action === "pull-orders") {
      const r = await pullOrders(shopId);
      return sendJson(res, 200, { data: r });
    }
    if (action === "pull-products") {
      const r = await pullProducts(shopId);
      return sendJson(res, 200, { data: r });
    }
    if (action === "stock-sync") {
      const r = await syncStock(shopId);
      return sendJson(res, 200, { data: r });
    }
    if (action === "reconcile-stock") {
      const cursor = data && data.cursor != null ? data.cursor : null;
      const r = await reconcileStock(shopId, { cursor });
      return sendJson(res, 200, { data: r });
    }
    if (action === "price-sync") {
      const r = await syncPrice(shopId);
      return sendJson(res, 200, { data: r });
    }
    if (action === "publish") {
      return sendJson(res, 200, { data: { ok: false, error: "publish produk Shopee belum tersedia via API lokal (perlu kredensial + atribut produk)" } });
    }
    return sendJson(res, 404, { error: "unknown_action" });
  } catch (err) {
    console.error(`shopee ${action} failed:`, err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

async function handleRpc(req, res, name) {
  try {
    if (name === "close_opname") {
      if (!checkMenuAccess(req.user, "gudang")) return sendJson(res, 403, { error: "forbidden" });
      const { data } = await readJsonBody(req, 64 * 1024);
      const opnameId = data && data.p_opname_id ? String(data.p_opname_id) : "";
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const { rows: wm } = await client.query("SELECT COALESCE(MAX(id), 0) AS id FROM stock_mutations");
        const watermark = Number(wm[0] && wm[0].id) || 0;
        const { rows } = await client.query("SELECT close_opname($1) AS result", [opnameId]);
        // Baris histori stok dari fungsi DB bukan antrean → terminal.
        await client.query(
          "UPDATE stock_mutations SET sync_status = 'synced', shopee_sync_at = now() WHERE id > $1 AND sync_status = 'pending'",
          [watermark]
        );
        await client.query("COMMIT");
        // Opname bisa menyesuaikan stok banyak produk sekaligus. Rekonsiliasi
        // penuh di background (jarang) mengirim nilai terbaru, tanpa antrean.
        scheduleStockReconcile(null);
        return sendJson(res, 200, { data: rows[0].result });
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    }
    if (name === "accounting_sync_pos") {
      if (!checkMenuAccess(req.user, "akuntansi")) return sendJson(res, 403, { error: "forbidden" });
      const result = await syncPosOrdersToAccounting(pool);
      return sendJson(res, 200, { data: result });
    }
    return sendJson(res, 404, { error: "rpc_not_found" });
  } catch (err) {
    console.error(`rpc ${name} failed:`, err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

async function handleLogin(req, res) {
  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    return sendJson(res, 415, { error: "unsupported_media_type" });
  }
  if (isLoginRateLimited(getClientIp(req))) {
    return sendJson(res, 429, { error: "too_many_attempts" });
  }

  const { error, data } = await readJsonBody(req, 4096);
  if (error === "too_large") {
    return sendJson(res, 413, { error: "payload_too_large" });
  }
  if (error || !data || typeof data !== "object") {
    return sendJson(res, 400, { error: "invalid_request" });
  }

  const phone = data.phone;
  const password = data.password;
  if (!nonEmptyString(phone) || !nonEmptyString(password)) {
    return sendJson(res, 401, { error: "invalid_credentials" });
  }

  try {
    const { rows } = await pool.query(
      "SELECT id, auth_user_id, phone, email, full_name, role, role_label, menus, status, password_hash FROM app_users WHERE phone = $1 LIMIT 1",
      [phone]
    );
    const row = rows[0];
    if (!row) return sendJson(res, 401, { error: "invalid_credentials" });
    if (row.status !== "ACTIVE") {
      return sendJson(res, 401, { error: "invalid_credentials" });
    }
    if (!nonEmptyString(row.password_hash)) {
      return sendJson(res, 401, { error: "invalid_credentials" });
    }
    const ok = await verifyPassword(password, row.password_hash);
    if (!ok) return sendJson(res, 401, { error: "invalid_credentials" });

    const token = signAccessToken({
      id: row.id,
      role: row.role,
      status: row.status,
    });
    return sendJson(res, 200, { token, user: safeUser(row) });
  } catch (err) {
    console.error("login failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

async function handleMe(req, res) {
  const auth = req.headers["authorization"] || "";
  if (!auth.startsWith("Bearer ")) {
    return sendJson(res, 401, { error: "unauthorized" });
  }
  const token = auth.slice("Bearer ".length).trim();
  let payload;
  try {
    payload = verifyAccessToken(token);
  } catch {
    payload = null;
  }
  if (!payload) {
    return sendJson(res, 401, { error: "invalid_token" });
  }

  try {
    const { rows } = await pool.query(
      "SELECT id, auth_user_id, phone, email, full_name, role, role_label, menus, status FROM app_users WHERE id = $1 LIMIT 1",
      [payload.sub]
    );
    const row = rows[0];
    if (!row || row.status !== "ACTIVE") {
      return sendJson(res, 401, { error: "unauthorized" });
    }
    return sendJson(res, 200, { user: safeUser(row) });
  } catch (err) {
    console.error("me lookup failed:", err.message);
    return sendJson(res, 500, { error: "internal_error" });
  }
}

// ============================================================
// PUSH STOK REALTIME — bersifat per-produk (scheduleStockPush di shopee.js).
// Handler yang mengubah stok mendaftarkan product_id-nya sendiri; antrean
// penggabungan hanya di memori proses, BUKAN tabel stock_mutations.
// Selalu mengirim nilai TERBARU products.stock; tidak mengubah stok.
// REALTIME_STOCK_PUSH=0 / SHOPEE_STOCK_PUSH=0 untuk mematikan.
// ============================================================
const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");
  if (req.method === "POST" && pathname === "/api/auth/login") {
    return handleLogin(req, res);
  }
  if (req.method === "GET" && pathname === "/api/auth/me") {
    return handleMe(req, res);
  }
  if (req.method === "GET" && pathname === "/api/health") {
    return handleHealth(res);
  }
  if (req.method === "GET" && pathname === "/api/products") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!isOwnerUser(user) && !userHasAnyMenu(user, PRODUCT_READ_MENUS)) {
      return sendJson(res, 403, { error: "forbidden" });
    }
    return handleProducts(req, res);
  }
  if (req.method === "DELETE" && pathname.startsWith("/api/products/") && pathname.endsWith("/shopee-mapping")) {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "katalog")) return sendJson(res, 403, { error: "forbidden" });
    const productId = pathname.slice("/api/products/".length, -"/shopee-mapping".length);
    return detachProductShopeeMapping(req, res, decodeURIComponent(productId));
  }
  if ((req.method === "GET" || req.method === "PUT") && pathname.startsWith("/api/products/") && pathname.endsWith("/shopee-mapping")) {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "katalog")) return sendJson(res, 403, { error: "forbidden" });
    const productId = decodeURIComponent(pathname.slice("/api/products/".length, -"/shopee-mapping".length));
    if (req.method === "GET") return getProductShopeeMapping(req, res, productId);
    return putProductShopeeMapping(req, res, productId);
  }
  if (req.method === "GET" && pathname === "/api/product-prices") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!isOwnerUser(user) && !userHasAnyMenu(user, PRODUCT_PRICE_READ_MENUS)) {
      return sendJson(res, 403, { error: "forbidden" });
    }
    return handleProductPrices(req, res);
  }
  if (req.method === "PUT" && pathname === "/api/product-prices") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "pricing")) return sendJson(res, 403, { error: "forbidden" });
    return handleProductPricesPut(req, res);
  }
  if (req.method === "GET" && pathname === "/api/platform-cuts") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!isOwnerUser(user) && !userHasAnyMenu(user, PRODUCT_PRICE_READ_MENUS)) {
      return sendJson(res, 403, { error: "forbidden" });
    }
    return handlePlatformCuts(req, res);
  }
  if (req.method === "PUT" && pathname === "/api/platform-cuts") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "pricing")) return sendJson(res, 403, { error: "forbidden" });
    return handlePlatformCutsPut(req, res);
  }
  if (req.method === "GET" && pathname === "/api/customers") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "penjualan")) return sendJson(res, 403, { error: "forbidden" });
    return handleCustomersList(req, res);
  }
  if (req.method === "GET" && pathname === "/api/orders-versi") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkTableAccess(user, "orders", "read") || !checkTableAccess(user, "order_items", "read")) {
      return sendJson(res, 403, { error: "forbidden" });
    }
    return handleOrdersVersi(req, res);
  }
  if (req.method === "POST" && pathname === "/api/orders") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "pos")) return sendJson(res, 403, { error: "forbidden" });
    return handleOrdersPost(req, res);
  }
  if (req.method === "POST" && pathname === "/api/employees") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!isOwnerUser(user)) return sendJson(res, 403, { error: "forbidden" });
    return handleEmployeesPost(req, res);
  }
  if (req.method === "POST" && pathname === "/api/attendance/checkin") {
    const user = await requireAuth(req, res);
    if (!user) return;
    return handleAttendanceCheck(req, res, "in");
  }
  if (req.method === "POST" && pathname === "/api/attendance/checkout") {
    const user = await requireAuth(req, res);
    if (!user) return;
    return handleAttendanceCheck(req, res, "out");
  }
  if (req.method === "GET" && pathname === "/api/attendance/config") {
    const user = await requireAuth(req, res);
    if (!user) return;
    return handleAttendanceConfig(req, res);
  }
  if (req.method === "GET" && pathname === "/api/attendance/me") {
    const user = await requireAuth(req, res);
    if (!user) return;
    return handleAttendanceMe(req, res);
  }
  if (req.method === "GET" && pathname === "/api/attendance/rekap") {
    const user = await requireAuth(req, res);
    if (!user) return;
    // Rekap presensi: HR (menu "hr") atau owner.
    if (!checkMenuAccess(user, "hr")) {
      return sendJson(res, 403, { error: "forbidden" });
    }
    return handleAttendanceRekap(req, res);
  }
  // Catatan pembeli Shopee (message_to_seller) untuk ditampilkan di Proses Pesanan (permintaan Dika 1 Des).
  if (req.method === "GET" && pathname === "/api/orders/catatan-pembeli") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "gudang") && !checkMenuAccess(user, "penjualan")) return sendJson(res, 403, { error: "forbidden" });
    try {
      const { rows } = await pool.query(
        // + batas_kirim (ship_by_date, detik epoch) untuk hitung mundur "Atur pickup dalam ..." (permintaan Dika 1 Des 21.28).
        // + status_shopee: pesanan batal setelah dikemas diberi peringatan merah (inisiatif 5 Des).
        `SELECT internal_order_id AS orderid, raw_payload->>'message_to_seller' AS catatan,
                NULLIF(raw_payload->>'ship_by_date', '')::bigint AS batas_kirim,
                CASE WHEN order_status IN ('CANCELLED', 'IN_CANCEL', 'TO_RETURN') THEN order_status END AS status_shopee
           FROM marketplace_orders
          WHERE internal_order_id IS NOT NULL
            AND (COALESCE(raw_payload->>'message_to_seller', '') <> ''
                 OR COALESCE(raw_payload->>'ship_by_date', '') ~ '^[1-9][0-9]*$'
                 OR order_status IN ('CANCELLED', 'IN_CANCEL', 'TO_RETURN'))
            AND created_at > now() - interval '14 days'`
      );
      return sendJson(res, 200, { data: rows });
    } catch (err) {
      console.error("catatan pembeli gagal:", err.message);
      return sendJson(res, 500, { error: "internal_error" });
    }
  }
  // Koreksi transaksi POS: hak akses dicek di handler (butuh data order untuk kasir pembuat).
  if (req.method === "POST" && pathname.startsWith("/api/orders/") && pathname.endsWith("/koreksi")) {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "penjualan") && !checkMenuAccess(user, "pos")) return sendJson(res, 403, { error: "forbidden" });
    return handlePosKoreksi(req, res, decodeURIComponent(pathname.slice("/api/orders/".length, -"/koreksi".length)));
  }
  // HARGA SHOPEE OTOMATIS (rumus v1, 5 Des 2026): ringkasan untuk pemantau; ganti mode hanya owner.
  if (req.method === "GET" && pathname === "/api/harga-shopee/ringkasan") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!isOwnerUser(user) && !checkMenuAccess(user, "penjualan")) return sendJson(res, 403, { error: "forbidden" });
    try { return sendJson(res, 200, await ringkasanHargaShopee(pool)); }
    catch (err) { console.error("harga-shopee ringkasan failed:", err.message); return sendJson(res, 500, { error: "internal_error" }); }
  }
  if (req.method === "POST" && pathname === "/api/harga-shopee/mode") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!isOwnerUser(user)) return sendJson(res, 403, { error: "forbidden" });
    const { error, data } = await readJsonBody(req, 1024);
    const mode = data && typeof data.mode === "string" ? data.mode : null;
    if (error || !["mati", "simulasi", "hidup"].includes(mode)) return sendJson(res, 400, { error: "invalid_request" });
    try { return sendJson(res, 200, { ok: true, mode: await setModeHargaShopee(pool, mode, String(user.username || user.name || user.id || "owner")) }); }
    catch (err) { console.error("harga-shopee mode failed:", err.message); return sendJson(res, 500, { error: "internal_error" }); }
  }
  if (req.method === "POST" && pathname === "/api/shopee-potongan/ringkas") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "penjualan") && !checkMenuAccess(user, "gudang")) return sendJson(res, 403, { error: "forbidden" });
    return handleShopeePotonganRingkas(req, res);
  }
  if (req.method === "GET" && pathname.startsWith("/api/orders/") && pathname.endsWith("/shopee-potongan")) {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "penjualan") && !checkMenuAccess(user, "gudang")) return sendJson(res, 403, { error: "forbidden" });
    return handleShopeePotongan(req, res, decodeURIComponent(pathname.slice("/api/orders/".length, -"/shopee-potongan".length)));
  }
  if (req.method === "GET" && pathname === "/api/pos-koreksi") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "penjualan")) return sendJson(res, 403, { error: "forbidden" });
    return handlePosKoreksiList(req, res, new URL(req.url, "http://localhost"));
  }
  if (req.method === "POST" && pathname.startsWith("/api/orders/") && pathname.endsWith("/shopee-resi")) {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "gudang")) return sendJson(res, 403, { error: "forbidden" });
    return handleShopeeResi(req, res, decodeURIComponent(pathname.slice("/api/orders/".length, -"/shopee-resi".length)));
  }
  if (req.method === "GET" && pathname === "/api/orders-shopee-info") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "gudang")) return sendJson(res, 403, { error: "forbidden" });
    return handleShopeeOrdersInfo(req, res, new URL(req.url, "http://localhost"));
  }
  if (req.method === "GET" && pathname.startsWith("/api/orders/") && pathname.endsWith("/shopee-pickup-code")) {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "gudang")) return sendJson(res, 403, { error: "forbidden" });
    return handleShopeePickupCode(req, res, decodeURIComponent(pathname.slice("/api/orders/".length, -"/shopee-pickup-code".length)));
  }
  if (req.method === "GET" && pathname.startsWith("/api/orders/") && pathname.endsWith("/shopee-label")) {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "gudang")) return sendJson(res, 403, { error: "forbidden" });
    return handleShopeeLabel(req, res, decodeURIComponent(pathname.slice("/api/orders/".length, -"/shopee-label".length)));
  }
  if (req.method === "PATCH" && pathname.startsWith("/api/orders/")) {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "gudang")) return sendJson(res, 403, { error: "forbidden" });
    return handleOrdersPatch(req, res, decodeURIComponent(pathname.slice("/api/orders/".length)));
  }
  if (req.method === "POST" && pathname.startsWith("/api/gudang/purchases/") && pathname.endsWith("/receive")) {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "gudang")) return sendJson(res, 403, { error: "forbidden" });
    const purchaseId = pathname.slice("/api/gudang/purchases/".length, -"/receive".length);
    return handleGudangReceive(req, res, decodeURIComponent(purchaseId));
  }
  if (req.method === "PUT" && /^\/api\/pembelian\/purchases\/[^/]+$/.test(pathname)) {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "pembelian")) return sendJson(res, 403, { error: "forbidden" });
    return handlePurchaseRevise(req, res, decodeURIComponent(pathname.slice("/api/pembelian/purchases/".length)), user);
  }
  if (req.method === "POST" && pathname === "/api/gudang/opname") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "gudang")) return sendJson(res, 403, { error: "forbidden" });
    return handleGudangOpnameStart(req, res);
  }
  if (req.method === "POST" && pathname === "/api/persediaan/stock-adjustments") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!isOwnerUser(user) && !userHasAnyMenu(user, ["persediaan", "pembelian"])) {
      return sendJson(res, 403, { error: "forbidden" });
    }
    return handleStockAdjustment(req, res);
  }
  if (req.method === "GET" && pathname === "/api/akuntansi/riwayat") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkTableAccess(user, "accounting_transactions", "read")) return sendJson(res, 403, { error: "forbidden" });
    return handleAkuntansiRiwayat(req, res);
  }
  if (req.method === "GET" && pathname === "/api/persediaan/barang-rusak") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!isOwnerUser(user) && !userHasAnyMenu(user, ["persediaan", "pembelian"])) {
      return sendJson(res, 403, { error: "forbidden" });
    }
    return handleBarangRusak(req, res);
  }
  if (req.method === "POST" && pathname.startsWith("/api/stock-mutations/") && pathname.endsWith("/retry")) {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!isOwnerUser(user) && !userHasAnyMenu(user, ["gudang", "persediaan"])) {
      return sendJson(res, 403, { error: "forbidden" });
    }
    const mutationId = pathname.slice("/api/stock-mutations/".length, -"/retry".length);
    return handleStockMutationRetry(req, res, decodeURIComponent(mutationId));
  }
  if (req.method === "POST" && pathname.startsWith("/api/rpc/")) {
    const user = await requireAuth(req, res);
    if (!user) return;
    return handleRpc(req, res, pathname.slice("/api/rpc/".length));
  }
  if (req.method === "POST" && pathname === "/api/shopee-push") {
    return handleShopeePush(req, res);
  }
  if (req.method === "POST" && pathname.startsWith("/api/shopee/")) {
    const user = await requireAuth(req, res);
    if (!user) return;
    return handleShopeeAction(req, res, pathname.slice("/api/shopee/".length));
  }
  // ============================================================
  // JFFBOT — chatbot pengembang (bridge ke OpenCode V2 di VPS).
  // Semua aksi butuh menu "jffbot"; approve/cancel hanya owner/admin.
  // ============================================================
  if (pathname === "/api/jffbot/session") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "jffbot")) return sendJson(res, 403, { error: "forbidden" });
    if (req.method === "GET") {
      try {
        return sendJson(res, 200, { data: await fetchMessages() });
      } catch (err) {
        return sendJson(res, err.status || 502, { error: err.message || "jffbot_error" });
      }
    }
    if (req.method === "POST") {
      try {
        const { data, error } = await readJsonBody(req, 64 * 1024);
        if (error) return sendJson(res, 400, { error });
        const text = data && typeof data.text === "string" ? data.text.trim() : "";
        if (!text) return sendJson(res, 400, { error: "teks_kosong" });
        const result = await submitPrompt(req.user, text);
        return sendJson(res, 200, { data: result });
      } catch (err) {
        return sendJson(res, err.status || 502, { error: err.message || "jffbot_error" });
      }
    }
    return sendJson(res, 405, { error: "method_not_allowed" });
  }
  if (pathname === "/api/jffbot/activity") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "jffbot")) return sendJson(res, 403, { error: "forbidden" });
    try {
      return sendJson(res, 200, { data: await activity() });
    } catch (err) {
      return sendJson(res, err.status || 502, { error: err.message || "jffbot_error" });
    }
  }
  if (pathname === "/api/jffbot/status") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "jffbot")) return sendJson(res, 403, { error: "forbidden" });
    try {
      return sendJson(res, 200, { data: await changesStatus() });
    } catch (err) {
      return sendJson(res, err.status || 502, { error: err.message || "jffbot_error" });
    }
  }
  if (pathname === "/api/jffbot/approve" && req.method === "POST") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "jffbot")) return sendJson(res, 403, { error: "forbidden" });
    if (!jffbotApprover(user)) return sendJson(res, 403, { error: "hanya admin yang bisa deploy" });
    try {
      const { data, error } = await readJsonBody(req, 64 * 1024);
      if (error) return sendJson(res, 400, { error });
      const message = data && typeof data.message === "string" ? data.message.slice(0, 200) : "";
      return sendJson(res, 200, { data: await approveDeploy(message) });
    } catch (err) {
      return sendJson(res, err.status || 500, { error: err.message || "jffbot_error" });
    }
  }
  if (pathname === "/api/jffbot/cancel" && req.method === "POST") {
    const user = await requireAuth(req, res);
    if (!user) return;
    if (!checkMenuAccess(user, "jffbot")) return sendJson(res, 403, { error: "forbidden" });
    if (!jffbotApprover(user)) return sendJson(res, 403, { error: "hanya admin yang bisa membatalkan" });
    try {
      return sendJson(res, 200, { data: await cancelChanges() });
    } catch (err) {
      return sendJson(res, err.status || 500, { error: err.message || "jffbot_error" });
    }
  }
  if (pathname.startsWith("/api/data/")) {
    const user = await requireAuth(req, res);
    if (!user) return;
    const table = tableName(pathname);
    if (!DATA_TABLES.has(table)) return sendJson(res, 404, { error: "not_found" });
    const op =
      req.method === "GET" ? "read" :
      req.method === "POST" ? "create" :
      req.method === "PATCH" ? "update" :
      req.method === "DELETE" ? "delete" : null;
    if (!op) return sendJson(res, 405, { error: "method_not_allowed" });
    if (!checkTableAccess(user, table, op)) return sendJson(res, 403, { error: "forbidden" });
    if (req.method === "GET") return handleDataGet(req, res, table, user);
    if (req.method === "POST") return handleDataWrite(req, res, table, "POST");
    if (req.method === "PATCH") return handleDataWrite(req, res, table, "PATCH");
    if (req.method === "DELETE") return handleDataWrite(req, res, table, "DELETE");
  }
  sendJson(res, 404, { status: "error", message: "Not Found" });
});

export { server };

if (process.env.NODE_ENV !== "test") {
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`Juwita API listening on http://127.0.0.1:${PORT}`);
  });

  // Harga Shopee otomatis: sapuan tiap 10 menit. Mode bawaan 'mati' -> tidak melakukan apa-apa sampai dinyalakan.
  mulaiHargaShopeeOtomatis({ pool, syncPriceOne, menit: 10 });

  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => server.close(() => process.exit(0)));
  }
}
