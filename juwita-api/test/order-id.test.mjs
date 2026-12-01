import test from "node:test";
import assert from "node:assert/strict";
import { orderDayStamp, formatOrderId } from "../src/order-id.js";

test("orderDayStamp memakai tanggal WIB, bukan UTC", () => {
  // 30 Nov 17:30 UTC = 1 Des 00:30 WIB
  assert.equal(orderDayStamp(new Date("2026-11-30T17:30:00Z")), "20261201");
  // 30 Nov 23:59 UTC = 1 Des 06:59 WIB
  assert.equal(orderDayStamp(new Date("2026-11-30T23:59:00Z")), "20261201");
  // 30 Nov 00:05 UTC = 30 Nov 07:05 WIB
  assert.equal(orderDayStamp(new Date("2026-11-30T00:05:00Z")), "20261130");
  // Pergantian tahun
  assert.equal(orderDayStamp(new Date("2026-12-31T17:00:00Z")), "20270101");
});

test("formatOrderId tidak berubah", () => {
  assert.equal(formatOrderId("20261201", 3), "ORD-20261201-03");
});
