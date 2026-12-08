import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import pg from "pg";

// ============================================================
// Harness HTTP dengan database palsu (tanpa PostgreSQL nyata).
// Shopee tidak pernah dipanggil pada test ini.
// ============================================================
const USERS = {
  "owner-id": {
    id: "owner-id", phone: "081000000001", full_name: "Owner Test",
    role: "owner", role_label: "Owner", menus: [], status: "ACTIVE",
  },
  "7901fd69-9393-4fea-92d3-f6827a172a2a": {
    id: "7901fd69-9393-4fea-92d3-f6827a172a2a", phone: "089601790213",
    full_name: "Rizkin", role: "owner", role_label: "Owner",
    menus: [], status: "ACTIVE",
  },
  "447a17c8-75c9-472e-8922-4f6a222f53f0": {
    id: "447a17c8-75c9-472e-8922-4f6a222f53f0", phone: "081213368689",
    full_name: "Bos Warsito Broiler", role: "hr", role_label: "HR",
    menus: ["hr"], status: "ACTIVE",
  },
  "katalog-id": {
    id: "katalog-id", phone: "081000000002", full_name: "Katalog Test",
    role: "staf", role_label: "Staf", menus: ["katalog"], status: "ACTIVE",
  },
  "pricing-id": {
    id: "pricing-id", phone: "081000000003", full_name: "Pricing Test",
    role: "keuangan", role_label: "Keuangan", menus: ["pricing"], status: "ACTIVE",
  },
  "gudang-id": {
    id: "gudang-id", phone: "081000000004", full_name: "Gudang Test",
    role: "gudang", role_label: "Gudang", menus: ["gudang"], status: "ACTIVE",
  },
  "hr-id": {
    id: "hr-id", phone: "081000000005", full_name: "HR Test",
    role: "hr", role_label: "HR", menus: ["hr"], status: "ACTIVE",
  },
  "penjualan-id": {
    id: "penjualan-id", phone: "081000000006", full_name: "Penjualan Test",
    role: "staf", role_label: "Staf", menus: ["penjualan"], status: "ACTIVE",
  },
  "pos-id": {
    id: "pos-id", phone: "081000000007", full_name: "POS Test",
    role: "kasir", role_label: "Kasir", menus: ["pos"], status: "ACTIVE",
  },
  "pembelian-id": {
    id: "pembelian-id", phone: "081000000008", full_name: "Pembelian Test",
    role: "staf", role_label: "Staf", menus: ["pembelian"], status: "ACTIVE",
  },
  "persediaan-id": {
    id: "persediaan-id", phone: "081000000009", full_name: "Persediaan Test",
    role: "staf", role_label: "Staf", menus: ["persediaan"], status: "ACTIVE",
  },
  "off-id": {
    id: "off-id", phone: "081000000010", full_name: "Nonaktif Test",
    role: "staf", role_label: "Staf", menus: [], status: "INACTIVE",
  },
};

const captured = {};
const fakeState = {
  stockProductFound: true,
  failStockMutation: false,
  activeOrderItems: 0,
  pendingMutations: 0,
  reusedMutationProductId: null,
  attendanceRow: null,
  failDeleteAfterCancel: false,
  failCancelConstraint: false,
  failAccountingSync: false,
  seenIdempotencyKeys: null,
};
const fakeRefs = {
  order_items: 0,
  purchase_items: 0,
  stock_mutations: 0,
  warehouse_receiving: 0,
  warehouse_racks: 0,
  activity_log: 0,
  product_shopee_mapping: 0,
  product_prices: 0,
};

function resetDeleteFake() {
  for (const key of Object.keys(fakeRefs)) fakeRefs[key] = 0;
  fakeState.activeOrderItems = 0;
  fakeState.pendingMutations = 0;
  fakeState.reusedMutationProductId = null;
  fakeState.failDeleteAfterCancel = false;
  fakeState.failCancelConstraint = false;
  for (const key of [
    "deletedProduct", "removedMappings", "removedPrices",
    "clearedOrderItems", "clearedActivityLog", "clearedReceiving",
    "clearedRacks", "snapshottedMutations", "historyDeletes",
    "cancelledMutations", "tx",
  ]) {
    delete captured[key];
  }
}

const PRODUCT_ROW = {
  id: 1, name: "Produk Test", category: "Test", price: 1000, modal: 500,
  stock: 10, minstock: 1, maxstock: 20, supplier: null, imageicon: null,
  barcode: "8990000000001", shopee_item_id: null, shopee_sku: null,
  sku: "TST-0001", plu: null,
};

function normalize(text) {
  return String(text).replace(/\s+/g, " ").trim();
}

class FakePool {
  on() { return this; }

