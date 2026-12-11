import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSeed } from '../src/server/seed.js';
import { Store } from '../src/server/store.js';

// 纯服务端语义测试（零依赖）。聚焦：
//  - 双页并发补传只落一笔（确定性工单号 + opId 去重）
//  - 多步增删改按 HLC 因果收敛、旧稿不覆盖新稿
//  - 物资领用的四项裁定 + 既往领料单锁死

function seedStore() {
  return new Store(buildSeed());
}

function field(opId, f, value, hlc, node = 'n') {
  return { opId, kind: 'field', field: f, value, hlc, node };
}
function part(opId, partId, qty, hlc, node = 'n', deleted = false) {
  return { opId, kind: 'part', partId, qty, deleted, hlc, node };
}

test('并发补传同一 ticketKey 只落一笔工单（幂等工单号）', () => {
  const store = seedStore();
  const st = store.seed.stations[0].id;
  const key = 'T-CONCURRENT';
  const leftOps = [field('L1', 'stationId', st, '0000000002000:00000:left')];
  const rightOps = [part('R1', store.seed.insulatorId, 2, '0000000002001:00000:rght')];
  // 两页各自并发重投两次
  store.merge(key, leftOps, 'left');
  store.merge(key, rightOps, 'right');
  store.merge(key, leftOps, 'left');
  store.merge(key, rightOps, 'right');
  const all = store.listTickets();
  assert.equal(all.length, 1, '同票只应有一笔');
  const doc = store.getTicket(key);
  assert.equal(doc.version, 2, '两批新操作各升一版');
  const v = store.view(doc);
  assert.equal(v.fields.stationId, st);
  assert.equal(v.parts.length, 1);
  // 工单号确定性：同 ticketKey 无论谁发都同号
  assert.equal(doc.orderId, store.getTicket(key).orderId);
});

test('多步增删改按因果顺序收敛，乱序到达亦然', () => {
  const store = seedStore();
  const st = store.seed.stations[0].id;
  const key = 'T-SEQ';
  // 因果序列：改台区 → 改级别 → 加P1(2) → 改P1(5) → 加P2 → 删P2
  const seq = [
    field('a', 'stationId', st, '0000000003000:00000:x'),
    field('b', 'urgency', 'high', '0000000003001:00000:x'),
    part('c', 'P-050', 2, '0000000003002:00000:x'),
    part('d', 'P-050', 5, '0000000003003:00000:x'),
    part('e', 'P-051', 1, '0000000003004:00000:x'),
    part('f', 'P-051', 0, '0000000003005:00000:x', 'x', true),
  ];
  // 故意乱序分批投递
  store.merge(key, [seq[3], seq[0], seq[5]], 'p1');
  store.merge(key, [seq[1], seq[4]], 'p2');
  store.merge(key, [seq[2]], 'p1');
  const v = store.view(store.getTicket(key));
  assert.equal(v.fields.stationId, st);
  assert.equal(v.fields.urgency, 'high');
  assert.deepEqual(v.parts, [{ partId: 'P-050', qty: 5 }]);
  assert.equal(v.valid, true);
});

test('旧稿后至不倒灌：较小 HLC 的旧操作无法覆盖新值', () => {
  const store = seedStore();
  const key = 'T-OVERWRITE';
  // 右页新稿（较大 HLC）先到
  store.merge(key, [field('new', 'stationId', 'ST-002', '0000000004005:00000:rght')], 'right');
  // 左页旧稿（较小 HLC）后到
  const r = store.merge(key, [field('old', 'stationId', 'ST-001', '0000000004001:00000:left')], 'left');
  const v = store.view(store.getTicket(key));
  assert.equal(v.fields.stationId, 'ST-002', '新稿应胜出');
  assert.equal(r.applied, 0, '旧操作被安全丢弃');
});

test('opId 去重：同一操作重投不重复升版', () => {
  const store = seedStore();
  const key = 'T-DEDUP';
  const ops = [field('z1', 'urgency', 'critical', '0000000005000:00000:z')];
  store.merge(key, ops, 'z');
  const v1 = store.getTicket(key).version;
  const r = store.merge(key, ops, 'z');
  assert.equal(store.getTicket(key).version, v1);
  assert.equal(r.deduped, 1);
});

// ---- 物资领用裁定 ----

function makeValidTicket(store, key, stationId, partsList) {
  const st = stationId;
  const ops = [
    field(key + '-s', 'stationId', st, '0000000006000:00000:t'),
    field(key + '-u', 'urgency', 'high', '0000000006001:00000:t'),
    ...partsList.map((p, i) => part(key + '-p' + i, p.partId, p.qty, `00000000060${10 + i}:00000:t`)),
  ];
  store.merge(key, ops, 't');
  return store.getTicket(key);
}

test('领料：定版后按版本正常出库，版本递增后可按新版再开', () => {
  const store = seedStore();
  const stId = store.seed.stations[1].id; // 自身有货的台区
  const ins = store.seed.insulatorId;
  // 确保该台区自身库存充足
  store.controlStation({ stationId: stId, repairOrderActive: true, stock: { [ins]: 10 } });
  const doc = makeValidTicket(store, 'T-REQ-1', stId, [{ partId: ins, qty: 2 }]);
  const v1 = doc.version;

  const r1 = store.createRequisition({ ticketKey: 'T-REQ-1', version: v1, requester: '物资端' });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(r1.requisition.version, v1);
  assert.equal(r1.requisition.sourceStationId, stId);

  // 修订升版
  store.merge('T-REQ-1', [part('T-REQ-1-m', ins, 3, '0000000007000:00000:t')], 't');
  const doc2 = store.getTicket('T-REQ-1');
  assert.ok(doc2.version > v1, '修订应升版');
  const r2 = store.createRequisition({ ticketKey: 'T-REQ-1', version: doc2.version, requester: '物资端' });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(r2.requisition.version, doc2.version);
  assert.notEqual(r2.requisition.id, r1.requisition.id, '新版应生成新领料单');
});

