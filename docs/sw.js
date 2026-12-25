const PREFIX = "audio-repair-lab-";
const CACHE = `${PREFIX}v0.2.0-2`;
const BASE = "/audio-repair-lab/";

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll([new Request(BASE, { cache: "reload" })]))
  );
  self.skipWaiting();
});

// Other apps of the same address keep their caches here too: remove only our own old ones.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(PREFIX) && key !== CACHE)
            .map((key) => caches.delete(key))
        )
      )
  );
  self.clients.claim();
});

async function fromNetwork(request, options) {
  const response = await fetch(request, options);
  if (response.ok) {
    const cache = await caches.open(CACHE);
    cache.put(request, response.clone()).catch(() => undefined);
  }
  return response;
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(BASE)) return;
  if (request.method !== "GET") return;

  // The page comes from the network first, so that a new version is seen at once. Without a
  // network, and for the other files, the cache answers.
  event.respondWith(
    request.mode === "navigate"
      ? fromNetwork(request, { cache: "no-cache" }).catch(
          async () => (await caches.match(request)) ?? caches.match(BASE)
        )
      : caches.match(request).then((cached) => cached ?? fromNetwork(request))
  );
});
