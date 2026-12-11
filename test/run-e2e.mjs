// 端到端验证（Playwright，可选依赖）。
// 运行方式（依赖不入库，指向任意本地 playwright 安装）：
//   NODE_PATH=/path/to/node_modules PW_EXEC=/path/to/chrome \
//   PW_LIB=/path/to/libs node test/run-e2e.mjs
// 若无 Playwright/浏览器则整体跳过，退出码 0，并在日志中说明。
//
// 覆盖题干三块验证：
//   1) 缺陷复现：无协同双页并发 → 重复成单 + 旧稿覆写
//   2) 修复验证：双页同时复连 → 仅一笔工单、多步按序收敛、待发队列归零
//   3) 物资领用：版本递增、迟读旧状态、关停抢修令、库存归零四项裁定 + 首单锁死
//   并含：刷新/关页留存、首页冷载预算、8 轮断连复连堆增压、复连收敛 P90。

import { createApp } from '../src/server/server.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let chromium;
async function loadPlaywright() {
  // 1) 常规解析
  try {
    return await import('playwright');
  } catch {}
  // 2) 通过显式模块目录（动态 import 不认 NODE_PATH）
  const dirs = [process.env.PW_NODE_MODULES, process.env.NODE_PATH].filter(Boolean).flatMap((s) => s.split(path.delimiter));
  for (const dir of dirs) {
    const entry = path.join(dir, 'playwright', 'index.js');
    try {
      const mod = await import('file://' + entry);
      return mod.default && mod.default.chromium ? mod.default : mod;
    } catch {}
  }
  // 3) 通过 createRequire 走 CommonJS 解析
  try {
    const { createRequire } = await import('node:module');
    const req = createRequire(import.meta.url);
    for (const dir of dirs) {
      try {
        return req(path.join(dir, 'playwright'));
      } catch {}
    }
  } catch {}
  return null;
}
const pw = await loadPlaywright();
if (!pw) {
  console.log('[e2e] 未找到 playwright，跳过端到端验证（这是可选依赖）。');
  console.log('[e2e] 提示：PW_NODE_MODULES=<node_modules 目录> PW_EXEC=<chrome> PW_LIB=<libs> node test/run-e2e.mjs');
  process.exit(0);
}
chromium = pw.chromium;

const PW_EXEC = process.env.PW_EXEC || undefined;
const PW_LIB = process.env.PW_LIB || '';

