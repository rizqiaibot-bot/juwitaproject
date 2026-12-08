/* Juwita One static-only service worker.
 * API, auth, and dynamic application data are never cached.
 */
"use strict";

// v2: logo diperkecil (1,1 MB -> 26 KB); naikkan versi agar HP membuang salinan lama.
const CACHE_NAME = "juwita-static-v2";
// Foto produk: nama file = hash isi (tidak pernah berubah) -> aman disimpan di HP.
const PHOTO_CACHE = "juwita-foto-v1";
const PHOTO_CACHE_MAX = 1500;
const STATIC_ASSETS = [
  "/offline.html",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-192.png",
  "/icons/icon-maskable-512.png",
  "/icons/apple-touch-icon.png",
  "/icons/favicon-32.png",
  "/juwitalogo.png",
  "/logoshopee.png",
  "/logowa.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(STATIC_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE_NAME && key !== PHOTO_CACHE).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Never cache API responses, authentication, prices, stock, orders,
  // attendance, or any other dynamic/personal data.
  if (url.pathname.startsWith("/api/")) return;

  // App shell is network-first so a new deployment is used immediately.
  // If offline, show a clear static offline page instead of stale POS code.
  if (request.mode === "navigate") {
    event.respondWith(
      // cache "no-cache": selalu cek ke server (ETag), jangan pakai salinan HTTP lama.
      fetch(request, { cache: "no-cache" }).catch(() => caches.match("/offline.html"))
    );
    return;
  }

  // Foto produk (/img/produk/p-<hash>.jpg dan tn/): ambil dari HP bila sudah pernah
  // diunduh, tanpa tanya server lagi. Server tidak mengirim Cache-Control.
  if (/^\/img\/produk\/(?:tn\/)?p-[0-9a-f]{20}\.(?:jpg|png|webp|gif)$/i.test(url.pathname)) {
    event.respondWith(
      caches.open(PHOTO_CACHE).then((cache) => cache.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (response && response.ok) {
            cache.put(request, response.clone()).then(() => trimPhotoCache(cache)).catch(() => {});
          }
          return response;
        });
      }))
    );
    return;
  }

  // Cache only explicitly listed static assets (icons/logo/offline page).
  if (!STATIC_ASSETS.includes(url.pathname)) return;

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      });
    })
  );
});

// Batasi jumlah foto tersimpan agar memori HP tidak penuh (hapus yang paling lama).
function trimPhotoCache(cache) {
  return cache.keys().then((keys) => {
    const lebih = keys.length - PHOTO_CACHE_MAX;
    if (lebih <= 0) return;
    return Promise.all(keys.slice(0, lebih).map((k) => cache.delete(k)));
  });
}