test('领料：既往首单锁死不可改（重复/升版均不改动首单）', () => {
  const store = seedStore();
  const stId = store.seed.stations[1].id;
  const ins = store.seed.insulatorId;
  store.controlStation({ stationId: stId, repairOrderActive: true, stock: { [ins]: 20 } });
  const doc = makeValidTicket(store, 'T-REQ-LOCK', stId, [{ partId: ins, qty: 1 }]);
  const r1 = store.createRequisition({ ticketKey: 'T-REQ-LOCK', version: doc.version });
  const snapshot = JSON.stringify(r1.requisition);

  // 同版本重开 → 幂等命中，返回同一单，不产生新单
  const dup = store.createRequisition({ ticketKey: 'T-REQ-LOCK', version: doc.version });
  assert.equal(dup.ok, true);
  assert.equal(dup.idempotent, true);
  assert.equal(dup.requisition.id, r1.requisition.id);

  // 升版后再开，首单保持字节级不变
  store.merge('T-REQ-LOCK', [part('lock-m', ins, 2, '0000000008000:00000:t')], 't');
  const doc2 = store.getTicket('T-REQ-LOCK');
  store.createRequisition({ ticketKey: 'T-REQ-LOCK', version: doc2.version });
  const reread = store.requisitions.get(r1.requisition.id);
  assert.equal(JSON.stringify(reread), snapshot, '首单必须锁死不变');
});

test('领料：迟读旧状态（版本过期）被拒', () => {
  const store = seedStore();
  const stId = store.seed.stations[1].id;
  const ins = store.seed.insulatorId;
  store.controlStation({ stationId: stId, repairOrderActive: true, stock: { [ins]: 20 } });
  const doc = makeValidTicket(store, 'T-STALE', stId, [{ partId: ins, qty: 1 }]);
  const oldV = doc.version;
  store.merge('T-STALE', [part('stale-m', ins, 2, '0000000009000:00000:t')], 't');
  const r = store.createRequisition({ ticketKey: 'T-STALE', version: oldV });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'STALE_VERSION');
  assert.equal(r.currentVersion, store.getTicket('T-STALE').version);
});

test('领料：县域/台区抢修令关停立拒', () => {
  const store = seedStore();
  const stId = store.seed.stations[1].id;
  const ins = store.seed.insulatorId;
  store.controlStation({ stationId: stId, repairOrderActive: false, stock: { [ins]: 50 } });
  const doc = makeValidTicket(store, 'T-ORD-OFF', stId, [{ partId: ins, qty: 1 }]);
  // 关闭所有邻近台区，确保无调拨来源
  for (const nid of store.stationsById.get(stId).neighbors) {
    store.controlStation({ stationId: nid, repairOrderActive: false });
  }
  const r = store.createRequisition({ ticketKey: 'T-ORD-OFF', version: doc.version });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'REPAIR_ORDER_INACTIVE');

  // 县域总闸关闭
  store.controlCounty({ repairOrderActive: false });
  const r2 = store.createRequisition({ ticketKey: 'T-ORD-OFF', version: doc.version });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'COUNTY_REPAIR_ORDER_INACTIVE');
});

test('领料：邻近抢修令有效且备件够用时正常调拨出库', () => {
  const store = seedStore();
  const st0 = store.seed.stations[0]; // 自身绝缘子/熔断器库存为 0
  const ins = store.seed.insulatorId;
  // 确认自身为 0，邻近有货
  store.controlStation({ stationId: st0.id, repairOrderActive: true, stock: { [ins]: 0 } });
  const neighbor = st0.neighbors[0];
  store.controlStation({ stationId: neighbor, repairOrderActive: true, stock: { [ins]: 9 } });
  const doc = makeValidTicket(store, 'T-NEIGHBOR', st0.id, [{ partId: ins, qty: 1 }]);
  const r = store.createRequisition({ ticketKey: 'T-NEIGHBOR', version: doc.version });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.requisition.sourceStationId, neighbor, '应从邻近台区出库');
});

test('领料：分库库存清零且邻近不足以调拨时立拒', () => {
  const store = seedStore();
  const st0 = store.seed.stations[0];
  const ins = store.seed.insulatorId;
  store.controlStation({ stationId: st0.id, repairOrderActive: true, stock: { [ins]: 0 } });
  for (const nid of st0.neighbors) {
    store.controlStation({ stationId: nid, repairOrderActive: true, stock: { [ins]: 0 } });
  }
  const doc = makeValidTicket(store, 'T-ZERO', st0.id, [{ partId: ins, qty: 1 }]);
  const r = store.createRequisition({ ticketKey: 'T-ZERO', version: doc.version });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'STOCK_EMPTY');

  // 安全库存不足（有货但跌穿安全线）
  store.controlStation({ stationId: st0.id, stock: { [ins]: 2 } });
  // 手动把安全线抬高
  store.stationsById.get(st0.id).warehouse.safetyStock[ins] = 5;
  const r2 = store.createRequisition({ ticketKey: 'T-ZERO', version: doc.version });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'STOCK_INSUFFICIENT');
});

test('未定版工单不能开领料单', () => {
  const store = seedStore();
  store.merge('T-INCOMPLETE', [field('i1', 'stationId', 'ST-001', '000000000a000:00000:t')], 't');
  const doc = store.getTicket('T-INCOMPLETE');
  const r = store.createRequisition({ ticketKey: 'T-INCOMPLETE', version: doc.version });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'TICKET_NOT_FINALIZED');
});
