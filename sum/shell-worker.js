// Only static UI assets. Do not intercept API, weather, ferry, maps or images.
const prefix = "seomuro-shell-";
const name = prefix + version;
const files = ["/index.html", "/public-config.js", "/date-utils.js", "/trip-utils.js?v=aliases3", "/kakao-map-config.js"];
self.addEventListener("install", event => event.waitUntil((async () => {
  const cache = await caches.open(name);
  await cache.addAll(files.map(file => new Request(file, {cache:"reload"})));
  const html = await (await cache.match("/index.html")).text();
  if (!html.includes('id="screenIsland"')) throw new Error("Invalid app shell");
  await self.skipWaiting();
})()));
self.addEventListener("activate", event => event.waitUntil((async () => {
  await Promise.all((await caches.keys()).filter(k=>k.startsWith(prefix) && k!==name).map(k=>caches.delete(k)));
  await self.clients.claim();
})()));
self.addEventListener("fetch", event => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin) return;
  const home = req.mode === "navigate" && ["/","/index.html"].includes(url.pathname);
  const key = home ? "/index.html" : url.pathname + url.search;
  if (!files.includes(key) || (!home && req.destination !== "script")) return;
  event.respondWith(caches.match(key,{cacheName:name}).then(hit=>hit || fetch(req)));
});
