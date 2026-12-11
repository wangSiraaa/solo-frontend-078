// 稳定的短哈希：用于从逻辑草稿标识派生出确定性的合法工单号。
// 确定性意味着：无论哪个页签发、无论重试多少次，同一个 ticketKey 只对应一个工单 ID，
// 这是“并发仅落一笔”的第一道防线（幂等的命名）。
export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function ticketToOrderId(ticketKey) {
  const h = fnv1a(String(ticketKey));
  return `WO-${h.toString(36).padStart(7, '0').toUpperCase()}`;
}
