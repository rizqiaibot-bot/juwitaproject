/* Juwita One static-only service worker.
 * API, auth, and dynamic application data are never cached.
 */
"use strict";

const CACHE_NAME = "juwita-static-v1";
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
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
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
