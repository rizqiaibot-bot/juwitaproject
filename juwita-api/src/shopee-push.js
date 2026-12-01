// ============================================================
// Shopee Push Mechanism (notifikasi realtime dari Shopee).
// Shopee memanggil POST {callback_url} saat status pesanan berubah
// (code 3 = order_status_push). Tujuan: pesanan baru langsung masuk
// aplikasi & memotong stok, tanpa menunggu timer 15 menit.
//
// Keamanan: header Authorization = HMAC-SHA256(partner_key,
//   callback_url + "|" + raw_body) dalam hex. Ditolak bila tidak cocok.
// Hanya shop_id milik Juwita (SHOPEE_SHOP_ID / SHOPEE2_SHOP_ID) diproses.
//
// Pemrosesan TIDAK di dalam request (Shopee butuh jawaban cepat):
//   pesanan dikumpulkan sebentar (debounce), lalu worker yang sama dengan
//   timer dijalankan: pull --order-sn (ambil detail pesanan itu saja) lalu
//   import (kunci advisory mencegah dobel dengan timer). Timer 15 menit
//   tetap jalan sebagai cadangan bila notifikasi terlewat.
// ============================================================
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PUSH_CODE_ORDER_STATUS = 3;
const DEFAULT_CALLBACK_URL = "https://juwita.biz.id/api/shopee-push";

export function pushCallbackUrl(env = process.env) {
  return String(env.SHOPEE_PUSH_URL || DEFAULT_CALLBACK_URL).trim();
}

export function pushPartnerKeys(env = process.env) {
  return [...new Set([env.SHOPEE_PARTNER_KEY, env.SHOPEE2_PARTNER_KEY].filter(Boolean).map(String))];
}

export function pushShopIds(env = process.env) {
  return new Set([env.SHOPEE_SHOP_ID, env.SHOPEE2_SHOP_ID].filter(Boolean).map((s) => String(s).trim()));
}

export function signPush(callbackUrl, rawBody, partnerKey) {
  return crypto.createHmac("sha256", partnerKey).update(`${callbackUrl}|${rawBody}`).digest("hex");
}

export function verifyPushSignature(callbackUrl, rawBody, authHeader, partnerKeys) {
  const got = String(authHeader || "").trim().toLowerCase();
  if (!got || !/^[0-9a-f]{64}$/.test(got)) return false;
  const gotBuf = Buffer.from(got, "hex");
  for (const key of partnerKeys || []) {
    const want = Buffer.from(signPush(callbackUrl, rawBody, key), "hex");
    if (want.length === gotBuf.length && crypto.timingSafeEqual(want, gotBuf)) return true;
  }
  return false;
}

// Ambil info penting dari isi push. Kembalikan null bila bukan push pesanan.
export function parseOrderPush(body) {
  if (!body || typeof body !== "object") return null;
  const code = Number(body.code);
  if (code !== PUSH_CODE_ORDER_STATUS) return null;
  const data = body.data && typeof body.data === "object" ? body.data : {};
  const orderSn = String(data.ordersn || data.order_sn || "").trim();
  const shopId = String(body.shop_id || data.shop_id || "").trim();
  if (!orderSn || !shopId) return null;
  return { code, shopId, orderSn, status: String(data.status || "").trim() };
}

function defaultRunWorker(args, extraEnv = {}) {
  const apiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: apiRoot, env: { ...process.env, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", (c) => { out += c; });
    const timer = setTimeout(() => child.kill("SIGTERM"), 5 * 60 * 1000);
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, out: out.slice(-2000) }); });
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, out: e.message }); });
  });
}

// Antrean pemrosesan push: gabungkan pesanan beruntun, satu putaran sekaligus.
export function createPushRunner(opts = {}) {
  const runWorker = opts.runWorker || defaultRunWorker;
  const debounceMs = opts.debounceMs ?? 3000;
  const busyRetryMs = opts.busyRetryMs ?? 20000;
  const maxBusyRetry = opts.maxBusyRetry ?? 6;
  const log = opts.log || ((m) => console.log(m));
  const pending = new Map(); // shopId -> Set(orderSn)
  let timer = null;
  let running = null;
  let busyRetries = 0;

  async function runOnce() {
    const batch = [...pending.entries()].map(([shop, set]) => [shop, [...set]]);
    pending.clear();
    for (const [shop, sns] of batch) {
      if (shop === "__retry__" || !sns.length) continue;
      const r = await runWorker(["workers/shopee-pull-orders.mjs", `--shop=${shop}`, `--order-sn=${sns.join(",")}`]);
      log(`shopee-push: pull ${shop} ${sns.length} pesanan -> exit ${r.code} ${String(r.out || "").trim().split("\n").pop()}`);
    }
    // Tarik resi massal tidak perlu tiap push (tetap jalan di timer 15 menit).
    const imp = await runWorker(["workers/shopee-import-orders.mjs"], { SKIP_RESI_SYNC: "1" });
    const last = String(imp.out || "").trim().split("\n").pop();
    log(`shopee-push: import -> exit ${imp.code} ${last}`);
    // Import lain (timer) sedang jalan: ulangi sebentar lagi supaya pesanan ini tidak tertunda 15 menit.
    if (/sedang berjalan, dilewati/i.test(String(imp.out || "")) && imp.code === 0 && busyRetries < maxBusyRetry) {
      busyRetries++;
      return "busy";
    }
    busyRetries = 0;
    return "ok";
  }

  function schedule(delay) {
    if (timer || running) return;
    timer = setTimeout(() => {
      timer = null;
      running = runOnce()
        .catch((e) => { log(`shopee-push: gagal ${e.message}`); return "error"; })
        .then((r) => {
          running = null;
          if (r === "busy") return scheduleRetry();
          if (pending.size) schedule(debounceMs);
        });
    }, delay);
  }

  function scheduleRetry() {
    // Tandai satu entri kosong agar putaran berikut tetap menjalankan import.
    if (!pending.size) pending.set("__retry__", new Set());
    schedule(busyRetryMs);
  }

  return {
    add(shopId, orderSn) {
      const k = String(shopId);
      if (!pending.has(k)) pending.set(k, new Set());
      pending.get(k).add(String(orderSn));
      schedule(debounceMs);
    },
    _state() { return { pending: pending.size, timer: !!timer, running: !!running }; },
    async _drain() { while (timer || running) { await new Promise((r) => setTimeout(r, 5)); if (running) await running; } },
  };
}
