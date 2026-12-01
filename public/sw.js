// オフライン・会場Wi-Fi対策のキャッシュ。
// - HTML と costumes.json: ネットワーク優先（更新をすぐ反映）、つながらなければキャッシュ
// - それ以外（JS/CSS、WASM、モデル、衣装画像）: キャッシュを返しつつ裏で取り直す
// 画像の送信は一切しない（GET の取得だけをキャッシュする）。
const CACHE = 'taiwan-ar-v2'; // 衣装画像の形式を変えたら番号を上げる（古いキャッシュを消す）

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;

  const networkFirst = req.mode === 'navigate' || url.pathname.endsWith('/costumes.json');
  event.respondWith(networkFirst ? fromNetwork(req) : fromCache(event, req));
});

async function fromNetwork(req) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch (e) {
    const hit = await cache.match(req, { ignoreSearch: req.mode === 'navigate' });
    if (hit) return hit;
    throw e;
  }
}

async function fromCache(event, req) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req);
  const update = fetch(req).then((res) => {
    if (res.ok) cache.put(req, res.clone());
    return res;
  });
  if (hit) {
    event.waitUntil(update.catch(() => undefined));
    return hit;
  }
  return update;
}
