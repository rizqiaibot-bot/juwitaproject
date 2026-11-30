# CLAUDE.md — Juwita One (dibaca otomatis oleh Claude Code / agen AI)

Baca juga: `AGENTS.md` (aturan data/stok) dan `docs/PROJECT-STATE.md` (kondisi terakhir).

## SOP satu pintu (arahan Abi, 30 Nov 2026) — WAJIB
- Koding & deploy HANYA dari **komputer toko** (Windows, AHMAD_MUJAHID). VPS Juwita hanya menjalankan aplikasi.
- **DILARANG** mengedit kode di VPS (folder `~/juwita-one` atau `/var/www/...`), termasuk lewat VS Code Remote-SSH.
  Bila kamu sedang berjalan di VPS: berhenti, beri tahu pengguna untuk membuka folder kerja di komputer toko.
- GitHub (`rizqiaibot-bot/juwitaproject`) hanya untuk backup & sinkron. Deploy otomatis GitHub Actions DIMATIKAN.
- Rizkin tidak koding di jam kerja toko.

## Folder di komputer toko
| Folder | Isi | Siapa |
|---|---|---|
| `C:\juwita-one` | branch `main` = yang di-deploy. JANGAN mengoding di sini | hanya untuk gabung + deploy |
| `C:\juwita-kerja\rizkin` | branch `kerja/rizkin` | Rizkin (dan Claude Code-nya) |
| `C:\juwita-kerja\claude-chat` | branch `kerja/claude-chat` | Claude chat (bersama Abi) |
| `C:\juwita-kerja\bidang` | branch `kerja/bidang` (cermin, JANGAN diedit di sini) | Bidang Juwita mengoding di VPS Tasaji `~/bidang/kode`, push ke hub; komputer toko menariknya |

Hub tukar kode: VPS Juwita `~/repo-hub.git` (penyimpanan saja). Gabung ke main & deploy TETAP hanya di komputer toko.

## Alur
1. Ambil tugas dari `docs/TUGAS.md`; isi kolom "dikerjakan" dengan namamu sebelum mulai. Tugas yang sudah diklaim pihak lain: jangan disentuh.
2. Kerjakan di folder kerjamu sendiri. Satu tugas = satu commit kecil yang jelas. Tes: `cd juwita-api; node --test test/`.
3. Selesai: `C:\juwita-alat\gabung.ps1 <branch>` (tes + gabung ke main). Perubahan besar / migrasi DB: tunggu izin Abi.
4. Deploy: `C:\juwita-alat\deploy.ps1` (cek bersih, tes, backup DB, kirim, cek sehat, push GitHub). Rusak: `kembalikan.ps1`.
5. Catat di `docs/PROJECT-STATE.md` dan tandai selesai di `docs/TUGAS.md`.

## Larangan
- Jangan deploy tanpa tes lulus. Jangan menjalankan migrasi DB manual (pakai `deploy.ps1 -Migrasi`).
- Jangan menghubungkan Shopee / mengirim stok-harga ke Shopee tanpa perintah jelas Abi.
- Jangan menyimpan sandi/token di repo. Jangan menyalin `.env` keluar dari VPS.
- Hemat token: cari file yang relevan saja, keluaran ringkas.