const results = [];
let failures = 0;
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail });
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures += 1;
    console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`);
  }
}
function section(t) {
  console.log(`\n=== ${t} ===`);
}

const launchOpts = {
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
  env: PW_LIB ? { ...process.env, LD_LIBRARY_PATH: PW_LIB } : process.env,
};
if (PW_EXEC) launchOpts.executablePath = PW_EXEC;

const app = createApp();
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const PORT = app.server.address().port;
const BASE = `http://127.0.0.1:${PORT}`;
const reset = () => fetch(BASE + '/api/control/reset', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
const getJson = async (p, opt) => {
  const r = await fetch(BASE + p, opt);
  return { status: r.status, body: await r.json() };
};

const browser = await chromium.launch(launchOpts);

async function newCtx() {
  return browser.newContext();
}

// 在一个页面上打开“抢修录单”并载入指定工单
async function openTicket(page, key) {
  await page.goto(BASE + '/#ticket', { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.querySelectorAll('#station-select option').length > 0, null, { timeout: 8000 });
  await page.evaluate((k) => {
    document.querySelector('#ticket-key-input').value = k;
  }, key);
  await page.click('#reload-ticket');
  await page.waitForTimeout(250);
}

const pendingText = async (page) => Number((await page.textContent('#pending-count')).trim());
const serverTicket = async (key) => (await getJson('/api/tickets/' + encodeURIComponent(key))).body;

// ------------------------------------------------------------------
section('一、缺陷复现：无协同双页并发提交');
{
  await reset();
  const ctx = await newCtx();
  const page = await ctx.newPage();
  await openTicket(page, 'NAIVE-X');
  const res = await page.evaluate(async () => {
    const { api } = window.__app;
    const key = 'NAIVE-' + Date.now();
    const leftDraft = { ticketKey: key, stationId: 'ST-001', urgency: 'high', parts: [{ partId: 'P-001', qty: 1 }], page: 'left-old' };
    const rightDraft = { ticketKey: key, stationId: 'ST-001', urgency: 'high', parts: [{ partId: 'P-001', qty: 2 }, { partId: 'P-016', qty: 3 }], page: 'right-new' };
    // 两页各闷头重试两次；末次为左页旧稿 → 旧稿整稿覆盖
    await api.naiveSubmit({ draft: leftDraft, submitter: 'left' });
    await api.naiveSubmit({ draft: rightDraft, submitter: 'right' });
    await api.naiveSubmit({ draft: rightDraft, submitter: 'right' });
    await api.naiveSubmit({ draft: leftDraft, submitter: 'left' });
    const stats = await api.naiveStats(key);
    return { key, stats };
  });
  check('无协同导致重复成单（>1 笔）', res.stats.orderCount > 1, `实际 ${res.stats.orderCount} 笔`);
  check(
    '旧稿整稿倒灌、冲毁右页后填备件',
    res.stats.latest && res.stats.latest.page === 'left-old' && res.stats.latest.parts.length === 1,
    JSON.stringify(res.stats.latest && { page: res.stats.latest.page, parts: res.stats.latest.parts.length })
  );
  await ctx.close();
}

// ------------------------------------------------------------------
section('二、双页离线交替修改 → 同时复连仅落一笔且按序收敛');
let dualKey;
let dualOk = false;
{
  await reset();
  const ctx = await newCtx();
  const left = await ctx.newPage();
  const right = await ctx.newPage();
  dualKey = 'TKT-DUAL-' + Date.now();
  await openTicket(left, dualKey);
  await openTicket(right, dualKey);

  // ---- 断网 ----
  await ctx.setOffline(true);
  await left.waitForTimeout(200);

  // 左页：改台区 + 紧急级别（多步）
  await left.selectOption('#station-select', 'ST-002');
  await left.waitForTimeout(120);
  await left.selectOption('#urgency-select', 'critical');
  await left.waitForTimeout(120);
  await left.fill('#assignee-input', '青石抢修一班');
  await left.dispatchEvent('#assignee-input', 'change');
  await left.waitForTimeout(120);

  // 右页：补绝缘子与熔断器（+ 先加后删一行，验证删除也按序）
  await right.selectOption('#part-kind-filter', 'insulator');
  await right.waitForTimeout(80);
  await right.selectOption('#part-select', { index: 0 });
  await right.fill('#part-qty', '2');
  await right.click('#add-part');
  await right.waitForTimeout(120);
  await right.selectOption('#part-kind-filter', 'fuse');
  await right.waitForTimeout(80);
  await right.selectOption('#part-select', { index: 0 });
  await right.fill('#part-qty', '3');
  await right.click('#add-part');
  await right.waitForTimeout(120);

  // 两页看到同一共享队列（直接读 IndexedDB，验证真正的共享不变量）
  const leftDbCount = await left.evaluate(async (k) => {
    const { DraftDB } = await import('/src/client/db.js');
    const db = new DraftDB();
    await db.open();
    return (await db.pendingOps(k)).length;
  }, dualKey);
  const rightDbCount = await right.evaluate(async (k) => {
    const { DraftDB } = await import('/src/client/db.js');
    const db = new DraftDB();
    await db.open();
    return (await db.pendingOps(k)).length;
  }, dualKey);
  check('两页共享同一待发队列（IndexedDB）', leftDbCount === rightDbCount && leftDbCount >= 6, `Ldb=${leftDbCount} Rdb=${rightDbCount}`);

  // ---- 刷新左页（离线刷新，操作不可丢）----
  await left.reload({ waitUntil: 'domcontentloaded' });
  await left.waitForFunction(() => document.querySelectorAll('#station-select option').length > 0, null, { timeout: 8000 });
  await left.evaluate((k) => { document.querySelector('#ticket-key-input').value = k; }, dualKey);
  await left.click('#reload-ticket');
  await left.waitForTimeout(400);
  const afterReload = await pendingText(left);
  check('离线刷新后待发操作完好留存', afterReload >= 5, `刷新后待发=${afterReload}`);

  // ---- 双页同时在复连瞬间触发补传 ----
  await Promise.all([
    ctx.setOffline(false),
    left.evaluate(() => window.dispatchEvent(new Event('online'))),
    right.evaluate(() => window.dispatchEvent(new Event('online'))),
  ]);
  // 强制造出并发：两页几乎同时排空
  await Promise.all([
    left.evaluate(() => window.__app.state.session.sync.requestDrain('e2e-concurrent')),
    right.evaluate(() => window.__app.state.session.sync.requestDrain('e2e-concurrent')),
  ]);
  await left.waitForTimeout(2200);

  const t = await serverTicket(dualKey);
  const all = (await getJson('/api/tickets')).body;
  const order = t.order;
  check('服务端仅落一笔工单', all.tickets.filter((x) => x.ticketKey === dualKey).length === 1, `ticketKeys=${all.tickets.length}`);
  check('工单有效（台区/级别/备件齐备）', order && order.valid === true, JSON.stringify(order && { v: order.version, parts: order.parts }));
  check('台区与级别按因果收敛为新值', order && order.fields.stationId === 'ST-002' && order.fields.urgency === 'critical', JSON.stringify(order && order.fields));
  const partIds = order ? order.parts.map((p) => p.partId) : [];
  check('备件组含绝缘子与熔断器（后填领料未被旧稿冲毁）', partIds.length === 2, JSON.stringify(partIds));

  // 两页 UI 与远端终态一致
  await left.waitForTimeout(300);
  const leftPending = await pendingText(left);
  const rightPending = await pendingText(right);
  check('双页待发队列归零', leftPending === 0 && rightPending === 0, `L=${leftPending} R=${rightPending}`);

  const leftView = await left.evaluate(() => {
    const s = window.__app.state.session;
    const v = s.localView;
    return { station: v.fields.stationId, urgency: v.fields.urgency, parts: v.parts.map((p) => p.partId).sort() };
  });
  check(
    '左页界面与远端终态一致',
    leftView.station === (order && order.fields.stationId) && leftView.urgency === (order && order.fields.urgency),
    JSON.stringify(leftView)
  );

  dualOk = true;
  await ctx.close();
}

// ------------------------------------------------------------------
section('三、关掉其中一页：未发出的操作仍由他页 / 重开页补传');
{
  await reset();
  const ctx = await newCtx();
  const left = await ctx.newPage();
  const right = await ctx.newPage();
  const key = 'TKT-CLOSE-' + Date.now();
  await openTicket(left, key);
  await openTicket(right, key);
  await ctx.setOffline(true);
  await left.waitForTimeout(150);

  // 右页做修改，然后直接关闭
  await right.selectOption('#urgency-select', 'high');
  await right.waitForTimeout(150);
  const beforeClose = await pendingText(right);
  await right.close();
  // 左页仍在线下，确认队列仍含右页操作
  const leftSees = await pendingText(left);
  check('右页关闭后其操作仍在共享队列', leftSees >= 1, `L=${leftSees}（关闭前R=${beforeClose}）`);

  // 复连，由左页补传
  await ctx.setOffline(false);
  await left.evaluate(() => window.dispatchEvent(new Event('online')));
  await left.waitForTimeout(1800);
  const t = await serverTicket(key);
  check('关闭页的修改被补传落盘', t.exists && t.order && t.order.fields.urgency === 'high', JSON.stringify(t.order && t.order.fields));
  await ctx.close();
}

// ------------------------------------------------------------------
section('四、物资领用裁定（版本递增 / 迟读旧状态 / 关停抢修令 / 库存归零）');
{
  await reset();
  const ctx = await newCtx();
  const page = await ctx.newPage();
  const key = 'TKT-REQ-' + Date.now();
  // 用 ST-004（自身与邻近均有货的确定性台区）建立有效工单
  const ins = app.seed.insulatorId;
  const fuse = app.seed.fuseId;
  // 保证台区 ST-004 有货
  await fetch(BASE + '/api/control/station', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ stationId: 'ST-004', repairOrderActive: true, stock: { [ins]: 30, [fuse]: 30 } }),
  });
  await openTicket(page, key);
  // 直接经 UI 写入字段与备件
  await page.selectOption('#station-select', 'ST-004');
  await page.waitForTimeout(150);
  await page.selectOption('#urgency-select', 'high');
  await page.waitForTimeout(150);
  await page.selectOption('#part-kind-filter', 'insulator');
  await page.selectOption('#part-select', { index: 0 });
  await page.fill('#part-qty', '2');
  await page.click('#add-part');
  await page.waitForTimeout(200);
  await page.selectOption('#part-kind-filter', 'fuse');
  await page.selectOption('#part-select', { index: 0 });
  await page.fill('#part-qty', '2');
  await page.click('#add-part');
  await page.waitForTimeout(1600);

  const t0 = await serverTicket(key);
  check('工单已定版', t0.exists && t0.order.valid, JSON.stringify(t0.order && { v: t0.order.version }));
  const v1 = t0.order.version;

  // 进入领用页，按 v1 正常出库
  await page.goto(BASE + '/#requisition');
  await page.waitForFunction(() => document.querySelectorAll('#part-kind-filter option').length > 0, null, { timeout: 8000 });
  await page.evaluate((k) => { document.querySelector('#req-ticket-key').value = k; }, key);
  await page.click('#load-req-ticket');
  await page.waitForTimeout(500);
  await page.evaluate((v) => { document.querySelector('#req-version').value = v; }, v1);
  await page.click('#create-req');
  await page.waitForTimeout(500);
  let reqText = await page.textContent('#req-result');
  check('按定版版本正常开具领料单', /已开具/.test(reqText), reqText.slice(0, 80));

  // 升版：回到录单页改备件数量
  await page.goto(BASE + '/#ticket');
  await page.waitForFunction(() => document.querySelectorAll('#station-select option').length > 0, null, { timeout: 8000 });
  await page.evaluate((k) => { document.querySelector('#ticket-key-input').value = k; }, key);
  await page.click('#reload-ticket');
  await page.waitForTimeout(300);
  await page.selectOption('#part-kind-filter', 'insulator');
  await page.selectOption('#part-select', { index: 0 });
  await page.fill('#part-qty', '3');
  await page.click('#add-part');
  await page.waitForTimeout(1700);
  const t1 = await serverTicket(key);
  check('修订后版本递增', t1.order.version > v1, `v1=${v1} v2=${t1.order.version}`);

  await page.goto(BASE + '/#requisition');
  await page.waitForFunction(() => document.querySelectorAll('#part-kind-filter option').length > 0, null, { timeout: 8000 });
  await page.evaluate((k) => { document.querySelector('#req-ticket-key').value = k; }, key);
  await page.click('#load-req-ticket');
  await page.waitForTimeout(500);

  // 迟读旧状态：用旧版本号开具
  await page.evaluate((v) => { document.querySelector('#req-version').value = v; }, v1);
  await page.click('#create-req');
  await page.waitForTimeout(400);
  reqText = await page.textContent('#req-result');
  check('迟读旧状态（版本过期）被拒', /版本已过期|STALE_VERSION/.test(reqText), reqText.slice(0, 100));

  // 按新版开具
  await page.evaluate((v) => { document.querySelector('#req-version').value = v; }, t1.order.version);
  await page.click('#create-req');
  await page.waitForTimeout(500);
  reqText = await page.textContent('#req-result');
  check('按新版开具成功', /已开具/.test(reqText), reqText.slice(0, 80));

  // 既往领料单锁死：读取首单
  const reqs = (await getJson('/api/requisitions?ticketKey=' + encodeURIComponent(key))).body.requisitions;
  check('产生多张领料单（v1 与升版各一）', reqs.length >= 2, `实际 ${reqs.length}`);
  const firstSnapshot = JSON.stringify(reqs.find((r) => r.version === v1));

  // 关停抢修令（县域总闸）后拒绝
  await page.uncheck('#county-toggle');
  await page.waitForTimeout(200);
  await page.click('#create-req');
  await page.waitForTimeout(400);
  reqText = await page.textContent('#req-result');
  check('县域抢修令关闭 → 立拒', /县域抢修令已关闭|COUNTY_REPAIR_ORDER_INACTIVE/.test(reqText), reqText.slice(0, 100));
  await page.check('#county-toggle');
  await page.waitForTimeout(150);

  // 先升版，得到一个尚未开过单的新版本，再测库存归零拒绝
  // （已在 v5 开过单；对已开单版本会幂等命中既有单，属正确行为）
  await page.goto(BASE + '/#ticket');
  await page.waitForFunction(() => document.querySelectorAll('#station-select option').length > 0, null, { timeout: 8000 });
  await page.evaluate((k) => { document.querySelector('#ticket-key-input').value = k; }, key);
  await page.click('#reload-ticket');
  await page.waitForTimeout(300);
  await page.selectOption('#urgency-select', 'critical');
  await page.waitForTimeout(1700);
  const t2 = await serverTicket(key);
  check('再次修订升版', t2.order.version > t1.order.version, `v=${t2.order.version}`);

  await page.goto(BASE + '/#requisition');
  await page.waitForFunction(() => document.querySelectorAll('#part-kind-filter option').length > 0, null, { timeout: 8000 });
  await page.evaluate((k) => { document.querySelector('#req-ticket-key').value = k; }, key);
  await page.click('#load-req-ticket');
  await page.waitForTimeout(500);

  // 库存归零后拒绝（把 ST-004 及邻近的绝缘子清零）
  const neigh = app.seed.stations.find((s) => s.id === 'ST-004').neighbors;
  for (const sid of ['ST-004', ...neigh]) {
    await fetch(BASE + '/api/control/station', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stationId: sid, stock: { [ins]: 0 } }),
    });
  }
  await page.evaluate((v) => { document.querySelector('#req-version').value = v; }, t2.order.version);
  await page.click('#create-req');
  await page.waitForTimeout(400);
  reqText = await page.textContent('#req-result');
  check('分库库存归零 → 立拒', /库存.*清零|库存不足|STOCK/.test(reqText), reqText.slice(0, 100));

  // 首单未被触碰
  const reqs2 = (await getJson('/api/requisitions?ticketKey=' + encodeURIComponent(key))).body.requisitions;
  const firstNow = JSON.stringify(reqs2.find((r) => r.version === v1));
  check('既往首单锁死、内容字节级不变', firstNow === firstSnapshot, '首单应与开单时完全一致');

  await ctx.close();
}

