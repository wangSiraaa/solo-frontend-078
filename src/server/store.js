import { compareHlc } from '../shared/hlc.js';
import { ticketToOrderId } from './hash.js';

const URGENCIES = new Set(['low', 'normal', 'high', 'critical']);

function clone(obj) {
  return structuredClone(obj);
}

// 服务端权威存储。所有写操作单线程串行（Node 事件循环），因此无需额外锁。
// 关键不变量：
//   1) orderId 由 ticketKey 确定性派生 —— 无论哪个页签发、重试多少次，同票只落一笔。
//   2) 每个 op 带 opId + HLC；seenOps 去重、字段级 HLC-LWW 合并 —— 并发/重投幂等且按因果收敛。
//   3) version 每次“有新 op 被采纳”才自增 —— 物资领用据此判定迟读/升版。
export class Store {
  constructor(seed) {
    this.seed = seed;
    this.reset();
  }

  reset() {
    this.tickets = new Map(); // ticketKey -> doc
    this.requisitions = new Map(); // reqId -> req
    this.reqByTicketVersion = new Map(); // `${ticketKey}#${version}` -> reqId
    this.naiveOrders = [];
    this.naiveLatest = new Map(); // ticketKey -> 最近一次整稿覆盖
    this.countyRepairOrderActive = true; // 县域抢修令有效开关（总闸）
    this.metrics = { mergeRequests: 0, opsAccepted: 0, opsDeduped: 0, requisitionRequests: 0 };
    // 让控制端点修改的台区/库存状态基于种子深拷贝，互不影响
    this.stations = clone(this.seed.stations);
    this.stationsById = new Map(this.stations.map((s) => [s.id, s]));
    this.partsById = new Map(this.seed.parts.map((p) => [p.id, p]));
  }

  getTicket(ticketKey) {
    return this.tickets.get(ticketKey) || null;
  }

  ensureTicket(ticketKey) {
    let doc = this.tickets.get(ticketKey);
    if (!doc) {
      const now = Date.now();
      doc = {
        ticketKey,
        orderId: ticketToOrderId(ticketKey),
        version: 0,
        createdAt: now,
        updatedAt: now,
        fields: {}, // field -> { value, hlc, node }
        parts: {}, // partId -> { qty, deleted, hlc, node }
        seenOps: new Set(),
      };
      this.tickets.set(ticketKey, doc);
    }
    return doc;
  }

  // 把内部 doc 解析为对外权威视图
  view(doc) {
    const fields = {};
    for (const [k, v] of Object.entries(doc.fields)) fields[k] = v.value;
    const parts = [];
    for (const [partId, p] of Object.entries(doc.parts)) {
      if (!p.deleted && p.qty > 0) parts.push({ partId, qty: p.qty });
    }
    parts.sort((a, b) => (a.partId < b.partId ? -1 : a.partId > b.partId ? 1 : 0));
    const stationId = fields.stationId || null;
    const station = stationId ? this.stationsById.get(stationId) || null : null;
    const urgency = fields.urgency || null;
    const valid = Boolean(station && urgency && URGENCIES.has(urgency) && parts.length > 0);
    return {
      ticketKey: doc.ticketKey,
      orderId: doc.orderId,
      version: doc.version,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      fields,
      stationId,
      stationName: station ? station.name : null,
      transformer: station ? station.transformer : null,
      urgency,
      description: fields.description || '',
      assignee: fields.assignee || '',
      parts,
      valid,
      deleted: Boolean(doc.fields.__deleted && doc.fields.__deleted.value === true),
    };
  }

