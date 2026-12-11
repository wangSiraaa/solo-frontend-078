import { DraftDB } from './db.js';
import { SyncEngine } from './sync-engine.js';
import { tickHlc, compareHlc } from '../shared/hlc.js';
import { fieldOp, partOp, reduceLocal, isFinalizable } from '../shared/ops.js';
import { api } from './api.js';

// 单个工单在前端的门面：统一封装“本地操作追加 + 待发队列 + 权威快照 + 同步引擎”。
// 两个页签若打开同一 ticketKey，就在同一 IndexedDB 队列上协作。

function uid(prefix) {
  const r = Math.floor(Math.random() * 1e9).toString(36);
  return `${prefix}-${Date.now().toString(36)}-${r}`;
}

export class TicketSession {
  constructor({ ticketKey, strategy = 'leader', nodeId, hooks = {} }) {
    this.ticketKey = ticketKey;
    this.nodeId = nodeId || uid('page');
    this.db = new DraftDB();
    this.sync = null;
    this.strategy = strategy;
    this.hooks = hooks;
    this.snapshot = null;
    this.localView = null;
  }

  async init() {
    await this.db.open();
    // 载入服务端已确认快照（离线时可能不存在）
    const cached = await this.db.getSnapshot(this.ticketKey);
    if (cached) this.snapshot = cached;
    else {
      try {
        const r = await api.ticket(this.ticketKey, { clientId: this.nodeId });
        if (r && r.order) {
          this.snapshot = r.order;
          await this.db.putSnapshot(r.order);
        }
      } catch {
        /* 离线或不存在：忽略 */
      }
    }
    this.sync = new SyncEngine({
      db: this.db,
      nodeId: this.nodeId,
      ticketKey: this.ticketKey,
      strategy: this.strategy,
      hooks: {
        onChange: (info) => this._onSyncChange(info),
        onStatus: (st) => this.hooks.onStatus && this.hooks.onStatus(st),
        onLog: (e) => this.hooks.onLog && this.hooks.onLog(e),
      },
    });
    await this.refresh();
    return this;
  }

  async _onSyncChange(info) {
    if (info.reason === 'drained' || info.reason === 'peer-drained') {
      // 重载权威快照
      const cached = await this.db.getSnapshot(this.ticketKey);
      if (cached) this.snapshot = cached;
      try {
        const r = await api.ticket(this.ticketKey, { clientId: this.nodeId });
        if (r && r.order) {
          this.snapshot = r.order;
          await this.db.putSnapshot(r.order);
        }
      } catch {
        /* 忽略，用缓存 */
      }
    }
    await this.refresh();
  }
  // 刷新本地叠加视图：以 IndexedDB 中的共享待发队列为准（两页签见同一份队列）
  async refresh() {
    const pending = await this.db.pendingOps(this.ticketKey);
    this.localView = reduceLocal(this.snapshot, pending);
    this.localView.ticketKey = this.ticketKey;
    this.pendingCount = pending.length;
    if (this.hooks.onView) this.hooks.onView(this.localView, { pending: this.pendingCount });
    return this.localView;
  }

  // 追加字段修改（先落 IndexedDB 立即持久化，再本地刷新并后台补传）
  async setField(field, value) {
    const hlc = await this.db.nextHlc((last) => tickHlc(last, this.nodeId));
    const op = fieldOp(this.nodeId, this.ticketKey, field, value, hlc);
    await this.db.addOp(op);
    await this.refresh();
    this.sync.broadcastOpsChanged();
    this.sync.requestDrain('field');
    return op;
  }

  // 追加备件领用行
  async setPart(partId, qty, deleted = false) {
    const hlc = await this.db.nextHlc((last) => tickHlc(last, this.nodeId));
    const op = partOp(this.nodeId, this.ticketKey, partId, qty, hlc, deleted);
    await this.db.addOp(op);
    await this.refresh();
    this.sync.broadcastOpsChanged();
    this.sync.requestDrain('part');
    return op;
  }

  async removePart(partId) {
    return this.setPart(partId, 0, true);
  }

  async finalizable() {
    await this.refresh();
    return isFinalizable(this.localView);
  }

  async pendingCountNow() {
    return this.db.pendingCount(this.ticketKey);
  }

  async forceSync() {
    return this.sync.drainNow();
  }

  destroy() {
    if (this.sync) this.sync.destroy();
  }
}
