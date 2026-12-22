const CACHE_NAME = "is-defteri-shell-v10";
const SHELL = ["./", "./index.html", "./styles.css", "./app.js?v=metric-csv-export-2", "./manifest.webmanifest", "./icon.svg"];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE_NAME).then(async cache => {
    for (const url of SHELL) {
      const response = await fetch(url, { cache: "reload" });
      if (!response.ok) throw new Error(`Could not cache ${url}`);
      await cache.put(url, response);
    }
  }).then(() => self.skipWaiting()));
});

self.addEventListener("activate", event => {
  event.waitUntil(Promise.all([
    caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith("is-defteri-shell-") && key !== CACHE_NAME).map(key => caches.delete(key)))),
    self.clients.claim()
  ]));
});

self.addEventListener("fetch", event => {
  if (event.request.method !== "GET" || new URL(event.request.url).origin !== self.location.origin) return;
  if (new URL(event.request.url).pathname.endsWith("/runtime-config.js")) {
    event.respondWith(fetch(event.request));
    return;
  }
  event.respondWith(caches.match(event.request, { cacheName: CACHE_NAME }).then(cached => cached || fetch(event.request, { cache: "reload" }).then(response => {
    if (response.ok) {
      const copy = response.clone();
      caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
    }
    return response;
  }).catch(() => caches.match("./index.html"))));
});
