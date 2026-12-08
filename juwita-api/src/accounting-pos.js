// ============================================================
// Sinkron penjualan POS → Akuntansi (accounting_transactions).
// ============================================================
// Pengganti logika SQL accounting_sync_pos() di sisi API (tanpa migrasi):
//  - dipanggil REAL-TIME setelah checkout POS berhasil (per order), dan
//  - dari tombol "Sinkron dari POS" (semua order POS yang belum tercatat).
// Idempoten: order yang sudah punya baris ref_type='pos_order' dilewati.
// Diserialkan dengan advisory lock agar sinkron real-time dan manual tidak
// mencatat order yang sama dua kali.
//
// Pemetaan metode bayar → akun:
//   cash → CASH, qris → QRIS, edc → BRI, piutang → RECEIVABLE,
//   transfer (bri) → BRI, transfer (bca) → BCA,
//   transfer tanpa bank → TIDAK ditebak (dilaporkan unmapped).
// Split dipecah per leg; bila ada leg yang tidak terpetakan, seluruh order
// dilewati (tidak dicatat setengah) dan dilaporkan unmapped.
// ============================================================

const ACCOUNT_CODES = ["CASH", "BRI", "BCA", "QRIS", "RECEIVABLE"];
// Kunci sama dengan fungsi SQL accounting_sync_pos() di production.
const SYNC_LOCK_KEY = "juwita_accounting_sync";

function accountFor(method, bank) {
  const m = String(method || "").toLowerCase();
  const b = String(bank || "").toLowerCase();
  if (m === "cash") return "CASH";
  if (m === "qris") return "QRIS";
  if (m === "edc") return "BRI";
  if (m === "piutang") return "RECEIVABLE";
  if (m === "transfer") {
    if (b === "bri") return "BRI";
    if (b === "bca") return "BCA";
  }
  return null;
}

// Murni (tanpa DB). Hasil: { legs: [{ account, amount }] } atau
// { legs: [], unmapped: true } bila metode tidak bisa dipetakan,
// atau { legs: [] } bila metode kosong (data lama, dilewati diam-diam).
export function mapPosPayment(paymentMethod, total) {
  const pm = String(paymentMethod == null ? "" : paymentMethod).trim().toLowerCase();
  const amountTotal = Math.round(Number(total) || 0);
  if (!pm) return { legs: [] };

  if (pm.startsWith("split:")) {
    const legs = [];
    const re = /([a-z]+)\s+([0-9][0-9.]*)\s*(?:\(([a-z]+)\))?/g;
    let mm;
    let unmapped = false;
    while ((mm = re.exec(pm.slice(6))) !== null) {
      const account = accountFor(mm[1], mm[3]);
      if (!account) { unmapped = true; continue; }
      const amount = parseInt(mm[2].replace(/\./g, ""), 10) || 0;
      // Bagian Rp0 (mis. "CASH 0 + QRIS 57.985") dilewati: CHECK amount > 0
      // akan menggagalkan seluruh batch sinkron (kejadian 8 Des 14.01).
      if (amount > 0) legs.push({ account, amount });
    }
    if (unmapped || !legs.length) return { legs: [], unmapped: true };
    return { legs };
  }

  const tm = /^transfer\s*(?:\(([a-z]+)\))?$/.exec(pm);
  const account = tm ? accountFor("transfer", tm[1]) : accountFor(pm, "");
  if (!account) return { legs: [], unmapped: true };
  return { legs: [{ account, amount: amountTotal }] };
}

// Catat order POS yang belum tercatat. `orderIds` opsional: bila diisi hanya
// order tersebut yang diproses (dipakai real-time setelah checkout).
// Hasil: { processed_orders, unmapped: [orderid...] }.
export async function syncPosOrdersToAccounting(pool, orderIds = null) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [SYNC_LOCK_KEY]);

    const { rows: accRows } = await client.query(
      "SELECT id, code FROM accounting_accounts WHERE code = ANY($1)",
      [ACCOUNT_CODES]
    );
    const accId = Object.fromEntries(accRows.map((r) => [r.code, r.id]));

    const { rows: metaRows } = await client.query(
      "SELECT value FROM accounting_meta WHERE key = 'pos_sync_start'"
    );
    const start = (metaRows[0] && metaRows[0].value) || "1970-01-01 00:00";

    const params = [start];
    let filter = "";
    if (Array.isArray(orderIds)) {
      if (!orderIds.length) { await client.query("ROLLBACK"); return { processed_orders: 0, unmapped: [] }; }
      params.push(orderIds);
      filter = " AND o.orderid = ANY($2)";
    }
    const { rows: orders } = await client.query(
      `SELECT o.orderid, o.date, o.payment_method, o.total
         FROM orders o
        WHERE o.channel IN ('POS1','POS2')
          AND o.date >= $1
          AND COALESCE(o.paystatus, '') <> 'Batal'
          AND COALESCE(o.wmsstatus, '') <> 'Batal'
          AND NOT EXISTS (
            SELECT 1 FROM accounting_transactions t
             WHERE t.ref_type = 'pos_order' AND t.ref_id = o.orderid
          )${filter}
        ORDER BY o.orderid`,
      params
    );

    let processed = 0;
    const unmapped = [];
    for (const o of orders) {
      const { legs, unmapped: isUnmapped } = mapPosPayment(o.payment_method, o.total);
      if (isUnmapped || legs.some((l) => !accId[l.account])) { unmapped.push(o.orderid); continue; }
      if (!legs.length) continue;
      for (const leg of legs) {
        await client.query(
          `INSERT INTO accounting_transactions
             (trx_date, type, keterangan, amount, akun_ke, ref_type, ref_id)
           VALUES (($1::timestamp) AT TIME ZONE 'Asia/Jakarta', 'POS_SALE', $2, $3, $4, 'pos_order', $5)`,
          [o.date, "Penjualan POS " + o.orderid, leg.amount, accId[leg.account], o.orderid]
        );
      }
      processed++;
    }
    await client.query("COMMIT");
    return { processed_orders: processed, unmapped };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
