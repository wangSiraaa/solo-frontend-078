import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSeed } from './seed.js';
import { Store } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const SRC_DIR = path.join(ROOT, 'src');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...(extraHeaders || {}),
  });
  res.end(body);
}

function readBody(req, limitBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve(null);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(Object.assign(new Error('JSON 解析失败'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, urlPath) {
  // 仅托管 public/ 与 src/（前端 ESM 直接引用），并做路径穿越防护。
  let rel = urlPath;
  let baseDir = PUBLIC_DIR;
  if (rel.startsWith('/src/')) {
    baseDir = SRC_DIR;
    rel = rel.slice('/src'.length);
  }
  let decoded;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    res.writeHead(400);
    return res.end('bad path');
  }
  if (decoded.includes('\0')) {
    res.writeHead(400);
    return res.end('bad path');
  }
  const resolved = path.resolve(baseDir, '.' + decoded);
  if (!resolved.startsWith(baseDir + path.sep) && resolved !== baseDir) {
    res.writeHead(403);
    return res.end('forbidden');
  }
  let filePath = resolved;
  fs.stat(filePath, (err, st) => {
    if (err || st.isDirectory()) {
      if (!err && st.isDirectory()) filePath = path.join(filePath, 'index.html');
      else {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('not found');
      }
    }
    fs.readFile(filePath, (e2, data) => {
      if (e2) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('not found');
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'content-type': MIME[ext] || 'application/octet-stream',
        'content-length': data.length,
        'cache-control': 'no-cache',
      });
      res.end(data);
    });
  });
}

export function createApp(options = {}) {
  const seedSpec = options.seed ?? 0x5eed1234;
  const seed = buildSeed(seedSpec);
  const store = new Store(seed);
  // 可选的全局人工延迟（毫秒），供性能/竞态测试放大窗口
  let latencyMs = options.latencyMs || 0;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const method = req.method || 'GET';

    // 简易 CORS（同源部署其实不需要，但便于独立调试）
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type,x-client-id');
    if (method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    try {
      if (p.startsWith('/api/')) {
        if (latencyMs > 0 && !p.startsWith('/api/control')) {
          await new Promise((r) => setTimeout(r, latencyMs));
        }
        return await handleApi(req, res, method, p, url, store, seed, {
          setLatency: (v) => {
            latencyMs = Math.max(0, Math.floor(Number(v) || 0));
          },
          getLatency: () => latencyMs,
        });
      }
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('method not allowed');
      }
      return serveStatic(req, res, p === '/' ? '/index.html' : p);
    } catch (err) {
      const status = err.status || 500;
      sendJson(res, status, { ok: false, error: err.message || 'internal', code: err.code || 'INTERNAL' });
    }
  });

  return { server, store, seed };
}

