import { compareHlc } from './hlc.js';

// 操作（op）是对工单的最小原子改动，永久追加、幂等重放。
//  - kind='field'：标量字段的整体替换（如题干所述“改台区和紧急级别”）
//  - kind='part' ：备件领用行的增/改/删（qty=0 或 deleted=true 视为删除）
// 每个 op 带全局单调 HLC + 唯一 opId；服务端与本地归约器都按 HLC 做字段级 LWW，
// 因此“先改台区、后改级别、再补备件、又删备件”这类多步操作，无论网络如何乱序到达，
// 终态都严格按因果先后收敛。

let counter = 0;

export function makeOpId(nodeId) {
  counter += 1;
  const rnd = Math.floor(Math.random() * 1e9).toString(36);
  return `${nodeId}-${Date.now().toString(36)}-${counter.toString(36)}-${rnd}`;
}

export function fieldOp(nodeId, ticketKey, field, value, hlc) {
  return {
    opId: makeOpId(nodeId),
    ticketKey,
    kind: 'field',
    field,
    value,
    hlc,
    node: nodeId,
    createdAt: Date.now(),
  };
}

export function partOp(nodeId, ticketKey, partId, qty, hlc, deleted = false) {
  const q = Math.max(0, Math.floor(Number(qty) || 0));
  return {
    opId: makeOpId(nodeId),
    ticketKey,
    kind: 'part',
    partId,
    qty: q,
    deleted: deleted || q === 0,
    hlc,
    node: nodeId,
    createdAt: Date.now(),
  };
}

// 本地归约：把待发操作叠加到“服务端已确认快照”之上，得到当前页面的即时视图。
// 语义与服务端 merge 完全一致（HLC 字段级 LWW）。
export function reduceLocal(snapshot, ops) {
  const base = snapshot || { ticketKey: '', version: 0, fields: {}, parts: [] };
  const fields = { ...(base.fields || {}) };
  const parts = {};
  for (const p of Array.isArray(base.parts) ? base.parts : []) {
    parts[p.partId] = { qty: p.qty, deleted: false, hlc: '' };
  }
  // parts 快照不带 HLC；这里用一个极低基线，确保任何真实 op 都能覆盖它。
  const LOW = '0000000000000:00000:000';

  const sorted = ops.slice().sort((a, b) => {
    const c = compareHlc(a.hlc || '', b.hlc || '');
    return c !== 0 ? c : String(a.opId).localeCompare(String(b.opId));
  });
  for (const op of sorted) {
    if (op.kind === 'field') {
      fields[op.field] = op.value;
    } else if (op.kind === 'part') {
      const prev = parts[op.partId];
      if (!prev || compareHlc(op.hlc, prev.hlc) > 0 || prev.hlc === '') {
        parts[op.partId] = { qty: op.deleted ? 0 : op.qty, deleted: !!op.deleted, hlc: op.hlc };
      }
    }
  }
  const partList = Object.entries(parts)
    .filter(([, p]) => !p.deleted && p.qty > 0)
    .map(([partId, p]) => ({ partId, qty: p.qty }))
    .sort((a, b) => (a.partId < b.partId ? -1 : 1));
  return {
    ...base,
    fields,
    parts: partList,
    // 本地视图的 version 以服务端快照为基线；待发操作尚未落盘，不谎报版本。
    version: base.version || 0,
    localPending: ops.length,
  };
}

// 判断工单是否达到“可定版”条件（与服务端 valid 判定一致）
const URG = new Set(['low', 'normal', 'high', 'critical']);
export function isFinalizable(view) {
  return Boolean(
    view &&
      view.fields &&
      view.fields.stationId &&
      URG.has(view.fields.urgency) &&
      Array.isArray(view.parts) &&
      view.parts.length > 0
  );
}
