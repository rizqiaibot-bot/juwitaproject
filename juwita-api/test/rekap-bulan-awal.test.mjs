// TES (index.html) Rekap Penjualan: mode Bulanan pertama kali dibuka di bulan berjalan WIB (35cfd4c, live 5 Des 09.18).
// Dulu opsi "0" (Januari) terpilih otomatis sehingga "!bulanSel.value" tidak pernah benar -> rekap tampak kosong.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const HTML = fs.readFileSync(new URL("../../index.html", import.meta.url), "utf8");
function ambilFungsi(nama) {
  const awal = HTML.indexOf("function " + nama + "(");
  assert.notEqual(awal, -1, "tidak ditemukan: " + nama);
  let i = HTML.indexOf("{", awal), dalam = 0;
  for (; i < HTML.length; i++) {
    if (HTML[i] === "{") dalam++;
    else if (HTML[i] === "}" && --dalam === 0) break;
  }
  return HTML.slice(awal, i + 1);
}

function buatCtx(wib) {
  // Meniru <select>: mengisi innerHTML otomatis memilih opsi pertama (inilah sebab bug Januari).
  const sel = () => {
    const s = { dataset: {}, value: "", options: [] };
    Object.defineProperty(s, "innerHTML", { set(h) { s.options = [...h.matchAll(/value="([^"]*)"/g)].map(m => ({ value: m[1] })); s.value = s.options.length ? s.options[0].value : ""; } });
    return s;
  };
  const el = { rekapPenjualanBulan: sel(), rekapPenjualanTahun: sel(), rekapPeriodeMode: { value: "" }, rekapTanggal: { value: "" } };
  const ctx = {
    document: { getElementById: (id) => el[id] || null },
    REKAP_BULAN_NAMES: ["Januari","Februari","Maret","April","Mei","Juni","Juli","Agustus","September","Oktober","November","Desember"],
    ordersData: [{ date: "2025-11-30" }], fmtOrderDate: (o) => o.date, rekapPenjualanMode: "bulan",
    rekapPeriodeToggleWrap() {}, attendanceWibDate: () => wib, wibDate: () => wib, el,
  };
  vm.createContext(ctx);
  vm.runInContext(ambilFungsi("rekapPenjualanNowYM") + ambilFungsi("initRekapPenjualanControls"), ctx);
  return ctx;
}

test("Rekap Bulanan pertama dibuka di bulan & tahun berjalan (WIB), bukan Januari", () => {
  const c = buatCtx("2026-12-05");
  c.initRekapPenjualanControls();
  assert.equal(c.el.rekapPenjualanBulan.value, "11"); // Desember (0-based)
  assert.equal(c.el.rekapPenjualanTahun.value, "2026");
  assert.equal(c.el.rekapTanggal.value, "2026-12-05");
});

test("pilihan bulan pengguna tidak ditimpa saat render ulang", () => {
  const c = buatCtx("2026-12-05");
  c.initRekapPenjualanControls();
  c.el.rekapPenjualanBulan.value = "10";
  c.el.rekapPenjualanTahun.value = "2025";
  c.initRekapPenjualanControls();
  assert.equal(c.el.rekapPenjualanBulan.value, "10");
  assert.equal(c.el.rekapPenjualanTahun.value, "2025");
});

test("awal Januari: bulan 0 & tahun baru terpilih", () => {
  const c = buatCtx("2027-01-01");
  c.initRekapPenjualanControls();
  assert.equal(c.el.rekapPenjualanBulan.value, "0");
  assert.equal(c.el.rekapPenjualanTahun.value, "2027");
});
