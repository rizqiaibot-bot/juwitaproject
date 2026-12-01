import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://fake:fake@127.0.0.1:5432/fake";
const { shouldImportShopeeStatus } = await import("../workers/shopee-import-orders.mjs");
const { isInstantCarrier } = await import("../src/shopee.js");

test("impor Shopee hanya untuk pesanan yang masih READY_TO_SHIP", () => {
  assert.equal(shouldImportShopeeStatus("READY_TO_SHIP"), true);
  assert.equal(shouldImportShopeeStatus("ready_to_ship"), true);
  for (const st of ["PROCESSED", "SHIPPED", "TO_CONFIRM_RECEIVE", "COMPLETED", "CANCELLED", "UNPAID", "", null]) {
    assert.equal(shouldImportShopeeStatus(st), false, String(st));
  }
});

test("kurir instan dikenali (driver dipanggil saat mulai packing)", () => {
  for (const k of ["SPX Instant", "SPX Instant Prioritas", "SPX Sameday", "GoSend Instant", "Gosend Instant", "GrabExpress Instant", "GoSend Instant Prioritas"]) {
    assert.equal(isInstantCarrier(k), true, k);
  }
  for (const k of ["J&T Express", "SPX Standard", "JNE Reguler", "", null]) {
    assert.equal(isInstantCarrier(k), false, String(k));
  }
});

test("pesanan yang sudah diatur di Seller Centre: impor bila dibuat setelah go-live", () => {
  const golive = 1796068800; // 1 Des 2026 03.00 WIB
  for (const st of ["PROCESSED", "SHIPPED", "TO_CONFIRM_RECEIVE", "COMPLETED", "RETRY_SHIP"]) {
    assert.equal(shouldImportShopeeStatus(st, golive + 60, golive), true, st + " setelah go-live");
    assert.equal(shouldImportShopeeStatus(st, golive - 60, golive), false, st + " sebelum go-live (sudah di iPOS)");
  }
  for (const st of ["CANCELLED", "UNPAID", "IN_CANCEL", ""]) {
    assert.equal(shouldImportShopeeStatus(st, golive + 60, golive), false, String(st));
  }
  assert.equal(shouldImportShopeeStatus("READY_TO_SHIP", golive - 9999, golive), true);
});