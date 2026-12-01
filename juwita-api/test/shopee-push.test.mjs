import test from "node:test";
import assert from "node:assert/strict";
import {
  signPush, verifyPushSignature, parseOrderPush, createPushRunner,
  pushCallbackUrl, pushPartnerKeys, pushShopIds,
} from "../src/shopee-push.js";

const URL = "https://juwita.biz.id/api/shopee-push";
const BODY = JSON.stringify({ code: 3, shop_id: 111, timestamp: 1, data: { ordersn: "2612019ABCDEF", status: "READY_TO_SHIP", update_time: 1 } });

test("tanda tangan push: benar diterima, salah/ kosong/ kunci lain ditolak", () => {
  const sig = signPush(URL, BODY, "kunci1");
  assert.equal(verifyPushSignature(URL, BODY, sig, ["kunci1"]), true);
  assert.equal(verifyPushSignature(URL, BODY, sig.toUpperCase(), ["kunci1"]), true);
  assert.equal(verifyPushSignature(URL, BODY, sig, ["kunci2", "kunci1"]), true, "salah satu kunci toko cocok");
  assert.equal(verifyPushSignature(URL, BODY, sig, ["kunci2"]), false);
  assert.equal(verifyPushSignature(URL, BODY + " ", sig, ["kunci1"]), false, "isi diubah");
  assert.equal(verifyPushSignature("https://lain/x", BODY, sig, ["kunci1"]), false, "url beda");
  assert.equal(verifyPushSignature(URL, BODY, "", ["kunci1"]), false);
  assert.equal(verifyPushSignature(URL, BODY, "zz", ["kunci1"]), false);
  assert.equal(verifyPushSignature(URL, BODY, sig, []), false);
});

test("parseOrderPush: hanya code 3 dengan ordersn & shop_id", () => {
  assert.deepEqual(parseOrderPush(JSON.parse(BODY)), { code: 3, shopId: "111", orderSn: "2612019ABCDEF", status: "READY_TO_SHIP" });
  assert.equal(parseOrderPush({ code: 4, shop_id: 1, data: { ordersn: "X" } }), null);
  assert.equal(parseOrderPush({ code: 3, shop_id: 1, data: {} }), null);
  assert.equal(parseOrderPush({ code: 3, data: { ordersn: "X" } }), null);
  assert.equal(parseOrderPush(null), null);
});

test("konfigurasi dari env", () => {
  assert.equal(pushCallbackUrl({}), URL);
  assert.equal(pushCallbackUrl({ SHOPEE_PUSH_URL: "https://a/b" }), "https://a/b");
  assert.deepEqual(pushPartnerKeys({ SHOPEE_PARTNER_KEY: "k", SHOPEE2_PARTNER_KEY: "k" }), ["k"]);
  assert.deepEqual([...pushShopIds({ SHOPEE_SHOP_ID: "1", SHOPEE2_SHOP_ID: "2" })], ["1", "2"]);
});

test("runner: push beruntun digabung, pull per toko lalu satu import", async () => {
  const calls = [];
  const runner = createPushRunner({
    debounceMs: 10, log: () => {},
    runWorker: async (args, env) => { calls.push({ args, env }); return { code: 0, out: "ok" }; },
  });
  runner.add("1", "A1"); runner.add("1", "A2"); runner.add("2", "B1"); runner.add("1", "A1");
  await new Promise((r) => setTimeout(r, 30));
  await runner._drain();
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].args, ["workers/shopee-pull-orders.mjs", "--shop=1", "--order-sn=A1,A2"]);
  assert.deepEqual(calls[1].args, ["workers/shopee-pull-orders.mjs", "--shop=2", "--order-sn=B1"]);
  assert.deepEqual(calls[2].args, ["workers/shopee-import-orders.mjs"]);
  assert.equal(calls[2].env.SKIP_RESI_SYNC, "1");
});

test("runner: import sedang dipakai timer -> diulang, tanpa pull palsu", async () => {
  const calls = [];
  let n = 0;
  const runner = createPushRunner({
    debounceMs: 5, busyRetryMs: 5, log: () => {},
    runWorker: async (args) => {
      calls.push(args[0]);
      if (args[0].includes("import") && n++ === 0) return { code: 0, out: "shopee-import: run lain sedang berjalan, dilewati." };
      return { code: 0, out: "ok" };
    },
  });
  runner.add("1", "A1");
  await new Promise((r) => setTimeout(r, 15));
  await runner._drain();
  await new Promise((r) => setTimeout(r, 20));
  await runner._drain();
  assert.deepEqual(calls, ["workers/shopee-pull-orders.mjs", "workers/shopee-import-orders.mjs", "workers/shopee-import-orders.mjs"]);
});

test("runner: push saat sedang berjalan diproses di putaran berikutnya", async () => {
  const calls = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const runner = createPushRunner({
    debounceMs: 5, log: () => {},
    runWorker: async (args) => { calls.push(args.join(" ")); if (calls.length === 1) await gate; return { code: 0, out: "" }; },
  });
  runner.add("1", "A1");
  await new Promise((r) => setTimeout(r, 15));
  runner.add("1", "A2");
  release();
  await new Promise((r) => setTimeout(r, 30));
  await runner._drain();
  assert.ok(calls.some((c) => c.includes("--order-sn=A2")), "A2 tetap diproses");
  assert.equal(calls.filter((c) => c.includes("import")).length, 2);
});
