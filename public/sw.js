// Service Worker：缓存应用外壳，使页面在断网时仍能刷新打开（离线优先）。
// 策略：
//   - 静态资源（HTML/CSS/JS）：stale-while-revalidate，优先缓存，后台更新。
//   - API：仅缓存只读的同步合并包 / 元数据用于离线首屏；写操作永不缓存。
const CACHE = 'repair-console-shell-v1';
const SHELL = [
  '/',
  '/index.html',
  '/styles.css',
  '/src/client/app.js',
  '/src/client/api.js',
  '/src/client/db.js',
  '/src/client/sync-engine.js',
  '/src/client/ticket-session.js',
  '/src/shared/hlc.js',
  '/src/shared/ops.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
      await self.clients.claim();
    })()
  );
});

const READ_ONLY_API_CACHE = new Set(['/api/meta', '/api/sync-package']);

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return; // 写操作直接走网络
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const isShell =
    url.pathname === '/' ||
    SHELL.includes(url.pathname) ||
    url.pathname.endsWith('.css') ||
    url.pathname.endsWith('.js');

  if (isShell) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        const cached = await cache.match(req);
        const network = fetch(req)
          .then((res) => {
            if (res && res.ok) cache.put(req, res.clone());
            return res;
          })
          .catch(() => null);
        // stale-while-revalidate：有缓存即刻返回，后台更新
        return cached || (await network) || new Response('offline', { status: 503 });
      })()
    );
    return;
  }

  if (READ_ONLY_API_CACHE.has(url.pathname)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        try {
          const res = await fetch(req);
          if (res && res.ok) cache.put(req, res.clone());
          return res;
        } catch {
          const cached = await cache.match(req);
          return cached || new Response(JSON.stringify({ ok: false, offline: true }), { status: 503, headers: { 'content-type': 'application/json' } });
        }
      })()
    );
    return;
  }

  // 其它 API 走网络（失败由应用层处理并保留队列）
});
