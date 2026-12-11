// 轻量 API 客户端。所有请求同源、无第三方依赖。
// 关键：任何网络失败都抛出可识别错误，由同步引擎决定是否保留队列重试。

export class ApiError extends Error {
  constructor(message, { status, code, body } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

async function request(path, { method = 'GET', body, clientId, signal } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(clientId ? { 'x-client-id': clientId } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
      cache: 'no-store',
    });
  } catch (e) {
    // 断网、路由中断、AbortError 等
    const err = new ApiError(e && e.message ? e.message : '网络不可达', { code: 'NETWORK' });
    err.isNetwork = true;
    throw err;
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    throw new ApiError(`HTTP ${res.status}`, {
      status: res.status,
      code: json && json.code,
      body: json,
    });
  }
  return json;
}

export const api = {
  meta: (opt) => request('/api/meta', opt),
  syncPackage: (opt) => request('/api/sync-package', opt),
  stations: (opt) => request('/api/stations', opt),
  station: (id, opt) => request(`/api/stations/${encodeURIComponent(id)}`, opt),
  parts: (kind, opt) => request(`/api/parts${kind ? `?kind=${encodeURIComponent(kind)}` : ''}`, opt),
  sync: (payload, opt) => request('/api/sync', { method: 'POST', body: payload, ...opt }),
  tickets: (opt) => request('/api/tickets', opt),
  ticket: (key, opt) => request(`/api/tickets/${encodeURIComponent(key)}`, opt),
  naiveSubmit: (body, opt) => request('/api/naive/submit', { method: 'POST', body, ...opt }),
  naiveStats: (key, opt) => request(`/api/naive/stats?ticketKey=${encodeURIComponent(key)}`, opt),
  createRequisition: (body, opt) => request('/api/requisitions', { method: 'POST', body, ...opt }),
  requisitions: (key, opt) => request(`/api/requisitions${key ? `?ticketKey=${encodeURIComponent(key)}` : ''}`, opt),
  stock: (stationId, opt) => request(`/api/stock?stationId=${encodeURIComponent(stationId)}`, opt),
  controlStation: (body, opt) => request('/api/control/station', { method: 'POST', body, ...opt }),
  controlCounty: (body, opt) => request('/api/control/county', { method: 'POST', body, ...opt }),
  metrics: (opt) => request('/api/metrics', opt),
};
