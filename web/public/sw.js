/* Coffee Pocket service worker.
 *
 *  - Navigations:   NetworkFirst with a 2 s timeout → cached /index.html (never hangs on flaky mobile).
 *  - /assets/**:    CacheFirst (hashed, immutable Vite bundles), capped at 60 entries.
 *  - R2 covers:     StaleWhileRevalidate, capped at 200 entries → instant thumbnails on repeat visits.
 *  - Everything else (Supabase API, Mapbox, analytics) is left to the network.
 *
 * Bump VERSION whenever caching behaviour changes; old caches are purged on activate.
 */
const VERSION = "v4";
const SHELL_CACHE = `coffee-pocket-shell-${VERSION}`;
const ASSET_CACHE = `coffee-pocket-assets-${VERSION}`;
const IMAGE_CACHE = `coffee-pocket-images-${VERSION}`;
const KEEP = new Set([SHELL_CACHE, ASSET_CACHE, IMAGE_CACHE]);

const SHELL_URL = "/index.html";
const PRECACHE = [SHELL_URL, "/init.js", "/site.webmanifest", "/site-dark.webmanifest"];
const R2_ORIGIN = "https://pub-4893735494db44a893374a2a7208e5a5.r2.dev";
const NAV_TIMEOUT_MS = 2000;
const MAX_ASSETS = 60;
const MAX_IMAGES = 200;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(PRECACHE.map((u) => new Request(u, { cache: "reload" }))))
      .catch(() => {}),
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => !KEEP.has(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

/** FIFO eviction — Cache API keys() preserves insertion order. */
async function trimCache(name, max) {
  const cache = await caches.open(name);
  const keys = await cache.keys();
  if (keys.length <= max) return;
  await Promise.all(keys.slice(0, keys.length - max).map((k) => cache.delete(k)));
}

async function handleNavigation(event) {
  const cache = await caches.open(SHELL_CACHE);
  const network = fetch(event.request).then((response) => {
    if (response && response.ok && response.type === "basic") {
      cache.put(SHELL_URL, response.clone());
    }
    return response;
  });
  // Keep the cache update alive even if the timeout wins the race.
  event.waitUntil(network.catch(() => {}));

  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), NAV_TIMEOUT_MS));
  try {
    const winner = await Promise.race([network, timeout]);
    if (winner) return winner;
  } catch {
    // network error → fall through to cache
  }
  const cached = await cache.match(SHELL_URL);
  if (cached) return cached;
  // No shell cached yet — wait for the network after all.
  return network;
}

async function handleAsset(event) {
  const cache = await caches.open(ASSET_CACHE);
  const cached = await cache.match(event.request);
  if (cached) return cached;
  const response = await fetch(event.request);
  if (response && response.ok && response.type === "basic") {
    await cache.put(event.request, response.clone());
    event.waitUntil(trimCache(ASSET_CACHE, MAX_ASSETS));
  }
  return response;
}

async function handleImage(event) {
  const { request } = event;
  const cache = await caches.open(IMAGE_CACHE);
  const cached = await cache.match(request);
  // Prefer a CORS fetch: opaque (no-cors) responses are padded to ~7 MB each in
  // Chrome's quota accounting, so we only cache readable responses. If the bucket
  // doesn't send CORS headers, fall back to the original request (served, not cached).
  const network = fetch(request.url, { mode: "cors", credentials: "omit" })
    .then(async (response) => {
      if (response && response.ok) {
        await cache.put(request, response.clone());
        await trimCache(IMAGE_CACHE, MAX_IMAGES);
      }
      return response;
    })
    .catch(() => fetch(request).catch(() => undefined));
  if (cached) {
    event.waitUntil(network);
    return cached;
  }
  const response = await network;
  return response || Response.error();
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);

  if (url.origin === R2_ORIGIN) {
    event.respondWith(handleImage(event));
    return;
  }
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    event.respondWith(handleNavigation(event));
    return;
  }
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(handleAsset(event));
    return;
  }
  // Other same-origin files (icons, manifests, init.js, sw.js) → browser/HTTP cache.
});