// ------------------------------------------------------------------
section('五、性能预算：冷载体积 / 抽屉按需拉取 / 8 轮回连堆增 / 收敛 P90');
{
  await reset();
  const ctx = await newCtx();
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  let apiSeen = [];
  page.on('request', (r) => {
    if (r.url().includes('/api/')) apiSeen.push(r.url().replace(BASE, ''));
  });
  // 冷载
  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  await page.waitForTimeout(400);
  const coldBytes = await page.evaluate(() => window.__app.state.homeBytes);
  const coldMetaCount = await page.locator('#today-table tbody tr').count();
  check('首页冷载仅呈现当日台区抢修表', coldMetaCount > 0, `${coldMetaCount} 行`);
  check('首页冷载接口体积 ≤ 124KB', coldBytes <= 124 * 1024, `${(coldBytes / 1024).toFixed(1)} KB`);
  check('冷载阶段未拉取同步合并包', !apiSeen.some((u) => u.includes('sync-package')), JSON.stringify(apiSeen));

  // 抽屉按需拉取
  apiSeen = [];
  await page.click('#open-drawer');
  await page.waitForTimeout(700);
  check('打开草稿抽屉才异步拉取同步合并包', apiSeen.some((u) => u.includes('sync-package')), JSON.stringify(apiSeen));
  const drawerBytes = await page.evaluate(() => window.__app.state.drawerBytes);
  check('同步合并包可独立异步（体积可控）', drawerBytes > 0 && drawerBytes < 512 * 1024, `${(drawerBytes / 1024).toFixed(1)} KB`);
  await page.click('#close-drawer');
  await page.waitForTimeout(200);

  // 8 轮断连复连堆增压
  const key = 'TKT-PERF-' + Date.now();
  await page.goto(BASE + '/#ticket');
  await page.waitForFunction(() => document.querySelectorAll('#station-select option').length > 0, null, { timeout: 8000 });
  await page.evaluate((k) => { document.querySelector('#ticket-key-input').value = k; }, key);
  await page.click('#reload-ticket');
  await page.waitForTimeout(300);

  const heapOf = async () => {
    const m = await cdp.send('Performance.getMetrics');
    const map = Object.fromEntries(m.metrics.map((x) => [x.name, x.value]));
    return map.JSHeapUsedSize || 0;
  };
  await cdp.send('Performance.enable');
  // 建立基线（完成一轮全量 GC 后近似）
  await cdp.send('HeapProfiler.enable').catch(() => {});
  await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
  await page.waitForTimeout(200);
  const heapStart = await heapOf();

  const urgencies = ['low', 'normal', 'high', 'critical'];
  for (let i = 0; i < 8; i++) {
    await ctx.setOffline(true);
    await page.waitForTimeout(80);
    await page.selectOption('#urgency-select', urgencies[i % 4]);
    await page.waitForTimeout(120);
    await ctx.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForTimeout(350);
    await page.evaluate(() => window.__app.state.session.sync.requestDrain('perf'));
    await page.waitForTimeout(250);
  }
  await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
  await page.waitForTimeout(300);
  const heapEnd = await heapOf();
  const growthMB = (heapEnd - heapStart) / (1024 * 1024);
  check('8 轮断连复连后堆增压 < 12MB', growthMB < 12, `Δ=${growthMB.toFixed(2)} MB（start=${(heapStart/1024/1024).toFixed(2)} end=${(heapEnd/1024/1024).toFixed(2)}）`);
  const finalPending = await pendingText(page);
  check('多轮回连后待发队列归零', finalPending === 0, `pending=${finalPending}`);

  // 收敛稳态 P90：重复多次“追加→等到队列清零”，统计 P90
  const latencies = [];
  for (let i = 0; i < 20; i++) {
    const t0 = Date.now();
    await page.evaluate(async (i) => {
      const s = window.__app.state.session;
      await s.setField('urgency', ['low', 'normal', 'high', 'critical'][i % 4]);
    }, i);
    // 等待队列清零（收敛）
    await page.waitForFunction(
      async () => {
        const s = window.__app.state.session;
        return (await s.db.pendingCount(s.ticketKey)) === 0;
      },
      null,
      { timeout: 4000, polling: 10 }
    );
    latencies.push(Date.now() - t0);
  }
  latencies.sort((a, b) => a - b);
  const p90 = latencies[Math.min(latencies.length - 1, Math.ceil(latencies.length * 0.9) - 1)];
  const p50 = latencies[Math.floor(latencies.length * 0.5)];
  check('复连收敛稳态 P90 < 40ms', p90 < 40, `P50=${p50}ms P90=${p90}ms max=${latencies[latencies.length - 1]}ms`);

  await ctx.close();
}