  async query(text, params) {
    const sql = normalize(text);
    if (sql.includes("FROM app_users WHERE id = $1")) {
      return { rows: USERS[params[0]] ? [USERS[params[0]]] : [] };
    }
    // GET /api/data/<tabel>?select=... (pilihan kolom).
    if (/^SELECT [a-z_, ]+ FROM (products|app_users)( WHERE [a-z_]+ = \$1)?( ORDER BY [a-z_]+ (ASC|DESC))? LIMIT \$\d+ OFFSET \$\d+$/.test(sql)) {
      captured.dataSelect = { sql, params };
      if (sql.includes("kolom_salah")) { const e = new Error("column \"kolom_salah\" does not exist"); e.code = "42703"; throw e; }
      return { rows: [{ id: 1, stock: 5 }] };
    }
    if (sql.includes("SELECT now() AS now")) {
      return { rows: [{ now: new Date().toISOString() }] };
    }
    if (sql.includes("count(*)::int AS total FROM products")) {
      return { rows: [{ total: 1 }] };
    }
    if (sql.includes("count(*)::int AS total FROM product_prices")) {
      return { rows: [{ total: 0 }] };
    }
    if (sql.includes("FROM products ORDER BY id")) {
      return { rows: [PRODUCT_ROW] };
    }
    if (sql.includes("FROM product_prices")) {
      return { rows: [] };
    }
    if (sql.startsWith("INSERT INTO platform_cuts")) {
      captured.platformCuts = params;
      return { rows: [] };
    }
    if (sql.includes("sum(hashtext(t::text)::bigint)")) {
      captured.versiSql = sql;
      return { rows: [{ o_n: "12", o_h: "-345", i_n: "30", i_h: "678" }] };
    }
    if (sql.includes("LEFT JOIN marketplace_orders m ON m.internal_order_id = o.orderid")) {
      captured.customersSql = sql;
      return { rows: (fakeState.customerRows || []).map((r) => ({ ...r })) };
    }
    if (sql.includes("FROM platform_cuts")) {
      const rows = Array.isArray(fakeState.platformCutsRows) ? fakeState.platformCutsRows : [];
      return { rows: rows.map((r) => ({ ...r })) };
    }
    if (sql.includes("SELECT record_warehouse_action(")) {
      captured.warehouseRpc = params;
      return { rows: [{ result: { status: "ok", wmsstatus: params[1] === "pick" ? "Dipick" : "Siap Kirim" } }] };
    }
    if (sql.includes("UPDATE orders SET wmsstatus = 'Packing'")) {
      captured.packing = params;
      return { rows: [{ orderid: params[0], wmsstatus: "Packing" }] };
    }
    if (sql.includes("FROM public.attendance_clock") || sql.includes("FROM attendance_clock")) {
      return { rows: fakeState.attendanceRow ? [{ ...fakeState.attendanceRow }] : [] };
    }
    if (sql.startsWith("INSERT INTO public.attendance_clock")) {
      if (fakeState.attendanceRow) return { rows: [] }; // konflik UNIQUE(employee_id, work_date)
      fakeState.attendanceRow = {
        id: 1,
        work_date: "2026-11-06",
        check_in_at: "2026-11-06T08:00:00.000Z",
        check_out_at: null,
      };
      return { rows: [{ ...fakeState.attendanceRow }] };
    }
    if (sql.startsWith("UPDATE public.attendance_clock SET check_in_at")) {
      if (!fakeState.attendanceRow || fakeState.attendanceRow.check_in_at) return { rows: [] };
      fakeState.attendanceRow.check_in_at = "2026-11-06T08:00:00.000Z";
      return { rows: [{ ...fakeState.attendanceRow }] };
    }
    if (sql.startsWith("UPDATE public.attendance_clock SET check_out_at")) {
      if (!fakeState.attendanceRow || !fakeState.attendanceRow.check_in_at ||
          fakeState.attendanceRow.check_out_at) return { rows: [] };
      fakeState.attendanceRow.check_out_at = "2026-11-06T17:00:00.000Z";
      return { rows: [{ ...fakeState.attendanceRow }] };
    }
    if (sql.includes("SELECT to_regclass('product_prices') AS t")) {
      return { rows: [{ t: "product_prices" }] };
    }
    if (sql.includes("AS next_id")) {
      const used = String(fakeState.reusedMutationProductId) === String(params[0]);
      if (!used) return { rows: [] };
      const nextId = Math.max(Number(PRODUCT_ROW.id), Number(fakeState.reusedMutationProductId)) + 1;
      return { rows: [{ next_id: String(nextId) }] };
    }
    if (sql.startsWith("INSERT INTO products")) {
      captured.insertedProduct = params;
      return { rows: [PRODUCT_ROW] };
    }
    if (sql.startsWith("INSERT INTO product_prices")) {
      captured.insertedPosPrice = params;
      return { rows: [] };
    }
    if (sql.includes("SELECT id FROM products WHERE id = ANY")) {
      return { rows: [{ id: 1 }] };
    }
    if (sql.includes("SELECT id, name, stock FROM products")) {
      return { rows: [PRODUCT_ROW] };
    }
    if (sql.startsWith("UPDATE products SET")) {
      captured.productPatch = params;
      return { rows: [PRODUCT_ROW] };
    }
    if (sql.includes("INSERT INTO stock_mutations")) {
      captured.stockMutation = params;
      return { rows: [] };
    }
    if (sql.includes("FROM accounting_transactions t LEFT JOIN app_users u")) {
      captured.riwayat = { sql, params };
      return { rows: [
        { id: 2, type: "OUT", amount: 150000, akun_dari: 1, akun_ke: null, dicatat_oleh: "Nabila" },
        { id: 1, type: "POS_SALE", amount: 20000, akun_dari: null, akun_ke: 1, dicatat_oleh: null },
      ] };
    }
    if (sql.startsWith("UPDATE accounting_transactions SET")) {
      captured.accUpdate = { sql, params };
      return { rows: [{ id: 5 }], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO accounting_transactions (")) {
      captured.accInsert = { sql, params };
      return { rows: [{ id: 99 }] };
    }
    throw new Error("UNEXPECTED_QUERY: " + sql.slice(0, 140));
  }

  async connect() {
    return {
      async query(text, params) {
        const sql = normalize(text);
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
          captured.tx = captured.tx || [];
          captured.tx.push(sql);
          return { rows: [] };
        }
        if (sql.startsWith("SELECT pg_advisory_xact_lock(")) {
          captured.dayLock = params;
          return { rows: [] };
        }
        // Gudang: status order tiruan per orderid (default "Baru").
        if (sql.startsWith("SELECT orderid, wmsstatus, picked_at")) {
          const wms = fakeState.wms || (fakeState.wms = {});
          if (params[0] === "ORD-TIDAK-ADA") return { rows: [] };
          return { rows: [{ orderid: params[0], wmsstatus: wms[params[0]] || "Baru", picked_at: null, picked_by: null,
            packed_at: null, packed_by: null, shipped_at: null, shipped_by: null, courier: "-", resi: "-" }] };
        }
        // Status Shopee tiruan per orderid (default: bukan pesanan Shopee).
        if (sql.startsWith("SELECT order_status FROM marketplace_orders")) {
          const st = (fakeState.mpStatus || {})[params[0]];
          return { rows: st ? [{ order_status: st }] : [] };
        }
        if (sql.includes("SELECT record_warehouse_action(")) {
          captured.warehouseRpc = params;
          captured.warehouseRpcCalls = (captured.warehouseRpcCalls || 0) + 1;
          const target = { pick: "Dipick", pack: "Siap Kirim", ship: "Dikirim" }[params[1]];
          (fakeState.wms || (fakeState.wms = {}))[params[0]] = target;
          return { rows: [{ result: { status: "ok", orderid: params[0], wmsstatus: target } }] };
        }
        if (sql.startsWith("UPDATE orders SET wmsstatus = 'Diambil'") || sql.startsWith("UPDATE orders SET wmsstatus = 'Baru'")) {
          const target = sql.includes("'Diambil'") ? "Diambil" : "Baru";
          captured.claim = { status: target, params };
          (fakeState.wms || (fakeState.wms = {}))[params[0]] = target;
          return { rows: [{ orderid: params[0], wmsstatus: target, picked_by: target === "Diambil" ? params[1] : null,
            picked_at: null, packed_at: null, packed_by: null, shipped_at: null, shipped_by: null, courier: "-", resi: "-" }] };
        }
        if (sql.includes("UPDATE orders SET wmsstatus = 'Packing'")) {
          captured.packing = params;
          (fakeState.wms || (fakeState.wms = {}))[params[0]] = "Packing";
          return { rows: [{ orderid: params[0], wmsstatus: "Packing" }] };
        }
        if (sql.startsWith("SELECT sync_offline_order(")) {
          captured.syncOfflineOrder = params;
          captured.syncOfflineOrderCalls = (captured.syncOfflineOrderCalls || 0) + 1;
          const key = params[1];
          const seen = fakeState.seenIdempotencyKeys || (fakeState.seenIdempotencyKeys = new Set());
          if (seen.has(key)) {
            return { rows: [{ result: { status: "already_exists", orderid: params[0] } }] };
          }
          seen.add(key);
          return { rows: [{ result: { status: "ok", orderid: params[0] } }] };
        }
        // Sinkron Akuntansi (src/accounting-pos.js): satu panggilan = satu
        // pembacaan akun di awal transaksi sinkron.
        if (sql.startsWith("SELECT id, code FROM accounting_accounts")) {
          captured.accountingSyncCalls = (captured.accountingSyncCalls || 0) + 1;
          if (fakeState.failAccountingSync) throw new Error("forced accounting sync failure");
          return { rows: [{ id: 1, code: "CASH" }] };
        }
        if (sql.includes("SELECT id, name, coalesce(sku, '') AS sku FROM products WHERE id = $1 FOR UPDATE")) {
          return { rows: [{ id: 1, name: "Produk Test", sku: "TST-0001" }] };
        }
        if (sql.includes("SELECT id, name FROM products WHERE id = $1 FOR UPDATE")) {
          return { rows: [{ id: 1, name: "Produk Test" }] };
        }
        if (sql.includes("SELECT to_regclass('product_prices') AS t")) {
          return { rows: [{ t: "product_prices" }] };
        }
        if (sql.startsWith("INSERT INTO products ")) {
          captured.insertedProduct = params;
          return { rows: [PRODUCT_ROW] };
        }
        if (sql.startsWith("INSERT INTO product_prices")) {
          captured.insertedPosPrice = params;
          return { rows: [] };
        }
        if (sql.includes("SELECT to_regclass($1) AS t")) {
          return { rows: [{ t: params[0] }] };
        }
        if (sql.includes("SELECT to_regclass('product_shopee_mapping') AS t")) {
          return { rows: [{ t: "product_shopee_mapping" }] };
        }
        if (sql.includes("JOIN orders o ON o.orderid = oi.orderid")) {
          return { rows: [{ count: fakeState.activeOrderItems || 0 }] };
        }
        if (sql.includes("COALESCE(MAX(id), 0) AS id FROM stock_mutations")) {
          return { rows: [{ id: 0 }] };
        }
        if (sql.startsWith("SELECT DISTINCT product_id FROM stock_mutations WHERE id > $1")) {
          return { rows: [{ product_id: 1 }] };
        }
        if (sql.startsWith("UPDATE stock_mutations SET sync_status = 'synced'")) {
          captured.mutationStatusUpdate = params;
          return { rowCount: 0, rows: [] };
        }
        if (sql.includes("FROM stock_mutations WHERE product_id = $1 AND sync_status = 'pending'")) {
          return { rows: [{ count: fakeState.pendingMutations || 0 }] };
        }
        const countMatch = sql.match(/SELECT count\(\*\)::int AS count FROM (\w+) WHERE product_id = \$1/);
        if (countMatch) {
          return { rows: [{ count: fakeRefs[countMatch[1]] || 0 }] };
        }
        if (sql.startsWith("UPDATE order_items SET product_id = NULL")) {
          captured.clearedOrderItems = fakeRefs.order_items || 0;
          return { rowCount: fakeRefs.order_items || 0, rows: [] };
        }
        if (sql.startsWith("UPDATE activity_log SET product_id = NULL")) {
          captured.clearedActivityLog = fakeRefs.activity_log || 0;
          return { rowCount: fakeRefs.activity_log || 0, rows: [] };
        }
        if (sql.startsWith("UPDATE warehouse_receiving SET product_id = NULL")) {
          captured.clearedReceiving = fakeRefs.warehouse_receiving || 0;
          return { rowCount: fakeRefs.warehouse_receiving || 0, rows: [] };
        }
        if (sql.startsWith("UPDATE warehouse_racks SET product_id = NULL")) {
          captured.clearedRacks = fakeRefs.warehouse_racks || 0;
          return { rowCount: fakeRefs.warehouse_racks || 0, rows: [] };
        }
        if (sql.includes("sync_status = 'cancelled'") && sql.includes("WHERE product_id = $1")) {
          if (fakeState.failCancelConstraint) {
            const err = new Error("check constraint violated");
            err.code = "23514";
            err.constraint = "stock_mutations_sync_status_check";
            throw err;
          }
          captured.cancelledMutations = fakeState.pendingMutations || 0;
          return { rowCount: fakeState.pendingMutations || 0, rows: [] };
        }
        if (sql.startsWith("UPDATE stock_mutations SET product_name = COALESCE")) {
          captured.snapshottedMutations = fakeRefs.stock_mutations || 0;
          return { rowCount: fakeRefs.stock_mutations || 0, rows: [] };
        }
        if (sql.startsWith("DELETE FROM stock_mutations")
          || sql.startsWith("DELETE FROM order_items")
          || sql.startsWith("DELETE FROM activity_log")
          || sql.startsWith("DELETE FROM warehouse_receiving")
          || sql.startsWith("DELETE FROM warehouse_racks")) {
          captured.historyDeletes = (captured.historyDeletes || 0) + 1;
          return { rowCount: 0, rows: [] };
        }
        if (sql.includes("DELETE FROM product_prices WHERE product_id = $1")) {
          const removed = fakeRefs.product_prices || 0;
          fakeRefs.product_prices = 0;
          captured.removedPrices = removed;
          return { rowCount: removed, rows: [] };
        }
        if (sql.includes("DELETE FROM product_shopee_mapping WHERE product_id = $1")) {
          const removed = fakeRefs.product_shopee_mapping || 0;
          fakeRefs.product_shopee_mapping = 0;
          captured.removedMappings = removed;
          return { rowCount: removed, rows: [] };
        }
        if (sql.includes("UPDATE products SET shopee_item_id = NULL, shopee_sku = NULL WHERE id = $1")) {
          return { rows: [] };
        }
        if (sql.includes("DELETE FROM products WHERE id = $1 RETURNING *")) {
          if (fakeState.failDeleteAfterCancel) throw new Error("forced product delete failure");
          captured.deletedProduct = params;
          return { rows: [PRODUCT_ROW] };
        }
        if (sql.includes("FROM purchases WHERE id = $1 FOR UPDATE")) {
          return { rows: [{ id: Number(params[0]), po_number: "PO-5", receiving_status: "Belum" }] };
        }
        if (sql.includes("FROM purchase_items WHERE purchase_id = $1")) {
          return {
            rows: [{
              id: 11, purchase_id: Number(params[0]), product_id: 1,
              product_name: "Produk Test", qty: 10, qty_received: 0, harga_beli: fakeState.hargaBeli ?? 500,
            }],
          };
        }
        if (sql.includes("stock::text AS stock") && sql.includes("FOR UPDATE")) {
          if (!fakeState.stockProductFound) return { rows: [] };
          const before = 7;
          const qty = Number(params[2]);
          const after = params[1] === "out" ? before - qty : before + qty;
          return {
            rows: [{
              id: 1,
              name: "Produk Test",
              stock: String(before),
              stock_after: String(after),
              negative: after < 0,
            }],
          };
        }
        if (sql.includes("UPDATE products SET stock = $1::numeric WHERE id = $2")) {
          captured.stockUpdate = params;
          return { rows: [] };
        }
        if (sql.includes("SELECT id, name, stock FROM products WHERE id = $1 FOR UPDATE")) {
          return { rows: fakeState.stockProductFound ? [{ id: 1, name: "Produk Test", stock: 7 }] : [] };
        }
        if (sql.includes("UPDATE products SET stock = $1, modal = $2 WHERE id = $3")) {
          captured.productUpdate = params;
          return { rows: [] };
        }
        if (sql.includes("UPDATE products SET stock = $1 WHERE id = $2") && !sql.includes("RETURNING")) {
          captured.stockUpdate = params;
          (captured.stockUpdates = captured.stockUpdates || []).push(params);
          return { rows: [] };
        }
        if (sql.startsWith("UPDATE products SET") && sql.includes("RETURNING *")) {
          captured.productPatch = params;
          if (/SET stock = \$2 WHERE id = \$1/.test(sql)) {
            return { rows: [{ ...PRODUCT_ROW, stock: params[1] }] };
          }
          return { rows: [{ ...PRODUCT_ROW }] };
        }
        if (sql.includes("UPDATE purchase_items SET qty_received = qty_received + $1 WHERE id = $2")) {
          captured.itemUpdate = params;
          return { rows: [] };
        }
        if (sql.includes("INSERT INTO stock_mutations")) {
          if (fakeState.failStockMutation) throw new Error("forced stock mutation failure");
          captured.mutation = params;
          (captured.mutations = captured.mutations || []).push(params);
          captured.mutationSql = sql;
          captured.mutationCount = (captured.mutationCount || 0) + 1;
          return { rows: [{ id: 99 }] };
        }
        if (sql.startsWith("UPDATE purchase_items SET qty = $1, qty_received = $2")) {
          (captured.reviseItemUpdates = captured.reviseItemUpdates || []).push(params);
          return { rows: [] };
        }
        if (sql.startsWith("UPDATE products SET modal = $1 WHERE id = $2 AND NOT EXISTS")) {
          captured.reviseModal = params;
          return { rows: [] };
        }
        if (sql.startsWith("UPDATE purchases SET receiving_status = $1,")) {
          captured.revisePurchase = { sql, params };
          return { rows: [] };
        }
        if (sql.includes("UPDATE purchases SET receiving_status = $1 WHERE id = $2")) {
          captured.purchaseUpdate = params;
          return { rows: [] };
        }
        if (sql.includes("FROM stock_mutations WHERE product_id = $1 AND created_at > now() - interval '60 minutes'")) {
          captured.perubahanParams = params;
          if (captured.perubahanGagal) throw new Error("boom");
          return { rows: [{ created_at: new Date("2026-12-05T05:31:00Z"), type: "OUT", quantity: "2", qty_before: "9", qty_after: "7", source: "POS: ORD-20261205-07" }] };
        }
        if (sql.includes("INSERT INTO warehouse_opname")) {
          return { rows: [{ id: "OPN-TEST", zone: params[0], officer: params[1], status: "open" }] };
        }
        throw new Error("UNEXPECTED_CLIENT_QUERY: " + sql.slice(0, 140));
      },
      release() {},
    };
  }
}

const originalPool = pg.Pool;
pg.Pool = FakePool;
process.env.DATABASE_URL = "postgresql://fake:fake@127.0.0.1:5432/fake";
process.env.JWT_SECRET = "test-only-secret";
process.env.NODE_ENV = "test";
for (const key of [
  "SHOPEE_PARTNER_ID", "SHOPEE_PARTNER_KEY", "SHOPEE_SHOP_ID",
  "SHOPEE2_PARTNER_ID", "SHOPEE2_PARTNER_KEY", "SHOPEE2_SHOP_ID",
  "ATTENDANCE_STORE_LAT", "ATTENDANCE_STORE_LNG", "ATTENDANCE_STORE_RADIUS_M",
  "ATTENDANCE_PHOTO_VIEWER_IDS",
]) {
  delete process.env[key];
}

const { server } = await import("../src/server.js");
let base = "";

function token(userId) {
  const u = USERS[userId];
  return jwt.sign({ role: u.role, status: u.status }, process.env.JWT_SECRET, {
    algorithm: "HS256",
    subject: userId,
    expiresIn: "1h",
  });
}

async function call(path, method = "GET", userId = null, body = null, extraHeaders = null) {
  const headers = Object.assign({}, extraHeaders || {});
  if (userId) headers.Authorization = "Bearer " + token(userId);
  if (body != null) headers["Content-Type"] = "application/json";
  const res = await fetch(base + path, {
    method,
    headers,
    body: body == null ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}

before(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  base = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  pg.Pool = originalPool;
});

test("tanpa autentikasi ditolak", async () => {
  const r = await call("/api/products");
  assert.equal(r.status, 401);
});

test("HR tidak boleh membaca katalog", async () => {
  const r = await call("/api/products", "GET", "hr-id");
  assert.equal(r.status, 403);
});

test("Katalog boleh membaca produk", async () => {
  const r = await call("/api/products", "GET", "katalog-id");
  assert.equal(r.status, 200);
  assert.equal(r.data.data[0].name, "Produk Test");
});

test("Katalog tidak boleh membaca harga per channel", async () => {
  const r = await call("/api/product-prices", "GET", "katalog-id");
  assert.equal(r.status, 403);
});

test("POS boleh membaca harga per channel", async () => {
  const r = await call("/api/product-prices", "GET", "pos-id");
  assert.equal(r.status, 200);
});

test("Katalog tidak boleh PUT harga; Pricing lolos guard", async () => {
  const denied = await call("/api/product-prices", "PUT", "katalog-id", {});
  assert.equal(denied.status, 403);
  const allowed = await call("/api/product-prices", "PUT", "pricing-id", {});
  assert.equal(allowed.status, 400); // body invalid, tetapi guard menu lolos
});

test("Pricing dapat menyimpan harga POS, Shopee 1, dan Shopee 2", async () => {
  const r = await call("/api/product-prices", "PUT", "pricing-id", [
    { product_id: 1, channel: "pos", price: 3000 },
    { product_id: 1, channel: "shopee:724153261", price: 3100 },
    { product_id: 1, channel: "shopee:1214362884", price: 3200 },
  ]);
  assert.equal(r.status, 200);
  assert.equal(r.data.count, 3);
});

test("PUT harga per channel tanpa menu Pricing ditolak", async () => {
  const body = [{ product_id: 1, channel: "pos", price: 3000 }];
  assert.equal((await call("/api/product-prices", "PUT", "hr-id", body)).status, 403);
  assert.equal((await call("/api/product-prices", "PUT", "katalog-id", body)).status, 403);
  assert.equal((await call("/api/product-prices", "PUT", "owner-id", body)).status, 200);
});

test("platform-cuts: default POS 0% / Shopee 19% bila tabel belum ada", async () => {
  const r = await call("/api/platform-cuts", "GET", "pricing-id");
  assert.equal(r.status, 200);
  assert.equal(r.data.from_defaults, true);
  assert.equal(r.data.data.pos, 0);
  assert.equal(r.data.data["shopee:724153261"], 19);
  assert.equal(r.data.data["shopee:1214362884"], 19);
});

test("platform-cuts: channel yang belum tersimpan tetap memakai default", async () => {
  // Tabel berisi hanya Shopee 1 (25%). POS & Shopee 2 harus tetap default.
  fakeState.platformCutsRows = [{ channel: "shopee:724153261", percent: "25.00" }];
  try {
    const r = await call("/api/platform-cuts", "GET", "pricing-id");
    assert.equal(r.status, 200);
    assert.equal(r.data.from_defaults, false);
    assert.equal(r.data.data.pos, 0);
    assert.equal(r.data.data["shopee:724153261"], 25);
    assert.equal(r.data.data["shopee:1214362884"], 19);
  } finally {
    fakeState.platformCutsRows = null;
  }
});

test("platform-cuts: baca hanya untuk owner/pos/pricing", async () => {
  assert.equal((await call("/api/platform-cuts", "GET", "katalog-id")).status, 403);
  assert.equal((await call("/api/platform-cuts", "GET", "hr-id")).status, 403);
  assert.equal((await call("/api/platform-cuts", "GET", "gudang-id")).status, 403);
  assert.equal((await call("/api/platform-cuts", "GET", "pos-id")).status, 200);
  assert.equal((await call("/api/platform-cuts", "GET", "owner-id")).status, 200);
});

test("platform-cuts: PUT hanya menu Pricing", async () => {
  const body = { cuts: { pos: 0, "shopee:724153261": 19, "shopee:1214362884": 19 } };
  assert.equal((await call("/api/platform-cuts", "PUT", "pos-id", body)).status, 403);
  assert.equal((await call("/api/platform-cuts", "PUT", "katalog-id", body)).status, 403);
  assert.equal((await call("/api/platform-cuts", "PUT", "hr-id", body)).status, 403);
});

test("platform-cuts: simpan nilai dan validasi 0-100", async () => {
  const ok = await call("/api/platform-cuts", "PUT", "pricing-id", {
    cuts: { pos: 0, "shopee:724153261": 19.5, "shopee:1214362884": 25 },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.data["shopee:724153261"], 19.5);
  assert.equal(ok.data.data["shopee:1214362884"], 25);

  const badHigh = await call("/api/platform-cuts", "PUT", "pricing-id", {
    cuts: { pos: 0, "shopee:724153261": 101, "shopee:1214362884": 19 },
  });
  assert.equal(badHigh.status, 400);
  assert.equal(badHigh.data.error, "invalid_percent");

  const badLow = await call("/api/platform-cuts", "PUT", "pricing-id", {
    cuts: { pos: -1, "shopee:724153261": 19, "shopee:1214362884": 19 },
  });
  assert.equal(badLow.status, 400);

  const ownerOk = await call("/api/platform-cuts", "PUT", "owner-id", {
    cuts: { pos: 0, "shopee:724153261": 19, "shopee:1214362884": 19 },
  });
  assert.equal(ownerOk.status, 200);
});

test("Katalog tidak boleh PATCH harga produk lama", async () => {
  const r = await call("/api/data/products?id=1", "PATCH", "katalog-id", { price: 2000 });
  assert.equal(r.status, 403);
});

test("Katalog tidak boleh mengirim kolom produk tak dikenal", async () => {
  const r = await call("/api/data/products", "POST", "katalog-id", { name: "X", kolom_baru: 1 });
  assert.equal(r.status, 403);
});

test("Matriks edit produk: modal, stok, dan harga ditegakkan backend", async () => {
  const cases = [
    ["owner-id", { modal: 100 }, 200],
    ["katalog-id", { modal: 100 }, 200],
    ["pembelian-id", { modal: 100 }, 200],
    ["pricing-id", { modal: 100 }, 403],
    ["persediaan-id", { modal: 100 }, 403],
    ["katalog-id", { stock: 10 }, 403],
    ["pembelian-id", { stock: 10 }, 200],
    ["persediaan-id", { stock: 10 }, 200],
    ["pricing-id", { stock: 10 }, 403],
    ["katalog-id", { price: 2000 }, 403],
    ["pembelian-id", { price: 2000 }, 403],
    ["persediaan-id", { price: 2000 }, 403],
    ["pricing-id", { price: 2000 }, 200],
  ];
  for (const [userId, body, expected] of cases) {
    const r = await call("/api/data/products?id=1", "PATCH", userId, body);
    assert.equal(r.status, expected, userId + " " + JSON.stringify(body));
  }
});

test("PATCH stok mencatat histori terminal tanpa antrean Shopee", async () => {
  resetDeleteFake();
  captured.mutationCount = 0;
  delete captured.mutationSql;
  const r = await call("/api/data/products?id=1", "PATCH", "pembelian-id", { stock: 4 });
  assert.equal(r.status, 200);
  assert.equal(captured.mutationCount, 1);
  assert.match(captured.mutationSql, /'synced'/, "baris histori langsung terminal");
  assert.doesNotMatch(captured.mutationSql, /'pending'/, "tidak boleh membuat antrean");
  assert.equal(captured.mutation[2], "OUT");
  assert.equal(captured.mutation[3], 3);
  assert.equal(captured.mutation[6], "Perubahan Stok - oleh Pembelian Test"); // pelaku tercatat (dulu tanpa nama)
  assert.equal(captured.mutationStatusUpdate, undefined, "tidak ada antrean yang diubah");
});

test("Katalog dapat memakai seluruh aksi utama Katalog", async () => {
  resetDeleteFake();
  const list = await call("/api/products", "GET", "katalog-id");
  assert.equal(list.status, 200);

  const created = await call("/api/data/products", "POST", "katalog-id", {
    id: 2, name: "Katalog Baru", category: "Test", price: 1000,
    modal: 500, stock: 0, sku: "KAT-2",
  });
  assert.equal(created.status, 200);

  const edited = await call("/api/data/products?id=1", "PATCH", "katalog-id", {
    name: "Nama Baru", sku: "KAT-1", category: "Test",
  });
  assert.equal(edited.status, 200);

  const modal = await call("/api/data/products?id=1", "PATCH", "katalog-id", { modal: 750 });
  assert.equal(modal.status, 200);

  const preview = await call("/api/data/products?id=1", "DELETE", "katalog-id", {});
  assert.equal(preview.status, 409);
  assert.equal(preview.data.error, "confirmation_required");
  assert.equal(captured.deletedProduct, undefined, "pratinjau tidak boleh menghapus");

  const deleted = await call("/api/data/products?id=1&confirm=1", "DELETE", "katalog-id", {});
  assert.equal(deleted.status, 200);
  assert.deepEqual(captured.deletedProduct, ["1"]);
});

test("Produk baru tidak memakai ulang ID yang masih tercatat di histori mutasi", async () => {
  resetDeleteFake();
  fakeState.reusedMutationProductId = 2;
  const created = await call("/api/data/products", "POST", "katalog-id", {
    id: 2, name: "Produk Baru", category: "Test", price: 1000,
    modal: 500, stock: 0, sku: "BARU-2",
  });
  assert.equal(created.status, 200);
  assert.equal(captured.insertedProduct[0], 3, "ID harus digeser ke atas histori");
  resetDeleteFake();

  // ID yang tidak tercatat di histori tetap dipakai apa adanya.
  const normal = await call("/api/data/products", "POST", "katalog-id", {
    id: 2, name: "Produk Biasa", category: "Test", price: 1000,
    modal: 500, stock: 0, sku: "BIASA-2",
  });
  assert.equal(normal.status, 200);
  assert.equal(captured.insertedProduct[0], 2);
  resetDeleteFake();
});

test("Aksi Katalog tanpa menu Katalog ditolak backend", async () => {
  const create = await call("/api/data/products", "POST", "hr-id", {
    id: 3, name: "Ditolak", category: "Test", price: 1000, modal: 500, stock: 0,
  });
  assert.equal(create.status, 403);

  const edit = await call("/api/data/products?id=1", "PATCH", "hr-id", { name: "Ditolak" });
  assert.equal(edit.status, 403);

  const del = await call("/api/data/products?id=1", "DELETE", "hr-id", {});
  assert.equal(del.status, 403);

  const pricingCreate = await call("/api/data/products", "POST", "pricing-id", {
    id: 4, name: "Ditolak Pricing", category: "Test", price: 1000, modal: 500, stock: 0,
  });
  assert.equal(pricingCreate.status, 403);
});

test("Katalog boleh DELETE produk; Pricing tidak", async () => {
  resetDeleteFake();
  const denied = await call("/api/data/products?id=1", "DELETE", "pricing-id", {});
  assert.equal(denied.status, 403);
  const allowed = await call("/api/data/products?id=1&confirm=1", "DELETE", "katalog-id", {});
  assert.equal(allowed.status, 200);
});

test("Delete produk mengembalikan alasan referensi yang spesifik", async () => {
  resetDeleteFake();
  fakeState.activeOrderItems = 2;
  fakeState.pendingMutations = 1; // mutasi lama TIDAK boleh jadi blocker
  const r = await call("/api/data/products?id=1&confirm=1", "DELETE", "katalog-id", {});
  assert.equal(r.status, 409);
  assert.equal(r.data.error, "product_in_use");
  assert.deepEqual(
    r.data.references.map((x) => ({ table: x.table, count: x.count })),
    [{ table: "order_items", count: 2 }]
  );
  assert.match(r.data.message, /pesanan aktif \(2\)/);
  assert.doesNotMatch(r.data.message, /sinkronisasi stok pending/);
  assert.equal(captured.deletedProduct, undefined);
  resetDeleteFake();
});

test("Hapus produk mempertahankan histori dan melepas product_id yang nullable", async () => {
  resetDeleteFake();
  fakeRefs.order_items = 5;
  fakeRefs.stock_mutations = 3;
  fakeRefs.activity_log = 4;
  fakeRefs.warehouse_receiving = 1;
  fakeRefs.warehouse_racks = 1;
  fakeRefs.product_shopee_mapping = 1;
  fakeRefs.product_prices = 2;

  const preview = await call("/api/data/products?id=1", "DELETE", "katalog-id", {});
  assert.equal(preview.status, 409);
  assert.equal(preview.data.error, "confirmation_required");
  assert.deepEqual(preview.data.plan.history, {
    order_items: 5,
    stock_mutations: 3,
    activity_log: 4,
    warehouse_receiving: 1,
    warehouse_racks: 1,
  });

  const deleted = await call("/api/data/products?id=1&confirm=1", "DELETE", "katalog-id", {});
  assert.equal(deleted.status, 200);
  assert.equal(captured.clearedOrderItems, 5);
  assert.equal(captured.clearedActivityLog, 4);
  assert.equal(captured.clearedReceiving, 1);
  assert.equal(captured.clearedRacks, 1);
  assert.equal(captured.snapshottedMutations, 3);
  assert.equal(captured.removedMappings, 1);
  assert.equal(captured.removedPrices, 2);
  assert.equal(captured.historyDeletes, undefined, "histori tidak boleh dihapus");
  assert.deepEqual(captured.deletedProduct, ["1"], "hanya produk yang diminta yang dihapus");
  resetDeleteFake();
});

test("Pesanan aktif memblokir penghapusan produk", async () => {
  resetDeleteFake();
  fakeState.activeOrderItems = 1;
  const r = await call("/api/data/products?id=1&confirm=1", "DELETE", "katalog-id", {});
  assert.equal(r.status, 409);
  assert.equal(r.data.error, "product_in_use");
  assert.equal(r.data.references[0].table, "order_items");
  assert.equal(r.data.references[0].label, "pesanan aktif");
  assert.equal(captured.deletedProduct, undefined);
  resetDeleteFake();
});

test("Mutasi stok pending lama TIDAK memblokir penghapusan produk", async () => {
  resetDeleteFake();
  fakeState.pendingMutations = 1;
  fakeRefs.stock_mutations = 4;
  const r = await call("/api/data/products?id=1&confirm=1", "DELETE", "katalog-id", {});
  assert.equal(r.status, 200, "antrean sinkronisasi lama tidak boleh memblokir");
  assert.equal(captured.snapshottedMutations, 4, "histori tetap disimpan");
  assert.equal(captured.historyDeletes, undefined, "histori tidak boleh dihapus");
  assert.deepEqual(captured.deletedProduct, ["1"]);
  resetDeleteFake();
});

test("Pratinjau hapus: pending lama tidak ditawarkan sebagai hapus lokal", async () => {
  resetDeleteFake();
  fakeState.pendingMutations = 3;
  fakeRefs.stock_mutations = 5;
  fakeRefs.product_shopee_mapping = 2;

  const preview = await call("/api/data/products?id=1", "DELETE", "katalog-id", {});
  assert.equal(preview.status, 409);
  assert.equal(preview.data.error, "confirmation_required");
  assert.equal(preview.data.local_delete_available, false);
  assert.equal(preview.data.pending_stock_sync, 0);
  assert.equal(preview.data.plan.shopee_mappings, 2);
  assert.equal(captured.deletedProduct, undefined);
  assert.equal(captured.cancelledMutations, undefined);

  delete captured.tx; // hanya catat transaksi penghapusan (bukan preview)
  const deleted = await call(
    "/api/data/products?id=1&confirm=1&mode=local", "DELETE", "katalog-id", {}
  );
  assert.equal(deleted.status, 200);
  assert.equal(captured.cancelledMutations, undefined, "tidak ada pembatalan antrean");
  assert.equal(captured.removedMappings, 2);
  assert.equal(captured.snapshottedMutations, 5);
  assert.equal(captured.historyDeletes, undefined, "histori mutasi tidak boleh dihapus");
  assert.deepEqual(captured.deletedProduct, ["1"]);
  assert.deepEqual(captured.tx, ["BEGIN", "COMMIT"]);
  assert.equal(deleted.data.deletion.mode, "local");
  assert.equal(deleted.data.deletion.cancelled_stock_mutations, 0);
  resetDeleteFake();
});

test("Hapus lokal tetap diblokir pesanan aktif dan purchase_items", async () => {
  resetDeleteFake();
  fakeState.pendingMutations = 2;
  fakeState.activeOrderItems = 1;
  let r = await call("/api/data/products?id=1&confirm=1&mode=local", "DELETE", "katalog-id", {});
  assert.equal(r.status, 409);
  assert.equal(r.data.error, "product_in_use");
  assert.equal(r.data.references.some((x) => x.table === "order_items"), true);
  assert.equal(captured.cancelledMutations, undefined);
  assert.equal(captured.deletedProduct, undefined);

  resetDeleteFake();
  fakeState.pendingMutations = 2;
  fakeRefs.purchase_items = 1;
  r = await call("/api/data/products?id=1&confirm=1&mode=local", "DELETE", "katalog-id", {});
  assert.equal(r.status, 409);
  assert.equal(r.data.error, "product_in_use");
  assert.equal(r.data.references.some((x) => x.table === "purchase_items"), true);
  assert.equal(captured.cancelledMutations, undefined);
  assert.equal(captured.deletedProduct, undefined);
  resetDeleteFake();
});

test("Penghapusan produk gagal di tengah tetap rollback tanpa efek samping", async () => {
  resetDeleteFake();
  fakeState.pendingMutations = 2;
  fakeState.failDeleteAfterCancel = true;

  const r = await call("/api/data/products?id=1&confirm=1&mode=local", "DELETE", "katalog-id", {});
  assert.equal(r.status, 500);
  assert.equal(r.data.error, "internal_error");
  assert.equal(captured.cancelledMutations, undefined, "tidak ada pembatalan antrean");
  assert.deepEqual(captured.tx, ["BEGIN", "ROLLBACK"]);
  assert.equal(captured.deletedProduct, undefined);
  resetDeleteFake();
});

test("Penghapusan produk tidak mengubah status baris stock_mutations", async () => {
  resetDeleteFake();
  fakeState.pendingMutations = 1;
  fakeState.failCancelConstraint = true; // legacy: tidak boleh lagi menyentuh constraint cancelled
  fakeRefs.stock_mutations = 2;

  const r = await call("/api/data/products?id=1&confirm=1&mode=local", "DELETE", "katalog-id", {});
  assert.equal(r.status, 200);
  assert.equal(captured.cancelledMutations, undefined);
  assert.equal(captured.snapshottedMutations, 2);
  assert.deepEqual(captured.deletedProduct, ["1"]);
  resetDeleteFake();
});

test("Data pembelian memblokir penghapusan produk", async () => {
  resetDeleteFake();
  fakeRefs.purchase_items = 1;
  const r = await call("/api/data/products?id=1&confirm=1", "DELETE", "katalog-id", {});
  assert.equal(r.status, 409);
  assert.equal(r.data.error, "product_in_use");
  assert.equal(r.data.references[0].table, "purchase_items");
  assert.equal(r.data.references[0].label, "data pembelian");
  assert.equal(captured.deletedProduct, undefined);
  resetDeleteFake();
});

test("Mapping Shopee dilepas setelah konfirmasi hapus produk", async () => {
  resetDeleteFake();
  fakeRefs.product_shopee_mapping = 2;
  fakeRefs.product_prices = 1;

  const denied = await call("/api/products/1/shopee-mapping", "DELETE", "pricing-id", {});
  assert.equal(denied.status, 403);

  const preview = await call("/api/data/products?id=1", "DELETE", "katalog-id", {});
  assert.equal(preview.status, 409);
  assert.equal(preview.data.error, "confirmation_required");
  assert.equal(preview.data.plan.shopee_mappings, 2);
  assert.equal(captured.deletedProduct, undefined);
  assert.equal(captured.removedMappings, undefined);

  const deleted = await call("/api/data/products?id=1&confirm=1", "DELETE", "katalog-id", {});
  assert.equal(deleted.status, 200);
  assert.equal(deleted.data.deletion.removed_shopee_mappings, 2);
  assert.equal(deleted.data.deletion.removed_product_prices, 1);
  assert.equal(captured.removedMappings, 2);
  assert.equal(captured.removedPrices, 1);
  assert.deepEqual(captured.deletedProduct, ["1"]);
  resetDeleteFake();
});

test("Endpoint lepas mapping Shopee tetap bekerja", async () => {
  resetDeleteFake();
  fakeRefs.product_shopee_mapping = 2;

  const detached = await call("/api/products/1/shopee-mapping", "DELETE", "katalog-id", {});
  assert.equal(detached.status, 200);
  assert.equal(detached.data.data.removed_mappings, 2);
  assert.equal(captured.removedMappings, 2);
  resetDeleteFake();
});

test("Detach mapping ditolak jika masih ada riwayat transaksi", async () => {
  fakeRefs.product_shopee_mapping = 1;
  fakeRefs.order_items = 1;
  const r = await call("/api/products/1/shopee-mapping", "DELETE", "katalog-id", {});
  assert.equal(r.status, 409);
  assert.equal(r.data.error, "product_in_use");
  assert.equal(r.data.references.length, 1);
  assert.equal(r.data.references[0].table, "order_items");
  fakeRefs.product_shopee_mapping = 0;
  fakeRefs.order_items = 0;
});

test("Endpoint opname gudang terbuka untuk semua karyawan aktif (menu general)", async () => {
  // Karyawan NONAKTIF ditolak sebelum otorisasi menu.
  const inactive = await call("/api/gudang/opname", "POST", "off-id", { zone: "A" });
  assert.equal(inactive.status, 401);
  // Karyawan tanpa menu gudang (katalog) tetap lolos guard → body invalid 400.
  const general = await call("/api/gudang/opname", "POST", "katalog-id", {});
  assert.equal(general.status, 400);
  const allowed = await call("/api/gudang/opname", "POST", "gudang-id", {});
  assert.equal(allowed.status, 400); // guard lolos, body invalid
});

test("Gudang menerima PO: stok, modal, item, status, dan mutasi konsisten", async () => {
  Object.keys(captured).forEach((k) => delete captured[k]);
  // Menu gudang general: karyawan tanpa menu gudang (katalog) juga boleh.
  const general = await call("/api/gudang/purchases/5/receive", "POST", "katalog-id", {
    items: [{ purchase_item_id: 11, qty: 3 }],
  });
  assert.equal(general.status, 200);
  // Karyawan NONAKTIF tetap ditolak.
  const denied = await call("/api/gudang/purchases/5/receive", "POST", "off-id", {
    items: [{ purchase_item_id: 11, qty: 3 }],
  });
  assert.equal(denied.status, 401);
  delete captured.tx; // mulai bersih untuk panggilan utama di bawah

  const r = await call("/api/gudang/purchases/5/receive", "POST", "gudang-id", {
    items: [{ purchase_item_id: 11, qty: 3 }],
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.data.receiving_status, "Sebagian");
  assert.deepEqual(captured.productUpdate, [10, 500, 1]);
  assert.deepEqual(captured.itemUpdate, [3, 11]);
  assert.equal(captured.mutation[0], 1);
  assert.equal(captured.mutation[2], 3);
  assert.equal(captured.mutation[3], 7);
  assert.equal(captured.mutation[4], 10);
  assert.equal(captured.mutation[5], "Penerimaan PO PO-5 - oleh Gudang Test"); // pelaku tercatat (dulu tanpa nama: 164 baris 4 hari)
  assert.deepEqual(captured.purchaseUpdate, ["Sebagian", "5"]);
  assert.deepEqual(captured.tx, ["BEGIN", "COMMIT"]);
});

test("Gudang penerimaan menolak qty melebihi sisa", async () => {
  const r = await call("/api/gudang/purchases/5/receive", "POST", "gudang-id", {
    items: [{ purchase_item_id: 11, qty: 11 }],
  });
  assert.equal(r.status, 409);
});

test("Gudang penerimaan harga beli 0: stok bertambah, modal TIDAK diubah", async () => {
  fakeState.hargaBeli = 0;
  delete captured.productUpdate;
  delete captured.stockUpdate;
  try {
    const r = await call("/api/gudang/purchases/5/receive", "POST", "gudang-id", {
      items: [{ purchase_item_id: 11, qty: 3 }],
    });
    assert.equal(r.status, 200);
    assert.equal(captured.productUpdate, undefined);
    assert.deepEqual(captured.stockUpdate, [10, 1]);
  } finally {
    delete fakeState.hargaBeli;
  }
});

test("Gudang penerimaan menolak item duplikat", async () => {
  const r = await call("/api/gudang/purchases/5/receive", "POST", "gudang-id", {
    items: [
      { purchase_item_id: 11, qty: 1 },
      { purchase_item_id: 11, qty: 2 },
    ],
  });
  assert.equal(r.status, 400);
});

test("Gudang picking/packing memakai endpoint tervalidasi, bukan update orders bebas", async () => {
  Object.keys(captured).forEach((k) => delete captured[k]);
  // Karyawan NONAKTIF ditolak sebelum otorisasi menu.
  const inactive = await call("/api/orders/ORD-1", "PATCH", "off-id", { p_action: "pick" });
  assert.equal(inactive.status, 401);
  const invalid = await call("/api/orders/ORD-1", "PATCH", "gudang-id", { p_action: "hapus" });
  assert.equal(invalid.status, 400);

  // Menu gudang general: karyawan tanpa menu gudang (katalog) juga boleh pick.
  const generalPick = await call("/api/orders/ORD-1", "PATCH", "katalog-id", { p_action: "pick" });
  assert.equal(generalPick.status, 200);
  assert.equal(generalPick.data.data.wmsstatus, "Dipick");

  const picked = await call("/api/orders/ORD-2", "PATCH", "gudang-id", {
    p_action: "pick", p_petugas: "PALSU",
  });
  assert.equal(picked.status, 200);
  assert.equal(picked.data.data.wmsstatus, "Dipick");
  assert.equal(captured.warehouseRpc[0], "ORD-2");
  assert.equal(captured.warehouseRpc[1], "pick");
  assert.equal(captured.warehouseRpc[2], "Gudang Test");

  const packing = await call("/api/orders/ORD-2", "PATCH", "gudang-id", { p_action: "packing" });
  assert.equal(packing.status, 200);
  assert.deepEqual(captured.packing, ["ORD-2"]);
});

test("Gudang: urutan tahap dijaga (tidak bisa lompat/mundur), klik ganda aman", async () => {
  fakeState.wms = {};
  Object.keys(captured).forEach((k) => delete captured[k]);
  const go = (id, body) => call("/api/orders/" + id, "PATCH", "gudang-id", body);

  // Lompat dari Baru langsung kirim / QC: ditolak, RPC tidak dipanggil.
  const shipBaru = await go("ORD-W1", { p_action: "ship", p_courier: "J&T", p_resi: "X" });
  assert.equal(shipBaru.status, 409);
  assert.equal(shipBaru.data.error, "invalid_transition");
  assert.match(shipBaru.data.message, /Baru/);
  assert.equal((await go("ORD-W1", { p_action: "pack" })).status, 409);
  assert.equal(captured.warehouseRpcCalls || 0, 0);

  // Alur benar.
  assert.equal((await go("ORD-W1", { p_action: "pick" })).status, 200);
  const again = await go("ORD-W1", { p_action: "pick" });
  assert.equal(again.status, 200);
  assert.equal(again.data.data.already, true);
  assert.equal(captured.warehouseRpcCalls, 1); // klik ganda tidak menimpa
  assert.equal((await go("ORD-W1", { p_action: "ship", p_resi: "X" })).status, 409); // belum packing
  assert.equal((await go("ORD-W1", { p_action: "packing" })).status, 200);
  assert.equal((await go("ORD-W1", { p_action: "pack" })).status, 200);
  assert.equal((await go("ORD-W1", { p_action: "ship", p_courier: "J&T", p_resi: "JP1" })).status, 200);

  // Sudah dikirim: kirim lagi = sudah selesai (tanpa push ulang), mundur ditolak.
  const shipAgain = await go("ORD-W1", { p_action: "ship", p_resi: "JP2" });
  assert.equal(shipAgain.status, 200);
  assert.equal(shipAgain.data.data.already, true);
  assert.equal((await go("ORD-W1", { p_action: "pick" })).status, 409);
  assert.equal((await go("ORD-W1", { p_action: "pack" })).status, 409);

  assert.equal((await go("ORD-TIDAK-ADA", { p_action: "pick" })).status, 404);
});

test("Gudang: pesanan batal di Shopee tidak bisa dikemas/diserahkan ke kurir", async () => {
  fakeState.wms = { "ORD-B1": "Siap Kirim", "ORD-B2": "Dipick", "ORD-B3": "Siap Kirim" };
  fakeState.mpStatus = { "ORD-B1": "CANCELLED", "ORD-B2": "CANCELLED", "ORD-B3": "IN_CANCEL" };
  Object.keys(captured).forEach((k) => delete captured[k]);
  const go = (id, body) => call("/api/orders/" + id, "PATCH", "gudang-id", body);
  const ship = await go("ORD-B1", { p_action: "ship", p_courier: "SPX", p_resi: "X" });
  assert.equal(ship.status, 409);
  assert.equal(ship.data.error, "order_batal_shopee");
  assert.match(ship.data.message, /DIBATALKAN/);
  assert.equal((await go("ORD-B2", { p_action: "packing" })).status, 409);
  assert.equal((await go("ORD-B2", { p_action: "pack" })).status, 409);
  const inCancel = await go("ORD-B3", { p_action: "ship", p_resi: "X" });
  assert.equal(inCancel.status, 409);
  assert.match(inCancel.data.message, /mengajukan/);
  assert.equal(captured.warehouseRpcCalls || 0, 0);
  assert.equal(fakeState.wms["ORD-B1"], "Siap Kirim");
  // Status Shopee normal tetap jalan.
  fakeState.mpStatus = { "ORD-B1": "PROCESSED" };
  assert.equal((await go("ORD-B1", { p_action: "ship", p_courier: "SPX", p_resi: "X" })).status, 200);
  fakeState.mpStatus = {};
});

test("Gudang: Ambil dari antrean, kembalikan, lalu selesai ambil", async () => {
  fakeState.wms = {};
  Object.keys(captured).forEach((k) => delete captured[k]);
  const go = (id, body) => call("/api/orders/" + id, "PATCH", "gudang-id", body);

  const claim = await go("ORD-C1", { p_action: "claim" });
  assert.equal(claim.status, 200);
  assert.equal(claim.data.data.wmsstatus, "Diambil");
  assert.equal(claim.data.data.picked_by, "Gudang Test");
  // Ambil lagi = sudah diambil (tidak menimpa petugas).
  const again = await go("ORD-C1", { p_action: "claim" });
  assert.equal(again.data.data.already, true);
  // Belum selesai ambil: tidak bisa packing / kirim.
  assert.equal((await go("ORD-C1", { p_action: "packing" })).status, 409);
  assert.equal((await go("ORD-C1", { p_action: "ship", p_resi: "X" })).status, 409);
  // Kembalikan ke antrean.
  const back = await go("ORD-C1", { p_action: "unclaim" });
  assert.equal(back.status, 200);
  assert.equal(back.data.data.wmsstatus, "Baru");
  assert.equal((await go("ORD-C1", { p_action: "unclaim" })).data.data.already, true);
  // Ambil lagi lalu selesai ambil.
  assert.equal((await go("ORD-C1", { p_action: "claim" })).status, 200);
  const done = await go("ORD-C1", { p_action: "pick" });
  assert.equal(done.status, 200);
  assert.equal(done.data.data.wmsstatus, "Dipick");
  // Sudah selesai ambil: tidak bisa dikembalikan ke antrean.
  assert.equal((await go("ORD-C1", { p_action: "unclaim" })).status, 409);
});

test("HR boleh rekap presensi, Penjualan tidak", async () => {
  const denied = await call("/api/attendance/rekap?year=2026&month=0", "GET", "penjualan-id");
  assert.equal(denied.status, 403);
  const allowed = await call("/api/attendance/rekap?year=2026&month=0", "GET", "hr-id");
  assert.equal(allowed.status, 200);
});

test("Presensi: absen wajib di area toko (termasuk tanpa foto)", async () => {
  fakeState.attendanceRow = null;

  const cfg = await call("/api/attendance/config", "GET", "hr-id");
  assert.equal(cfg.status, 200);
  assert.equal(cfg.data.data.radius_m, 20);

  const missing = await call("/api/attendance/checkin", "POST", "hr-id", { photo: null });
  assert.equal(missing.status, 400);
  assert.equal(missing.data.error, "location_required");

  const invalid = await call("/api/attendance/checkin", "POST", "hr-id", {
    photo: null, latitude: "bukan-angka", longitude: 106.9813076,
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.error, "location_required");

  const outside = await call("/api/attendance/checkin", "POST", "hr-id", {
    photo: null, latitude: -6.3, longitude: 106.9813076, accuracy: 10,
  });
  assert.equal(outside.status, 422);
  assert.equal(outside.data.error, "outside_store_area");
  assert.equal(outside.data.radius_m, 20);
  assert.ok(outside.data.distance_m > 20);

  const inside = await call("/api/attendance/checkin", "POST", "hr-id", {
    photo: null, latitude: -6.2588296, longitude: 106.9813076, accuracy: 12,
  });
  assert.equal(inside.status, 200);
  assert.ok(inside.data.data.check_in_at);

  const outOutside = await call("/api/attendance/checkout", "POST", "hr-id", {
    photo: null, latitude: -6.3, longitude: 106.9813076,
  });
  assert.equal(outOutside.status, 422);
  assert.equal(outOutside.data.error, "outside_store_area");

  const outInside = await call("/api/attendance/checkout", "POST", "hr-id", {
    photo: null, latitude: -6.2588296, longitude: 106.9813076, accuracy: 12,
  });
  assert.equal(outInside.status, 200);
  assert.ok(outInside.data.data.check_out_at);
});

test("Foto presensi hanya untuk Rizkin dan Bos Warsito Broiler", async () => {
  const photo = "data:image/jpeg;base64,AAAA";
  const rizkinId = "7901fd69-9393-4fea-92d3-f6827a172a2a";
  const bosId = "447a17c8-75c9-472e-8922-4f6a222f53f0";
  fakeState.attendanceRow = {
    id: 9,
    employee_id: "hr-id",
    employee_name: "HR Test",
    work_date: "2026-11-06",
    check_in_at: "2026-11-06T08:00:00.000Z",
    check_out_at: null,
    check_in_photo: photo,
    check_out_photo: null,
    has_check_in_photo: true,
    has_check_out_photo: false,
  };

  // HR lain & owner lain: jam tetap terlihat, isi foto disensor.
  for (const userId of ["hr-id", "owner-id"]) {
    const r = await call("/api/attendance/rekap?year=2026&month=10", "GET", userId);
    assert.equal(r.status, 200);
    assert.equal(r.data.can_view_photos, false);
    assert.equal(r.data.data[0].check_in_photo, null);
    assert.equal(r.data.data[0].has_check_in_photo, true);
  }

  // Dua akun yang diizinkan: foto asli diterima.
  for (const userId of [rizkinId, bosId]) {
    const r = await call("/api/attendance/rekap?year=2026&month=10", "GET", userId);
    assert.equal(r.status, 200);
    assert.equal(r.data.can_view_photos, true);
    assert.equal(r.data.data[0].check_in_photo, photo);
  }

  // Jalur data generik (monitor Presensi) tidak boleh membocorkan foto.
  const hrData = await call("/api/data/attendance_clock?limit=10", "GET", "hr-id");
  assert.equal(hrData.status, 200);
  assert.equal(hrData.data.data[0].check_in_photo, undefined);
  assert.equal(hrData.data.data[0].has_check_in_photo, true);

  const rizkinData = await call("/api/data/attendance_clock?limit=10", "GET", rizkinId);
  assert.equal(rizkinData.status, 200);
  assert.equal(rizkinData.data.data[0].check_in_photo, photo);
});

test("Marketplace: aksi tanpa menu ditolak sebelum memanggil Shopee", async () => {
  const r = await call("/api/shopee/pull-orders", "POST", "hr-id", {});
  assert.equal(r.status, 403);
});

test("Marketplace: aksi tak dikenal 404; connect non-owner 403", async () => {
  const unknown = await call("/api/shopee/aksi_tidak_ada", "POST", "owner-id", {});
  assert.equal(unknown.status, 404);
  const connect = await call("/api/shopee/connect", "POST", "katalog-id", {});
  assert.equal(connect.status, 403);
});

test("Karyawan non-owner tidak boleh membuat akun", async () => {
  const r = await call("/api/employees", "POST", "katalog-id", {
    action: "create", phone: "081000000099", full_name: "X", role: "staf",
    password: "123456", menus: ["pos"],
  });
  assert.equal(r.status, 403);
});

test("Retry mutasi stok hanya untuk Gudang/Persediaan/owner", async () => {
  const denied = await call("/api/stock-mutations/1/retry", "POST", "penjualan-id", {});
  assert.equal(denied.status, 403);
});

test("Penyesuaian stok bertambah: satu transaksi dan satu mutasi", async () => {
  captured.mutationCount = 0;
  captured.tx = [];
  const r = await call("/api/persediaan/stock-adjustments", "POST", "persediaan-id", {
    product_id: 1, direction: "in", quantity: 3, reason: "Koreksi opname",
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.data.stock_before, 7);
  assert.equal(r.data.data.stock_after, 10);
  assert.equal(r.data.data.mutation_id, 99);
  assert.equal(captured.mutationCount, 1);
  assert.deepEqual(captured.tx, ["BEGIN", "COMMIT"]);
});

test("Penyesuaian stok berkurang: satu transaksi dan satu mutasi", async () => {
  captured.mutationCount = 0;
  captured.tx = [];
  const r = await call("/api/persediaan/stock-adjustments", "POST", "persediaan-id", {
    product_id: 1, direction: "out", quantity: 2, reason: "Barang rusak",
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.data.stock_after, 5);
  assert.equal(captured.mutationCount, 1);
  assert.deepEqual(captured.tx, ["BEGIN", "COMMIT"]);
});

test("Penyesuaian stok Monitor Stok: stok_dasar beda dgn server -> 409 stok_berubah tanpa mutasi; sama/rusak -> lanjut", async () => {
  captured.mutationCount = 0;
  captured.tx = [];
  const basi = await call("/api/persediaan/stock-adjustments", "POST", "persediaan-id", {
    product_id: 1, direction: "out", quantity: 2, kategori: "fisik", reason: "", dari: "monitor_stok", stok_dasar: 9,
  });
  assert.equal(basi.status, 409);
  assert.equal(basi.data.error, "stok_berubah");
  assert.equal(basi.data.stock_now, 7);
  assert.deepEqual(basi.data.perubahan, ["12.31 POS: ORD-20261205-07 (9 → 7)"]);
  assert.deepEqual(captured.perubahanParams, ["1"]);
  assert.equal(captured.mutationCount, 0);
  assert.deepEqual(captured.tx, ["BEGIN", "ROLLBACK"]);
  // Gagal membaca riwayat tidak menggagalkan 409 (daftar kosong).
  captured.perubahanGagal = true;
  const basi2 = await call("/api/persediaan/stock-adjustments", "POST", "persediaan-id", {
    product_id: 1, direction: "out", quantity: 2, kategori: "fisik", reason: "", dari: "monitor_stok", stok_dasar: 9,
  });
  captured.perubahanGagal = false;
  assert.equal(basi2.status, 409);
  assert.deepEqual(basi2.data.perubahan, []);
  assert.equal(captured.mutationCount, 0);
  const pas = await call("/api/persediaan/stock-adjustments", "POST", "persediaan-id", {
    product_id: 1, direction: "out", quantity: 2, kategori: "fisik", reason: "", dari: "monitor_stok", stok_dasar: "7",
  });
  assert.equal(pas.status, 200);
  const rusak = await call("/api/persediaan/stock-adjustments", "POST", "persediaan-id", {
    product_id: 1, direction: "out", quantity: 1, kategori: "rusak", reason: "busuk", dari: "monitor_stok", stok_dasar: 9,
  });
  assert.equal(rusak.status, 200);
  assert.equal(captured.mutationCount, 2);
});

test("Penyesuaian stok menolak jumlah nol/negatif dan stok akhir negatif", async () => {
  const zero = await call("/api/persediaan/stock-adjustments", "POST", "persediaan-id", {
    product_id: 1, direction: "in", quantity: 0, reason: "Tes",
  });
  assert.equal(zero.status, 400);
  const negative = await call("/api/persediaan/stock-adjustments", "POST", "persediaan-id", {
    product_id: 1, direction: "out", quantity: -1, reason: "Tes",
  });
  assert.equal(negative.status, 400);
  const insufficient = await call("/api/persediaan/stock-adjustments", "POST", "persediaan-id", {
    product_id: 1, direction: "out", quantity: 8, reason: "Tes",
  });
  assert.equal(insufficient.status, 409);
});

test("Penyesuaian stok menerima desimal valid, menolak overflow, dan menormalisasi alasan", async () => {
  const decimal = await call("/api/persediaan/stock-adjustments", "POST", "persediaan-id", {
    product_id: 1, direction: "in", quantity: "1.5", reason: "Tes desimal",
  });
  assert.equal(decimal.status, 200);
  assert.equal(decimal.data.data.quantity, 1.5);
  assert.equal(decimal.data.data.stock_after, 8.5);
  const tooManyDecimals = await call("/api/persediaan/stock-adjustments", "POST", "persediaan-id", {
    product_id: 1, direction: "in", quantity: "0.1234567", reason: "Tes presisi",
  });
  assert.equal(tooManyDecimals.status, 400);
  const overflow = await call("/api/persediaan/stock-adjustments", "POST", "persediaan-id", {
    product_id: 1, direction: "in", quantity: 1000000000001, reason: "Tes overflow",
  });
  assert.equal(overflow.status, 400);
  const normalized = await call("/api/persediaan/stock-adjustments", "POST", "persediaan-id", {
    product_id: 1, direction: "in", quantity: "1", reason: "  Koreksi\n\topname  ",
  });
  assert.equal(normalized.status, 200);
  assert.equal(normalized.data.data.source, "Penyesuaian Stok (IN) - Koreksi opname - oleh Persediaan Test");
});

test("PATCH products menolak stok negatif/null, tetapi menerima angka valid", async () => {
  const negative = await call("/api/data/products?id=1", "PATCH", "persediaan-id", { stock: -1 });
  assert.equal(negative.status, 400);
  const nullStock = await call("/api/data/products?id=1", "PATCH", "persediaan-id", { stock: null });
  assert.equal(nullStock.status, 400);
  const valid = await call("/api/data/products?id=1", "PATCH", "persediaan-id", { stock: 10 });
  assert.equal(valid.status, 200);
});

test("Penyesuaian stok menolak produk tidak valid/tidak ditemukan", async () => {
  const invalid = await call("/api/persediaan/stock-adjustments", "POST", "persediaan-id", {
    product_id: "abc", direction: "in", quantity: 1, reason: "Tes",
  });
  assert.equal(invalid.status, 400);
  fakeState.stockProductFound = false;
  const missing = await call("/api/persediaan/stock-adjustments", "POST", "persediaan-id", {
    product_id: 999, direction: "in", quantity: 1, reason: "Tes",
  });
  assert.equal(missing.status, 404);
  fakeState.stockProductFound = true;
});

test("Penyesuaian stok: izin Persediaan/Pembelian/owner, tanpa izin ditolak", async () => {
  const body = { product_id: 1, direction: "in", quantity: 1, reason: "Tes izin" };
  assert.equal((await call("/api/persediaan/stock-adjustments", "POST", "hr-id", body)).status, 403);
  assert.equal((await call("/api/persediaan/stock-adjustments", "POST", "pricing-id", body)).status, 403);
  assert.equal((await call("/api/persediaan/stock-adjustments", "POST", "persediaan-id", body)).status, 200);
  assert.equal((await call("/api/persediaan/stock-adjustments", "POST", "pembelian-id", body)).status, 200);
  assert.equal((await call("/api/persediaan/stock-adjustments", "POST", "owner-id", body)).status, 200);
});

test("Gagal mencatat mutasi membatalkan perubahan stok", async () => {
  captured.tx = [];
  fakeState.failStockMutation = true;
  try {
    const r = await call("/api/persediaan/stock-adjustments", "POST", "persediaan-id", {
      product_id: 1, direction: "in", quantity: 1, reason: "Tes rollback",
    });
    assert.equal(r.status, 500);
    assert.deepEqual(captured.tx, ["BEGIN", "ROLLBACK"]);
  } finally {
    fakeState.failStockMutation = false;
  }
});

// ============================================================
// MANIPULASI TOKEN: claim palsu TIDAK dihormati — sumber kebenaran = DB.
// ============================================================
function forgedToken(sub, claims) {
  return jwt.sign(claims, process.env.JWT_SECRET, {
    algorithm: "HS256",
    subject: sub,
    expiresIn: "1h",
  });
}

test("Karyawan dengan claim role=owner palsu ditolak endpoint owner", async () => {
  const headers = { Authorization: "Bearer " + forgedToken("katalog-id", { role: "owner", status: "ACTIVE" }) };
  const r = await call("/api/employees", "POST", null, {
    action: "create", phone: "081111111111", full_name: "Palsu", role: "staf",
    password: "123456", menus: ["pos"],
  }, headers);
  assert.equal(r.status, 403);

  const admin = await call("/api/data/app_users", "GET", null, null, headers);
  assert.equal(admin.status, 403);
});

test("Karyawan dengan claim menus disuntikkan tetap dibatasi menu DB", async () => {
  const headers = {
    Authorization: "Bearer " + forgedToken("katalog-id", {
      role: "owner", status: "ACTIVE",
      menus: ["pos", "penjualan", "katalog", "persediaan", "pembelian", "gudang", "pricing", "akuntansi", "hr", "pengaturan"],
    }),
  };
  // katalog-id di DB hanya punya menu "katalog": baca karyawan harus ditolak.
  const r = await call("/api/data/karyawan", "GET", null, null, headers);
  assert.equal(r.status, 403);
});

test("User nonaktif dengan claim status=ACTIVE palsu ditolak", async () => {
  const headers = { Authorization: "Bearer " + forgedToken("off-id", { role: "owner", status: "ACTIVE" }) };
  const r = await call("/api/data/products", "GET", null, null, headers);
  assert.equal(r.status, 401);
});

// ---------- EVENT-DRIVEN POS → AKUNTANSI ----------

const CHECKOUT_BODY = {
  p_orderid: "ORD-20261129-01",
  p_idempotency_key: "idem-1",
  p_date: "2026-11-29 10:00",
  p_channel: "POS1",
  p_customer: "Walk-in Customer",
  p_total: 20000,
  p_paystatus: "Lunas",
  p_wmsstatus: "Selesai",
  p_courier: "Self-Pickup",
  p_resi: "-",
  p_payment_method: "cash",
  p_subtotal: 20000,
  p_diskon: 0,
  p_bayar: 20000,
  p_kembalian: 0,
  p_items: [{ product_id: 1, qty: 1, price: 20000 }],
};

function resetCheckoutFake() {
  fakeState.seenIdempotencyKeys = null;
  fakeState.failAccountingSync = false;
  delete captured.accountingSyncCalls;
  delete captured.syncOfflineOrderCalls;
}

test("checkout POS sukses langsung memicu sinkron Akuntansi (event-driven)", async () => {
  resetCheckoutFake();
  const r = await call("/api/orders", "POST", "pos-id", CHECKOUT_BODY);
  assert.equal(r.status, 200);
  assert.equal(r.data.data.status, "ok");
  // Sinkron Akuntansi dipanggil TEPAT setelah commit checkout, bukan via tombol.
  assert.equal(captured.accountingSyncCalls, 1);
  // Semua parameter order diteruskan apa adanya (nominal/metode tidak diubah).
  assert.equal(captured.syncOfflineOrder[4], "Walk-in Customer");
  assert.equal(captured.syncOfflineOrder[5], 20000);
  assert.equal(captured.syncOfflineOrder[10], "cash");
  // RPC 17 parameter: kasir di posisi 16, items (JSON) terakhir.
  assert.equal(captured.syncOfflineOrder.length, 17);
  assert.ok(captured.syncOfflineOrder[15] === null || typeof captured.syncOfflineOrder[15] === "string");
  assert.ok(Array.isArray(JSON.parse(captured.syncOfflineOrder[16])));
});

test("checkout POS meneruskan nama kasir yang dikirim POS", async () => {
  resetCheckoutFake();
  const body = Object.assign({}, CHECKOUT_BODY, { p_kasir: "  Dika  ", p_orderid: "ORD-20261129-07", p_idempotency_key: "idem-kasir" });
  const r = await call("/api/orders", "POST", "pos-id", body);
  assert.equal(r.status, 200);
  assert.equal(captured.syncOfflineOrder[15], "Dika");
});

test("checkout channel non-POS tidak memicu sinkron Akuntansi", async () => {
  resetCheckoutFake();
  const body = Object.assign({}, CHECKOUT_BODY, { p_channel: "WhatsApp", p_orderid: "ORD-20261129-02", p_idempotency_key: "idem-2" });
  const r = await call("/api/orders", "POST", "pos-id", body);
  assert.equal(r.status, 200);
  assert.equal(captured.accountingSyncCalls, undefined);
});

test("checkout POS2 (QRIS/EDC/split/transfer) juga memicu sinkron", async () => {
  resetCheckoutFake();
  const body = Object.assign({}, CHECKOUT_BODY, { p_channel: "POS2", p_orderid: "ORD-20261129-03", p_idempotency_key: "idem-3", p_payment_method: "qris" });
  const r = await call("/api/orders", "POST", "pos-id", body);
  assert.equal(r.status, 200);
  assert.equal(captured.accountingSyncCalls, 1);
  assert.equal(captured.syncOfflineOrder[10], "qris");
});

test("gagal sinkron Akuntansi TIDAK membatalkan checkout POS", async () => {
  resetCheckoutFake();
  fakeState.failAccountingSync = true;
  try {
    const r = await call("/api/orders", "POST", "pos-id", Object.assign({}, CHECKOUT_BODY, { p_idempotency_key: "idem-4" }));
    assert.equal(r.status, 200, "checkout tetap sukses walau sync Akuntansi gagal");
    assert.equal(r.data.data.status, "ok");
    assert.equal(captured.accountingSyncCalls, 1, "sync dicoba lalu gagal (dicatat, tidak dilempar)");
  } finally {
    fakeState.failAccountingSync = false;
  }
});

test("retry checkout (idempotency key sama) aman: tidak ada jalur duplikat di server", async () => {
  resetCheckoutFake();
  const first = await call("/api/orders", "POST", "pos-id", Object.assign({}, CHECKOUT_BODY, { p_idempotency_key: "idem-5" }));
  assert.equal(first.status, 200);
  assert.equal(captured.accountingSyncCalls, 1);
  // Kirim ulang dengan key yang sama (device retry) → tetap 200, tidak bikin
  // order baru. Dedup jurnal sepenuhnya dijamin syncPosOrdersToAccounting()
  // (ref_type/ref_id + advisory lock) di sisi database.
  const retry = await call("/api/orders", "POST", "pos-id", Object.assign({}, CHECKOUT_BODY, { p_idempotency_key: "idem-5" }));
  assert.equal(retry.status, 200);
  assert.equal(retry.data.data.status, "already_exists");
  assert.equal(captured.syncOfflineOrderCalls, 2);
  assert.equal(captured.accountingSyncCalls, 2, "sync tetap dipanggil; idempotensi jurnal dijamin DB");
});

test("checkout tanpa menu pos ditolak (guard tidak berubah)", async () => {
  resetCheckoutFake();
  const r = await call("/api/orders", "POST", "katalog-id", CHECKOUT_BODY);
  assert.equal(r.status, 403);
  assert.equal(captured.accountingSyncCalls, undefined);
});

test("customers: hanya menu penjualan / owner", async () => {
  assert.equal((await call("/api/customers", "GET", "gudang-id")).status, 403);
  assert.equal((await call("/api/customers", "GET", "pos-id")).status, 403);
  assert.equal((await call("/api/customers", "GET", "penjualan-id")).status, 200);
  assert.equal((await call("/api/customers", "GET", "owner-id")).status, 200);
});

test("customers: nama dari label Shopee, order Batal dikecualikan di query", async () => {
  fakeState.customerRows = [
    { orderid: "A1", channel: "Shopee", customer: "budi_shop88", total: 50000, ts: "2026-11-30 10:00", recipient_name: "Budi Santoso", buyer_username: "budi_shop88", phone: "6281****12" },
    { orderid: "P1", channel: "POS1", customer: "Walk-in Customer", total: 20000, ts: "2026-11-30 11:00" },
  ];
  try {
    const r = await call("/api/customers", "GET", "penjualan-id");
    assert.equal(r.status, 200);
    assert.equal(r.data.data[0].nama, "Budi Santoso");
    assert.equal(r.data.data[0].username, "budi_shop88");
    assert.equal(r.data.data[1].umum, true);
    assert.match(captured.customersSql, /<> 'Batal'/);
  } finally {
    fakeState.customerRows = null;
  }
});

test("orders-versi: perlu login (izin baca sama dgn /api/data/orders); isi sidik jari ringkas", async () => {
  assert.equal((await call("/api/orders-versi")).status, 401);
  const r = await call("/api/orders-versi", "GET", "gudang-id");
  assert.equal(r.status, 200);
  assert.equal(r.data.versi, "12.-345.30.678");
  assert.match(captured.versiSql, /FROM order_items t/);
});

test("Koreksi POS: menu HR/gudang ditolak; riwayat hanya owner/penjualan; alasan wajib", async () => {
  assert.equal((await call("/api/orders/ORD-20261202-544/koreksi", "POST", "hr-id", {})).status, 403);
  assert.equal((await call("/api/orders/ORD-20261202-544/koreksi", "POST", "gudang-id", {})).status, 403);
  assert.equal((await call("/api/pos-koreksi", "GET", "pos-id")).status, 403);
  const r = await call("/api/orders/ORD-20261202-544/koreksi", "POST", "penjualan-id", { alasan: "x", items: [] });
  assert.equal(r.status, 400); // guard lolos, alasan terlalu pendek
  assert.equal(r.data.error, "invalid_reason");
});

test("orders-shopee-info: perlu login; tanpa ids -> data kosong (Shopee tidak dipanggil)", async () => {
  assert.equal((await call("/api/orders-shopee-info?ids=ORD-1")).status, 401);
  const r = await call("/api/orders-shopee-info", "GET", "gudang-id");
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { data: {} });
});

test("Revisi PO: qty diterima diralat -> stok dikoreksi + mutasi, harga diralat -> modal", async () => {
  Object.keys(captured).forEach((k) => delete captured[k]);
  // Tanpa menu pembelian ditolak.
  const denied = await call("/api/pembelian/purchases/5", "PUT", "gudang-id", {
    items: [{ purchase_item_id: 11, product_id: 1, qty: 10, qty_received: 8, harga_beli: 600 }],
  });
  assert.equal(denied.status, 403);
  // Data tiruan: item 11 qty 10, diterima 0, harga 500, stok produk 7.
  const r = await call("/api/pembelian/purchases/5", "PUT", "pembelian-id", {
    supplier_id: 3, purchase_date: "2026-12-03", payment_status: "Lunas",
    items: [{ purchase_item_id: 11, product_id: 1, qty: 10, qty_received: 8, harga_beli: 600 }],
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.data.receiving_status, "Sebagian");
  assert.deepEqual(captured.reviseItemUpdates[0], [10, 8, 600, 6000, 11]);
  assert.deepEqual(captured.stockUpdates[0], [15, 1]);
  assert.equal(captured.mutations[0][2], "IN");
  assert.equal(captured.mutations[0][3], 8);
  assert.match(captured.mutations[0][6], /^Revisi PO PO-5/);
  assert.deepEqual(captured.reviseModal, [600, 1, "5"]);
  assert.deepEqual(captured.revisePurchase.params, ["Sebagian", 3, "2026-12-03", "Lunas", "5"]);
  assert.deepEqual(captured.tx, ["BEGIN", "COMMIT"]);
});

test("Revisi PO menolak data tidak sah (qty diterima > qty, ganti produk, harga pecahan)", async () => {
  const bad = [
    [{ purchase_item_id: 11, product_id: 1, qty: 5, qty_received: 6, harga_beli: 500 }],
    [{ purchase_item_id: 11, product_id: 1, qty: 5, harga_beli: 500.5 }],
    [],
  ];
  for (const items of bad) {
    const r = await call("/api/pembelian/purchases/5", "PUT", "pembelian-id", { items });
    assert.equal(r.status, 400);
  }
  const swap = await call("/api/pembelian/purchases/5", "PUT", "pembelian-id", {
    items: [{ purchase_item_id: 11, product_id: 2, qty: 5, harga_beli: 500 }],
  });
  assert.equal(swap.status, 400);
  assert.equal(swap.data.error, "product_change_not_allowed");
});

test("riwayat akuntansi: perlu akses akuntansi, saring per tanggal WIB + ringkasan", async () => {
  assert.equal((await call("/api/akuntansi/riwayat?dari=2026-12-04", "GET", "pos-id")).status, 403);
  assert.equal((await call("/api/akuntansi/riwayat?dari=4-12-2026", "GET", "owner-id")).status, 400);
  const r = await call("/api/akuntansi/riwayat?dari=2026-12-04&sampai=2026-12-04&jenis=manual&akun=CASH", "GET", "owner-id");
  assert.equal(r.status, 200);
  assert.deepEqual(captured.riwayat.params, ["2026-12-04", "2026-12-04", "CASH"]);
  assert.match(captured.riwayat.sql, /AT TIME ZONE 'Asia\/Jakarta'/);
  assert.match(captured.riwayat.sql, /t\.type <> 'POS_SALE'/);
  assert.equal(r.data.data[0].dicatat_oleh, "Nabila");
  assert.deepEqual(r.data.ringkas, { jumlah: 2, masuk: 20000, keluar: 150000, pindah: 0 });
  assert.equal(r.data.terpotong, false);
});

test("uang keluar banyak sekaligus: created_by diisi dari sesi, bukan dari klien", async () => {
  delete captured.accInsert;
  const rows = [
    { type: "OUT", keterangan: "GAJI SONI", amount: 150000, akun_dari: 1, akun_ke: null, created_by: null },
    { type: "OUT", keterangan: "LISTRIK", amount: 400000, akun_dari: 1, akun_ke: null, created_by: "palsu" },
  ];
  const r = await call("/api/data/accounting_transactions", "POST", "owner-id", rows);
  assert.equal(r.status, 200);
  const cols = captured.accInsert.sql.match(/\(([^)]*)\) VALUES/)[1].split(",").map((c) => c.trim());
  const iCb = cols.indexOf("created_by");
  assert.ok(iCb >= 0);
  assert.equal(captured.accInsert.params[iCb], "owner-id");
  assert.equal(captured.accInsert.params[cols.length + iCb], "owner-id");
});

test("ubah transaksi akuntansi: created_by dari klien diabaikan (pencatat tidak bisa diganti)", async () => {
  delete captured.accUpdate;
  const r = await call("/api/data/accounting_transactions?id=5", "PATCH", "owner-id", { keterangan: "LISTRIK", amount: 400000, created_by: "palsu" });
  assert.equal(r.status, 200);
  assert.ok(captured.accUpdate, "UPDATE dijalankan");
  assert.doesNotMatch(captured.accUpdate.sql, /created_by/);
  assert.ok(!captured.accUpdate.params.includes("palsu"));
});

test("Penyesuaian stok jenis Rusak/Kedaluwarsa: alasan baku, wajib keluar; laporan hanya Persediaan/Pembelian/owner", async () => {
  const rusak = await call("/api/persediaan/stock-adjustments", "POST", "persediaan-id", {
    product_id: 1, direction: "out", quantity: 1, kategori: "rusak", reason: " busuk ", dari: "monitor_stok",
  });
  assert.equal(rusak.status, 200);
  assert.equal(rusak.data.data.source, "Penyesuaian Stok (OUT) - Barang rusak/kedaluwarsa: busuk (Monitor Stok) - oleh Persediaan Test");
  const masuk = await call("/api/persediaan/stock-adjustments", "POST", "persediaan-id", {
    product_id: 1, direction: "in", quantity: 1, kategori: "rusak", reason: "",
  });
  assert.equal(masuk.status, 400);
  const lain = await call("/api/persediaan/stock-adjustments", "POST", "persediaan-id", {
    product_id: 1, direction: "in", quantity: 1, kategori: "lainnya", reason: "",
  });
  assert.equal(lain.status, 400);
  const ditolak = await call("/api/persediaan/barang-rusak?dari=2026-12-01", "GET", "penjualan-id");
  assert.equal(ditolak.status, 403);
  const salah = await call("/api/persediaan/barang-rusak?dari=2026-13-01", "GET", "persediaan-id");
  assert.equal(salah.status, 400);
});

test("GET /api/data/products?select=id,stock: hanya kolom itu (Monitor Stok), kolom salah/terlarang = 400, tanpa select tetap semua", async () => {
  delete captured.dataSelect;
  const r = await call("/api/data/products?select=id,stock&order=id&dir=asc&limit=5000&offset=0", "GET", "katalog-id");
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.data, [{ id: 1, stock: 5 }]);
  assert.match(captured.dataSelect.sql, /^SELECT id, stock FROM products ORDER BY id ASC LIMIT \$1 OFFSET \$2$/);
  assert.deepEqual(captured.dataSelect.params, [5000, 0]); // "select" bukan saringan
  // Saringan + select bersamaan (cari id terbesar / cek pesanan offline).
  const r2 = await call("/api/data/products?id=7&select=id", "GET", "katalog-id");
  assert.equal(r2.status, 200);
  assert.match(captured.dataSelect.sql, /^SELECT id FROM products WHERE id = \$1 LIMIT/);
  assert.equal(captured.dataSelect.params[0], "7");
  assert.equal((await call("/api/data/products?select=id;drop", "GET", "katalog-id")).status, 400);
  assert.equal((await call("/api/data/products?select=kolom_salah", "GET", "katalog-id")).status, 400);
  assert.equal((await call("/api/data/app_users?select=id,password_hash", "GET", "owner-id")).status, 400);
  // app_users: kolom baca dibatasi daftar, select tak bisa keluar dari daftar itu.
  assert.equal((await call("/api/data/app_users?select=id,full_name", "GET", "owner-id")).status, 200);
  assert.match(captured.dataSelect.sql, /^SELECT id, full_name FROM app_users/);
  assert.equal((await call("/api/data/products?select=id", "GET")).status, 401);
});

test("Produk baru dengan stok awal: mutasi 'Produk Baru' mencatat siapa yang membuat", async () => {
  resetDeleteFake();
  delete captured.mutation;
  const r = await call("/api/data/products", "POST", "katalog-id", { id: 2, name: "Baru", category: "Test", price: 1000, stock: 10 });
  assert.equal(r.status, 200);
  assert.equal(captured.mutation[6], "Produk Baru - oleh Katalog Test");
});
