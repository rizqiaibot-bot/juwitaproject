// ============================================================
// Test resi & label resmi Shopee (TANPA PostgreSQL nyata & TANPA Shopee nyata).
//   1) Resi sudah ada -> tidak mengatur ulang pengiriman, langsung unduh PDF.
//   2) Belum diatur + arrange=false -> berhenti, tidak memanggil ship_order.
//   3) Belum diatur + arrange=true -> ship_order (pickup), tunggu resi, unduh PDF.
//   4) SHOPEE_SHIP_PUSH=0 -> tidak ada ship_order.
//   5) Resi belum terbit -> pesan jelas, tanpa PDF.
//   6) Payload ship_order: pickup / dropoff / non-integrated.
//   7) pushShipment: resi sudah ada -> tidak ship_order lagi.
// ============================================================
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";

const calls = [];
const st = {};

function reset() {
  calls.length = 0;
  Object.assign(st, {
    orderStatus: "READY_TO_SHIP",
    carrier: "J&T Express",
    packageNumber: "PKG1",
    split: false,
    suggestDoc: null,
    selectableDoc: null,
    trackingSeq: [""],      // jawaban get_tracking_number berurutan
    shipParam: { info_needed: { pickup: ["address_id", "pickup_time_id"] },
      pickup: { address_list: [{ address_id: 77, address_flag: ["default_address", "pickup_address"], time_slot_list: [{ pickup_time_id: "T1" }] }] } },
    shipOrderError: null,
    docStatus: "READY",
    pdf: true,
  });
}

class FakePool {
  on() { return this; }
  async connect() { return { async query() { return { rows: [] }; }, release() {} }; }
  async query(text) {
    const sql = String(text).replace(/\s+/g, " ");
    if (sql.includes("FROM marketplace_config")) return { rows: [{ shop_id: "724153261", shop_name: "Shopee 1" }] };
    if (sql.includes("FROM marketplace_credentials")) return { rows: [{ access_token: "AT", refresh_token: "RT" }] };
    return { rows: [] };
  }
}

const originalPool = pg.Pool;
const originalFetch = globalThis.fetch;
pg.Pool = FakePool;
process.env.DATABASE_URL = "postgresql://fake:fake@127.0.0.1:5432/fake";
process.env.SHOPEE_PARTNER_ID = "fake-partner-id";
process.env.SHOPEE_PARTNER_KEY = "fake-partner-key";
process.env.SHOPEE_SHOP_ID = "724153261";
process.env.SHOPEE_LABEL_POLL_MS = "0";
delete process.env.SHOPEE_SHIP_PUSH;

const json = (body) => ({ ok: true, status: 200, headers: { get: () => "application/json" },
  json: async () => body, arrayBuffer: async () => Buffer.from(JSON.stringify(body)) });

globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  const path = u.pathname.replace("/api/v2/", "");
  const body = opts.body ? JSON.parse(opts.body) : null;
  calls.push({ path, body, query: Object.fromEntries(u.searchParams) });
  switch (path) {
    case "order/get_order_detail":
      return json({ response: { order_list: [{ order_sn: "SN1", order_status: st.orderStatus, shipping_carrier: st.carrier,
        package_list: st.split
          ? [{ package_number: st.packageNumber, shipping_carrier: st.carrier }, { package_number: "PKG2", shipping_carrier: st.carrier }]
          : [{ package_number: st.packageNumber, shipping_carrier: st.carrier }] }] } });
    case "logistics/get_tracking_number": {
      const t = st.trackingSeq.length > 1 ? st.trackingSeq.shift() : st.trackingSeq[0];
      return json({ response: { tracking_number: t } });
    }
    case "logistics/get_shipping_parameter": return json({ response: st.shipParam });
    case "logistics/ship_order":
      if (st.shipOrderError) return json({ error: st.shipOrderError, message: "gagal" });
      st.trackingSeq = ["", "JP0001"]; // resi terbit setelah sekali tunggu
      return json({ response: {} });
    case "logistics/get_shipping_document_parameter":
      return json({ response: { result_list: [{ order_sn: "SN1", suggest_shipping_document_type: st.suggestDoc || "THERMAL_AIR_WAYBILL",
        selectable_shipping_document_type: st.selectableDoc || ["NORMAL_AIR_WAYBILL", "THERMAL_AIR_WAYBILL"] }] } });
    case "logistics/create_shipping_document": return json({ response: { result_list: [{ order_sn: "SN1" }] } });
    case "logistics/get_shipping_document_result":
      return json({ response: { result_list: [{ order_sn: "SN1", status: st.docStatus }] } });
    case "logistics/download_shipping_document":
      if (!st.pdf) return json({ error: "logistics.error", message: "tidak ada dokumen" });
      return { ok: true, status: 200, headers: { get: () => "application/pdf" }, arrayBuffer: async () => Buffer.from("%PDF-1.4 label") };
    default:
      throw new Error("PANGGILAN TAK TERDUGA: " + path);
  }
};