// ------------------------------------------------------------------
section('六、两套跨页协同策略权衡：选主互斥排空 vs 双页乐观直发');
{
  // 同一双页离线编辑场景，分别用两种策略复连，量测发包数与收敛，验证均只落一笔。
  async function runStrategy(strategy, key) {
    await reset();
    const ctx = await newCtx();
    const left = await ctx.newPage();
    const right = await ctx.newPage();
    await openTicket(left, key);
    await openTicket(right, key);
    // 切到指定策略（会重建 session）
    await left.selectOption('#strategy-select', strategy);
    await left.waitForTimeout(300);
    await right.selectOption('#strategy-select', strategy);
    await right.waitForTimeout(300);

    await ctx.setOffline(true);
    await left.waitForTimeout(150);
    await left.selectOption('#station-select', 'ST-003');
    await left.waitForTimeout(100);
    await left.selectOption('#urgency-select', 'critical');
    await left.waitForTimeout(100);
    await right.selectOption('#part-kind-filter', 'insulator');
    await right.selectOption('#part-select', { index: 0 });
    await right.fill('#part-qty', '2');
    await right.click('#add-part');
    await right.waitForTimeout(120);
    await right.selectOption('#part-kind-filter', 'fuse');
    await right.selectOption('#part-select', { index: 0 });
    await right.fill('#part-qty', '1');
    await right.click('#add-part');
    await right.waitForTimeout(150);

    const before = (await getJson('/api/metrics')).body.metrics.mergeRequests;
    const t0 = Date.now();
    // 双页同时在复连瞬间触发
    await Promise.all([
      ctx.setOffline(false),
      left.evaluate(() => window.dispatchEvent(new Event('online'))),
      right.evaluate(() => window.dispatchEvent(new Event('online'))),
    ]);
    await Promise.all([
      left.evaluate(() => window.__app.state.session.sync.requestDrain('tradeoff')),
      right.evaluate(() => window.__app.state.session.sync.requestDrain('tradeoff')),
    ]);
    // 等到服务端出现该工单且两页队列清零
    await left.waitForFunction(
      async (k) => (await window.__app.api.tickets()).tickets.some((t) => t.ticketKey === k),
      key,
      { timeout: 6000, polling: 25 }
    );
    const convergeMs = Date.now() - t0;
    // 再等队列清零
    await left.waitForTimeout(400);
    const after = (await getJson('/api/metrics')).body.metrics.mergeRequests;
    const t = await serverTicket(key);
    const all = (await getJson('/api/tickets')).body;
    const countForKey = all.tickets.filter((x) => x.ticketKey === key).length;
    await ctx.close();
    return { syncRequests: after - before, convergeMs, exists: t.exists, valid: t.order && t.order.valid, countForKey, version: t.order && t.order.version };
  }

  const leaderKey = 'TKT-LEADER-' + Date.now();
  const leader = await runStrategy('leader', leaderKey);
  const optKey = 'TKT-OPT-' + Date.now();
  const opt = await runStrategy('optimistic', optKey);

  check('选主策略：双页复连仅落一笔合法工单', leader.countForKey === 1 && leader.valid, JSON.stringify(leader));
  check('乐观直发策略：双页复连仅落一笔合法工单', opt.countForKey === 1 && opt.valid, JSON.stringify(opt));
  // 权衡：选主发包更省（通常 ≤ 乐观直发）；两者都能收敛，仅耗时不同
  check(
    '权衡可见：选主发包更省或持平（省发包 vs 低停顿）',
    leader.syncRequests <= opt.syncRequests,
    `leader=${leader.syncRequests} 次 / ${leader.convergeMs}ms；optimistic=${opt.syncRequests} 次 / ${opt.convergeMs}ms`
  );
  console.log(
    `    [权衡量测] 选主：${leader.syncRequests} 次发包 / 收敛 ${leader.convergeMs}ms；` +
      `乐观直发：${opt.syncRequests} 次发包 / 收敛 ${opt.convergeMs}ms`
  );
}