  // 应用一批操作。返回 { order, applied, deduped, version, changed }
  merge(ticketKey, ops, clientId) {
    this.metrics.mergeRequests += 1;
    if (typeof ticketKey !== 'string' || !ticketKey) {
      const err = new Error('ticketKey 必填');
      err.status = 400;
      err.code = 'BAD_TICKET_KEY';
      throw err;
    }
    if (!Array.isArray(ops)) {
      const err = new Error('ops 必须是数组');
      err.status = 400;
      err.code = 'BAD_OPS';
      throw err;
    }
    const doc = this.ensureTicket(ticketKey);

    // 先按 HLC 升序稳定排序，保证同一批内严格按因果顺序合并（即使客户端乱序送达）
    const sorted = ops
      .filter((o) => o && typeof o === 'object')
      .slice()
      .sort((a, b) => {
        const c = compareHlc(a.hlc || '', b.hlc || '');
        if (c !== 0) return c;
        return String(a.opId).localeCompare(String(b.opId));
      });

    let applied = 0;
    let deduped = 0;
    for (const op of sorted) {
      const opId = op.opId;
      if (!opId) continue;
      if (doc.seenOps.has(opId)) {
        deduped += 1;
        this.metrics.opsDeduped += 1;
        continue;
      }
      const hlc = op.hlc;
      if (op.kind === 'field') {
        if (typeof op.field !== 'string') continue;
        const prev = doc.fields[op.field];
        if (!prev || compareHlc(hlc, prev.hlc) > 0) {
          doc.fields[op.field] = { value: op.value, hlc, node: op.node || clientId || '' };
          applied += 1;
        } else {
          // 更旧的写入被安全丢弃（防旧稿倒灌）
          deduped += 1;
        }
      } else if (op.kind === 'part') {
        if (typeof op.partId !== 'string') continue;
        const prev = doc.parts[op.partId];
        if (!prev || compareHlc(hlc, prev.hlc) > 0) {
          const deleted = Boolean(op.deleted);
          const qty = deleted ? 0 : Math.max(0, Math.floor(Number(op.qty) || 0));
          doc.parts[op.partId] = { qty, deleted, hlc, node: op.node || clientId || '' };
          applied += 1;
        } else {
          deduped += 1;
        }
      } else {
        continue;
      }
      doc.seenOps.add(opId);
      this.metrics.opsAccepted += 1;
    }

    if (applied > 0) {
      doc.updatedAt = Date.now();
      doc.version += 1;
    }
    return {
      order: this.view(doc),
      applied,
      deduped,
      version: doc.version,
      changed: applied > 0,
    };
  }

  listTickets() {
    return [...this.tickets.values()].map((d) => this.view(d));
  }

  manifest() {
    return {
      serverTime: Date.now(),
      tickets: [...this.tickets.values()].map((d) => ({
        ticketKey: d.ticketKey,
        orderId: d.orderId,
        version: d.version,
        updatedAt: d.updatedAt,
      })),
      requisitionCount: this.requisitions.size,
    };
  }

  // ---- 物资领用裁定 ----
  // 裁定维度：
  //   1) 县域抢修令有效开关（总闸）—— 关闭则任何领料一律拒绝
  //   2) 本台区抢修令开关 —— 关闭则该台区分库不可出库，但可向邻近“有效”台区调拨
  //   3) 分库安全库存 —— 需求导致跌穿安全库存线则拒绝
  //   4) 分库库存归零 —— 库存清零则拒绝
  // 出库来源优先级：本台区分库 > 邻近有效且备件够用的台区分库。

  // 评估单个分库能否满足 need
  _evalCandidate(st, need) {
    if (st.repairOrderActive !== true) {
      return { station: st, ok: false, reason: 'REPAIR_ORDER_INACTIVE', shortages: [] };
    }
    const shortages = [];
    for (const [partId, qty] of Object.entries(need)) {
      const stock = st.warehouse.stock[partId] || 0;
      const safety = st.warehouse.safetyStock[partId] || 0;
      if (stock <= 0) {
        shortages.push({ partId, kind: 'STOCK_EMPTY', stock, qty });
      } else if (stock - qty < safety) {
        shortages.push({ partId, kind: 'STOCK_BELOW_SAFETY', stock, safety, qty });
      }
    }
    if (shortages.length) {
      const onlyEmpty = shortages.every((s) => s.kind === 'STOCK_EMPTY');
      return {
        station: st,
        ok: false,
        reason: onlyEmpty ? 'STOCK_EMPTY' : 'STOCK_BELOW_SAFETY',
        shortages,
      };
    }
    return { station: st, ok: true, reason: null, shortages: [] };
  }