const { getShopeeShippingLabel, pushShipment, buildShipOrderPayload, getShopeeResi } = await import("../src/shopee.js");

after(() => { pg.Pool = originalPool; globalThis.fetch = originalFetch; });
beforeEach(() => { reset(); delete process.env.SHOPEE_SHIP_PUSH; delete process.env.SHOPEE_SHIP_METHOD; });

const did = (p) => calls.some((c) => c.path === p);

test("resi sudah ada: tidak atur ulang, langsung PDF", async () => {
  st.trackingSeq = ["JP777"];
  const r = await getShopeeShippingLabel("724153261", "SN1", { arrange: true });
  assert.equal(r.ok, true);
  assert.equal(r.tracking_number, "JP777");
  assert.equal(r.carrier, "J&T Express");
  assert.equal(r.pdf.subarray(0, 4).toString(), "%PDF");
  assert.equal(did("logistics/ship_order"), false);
  const create = calls.find((c) => c.path === "logistics/create_shipping_document");
  assert.equal(create.body.order_list[0].tracking_number, "JP777");
  // Pesanan utuh (1 paket): package_number TIDAK dikirim (Shopee menolaknya).
  assert.equal(create.body.order_list[0].package_number, undefined);
  assert.equal(create.body.order_list[0].shipping_document_type, "THERMAL_AIR_WAYBILL");
});

test("Shopee menyarankan NORMAL (A4) tapi THERMAL boleh: pakai THERMAL (printer 100x150)", async () => {
  st.suggestDoc = "NORMAL_AIR_WAYBILL";
  st.trackingSeq = ["JP901"];
  const r = await getShopeeShippingLabel("724153261", "SN1", { arrange: true });
  assert.equal(r.ok, true);
  assert.equal(r.doc_type, "THERMAL_AIR_WAYBILL");
});

test("THERMAL tidak boleh: ikut saran Shopee", async () => {
  st.suggestDoc = "NORMAL_AIR_WAYBILL";
  st.selectableDoc = ["NORMAL_AIR_WAYBILL"];
  st.trackingSeq = ["JP902"];
  const r = await getShopeeShippingLabel("724153261", "SN1", { arrange: true });
  assert.equal(r.ok, true);
  assert.equal(r.doc_type, "NORMAL_AIR_WAYBILL");
});

test("pesanan dipecah (split, 2 paket): package_number dikirim", async () => {
  st.split = true;
  st.trackingSeq = ["JP888"];
  const r = await getShopeeShippingLabel("724153261", "SN1", { arrange: true });
  assert.equal(r.ok, true);
  const create = calls.find((c) => c.path === "logistics/create_shipping_document");
  assert.equal(create.body.order_list[0].package_number, "PKG1");
  const trk = calls.find((c) => c.path === "logistics/get_tracking_number");
  assert.equal(trk.query.package_number, "PKG1");
});

test("belum diatur + arrange=false: berhenti tanpa ship_order", async () => {
  const r = await getShopeeShippingLabel("724153261", "SN1", { arrange: false });
  assert.equal(r.ok, false);
  assert.equal(r.error, "belum_diatur");
  assert.equal(did("logistics/ship_order"), false);
});