// ------------------------------------------------------------------
section('七、主控页在排空途中断开 → 跟随页即时接管补传');
{
  await reset();
  const ctx = await newCtx();
  const left = await ctx.newPage();
  const right = await ctx.newPage();
  const key = 'TKT-TAKEOVER-' + Date.now();
  await openTicket(left, key);
  await openTicket(right, key);
  // 人为放大服务端往返，制造“主控正在排空”的窗口
  await fetch(BASE + '/api/control/latency', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ms: 600 }),
  });

  await ctx.setOffline(true);
  await left.waitForTimeout(120);
  // 左页产生操作
  await left.selectOption('#urgency-select', 'critical');
  await left.waitForTimeout(120);
  // 复连，让左页开始缓慢排空（锁被其持有）
  await ctx.setOffline(false);
  await left.evaluate(() => window.dispatchEvent(new Event('online')));
  await right.evaluate(() => window.dispatchEvent(new Event('online')));
  await left.evaluate(() => window.__app.state.session.sync.requestDrain('takeover-test'));
  await right.evaluate(() => window.__app.state.session.sync.requestDrain('takeover-test'));
  await left.waitForTimeout(120); // 进入排空中

  // 主控（左页）在途关闭
  await left.close();

  // 右页应在短窗口内接管并落盘（不依赖 1200ms 饥饿兜底）
  const t0 = Date.now();
  await right.waitForFunction(
    async (k) => (await window.__app.api.tickets()).tickets.some((x) => x.ticketKey === k),
    key,
    { timeout: 5000, polling: 25 }
  );
  const takeoverMs = Date.now() - t0;
  const t = await serverTicket(key);
  check(
    '主控关闭后跟随页接管并落盘（在途操作未丢）',
    t.exists && t.order && t.order.fields.urgency === 'critical',
    JSON.stringify(t.order && { v: t.order.version, urgency: t.order.fields.urgency })
  );
  check('接管时延短于饥饿兜底窗口（快速收敛）', takeoverMs < 1200, `${takeoverMs}ms`);
  // 复位延迟
  await fetch(BASE + '/api/control/latency', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ms: 0 }),
  });
  await ctx.close();
}

// ------------------------------------------------------------------
await browser.close();
await new Promise((r) => app.server.close(r));

section('汇总');
const passed = results.filter((r) => r.ok).length;
console.log(`用例通过 ${passed}/${results.length}`);
if (failures > 0) {
  console.log(`失败 ${failures} 项：`);
  for (const r of results.filter((x) => !x.ok)) console.log('  -', r.name, r.detail || '');
  process.exit(1);
}
console.log('全部端到端验证通过 ✅');
process.exit(0);
