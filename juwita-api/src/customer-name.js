// Nama pelanggan untuk Penjualan & Daftar Pelanggan.
// Order Shopee: pakai NAMA PENERIMA di label (recipient_address.name), bukan username
// akun Shopee. Username tetap disimpan sebagai keterangan / kunci pengelompokan.

const GENERIC_NAMES = new Set(["", "-", "walk-in customer", "walk-in", "tanpa nama", "umum", "pelanggan umum", "marketplace customer"]);

// Nama kosong atau disamarkan penuh oleh Shopee (mis. "****") dianggap tidak ada.
export function usableName(s) {
  const t = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  if (!t || /^[*\s.-]*$/.test(t)) return "";
  return t;
}

export function isGenericCustomer(s) {
  return GENERIC_NAMES.has(String(s == null ? "" : s).trim().toLowerCase());
}

// Nama pelanggan dari payload get_order_detail Shopee.
export function shopeeCustomerName(payload) {
  const p = payload || {};
  return usableName(p.recipient_address && p.recipient_address.name)
    || usableName(p.buyer_user_name)
    || "Marketplace Customer";
}

// rows: { orderid, channel, customer, total, ts ("YYYY-MM-DD HH:MM" WIB), recipient_name, buyer_username, phone }
// (order Batal sudah dibuang di query). Hasil diurutkan total belanja terbesar.
export function aggregateCustomers(rows) {
  const map = new Map();
  for (const r of rows || []) {
    const isShopee = String(r.channel || "").toLowerCase() === "shopee";
    const username = isShopee ? usableName(r.buyer_username) : "";
    const labelName = isShopee ? usableName(r.recipient_name) : "";
    const name = labelName || usableName(r.customer) || username;
    const generic = !username && (!name || isGenericCustomer(name));
    const key = generic ? "umum" : username ? "shopee:" + username.toLowerCase() : "nama:" + name.toLowerCase();
    let c = map.get(key);
    if (!c) {
      c = { key, nama: generic ? "Pembeli umum (tanpa nama)" : name, username: username || null, kontak: null,
            channels: [], total: 0, transaksi: 0, terakhir: null, umum: generic };
      map.set(key, c);
    }
    // ts = teks WIB "YYYY-MM-DD HH:MM" -> bisa dibandingkan sebagai string.
    const ts = typeof r.ts === "string" && /^\d{4}-\d{2}-\d{2}/.test(r.ts) ? r.ts.slice(0, 16) : null;
    const isNewest = !!ts && (!c.terakhir || ts > c.terakhir);
    if (isNewest) {
      c.terakhir = ts;
      if (!generic && name) c.nama = name; // nama penerima terbaru
    }
    const phone = usableName(r.phone);
    if (phone && (isNewest || !c.kontak)) c.kontak = phone;
    const ch = r.channel || "-";
    if (!c.channels.includes(ch)) c.channels.push(ch);
    c.total += Number(r.total) || 0;
    c.transaksi += 1;
  }
  return [...map.values()].sort((a, b) => b.total - a.total || b.transaksi - a.transaksi);
}