test("belum diatur + arrange=true: pickup, tunggu resi, PDF", async () => {
  const r = await getShopeeShippingLabel("724153261", "SN1", { arrange: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.arranged, true);
  assert.equal(r.tracking_number, "JP0001");
  const ship = calls.find((c) => c.path === "logistics/ship_order");
  assert.deepEqual(ship.body.pickup, { address_id: 77, pickup_time_id: "T1" });
  assert.equal(ship.body.order_sn, "SN1");
  assert.equal(ship.body.package_number, undefined);
});

test("SHOPEE_SHIP_PUSH=0: tidak mengatur pengiriman", async () => {
  process.env.SHOPEE_SHIP_PUSH = "0";
  const r = await getShopeeShippingLabel("724153261", "SN1", { arrange: true });
  assert.equal(r.ok, false);
  assert.match(r.error, /SHOPEE_SHIP_PUSH=0/);
  assert.equal(did("logistics/ship_order"), false);
});

test("ship_order gagal: pesan diteruskan, tanpa dokumen", async () => {
  st.shipOrderError = "logistics.ship_order_failed";
  const r = await getShopeeShippingLabel("724153261", "SN1", { arrange: true });
  assert.equal(r.ok, false);
  assert.equal(r.step, "atur_pengiriman");
  assert.equal(did("logistics/create_shipping_document"), false);
});

test("resi belum terbit: pesan jelas", async () => {
  st.shipParam = { info_needed: { pickup: [] }, pickup: { address_list: [{ address_id: 1, address_flag: ["default_address"] }] } };
  // ship_order sukses tapi resi tetap kosong
  const origSeq = () => { st.trackingSeq = [""]; };
  const r0 = await getShopeeShippingLabel("724153261", "SN1", { arrange: false });
  assert.equal(r0.error, "belum_diatur");
  st.orderStatus = "PROCESSED"; // sudah diatur, resi belum ada
  origSeq();
  const r = await getShopeeShippingLabel("724153261", "SN1", { arrange: true, tries: 2 });
  assert.equal(r.ok, false);
  assert.equal(r.error, "resi_belum_terbit");
  assert.equal(did("logistics/ship_order"), false); // PROCESSED: tidak atur ulang
});

test("dokumen gagal / bukan PDF: tidak dianggap sukses", async () => {
  st.trackingSeq = ["JP9"];
  st.pdf = false;
  const r = await getShopeeShippingLabel("724153261", "SN1", { arrange: true });
  assert.equal(r.ok, false);
  assert.equal(r.step, "unduh_dokumen");
  assert.equal(r.tracking_number, "JP9");
});

test("pesanan batal di Shopee: ditolak", async () => {
  st.orderStatus = "CANCELLED";
  const r = await getShopeeShippingLabel("724153261", "SN1", { arrange: true });
  assert.equal(r.ok, false);
  assert.equal(r.error, "status_pesanan");
});

test("payload ship_order: pickup / dropoff / non-integrated", () => {
  const ni = buildShipOrderPayload({ info_needed: { non_integrated: ["tracking_number"] } }, "RESI1");
  assert.deepEqual(ni.payload, { non_integrated: { tracking_number: "RESI1" } });
  assert.ok(buildShipOrderPayload({ info_needed: { non_integrated: [] } }, "").error);

  const drop = buildShipOrderPayload({ info_needed: { dropoff: ["branch_id", "sender_real_name"] },
    dropoff: { branch_list: [{ branch_id: 5 }] } }, "");
  assert.equal(drop.method, "dropoff");
  assert.equal(drop.payload.dropoff.branch_id, 5);
  assert.ok(drop.payload.dropoff.sender_real_name);

  const dropKosong = buildShipOrderPayload({ info_needed: { dropoff: [] } }, "");
  assert.deepEqual(dropKosong.payload, { dropoff: {} });

  const both = { info_needed: { pickup: [], dropoff: [] }, pickup: { address_list: [{ address_id: 9 }] } };
  assert.equal(buildShipOrderPayload(both, "").method, "pickup");
  assert.equal(buildShipOrderPayload(both, "", { method: "dropoff" }).method, "dropoff");
});

test("pushShipment: resi sudah ada -> tidak ship_order lagi", async () => {
  st.trackingSeq = ["JP555"];
  const r = await pushShipment("724153261", "SN1", "");
  assert.equal(r.ok, true);
  assert.equal(r.already, true);
  assert.equal(r.tracking_number, "JP555");
  assert.equal(did("logistics/ship_order"), false);
});

test("pushShipment: belum diatur -> ship_order dan kembalikan resi", async () => {
  const r = await pushShipment("724153261", "SN1", "");
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(did("logistics/ship_order"), true);
});

test("resi otomatis: kurir instan tidak diatur (driver belum dipanggil)", async () => {
  st.carrier = "SPX Instant";
  const r = await getShopeeResi("724153261", "SN1", { arrange: true, noInstant: true });
  assert.equal(r.ok, false);
  assert.equal(r.error, "kurir_instan");
  assert.equal(r.carrier, "SPX Instant");
  assert.equal(did("logistics/ship_order"), false);
  // Saat Mulai Packing (tanpa noInstant) pengiriman diatur.
  const r2 = await getShopeeResi("724153261", "SN1", { arrange: true });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(did("logistics/ship_order"), true);
});

test("resi otomatis: kurir biasa tetap diatur", async () => {
  st.carrier = "J&T Express";
  const r = await getShopeeResi("724153261", "SN1", { arrange: true, noInstant: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.tracking_number, "JP0001");
});
test("kode pickup: get_tracking_number dengan pickup_code, hanya baca", async () => {
  const { getShopeePickupCode } = await import("../src/shopee.js");
  const f = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = new URL(url);
    if (u.pathname.endsWith("logistics/get_tracking_number")) {
      calls.push({ path: "logistics/get_tracking_number", query: Object.fromEntries(u.searchParams) });
      return json({ response: { tracking_number: "", pickup_code: "4WEQ" } });
    }
    return f(url, opts);
  };
  try {
    const r = await getShopeePickupCode("724153261", "SN1");
    assert.equal(r.ok, true);
    assert.equal(r.pickup_code, "4WEQ");
    const c = calls.find((x) => x.path === "logistics/get_tracking_number");
    assert.equal(c.query.response_optional_fields, "pickup_code");
    assert.equal(did("logistics/ship_order"), false);
  } finally { globalThis.fetch = f; }
});