async function handleApi(req, res, method, p, url, store, seed, latency) {
  // ---- 元数据 ----
  if (method === 'GET' && p === '/api/health') {
    return sendJson(res, 200, { ok: true, serverTime: Date.now() });
  }

  if (method === 'GET' && p === '/api/meta') {
    // 首页冷载只返回必要元数据与当日台区抢修表（不含备件全量、不含草稿合并包）
    return sendJson(res, 200, {
      ok: true,
      serverTime: Date.now(),
      today: '2026-12-11',
      currentDate: new Date().toISOString().slice(0, 10),
      seed: seed.seed,
      counts: {
        stations: seed.stations.length,
        substations: seed.substations.length,
        parts: seed.parts.length,
      },
      todayTable: seed.todayTable,
      urgencies: ['low', 'normal', 'high', 'critical'],
    });
  }

  // 草稿抽屉异步拉取：同步合并包（台区详情 + 备件组 + 库存指纹），单独端点
  if (method === 'GET' && p === '/api/sync-package') {
    const stations = seed.stations.map((st) => ({
      id: st.id,
      name: st.name,
      substationId: st.substationId,
      town: st.town,
      transformer: st.transformer,
      repairOrderActive: st.repairOrderActive,
      neighbors: st.neighbors,
      warehouse: { id: st.warehouse.id, name: st.warehouse.name },
    }));
    // 备件按类别分组，便于逐组按需展开
    const groups = {};
    for (const part of seed.parts) {
      (groups[part.kind] ||= []).push(part);
    }
    return sendJson(res, 200, {
      ok: true,
      generatedAt: Date.now(),
      stations,
      partGroups: groups,
      // 库存指纹：只给哈希式摘要，避免把全量库存随冷载包推给客户端
      stockFingerprint: stockFingerprint(seed),
      manifest: store.manifest(),
    });
  }

  if (method === 'GET' && p === '/api/stations') {
    return sendJson(res, 200, { ok: true, stations: store.stations.map((s) => store.publicStation(s)) });
  }

  if (method === 'GET' && p.startsWith('/api/stations/')) {
    const id = decodeURIComponent(p.slice('/api/stations/'.length));
    const st = store.getStationView(id);
    if (!st) return sendJson(res, 404, { ok: false, code: 'STATION_NOT_FOUND' });
    return sendJson(res, 200, { ok: true, station: st });
  }

  if (method === 'GET' && p === '/api/parts') {
    const kind = url.searchParams.get('kind');
    const list = kind ? seed.parts.filter((x) => x.kind === kind) : seed.parts;
    return sendJson(res, 200, { ok: true, parts: list });
  }

  // ---- 工单合并/同步 ----
  if (method === 'POST' && p === '/api/sync') {
    const body = await readBody(req);
    if (!body || typeof body !== 'object') {
      return sendJson(res, 400, { ok: false, code: 'BAD_BODY' });
    }
    const clientId = req.headers['x-client-id'] || body.clientId || '';
    const result = store.merge(body.ticketKey, body.ops || [], clientId);
    return sendJson(res, 200, { ok: true, ...result });
  }

  if (method === 'GET' && p === '/api/tickets') {
    return sendJson(res, 200, { ok: true, tickets: store.listTickets(), manifest: store.manifest() });
  }

  if (method === 'GET' && p.startsWith('/api/tickets/')) {
    const key = decodeURIComponent(p.slice('/api/tickets/'.length));
    const doc = store.getTicket(key);
    // 未落盘的工单返回 200 + exists:false，避免把“尚无权威快照”当成错误。
    if (!doc) return sendJson(res, 200, { ok: true, exists: false, order: null });
    return sendJson(res, 200, { ok: true, exists: true, order: store.view(doc) });
  }

  // ---- 旧版缺陷演示（无协同）----
  if (method === 'POST' && p === '/api/naive/submit') {
    const body = await readBody(req);
    if (!body || !body.draft) return sendJson(res, 400, { ok: false, code: 'BAD_BODY' });
    const order = store.naiveSubmit(body.draft, body.submitter || 'page');
    return sendJson(res, 200, { ok: true, order, stats: store.naiveStats(body.draft.ticketKey) });
  }
  if (method === 'GET' && p === '/api/naive/stats') {
    const key = url.searchParams.get('ticketKey');
    return sendJson(res, 200, { ok: true, ...store.naiveStats(key) });
  }

  // ---- 物资领用 ----
  if (method === 'POST' && p === '/api/requisitions') {
    const body = await readBody(req);
    if (!body || !body.ticketKey) return sendJson(res, 400, { ok: false, code: 'BAD_BODY' });
    const result = store.createRequisition(body);
    if (result.ok) return sendJson(res, 200, { ok: true, requisition: result.requisition, idempotent: !!result.idempotent });
    return sendJson(res, result.status || 409, { ok: false, code: result.code, ...result });
  }

  if (method === 'GET' && p === '/api/requisitions') {
    const key = url.searchParams.get('ticketKey');
    return sendJson(res, 200, { ok: true, requisitions: store.listRequisitions(key) });
  }

  if (method === 'GET' && p.startsWith('/api/requisitions/')) {
    const id = decodeURIComponent(p.slice('/api/requisitions/'.length));
    const req_ = store.requisitions.get(id);
    if (!req_) return sendJson(res, 404, { ok: false, code: 'REQ_NOT_FOUND' });
    return sendJson(res, 200, { ok: true, requisition: req_ });
  }

  // ---- 库存/抢修令查询与控制 ----
  if (method === 'GET' && p === '/api/stock') {
    const stationId = url.searchParams.get('stationId');
    const st = store.stationsById.get(stationId);
    if (!st) return sendJson(res, 404, { ok: false, code: 'STATION_NOT_FOUND' });
    return sendJson(res, 200, { ok: true, stationId, stock: st.warehouse.stock, safetyStock: st.warehouse.safetyStock });
  }

  if (method === 'POST' && p === '/api/control/station') {
    const body = await readBody(req);
    const r = store.controlStation(body || {});
    if (!r.ok) return sendJson(res, r.status || 400, r);
    return sendJson(res, 200, r);
  }

  if (method === 'POST' && p === '/api/control/county') {
    const body = await readBody(req);
    return sendJson(res, 200, store.controlCounty(body || {}));
  }

  if (method === 'POST' && p === '/api/control/latency') {
    const body = await readBody(req);
    latency.setLatency(body && body.ms);
    return sendJson(res, 200, { ok: true, latencyMs: latency.getLatency() });
  }

  if (method === 'POST' && p === '/api/control/reset') {
    store.reset();
    return sendJson(res, 200, { ok: true, reset: true, serverTime: Date.now() });
  }

  if (method === 'GET' && p === '/api/metrics') {
    return sendJson(res, 200, { ok: true, metrics: store.metrics, manifest: store.manifest() });
  }

  return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', path: p });
}

function stockFingerprint(seed) {
  // 轻量摘要：对每个分库的库存向量做滚动哈希，避免把明细随冷载下发。
  let h = 0x811c9dc5 >>> 0;
  for (const st of seed.stations) {
    for (const p of seed.parts) {
      const v = st.warehouse.stock[p.id] || 0;
      h ^= (v + st.id.length + p.id.length) & 0xff;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h.toString(16).padStart(8, '0');
}

// 直接运行时启动
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 8787;
  const { server } = createApp();
  server.listen(port, () => {
    console.log(`[配电抢修台] http://localhost:${port}`);
  });
}
