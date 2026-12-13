const CACHE_NAME = "agat-shell-v5";
const SHELL = ["/", "/manifest.webmanifest", "/brand/agat-mark.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => /^agat-shell-v\d+$/.test(key) && key !== CACHE_NAME)
      .map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || url.search) return;
  if (!SHELL.includes(url.pathname) && url.pathname !== "/favicon.svg"
    && !url.pathname.startsWith("/assets/") && !url.pathname.startsWith("/brand/")) return;

  const network = fetch(request);
  // Keep the write alive without delaying or failing a successful online request.
  event.waitUntil(network.then((response) => {
    if (response.status !== 200 || response.redirected) return;
    const copy = response.clone();
    return caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
  }).catch(() => {}));
  event.respondWith(network.catch(async (error) => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request);
    if (cached) return cached;
    throw error;
  }));
});