  // 依次尝试：本台区 → 邻近台区
  _findSource(station, need) {
    const own = this._evalCandidate(station, need);
    if (own.ok) return { ok: true, source: station, via: 'self', evaluated: [own] };
    const evaluated = [own];
    for (const id of station.neighbors) {
      const nb = this.stationsById.get(id);
      if (!nb) continue;
      const ev = this._evalCandidate(nb, need);
      evaluated.push(ev);
      if (ev.ok) return { ok: true, source: nb, via: 'neighbor', evaluated };
    }
    return { ok: false, source: null, via: null, evaluated };
  }

  createRequisition({ ticketKey, version, items, requester, at }) {
    this.metrics.requisitionRequests += 1;
    // 1) 县域抢修令总闸
    if (this.countyRepairOrderActive !== true) {
      return { ok: false, status: 409, code: 'COUNTY_REPAIR_ORDER_INACTIVE' };
    }
    const doc = this.tickets.get(ticketKey);
    if (!doc) return { ok: false, status: 404, code: 'TICKET_NOT_FOUND' };
    const order = this.view(doc);
    if (!order.valid) return { ok: false, status: 422, code: 'TICKET_NOT_FINALIZED' };
    if (Number(version) !== doc.version) {
      return {
        ok: false,
        status: 409,
        code: 'STALE_VERSION',
        currentVersion: doc.version,
        seenVersion: Number(version),
      };
    }
    const key = `${ticketKey}#${doc.version}`;
    const existingId = this.reqByTicketVersion.get(key);
    if (existingId) {
      // 同版本重复开具：返回既有领料单，绝不改动（锁死）
      return { ok: true, requisition: this.requisitions.get(existingId), idempotent: true };
    }

    const station = this.stationsById.get(order.stationId);
    if (!station) return { ok: false, status: 422, code: 'STATION_NOT_FOUND' };

    // 归一化领料项：默认取工单全部备件组
    let reqItems;
    if (Array.isArray(items) && items.length) {
      reqItems = [];
      for (const it of items) {
        const pid = it && it.partId;
        const inTicket = order.parts.find((p) => p.partId === pid);
        if (!inTicket) return { ok: false, status: 422, code: 'PART_NOT_IN_TICKET', partId: pid };
        const qty = Math.max(1, Math.floor(Number(it.qty) || inTicket.qty));
        reqItems.push({ partId: pid, qty });
      }
    } else {
      reqItems = order.parts.map((p) => ({ partId: p.partId, qty: p.qty }));
    }
    const need = {};
    for (const it of reqItems) need[it.partId] = (need[it.partId] || 0) + it.qty;

    const decision = this._findSource(station, need);
    if (!decision.ok) {
      // 归因优先级：本台区分库库存归零 > 抢修令关停且邻近无可用 > 安全库存不足
      const ownEval = decision.evaluated[0];
      const anyActive = decision.evaluated.some((e) => e.reason !== 'REPAIR_ORDER_INACTIVE');
      let code;
      if (ownEval && ownEval.reason === 'STOCK_EMPTY') code = 'STOCK_EMPTY';
      else if (!anyActive) code = 'REPAIR_ORDER_INACTIVE';
      else code = 'STOCK_INSUFFICIENT';
      return {
        ok: false,
        status: 409,
        code,
        stationId: station.id,
        detail: decision.evaluated.map((e) => ({
          stationId: e.station.id,
          stationName: e.station.name,
          reason: e.reason,
          shortages: e.shortages,
        })),
      };
    }

    // 正常出库：从选定来源分库扣减
    const src = decision.source;
    for (const it of reqItems) {
      src.warehouse.stock[it.partId] = (src.warehouse.stock[it.partId] || 0) - it.qty;
    }

    const reqId = `REQ-${order.orderId.replace(/^WO-/, '')}-v${doc.version}`;
    const requisition = {
      id: reqId,
      ticketKey,
      orderId: order.orderId,
      version: doc.version, // 定版快照
      stationId: station.id,
      stationName: station.name,
      transformer: station.transformer,
      sourceStationId: src.id,
      sourceStationName: src.name,
      items: reqItems,
      partGroups: order.parts,
      requester: requester || '物资领用端',
      createdAt: at || Date.now(),
      locked: true,
    };
    this.requisitions.set(reqId, requisition);
    this.reqByTicketVersion.set(key, reqId);
    return { ok: true, requisition };
  }

