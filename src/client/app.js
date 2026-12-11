import { api, ApiError } from '/src/client/api.js';
import { TicketSession } from '/src/client/ticket-session.js';
import { DraftDB } from '/src/client/db.js';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const state = {
  meta: null,
  stations: [],
  parts: [],
  partGroups: {},
  session: null,
  strategy: 'leader',
  ticketKey: 'TICKET-DEMO-001',
  reqTicketKey: 'TICKET-DEMO-001',
  reqOrder: null,
  serverTickets: [],
  syncPackageLoaded: false,
  homeBytes: 0,
  drawerBytes: 0,
  logs: [],
};

const URGENCY_LABEL = { low: '低', normal: '一般', high: '高', critical: '紧急' };
const STATUS_LABEL = { reported: '已上报', dispatched: '已派工', repairing: '抢修中', restored: '已复电' };

// ---------- 基础设施 ----------
function toast(msg, kind = '') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'toast ' + kind;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (el.hidden = true), 2800);
}

function setNet(online) {
  const el = $('#net-indicator');
  el.classList.toggle('offline', !online);
  $('#net-text').textContent = online ? '在线' : '离线';
}

function switchView(name) {
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
  $$('.tab').forEach((t) => {
    const on = t.dataset.view === name;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  if (name === 'verify') renderVerify();
  if (window.location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`);
}

// 粗粒度字节估算：用于验证“首页冷载 ≤ 124KB”“抽屉包单独异步”等预算
function byteSize(obj) {
  return new Blob([typeof obj === 'string' ? obj : JSON.stringify(obj)]).size;
}

// 首页：仅拉 /api/meta（当日台区表），不触碰同步合并包。
async function loadHome() {
  setNet(navigator.onLine);
  try {
    const meta = await api.meta();
    state.meta = meta;
    state.homeBytes = byteSize(meta);
    $('#home-date').textContent = `（${meta.currentDate}）`;
    renderTodayTable(meta.todayTable);
    renderHomeMetrics(meta);
  } catch (e) {
    toast('首页冷载失败：' + e.message, 'err');
  }
}

// 同步合并包：懒加载、单例。只有进入录单页或打开草稿抽屉时才异步拉取。
let syncPackagePromise = null;
async function ensureSyncPackage() {
  if (state.syncPackageLoaded) return;
  if (syncPackagePromise) return syncPackagePromise;
  syncPackagePromise = (async () => {
    const pkg = await api.syncPackage();
    state.syncPackageLoaded = true;
    state.stations = pkg.stations;
    state.partGroups = pkg.partGroups;
    state.parts = Object.values(pkg.partGroups).flat();
    state.drawerBytes = byteSize(pkg);
    fillStationSelects();
  })();
  try {
    await syncPackagePromise;
  } finally {
    if (!state.syncPackageLoaded) syncPackagePromise = null;
  }
}

function renderTodayTable(rows) {
  const tbody = $('#today-table').querySelector('tbody');
  tbody.innerHTML = rows
    .map(
      (r) => `
      <tr>
        <td>${escapeHtml(r.stationName)}</td>
        <td>${escapeHtml(r.substationName)}</td>
        <td>${escapeHtml(r.town)}</td>
        <td class="mono">${escapeHtml(r.transformer.model)} / ${r.transformer.capacityKva}kVA</td>
        <td><span class="badge ${r.urgency}">${URGENCY_LABEL[r.urgency] || r.urgency}</span></td>
        <td><span class="badge status">${STATUS_LABEL[r.status] || r.status}</span></td>
        <td class="mono">${escapeHtml(r.reportedAt.slice(11, 16))}</td>
      </tr>`
    )
    .join('');
}

function renderHomeMetrics(meta) {
  const restored = meta.todayTable.filter((r) => r.restored || r.status === 'restored').length;
  const critical = meta.todayTable.filter((r) => r.urgency === 'critical').length;
  const el = $('#home-metrics');
  el.innerHTML = `
    <div class="metric"><div class="k">当日抢修台区</div><div class="v">${meta.todayTable.length}</div></div>
    <div class="metric"><div class="k">其中已复电</div><div class="v">${restored}</div></div>
    <div class="metric"><div class="k">紧急工单</div><div class="v" style="color:var(--danger)">${critical}</div></div>
    <div class="metric"><div class="k">县域台区总数</div><div class="v">${meta.counts.stations}</div></div>
    <div class="metric"><div class="k">抢修备件种类</div><div class="v">${meta.counts.parts}</div></div>
    <div class="metric"><div class="k">首页冷载体积</div><div class="v" style="font-size:14px">${(state.homeBytes / 1024).toFixed(1)} KB</div></div>
  `;
}

// ---------- 草稿抽屉（按需异步拉取同步合并包） ----------
async function openDrawer() {
  $('#drawer').hidden = false;
  $('#drawer-scrim').hidden = false;
  const meta = $('#drawer-meta');
  meta.textContent = '正在拉取同步合并包…';
  // 首次打开才请求；后续复用
  if (!state.syncPackageLoaded) {
    try {
      await ensureSyncPackage();
    } catch (e) {
      meta.textContent = '拉取失败：' + e.message;
      return;
    }
  }
  meta.textContent = `同步合并包：${state.stations.length} 个台区 / ${state.parts.length} 种备件 / ${(
    state.drawerBytes / 1024
  ).toFixed(1)} KB（仅本次抽屉按需拉取）`;
  await renderDrafts();
}

function closeDrawer() {
  $('#drawer').hidden = true;
  $('#drawer-scrim').hidden = true;
}

async function renderDrafts() {
  const db = new DraftDB();
  await db.open();
  const keys = await db.distinctTicketKeys();
  const list = $('#draft-list');
  if (!keys.length) {
    list.innerHTML = '<li class="draft-list"><div class="d-meta">暂无离线待发草稿。</div></li>';
    return;
  }
  const items = [];
  for (const key of keys) {
    const ops = await db.pendingOps(key);
    const snap = await db.getSnapshot(key);
    items.push(`
      <li>
        <div class="d-head"><span class="key">${escapeHtml(key)}</span><span class="badge ${ops.length ? 'high' : 'ok'}">${ops.length} 条待发</span></div>
        <div class="d-meta">权威版本 v${snap ? snap.version : 0} · 服务端工单号 ${snap && snap.orderId ? escapeHtml(snap.orderId) : '—'}</div>
        <div class="d-meta">最新操作：${ops.length ? escapeHtml(describeOp(ops[ops.length - 1])) : '无'}</div>
      </li>`);
  }
  list.innerHTML = items.join('');
}

function describeOp(op) {
  if (!op) return '—';
  if (op.kind === 'field') return `字段 ${op.field} = ${JSON.stringify(op.value)}`;
  if (op.kind === 'part') return op.deleted ? `删除备件 ${op.partId}` : `备件 ${op.partId} ×${op.qty}`;
  return op.kind;
}

// ---------- 抢修录单 ----------
function fillStationSelects() {
  const opts = state.stations.map((s) => `<option value="${s.id}">${escapeHtml(s.name)}（${escapeHtml(s.town)}）</option>`);
  $('#station-select').innerHTML = opts.join('');
  $('#part-kind-filter').innerHTML = Object.keys(state.partGroups)
    .map((k) => `<option value="${k}">${escapeHtml(state.partGroups[k][0].categoryLabel)}</option>`)
    .join('');
  fillPartSelect();
  $('#urgency-select').innerHTML = Object.entries(URGENCY_LABEL)
    .map(([v, l]) => `<option value="${v}">${l}</option>`)
    .join('');
  renderStationDetail();
}

function fillPartSelect() {
  const kind = $('#part-kind-filter').value;
  const parts = state.partGroups[kind] || [];
  $('#part-select').innerHTML = parts
    .map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`)
    .join('');
}

function renderStationDetail() {
  const id = $('#station-select').value;
  const st = state.stations.find((s) => s.id === id);
  const el = $('#station-detail');
  if (!st) {
    el.innerHTML = '';
    return;
  }
  el.innerHTML = `
    <div class="row">配变：<b>${escapeHtml(st.transformer.model)}</b> / ${st.transformer.capacityKva}kVA / ${st.transformer.voltageKv}kV</div>
    <div class="row">分库：<b>${escapeHtml(st.warehouse.name)}</b></div>
    <div class="row">台区抢修令：<b style="color:${st.repairOrderActive ? 'var(--ok)' : 'var(--danger)'}">${st.repairOrderActive ? '有效' : '关闭'}</b></div>
  `;
}

async function initTicketSession() {
  if (state.session) state.session.destroy();
  const key = $('#ticket-key-input').value.trim() || 'TICKET-DEMO-001';
  state.ticketKey = key;
  state.strategy = $('#strategy-select').value;
  state.session = new TicketSession({
    ticketKey: key,
    strategy: state.strategy,
    hooks: {
      onView: (view, info) => renderTicketView(view, info),
      onStatus: (st) => renderSyncStatus(st),
      onLog: (entry) => pushLog(entry),
    },
  });
  await state.session.init();
  pushLog({ kind: 'sync', node: state.session.nodeId, message: `已载入工单 ${key}，策略=${state.strategy}` });
}

function renderTicketView(view, info) {
  // 台区/级别/文本
  if (view.fields.stationId) $('#station-select').value = view.fields.stationId;
  if (view.fields.urgency) $('#urgency-select').value = view.fields.urgency;
  $('#assignee-input').value = view.fields.assignee || '';
  $('#description-input').value = view.fields.description || '';
  renderStationDetail();

  // 备件
  const list = $('#part-list');
  const parts = view.parts || [];
  if (!parts.length) {
    list.innerHTML = '<li class="empty">尚无备件领用行</li>';
  } else {
    list.innerHTML = parts
      .map((p) => {
        const meta = state.parts.find((x) => x.id === p.partId);
        const name = meta ? meta.name : p.partId;
        return `<li data-part="${p.partId}"><span class="name">${escapeHtml(name)}</span><span class="qty">×${p.qty}</span><button data-remove="${p.partId}" title="移除">✕</button></li>`;
      })
      .join('');
  }

  $('#pending-count').textContent = info ? info.pending : 0;
  $('#server-version').textContent = `v${(view.version || 0)}`;
  $('#order-id').textContent = view.orderId || '—';
  const fin = view.fields && view.fields.stationId && view.fields.urgency && parts.length > 0;
  $('#finalizable').textContent = fin ? '是' : '否';
  $('#finalizable').style.color = fin ? 'var(--ok)' : 'var(--muted)';
}

function renderSyncStatus(st) {
  if (!st) return;
  setNet(st.online !== false);
  if (typeof st.pending === 'number') $('#pending-count').textContent = st.pending;
  if (st.version !== undefined && st.version !== null) $('#server-version').textContent = `v${st.version}`;
  const role = st.draining ? '补传中…' : st.leader === true ? '主控' : st.leader === false ? '跟随' : '—';
  $('#leader-role').textContent = role;
}

function pushLog(entry) {
  state.logs.push(entry);
  if (state.logs.length > 200) state.logs.shift();
  const box = $('#sync-log');
  const time = new Date(entry.at).toLocaleTimeString('zh-CN', { hour12: false });
  const cls = /失败|错误|fail|error/i.test(entry.message) ? 'err' : /完成|成功|采纳/.test(entry.message) ? 'ok' : '';
  const line = document.createElement('div');
  line.className = `line ${cls}`;
  line.innerHTML = `<span class="t">${time}</span> [${escapeHtml(entry.node || '')}] ${escapeHtml(entry.message)}`;
  box.prepend(line);
  while (box.children.length > 120) box.lastChild.remove();
}

async function onSetField(field, value) {
  if (!state.session) return;
  await state.session.setField(field, value);
}

async function onAddPart() {
  if (!state.session) return;
  const partId = $('#part-select').value;
  const qty = Math.max(1, parseInt($('#part-qty').value, 10) || 1);
  if (!partId) return;
  await state.session.setPart(partId, qty);
  toast(`已追加备件 ×${qty}（离线可先记，复连自动补传）`, 'ok');
}

async function onRemovePart(partId) {
  if (!state.session) return;
  await state.session.removePart(partId);
}

// ---------- 物资领用 ----------
async function loadReqTicket() {
  const key = $('#req-ticket-key').value.trim();
  state.reqTicketKey = key;
  try {
    const r = await api.ticket(key);
    if (!r || !r.order) {
      state.reqOrder = null;
      $('#req-order-info').innerHTML = `<div class="kv"><span class="k">状态</span><span class="v err">工单尚未落盘（请先在录单页同步一次）</span></div>`;
      $('#req-stock-list').innerHTML = '';
      $('#req-history').querySelector('tbody').innerHTML = '';
      return;
    }
    state.reqOrder = r.order;
    $('#req-version').value = r.order.version;
    renderReqOrderInfo(r.order);
    await loadReqStock(r.order.stationId);
    await renderReqHistory(key);
  } catch (e) {
    state.reqOrder = null;
    $('#req-order-info').innerHTML = `<div class="kv"><span class="k">状态</span><span class="v err">读取失败：${escapeHtml(e.message)}</span></div>`;
    $('#req-stock-list').innerHTML = '';
    $('#req-history').querySelector('tbody').innerHTML = '';
  }
}

function renderReqOrderInfo(order) {
  const el = $('#req-order-info');
  el.innerHTML = `
    <div class="kv"><span class="k">工单号</span><span class="v">${escapeHtml(order.orderId)}</span></div>
    <div class="kv"><span class="k">版本</span><span class="v">v${order.version}</span></div>
    <div class="kv"><span class="k">台区</span><span class="v">${escapeHtml(order.stationName || '—')}</span></div>
    <div class="kv"><span class="k">配变</span><span class="v">${order.transformer ? escapeHtml(order.transformer.model) + ' / ' + order.transformer.capacityKva + 'kVA' : '—'}</span></div>
    <div class="kv"><span class="k">紧急级别</span><span class="v">${URGENCY_LABEL[order.urgency] || '—'}</span></div>
    <div class="kv"><span class="k">可定版</span><span class="v ${order.valid ? 'ok' : 'err'}">${order.valid ? '是' : '否'}</span></div>
    <div class="kv"><span class="k">备件组</span><span class="v">${order.parts.map((p) => `${escapeHtml(nameOfPart(p.partId))}×${p.qty}`).join('，') || '—'}</span></div>
  `;
}

function nameOfPart(partId) {
  const p = state.parts.find((x) => x.id === partId);
  return p ? p.name : partId;
}

async function loadReqStock(stationId) {
  if (!stationId) {
    $('#req-stock-list').innerHTML = '';
    return;
  }
  try {
    const r = await api.stock(stationId);
    const st = state.stations.find((s) => s.id === stationId);
    // 仅展示本工单涉及备件的库存
    const relevant = state.reqOrder ? state.reqOrder.parts.map((p) => p.partId) : Object.keys(r.stock).slice(0, 12);
    $('#req-stock-list').innerHTML = relevant
      .map((pid) => {
        const q = r.stock[pid] || 0;
        const safe = r.safetyStock[pid] || 0;
        const cls = q <= 0 ? 'zero' : q - safe <= 0 ? 'low' : '';
        return `<div class="stock-item"><span>${escapeHtml(nameOfPart(pid))}</span><span class="q ${cls}">${q}（安全线 ${safe}）</span></div>`;
      })
      .join('');
    if (st) {
      $('#station-toggle').checked = st.repairOrderActive !== false;
    }
  } catch (e) {
    $('#req-stock-list').innerHTML = `<div class="stock-item"><span class="q zero">库存读取失败</span></div>`;
  }
}

async function createRequisition() {
  if (!state.reqOrder) {
    toast('请先读取定版工单', 'err');
    return;
  }
  const version = parseInt($('#req-version').value, 10);
  const el = $('#req-result');
  el.innerHTML = '开具中…';
  try {
    const r = await api.createRequisition({
      ticketKey: state.reqTicketKey,
      version,
      requester: '县域物资领用端',
    });
    const req = r.requisition;
    el.innerHTML = `<div class="ok">✓ 已开具领料单 <b class="mono">${escapeHtml(req.id)}</b>（v${req.version}，出库：${escapeHtml(req.sourceStationName)}）${r.idempotent ? ' · 幂等命中既有单' : ''}</div>`;
    await renderReqHistory(state.reqTicketKey);
    await loadReqStock(state.reqOrder.stationId);
  } catch (e) {
    const body = e.body || {};
    el.innerHTML = `<div class="bad">✗ 裁定拒绝：${escapeHtml(explainReject(body.code))} <span class="mono">${escapeHtml(body.code || e.message)}</span></div>`;
  }
}

function explainReject(code) {
  return (
    {
      COUNTY_REPAIR_ORDER_INACTIVE: '县域抢修令已关闭',
      REPAIR_ORDER_INACTIVE: '本/邻近台区抢修令均无效',
      STOCK_EMPTY: '本台区分库库存已清零',
      STOCK_INSUFFICIENT: '分库安全库存不足，邻近亦无法调拨',
      STALE_VERSION: '迟读旧状态：版本已过期，需按新版重开',
      TICKET_NOT_FINALIZED: '工单尚未定版',
      PART_NOT_IN_TICKET: '领用项不在工单备件组内',
    }[code] || '未通过裁定'
  );
}

async function renderReqHistory(key) {
  try {
    const r = await api.requisitions(key);
    const tbody = $('#req-history').querySelector('tbody');
    if (!r.requisitions.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="hint">暂无领料单</td></tr>';
      return;
    }
    tbody.innerHTML = r.requisitions
      .map(
        (q) => `
        <tr>
          <td class="mono">${escapeHtml(q.id)}</td>
          <td class="mono">${escapeHtml(q.orderId)}</td>
          <td>v${q.version}</td>
          <td>${escapeHtml(q.stationName)}</td>
          <td>${escapeHtml(q.sourceStationName)}</td>
          <td>${q.items.map((i) => `${escapeHtml(nameOfPart(i.partId))}×${i.qty}`).join('，')}</td>
          <td class="mono">${new Date(q.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}</td>
        </tr>`
      )
      .join('');
  } catch {
    /* ignore */
  }
}

// ---------- 验证台 ----------
async function renderVerify() {
  const localEl = $('#verify-local');
  const serverEl = $('#verify-server');
  if (state.session) {
    await state.session.refresh();
    const v = state.session.localView;
    localEl.innerHTML = kvHtml([
      ['工单标识', state.session.ticketKey],
      ['本地待发', `${state.session.pendingCount} 条`],
      ['本地台区', v.stationName || (v.fields && v.fields.stationId) || '—'],
      ['本地级别', URGENCY_LABEL[v.fields && v.fields.urgency] || '—'],
      ['本地备件', (v.parts || []).map((p) => `${nameOfPart(p.partId)}×${p.qty}`).join('，') || '—'],
    ]);
  }
  try {
    const r = await api.tickets();
    state.serverTickets = r.tickets;
    const t = r.tickets.find((x) => x.ticketKey === (state.session && state.session.ticketKey));
    serverEl.innerHTML = t
      ? kvHtml([
          ['工单数', `${r.tickets.length} 笔`],
          ['工单号', t.orderId],
          ['版本', `v${t.version}`],
          ['台区', t.stationName || '—'],
          ['级别', URGENCY_LABEL[t.urgency] || '—'],
          ['备件', t.parts.map((p) => `${nameOfPart(p.partId)}×${p.qty}`).join('，') || '—'],
          ['可定版', t.valid ? '是' : '否'],
        ])
      : kvHtml([['工单数', `${r.tickets.length} 笔`], ['当前工单', '尚未落盘']]);
  } catch (e) {
    serverEl.innerHTML = kvHtml([['状态', '读取失败：' + e.message]]);
  }
}

function kvHtml(pairs) {
  return pairs.map(([k, v]) => `<div class="kv"><span class="k">${escapeHtml(k)}</span><span class="v">${escapeHtml(String(v))}</span></div>`).join('');
}

// ---------- 旧版缺陷演示（无协同） ----------
async function demoNaive() {
  const key = 'NAIVE-DEMO-' + Math.floor(Date.now() / 1000);
  // 左页早稿：台区+级别
  const leftDraft = {
    ticketKey: key,
    stationId: 'ST-001',
    stationName: '青石镇东台区',
    urgency: 'high',
    parts: [{ partId: state.parts[0]?.id || 'P-001', qty: 1 }],
    page: 'left-old',
  };
  // 右页后稿：补绝缘子与熔断器
  const rightDraft = {
    ticketKey: key,
    stationId: 'ST-001',
    stationName: '青石镇东台区',
    urgency: 'high',
    parts: [
      { partId: state.parts.find((p) => p.kind === 'insulator')?.id || 'P-001', qty: 2 },
      { partId: state.parts.find((p) => p.kind === 'fuse')?.id || 'P-016', qty: 3 },
    ],
    page: 'right-new',
  };
  // 双页各自闷头重试（模拟山谷中两页谁也不管谁）。注意提交次序：
  // 先右页新稿、末次为左页旧稿 —— 整稿覆盖导致“后填备件被早前旧稿倒灌冲毁”。
  await api.naiveSubmit({ draft: leftDraft, submitter: 'left' });
  await api.naiveSubmit({ draft: rightDraft, submitter: 'right' });
  await api.naiveSubmit({ draft: rightDraft, submitter: 'right' });
  await api.naiveSubmit({ draft: leftDraft, submitter: 'left' });
  const stats = await api.naiveStats(key);
  const latestParts = (stats.latest && stats.latest.parts) || [];
  toast(
    `缺陷复现：同票生成 ${stats.orderCount} 笔重复工单；最新快照被“${stats.latest && stats.latest.page}”整稿覆盖（备件仅剩 ${latestParts.length} 行，右页补的备件被冲毁）。`,
    'err'
  );
  pushLog({
    kind: 'naive',
    node: 'demo',
    at: Date.now(),
    message: `无协同演示：重复成单 ${stats.orderCount} 笔，旧稿覆盖=是`,
  });
}

// ---------- 事件绑定 ----------
function bindEvents() {
  $$('.tab').forEach((t) =>
    t.addEventListener('click', () => {
      const name = t.dataset.view;
      if (name === 'ticket' || name === 'requisition') enterWorkView(name);
      else switchView(name);
    })
  );
  window.addEventListener('hashchange', () => {
    const name = window.location.hash.replace('#', '') || 'home';
    if (name === 'ticket' || name === 'requisition') enterWorkView(name);
    else switchView(name);
  });
  window.addEventListener('online', () => setNet(true));
  window.addEventListener('offline', () => setNet(false));

  $('#refresh-home').addEventListener('click', loadHome);
  $('#open-drawer').addEventListener('click', openDrawer);
  $('#close-drawer').addEventListener('click', closeDrawer);
  $('#drawer-scrim').addEventListener('click', closeDrawer);

  $('#station-select').addEventListener('change', (e) => {
    renderStationDetail();
    onSetField('stationId', e.target.value);
    const st = state.stations.find((s) => s.id === e.target.value);
    if (st) onSetField('stationName', st.name);
  });
  $('#urgency-select').addEventListener('change', (e) => onSetField('urgency', e.target.value));
  $('#assignee-input').addEventListener('change', (e) => onSetField('assignee', e.target.value));
  $('#description-input').addEventListener('change', (e) => onSetField('description', e.target.value));
  $('#part-kind-filter').addEventListener('change', fillPartSelect);
  $('#add-part').addEventListener('click', onAddPart);
  $('#part-list').addEventListener('click', (e) => {
    const pid = e.target.getAttribute('data-remove');
    if (pid) onRemovePart(pid);
  });
  $('#strategy-select').addEventListener('change', (e) => {
    state.strategy = e.target.value;
    initTicketSession();
  });
  $('#reload-ticket').addEventListener('click', initTicketSession);
  $('#sync-now').addEventListener('click', async () => {
    if (!state.session) return;
    const r = await state.session.forceSync();
    toast('补传触发：' + JSON.stringify(r.via || 'ok'), 'ok');
  });
  $('#demo-naive').addEventListener('click', demoNaive);
  $('#go-requisition').addEventListener('click', async () => {
    $('#req-ticket-key').value = state.ticketKey;
    switchView('requisition');
    await loadReqTicket();
  });

  $('#load-req-ticket').addEventListener('click', loadReqTicket);
  $('#create-req').addEventListener('click', createRequisition);
  $('#county-toggle').addEventListener('change', async (e) => {
    await api.controlCounty({ repairOrderActive: e.target.checked });
    toast('县域抢修令：' + (e.target.checked ? '有效' : '关闭'), e.target.checked ? 'ok' : '');
  });
  $('#station-toggle').addEventListener('change', async (e) => {
    if (!state.reqOrder) return;
    await api.controlStation({ stationId: state.reqOrder.stationId, repairOrderActive: e.target.checked });
    toast('本台区抢修令：' + (e.target.checked ? '有效' : '关闭'), e.target.checked ? 'ok' : '');
  });
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- 启动 ----------
async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    await navigator.serviceWorker.register('/sw.js');
    // 等待其进入 controlling，确保离线刷新可用
    if (navigator.serviceWorker.ready) await navigator.serviceWorker.ready;
  } catch {
    /* 无 SW 时降级为在线模式 */
  }
}

async function boot() {
  await registerServiceWorker();
  bindEvents();
  setNet(navigator.onLine);
  await loadHome();
  const name = (window.location.hash || '#home').replace('#', '');
  if (name === 'ticket' || name === 'requisition') {
    await enterWorkView(name);
  } else {
    switchView(name);
  }
  // 暴露给 e2e 的最小钩子
  window.__app = { state, switchView, api, ensureSyncPackage, initTicketSession };
}

// 进入需要台区/备件清单的工作视图时，才按需拉取同步合并包。
async function enterWorkView(name) {
  switchView(name);
  try {
    await ensureSyncPackage();
  } catch {
    /* 离线时留待后续 */
  }
  if (name === 'ticket' && !state.session) await initTicketSession();
  if (name === 'requisition') await loadReqTicket();
}

boot();
