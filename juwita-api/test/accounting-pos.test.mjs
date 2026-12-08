import test from "node:test";
import assert from "node:assert/strict";
import { mapPosPayment, syncPosOrdersToAccounting } from "../src/accounting-pos.js";

test("mapPosPayment: metode tunggal", () => {
  assert.deepEqual(mapPosPayment("cash", 20000), { legs: [{ account: "CASH", amount: 20000 }] });
  assert.deepEqual(mapPosPayment("qris", 5000), { legs: [{ account: "QRIS", amount: 5000 }] });
  assert.deepEqual(mapPosPayment("edc", 12000), { legs: [{ account: "BRI", amount: 12000 }] });
  assert.deepEqual(mapPosPayment("piutang", 7000), { legs: [{ account: "RECEIVABLE", amount: 7000 }] });
});

test("mapPosPayment: transfer dengan bank dipetakan, tanpa bank unmapped", () => {
  assert.deepEqual(mapPosPayment("transfer (bri)", 30000), { legs: [{ account: "BRI", amount: 30000 }] });
  assert.deepEqual(mapPosPayment("Transfer (BCA)", 30000), { legs: [{ account: "BCA", amount: 30000 }] });
  assert.deepEqual(mapPosPayment("transfer", 30000), { legs: [], unmapped: true });
  assert.deepEqual(mapPosPayment("transfer (mandiri)", 30000), { legs: [], unmapped: true });
});

test("mapPosPayment: split per leg", () => {
  assert.deepEqual(mapPosPayment("Split: CASH 50.000 + TRANSFER 31.700 (BRI)", 81700), {
    legs: [{ account: "CASH", amount: 50000 }, { account: "BRI", amount: 31700 }],
  });
  assert.deepEqual(mapPosPayment("Split: CASH 40.000 + QRIS 9.000", 49000), {
    legs: [{ account: "CASH", amount: 40000 }, { account: "QRIS", amount: 9000 }],
  });
  // leg tak terpetakan → seluruh order dilewati (tidak dicatat setengah)
  assert.deepEqual(mapPosPayment("Split: CASH 10.000 + TRANSFER 5.000", 15000), { legs: [], unmapped: true });
});

test("mapPosPayment: kosong/null dilewati diam-diam, tak dikenal unmapped", () => {
  assert.deepEqual(mapPosPayment(null, 48000), { legs: [] });
  assert.deepEqual(mapPosPayment("", 48000), { legs: [] });
  assert.deepEqual(mapPosPayment("gopay", 1000), { legs: [], unmapped: true });
});

function fakePool(orders) {
  const inserts = [];
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push(sql);
      if (/FROM accounting_accounts/.test(sql)) {
        return { rows: [["CASH", 1], ["BRI", 2], ["BCA", 3], ["QRIS", 4], ["RECEIVABLE", 5]].map(([code, id]) => ({ code, id })) };
      }
      if (/FROM accounting_meta/.test(sql)) return { rows: [{ value: "2026-10-09 15:02" }] };
      if (/FROM orders o/.test(sql)) {
        const ids = params[1];
        return { rows: ids ? orders.filter((o) => ids.includes(o.orderid)) : orders };
      }
      if (/INSERT INTO accounting_transactions/.test(sql)) { inserts.push(params); return { rows: [] }; }
      return { rows: [] };
    },
    release() {},
  };
  return { pool: { connect: async () => client }, inserts, calls };
}

test("syncPosOrdersToAccounting: catat per leg, laporkan unmapped, pakai lock", async () => {
  const { pool, inserts, calls } = fakePool([
    { orderid: "ORD-1", date: "2026-11-30 10:00", payment_method: "cash", total: 20000 },
    { orderid: "ORD-2", date: "2026-11-30 10:05", payment_method: "transfer (bca)", total: 15000 },
    { orderid: "ORD-3", date: "2026-11-30 10:10", payment_method: "Split: CASH 5.000 + QRIS 3.000", total: 8000 },
    { orderid: "ORD-4", date: "2026-11-30 10:15", payment_method: "transfer", total: 9000 },
  ]);
  const r = await syncPosOrdersToAccounting(pool);
  assert.deepEqual(r, { processed_orders: 3, unmapped: ["ORD-4"] });
  assert.deepEqual(inserts.map((p) => [p[4], p[2], p[3]]), [
    ["ORD-1", 20000, 1], ["ORD-2", 15000, 3], ["ORD-3", 5000, 1], ["ORD-3", 3000, 4],
  ]);
  assert.ok(calls.some((s) => /pg_advisory_xact_lock/.test(s)));
  assert.ok(calls.includes("COMMIT"));
});

test("syncPosOrdersToAccounting: filter order tertentu (real-time)", async () => {
  const { pool, inserts } = fakePool([
    { orderid: "ORD-1", date: "2026-11-30 10:00", payment_method: "cash", total: 20000 },
    { orderid: "ORD-2", date: "2026-11-30 10:05", payment_method: "qris", total: 15000 },
  ]);
  const r = await syncPosOrdersToAccounting(pool, ["ORD-2"]);
  assert.deepEqual(r, { processed_orders: 1, unmapped: [] });
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0][4], "ORD-2");
});

test("mapPosPayment: split bagian Rp0 dilewati (CHECK amount > 0)", () => {
  assert.deepEqual(mapPosPayment("Split: CASH 0 + QRIS 57.985", 57985), {
    legs: [{ account: "QRIS", amount: 57985 }],
  });
});