  listRequisitions(ticketKey) {
    const all = [...this.requisitions.values()];
    return ticketKey ? all.filter((r) => r.ticketKey === ticketKey) : all;
  }

  // ---- 旧版（无协同）缺陷演示路径 ----
  // 每次提交都新建一笔工单（重复成单），并以整稿覆盖维护“最新快照”（旧稿倒灌）。
  naiveSubmit(draft, submitter) {
    const now = Date.now();
    const order = {
      id: `WO-NAIVE-${(this.naiveOrders.length + 1).toString().padStart(4, '0')}`,
      ...draft,
      submitter,
      createdAt: now,
    };
    this.naiveOrders.push(order);
    if (draft && draft.ticketKey) {
      this.naiveLatest.set(draft.ticketKey, { ...draft, at: now, by: submitter });
    }
    return order;
  }

  naiveStats(ticketKey) {
    const orders = ticketKey ? this.naiveOrders.filter((o) => o.ticketKey === ticketKey) : this.naiveOrders;
    return {
      orderCount: orders.length,
      latest: ticketKey ? this.naiveLatest.get(ticketKey) || null : null,
    };
  }

  // ---- 控制端点（县域运维/测试夹具）----
  controlStation({ stationId, repairOrderActive, stock }) {
    const st = this.stationsById.get(stationId);
    if (!st) return { ok: false, status: 404, code: 'STATION_NOT_FOUND' };
    if (typeof repairOrderActive === 'boolean') st.repairOrderActive = repairOrderActive;
    if (stock && typeof stock === 'object') {
      for (const [pid, qty] of Object.entries(stock)) {
        if (this.partsById.has(pid)) st.warehouse.stock[pid] = Math.max(0, Math.floor(Number(qty) || 0));
      }
    }
    return { ok: true, station: this.publicStation(st) };
  }

  controlCounty({ repairOrderActive }) {
    if (typeof repairOrderActive === 'boolean') this.countyRepairOrderActive = repairOrderActive;
    return { ok: true, countyRepairOrderActive: this.countyRepairOrderActive };
  }

  publicStation(st) {
    return {
      id: st.id,
      name: st.name,
      substationId: st.substationId,
      town: st.town,
      transformer: st.transformer,
      repairOrderActive: st.repairOrderActive,
      warehouse: { id: st.warehouse.id, name: st.warehouse.name },
      neighbors: st.neighbors,
    };
  }

  getStationView(stationId) {
    const st = this.stationsById.get(stationId);
    if (!st) return null;
    return {
      ...this.publicStation(st),
      neighborsInfo: st.neighbors.map((id) => {
        const n = this.stationsById.get(id);
        return { id: n.id, name: n.name, repairOrderActive: n.repairOrderActive };
      }),
    };
  }

  stockOf(stationId, partId) {
    const st = this.stationsById.get(stationId);
    return st ? st.warehouse.stock[partId] || 0 : null;
  }
}
