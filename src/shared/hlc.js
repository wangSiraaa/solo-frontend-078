// 混合逻辑时钟（Hybrid Logical Clock）
// 目标：跨双页签共享 IndexedDB 队列时，为每次“追加操作”分配严格单调递增的 HLC，
// 从而让服务端按 (physical, counter, node) 三元组做字段级最后写入者胜出（LWW），
// 保证“多步增删改严格依照因果先后收敛”，且旧稿无法覆盖新稿。
//
// HLC 字符串定宽，可直接字典序比较：
//   ppppppppppppp:ccccc:nnnn   —— 13 位物理毫秒 + 5 位计数器 + 节点短标识
// 物理毫秒在可预见的未来不超过 13 位（约公元 2286 年）。

export const HLC_PHYS_WIDTH = 13;
export const HLC_CNT_WIDTH = 5;

function pad(n, w) {
  return String(n).padStart(w, '0');
}

export function formatHlc(p, c, node) {
  return `${pad(p, HLC_PHYS_WIDTH)}:${pad(c, HLC_CNT_WIDTH)}:${node}`;
}

export function parseHlc(str) {
  if (typeof str !== 'string') return null;
  const first = str.indexOf(':');
  const second = str.indexOf(':', first + 1);
  if (first < 0 || second < 0) return null;
  const p = Number(str.slice(0, first));
  const c = Number(str.slice(first + 1, second));
  const node = str.slice(second + 1);
  if (!Number.isFinite(p) || !Number.isFinite(c)) return null;
  return { p, c, node };
}

export function compareHlc(a, b) {
  if (a === b) return 0;
  const pa = parseHlc(a);
  const pb = parseHlc(b);
  if (!pa && !pb) return a < b ? -1 : 1;
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.p !== pb.p) return pa.p < pb.p ? -1 : 1;
  if (pa.c !== pb.c) return pa.c < pb.c ? -1 : 1;
  if (pa.node === pb.node) return 0;
  return pa.node < pb.node ? -1 : 1;
}

// 生成下一个 HLC。lastHlc 可为 null/空。now 允许注入以便测试。
export function tickHlc(lastHlc, node, now = Date.now()) {
  const last = parseHlc(lastHlc) || { p: 0, c: 0 };
  let p;
  let c;
  if (now > last.p) {
    p = now;
    c = 0;
  } else {
    p = last.p;
    c = last.c + 1;
  }
  return formatHlc(p, c, node);
}
