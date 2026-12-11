import { api } from './api.js';
import { tickHlc } from '../shared/hlc.js';

// 跨页签协同同步引擎。
//
// 设计权衡（题干要求“设计时要权衡收敛速度与并发损耗”）：
//   策略 A（leader，默认）：通过 Web Locks 选出单一“排空主控页”，由它串行排空
//     共享待发队列。优点：网络发包最少、服务端零并发碰撞；缺点：主控页卡顿/关闭时
//     接管会等待。我们用两点把代价压到最小：
//       - Web Locks 在页签关闭/崩溃时由浏览器自动释放，接管“突然关闭”几乎瞬时；
//       - 每个 HTTP 请求带超时，主控页“卡顿”时锁最多持有 requestTimeoutMs 即释放。
//   策略 B（optimistic）：双页各自乐观直发，靠服务端“确定性工单号 + opId 去重 +
//     HLC 字段级合并”三道幂等底线兜底。优点：首笔落盘最快、无选主停顿；
//     缺点：复连瞬间约一倍冗余请求与服务端重算。
//   混合：默认 A，但当主控长时间不可得（starvationTimeoutMs）时，本页降级为 B
//     直发一次，既守住“单笔落盘 + 顺序一致”，又避免主控卡死拖垮整体收敛。
//
// 无论 A/B，服务端都保证：同一 ticketKey 只落一笔合法工单，操作按 HLC 因果收敛。

const LOCK_NAME = 'county-repair-drain-lock';
const CHANNEL_NAME = 'county-repair-sync';

export class SyncEngine {
  constructor({ db, nodeId, ticketKey, strategy = 'leader', hooks = {} }) {
    this.db = db;
    this.nodeId = nodeId;
    this.ticketKey = ticketKey;
    this.strategy = strategy;
    this.hooks = hooks; // { onChange, onStatus, onLog }
    this.channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(CHANNEL_NAME) : null;
    this.online = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
    this.draining = false;
    this.timer = null;
    this.lastError = null;
    this.requestTimeoutMs = 4000;
    this.starvationTimeoutMs = 1200;
    this.quickRetries = 6;
    this._bind();
  }

  _log(kind, message, extra) {
    const entry = { at: Date.now(), node: this.nodeId, kind, message, ...(extra || {}) };
    if (this.hooks.onLog) this.hooks.onLog(entry);
  }

  _status(patch) {
    this.state = { ...(this.state || {}), ...patch, node: this.nodeId, strategy: this.strategy };
    if (this.hooks.onStatus) this.hooks.onStatus(this.state);
  }

  _bind() {
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        this.online = true;
        this._log('net', '网络恢复');
        this.requestDrain('online');
      });
      window.addEventListener('offline', () => {
        this.online = false;
        this._status({ online: false });
        this._log('net', '网络断开');
      });
      // 页面重新可见时尝试补传（切页回来）
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') this.requestDrain('visible');
      });
    }
    if (this.channel) {
      this.channel.onmessage = (ev) => {
        const msg = ev.data || {};
        if (msg.node === this.nodeId) return;
        if (msg.type === 'drained') {
          // 另一页已排空，刷新本地视图与队列状态
          this._log('sync', '收到他页排空通知');
          if (this._peerRecheck) {
            clearTimeout(this._peerRecheck);
            this._peerRecheck = null;
          }
          if (this._peerDone) {
            const d = this._peerDone;
            this._peerDone = null;
            d({ via: 'peer' });
          }
          if (this.hooks.onChange) this.hooks.onChange({ reason: 'peer-drained' });
        } else if (msg.type === 'ops-changed') {
          // 对页追加了共享队列操作 —— 立即刷新本地叠加视图，保持双页一致
          if (this.hooks.onChange) this.hooks.onChange({ reason: 'peer-ops' });
        } else if (msg.type === 'request-drain') {
          this.requestDrain('peer-request');
        }
      };
    }
    // 周期巡检：在线且有未发操作时，确保最终排空（即使事件遗漏）
    this.timer = setInterval(() => {
      if (this.online) this.requestDrain('tick');
    }, 900);
    this._status({ online: this.online, strategy: this.strategy, draining: false, pending: 0 });
  }

  broadcastAll() {
    if (this.channel) this.channel.postMessage({ type: 'request-drain', node: this.nodeId, at: Date.now() });
  }

  // 通知其它页：共享队列发生了变化
  broadcastOpsChanged() {
    if (this.channel) this.channel.postMessage({ type: 'ops-changed', node: this.nodeId, at: Date.now() });
  }

  async pendingOps() {
    return this.db.pendingOps(this.ticketKey);
  }

  // 追加一个已经分配好 HLC 的 op，并立即尝试补传
  async enqueue(op) {
    await this.db.addOp(op);
    if (this.hooks.onChange) this.hooks.onChange({ reason: 'op-added', op });
    this.broadcastOpsChanged();
    this.requestDrain('op-added');
  }

  async nextHlc() {
    return this.db.nextHlc((last) => tickHlc(last, this.nodeId));
  }

  // 统一入口：决定用锁选主排空，还是降级直发
  async requestDrain(reason = 'manual') {
    if (!this.online) {
      this._status({ online: false, pending: await this.db.pendingCount(this.ticketKey).catch(() => 0) });
      return { skipped: 'offline' };
    }
    if (this.draining) {
      // 正在排空时又有新操作到达：标记，待本轮结束后立即再排一次（不等到巡检 tick）
      this._rerunRequested = true;
      return { skipped: 'busy' };
    }
    const pending = await this.db.pendingCount(this.ticketKey);
    this._status({ pending });
    if (pending === 0) return { skipped: 'empty' };

    if (this.strategy === 'optimistic') {
      return this._optimisticDrain(reason);
    }
    return this._leaderDrain(reason);
  }

  // 策略 A：用 Web Locks 选主。
  async _leaderDrain(reason) {
    const locks = typeof navigator !== 'undefined' && navigator.locks;
    if (!locks) {
      // 环境无 Web Locks：退化为乐观直发（服务端幂等保底）
      return this._optimisticDrain(`${reason}:no-locks`);
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };

      locks
        .request(LOCK_NAME, { ifAvailable: true }, async (lock) => {
          if (settled) return;
          if (!lock) {
            // 他页持有主控锁：不重复发包。以短周期轮询重试获取锁：
            //  - 若主控在复连瞬间 fetch 失败并释放锁，本页可立即接手（快速收敛）；
            //  - 若主控进程消失（关页/崩溃），浏览器自动释放锁，本页即刻接管；
            //  - 仅在超过 starvationTimeoutMs 仍拿不到锁时，才降级乐观直发（饥饿兜底）。
            this._log('sync', '主控由他页持有，等待接管');
            this._status({ leader: false });
            const deadline = Date.now() + this.starvationTimeoutMs;
            const tryAcquire = async () => {
              if (settled) return;
              if (!this.online) return schedule(80);
              // 队列已被主控排空 → 完成
              const left = await this.db.pendingCount(this.ticketKey).catch(() => 0);
              if (left === 0) return done({ via: 'peer-drained' });
              const got = await new Promise((res) => {
                locks
                  .request(LOCK_NAME, { ifAvailable: true }, async (l) => {
                    if (!l) return res(false);
                    this._log('sync', '接管主控锁，开始排空', { reason });
                    this._status({ leader: true });
                    const result = await this._drainOnce(`leader-takeover:${reason}`);
                    done({ via: 'takeover', result });
                    res(true);
                  })
                  .catch(() => res(false));
              });
              if (got || settled) return;
              if (Date.now() >= deadline) {
                const stillLeft = await this.db.pendingCount(this.ticketKey).catch(() => 0);
                if (stillLeft > 0) {
                  this._log('sync', '主控长期未排空，降级为乐观直发（饥饿兜底）', { afterMs: this.starvationTimeoutMs });
                  await this._optimisticDrain(`${reason}:starvation`).catch(() => null);
                }
                return done({ via: 'peer' });
              }
              schedule(50);
            };
            const schedule = (ms) => {
              if (settled) return;
              this._peerRecheck = setTimeout(tryAcquire, ms);
            };
            // 若主控排空会广播 drained，届时 onmessage 调用 _peerDone 提前收尾
            this._peerDone = done;
            schedule(40);
            return;
          }
          this._log('sync', '获得排空锁，成为主控', { reason });
          this._status({ leader: true });
          const result = await this._drainOnce(`leader:${reason}`);
          done({ via: 'lock', result });
        })
        .catch((e) => {
          this._log('sync', '获取锁失败，退化为乐观直发', { error: String(e && e.message) });
          this._optimisticDrain(`${reason}:lock-error`).then(done, () => done({ skipped: 'error' }));
        });
    });
  }

  // 策略 B：直接乐观发送
  async _optimisticDrain(reason) {
    return { via: 'optimistic', result: await this._drainOnce(`optimistic:${reason}`) };
  }

  // 真正排空一次共享队列。仅删除本次成功送达的 opId，避免误删并发新增。
  // 对“瞬态网络错误”做有限次快速重试：复连瞬间 network 尚未就绪时，
  // 不应让主控立刻放弃、把代价推给饥饿兜底（那会拉长整体收敛）。
  async _drainOnce(reason, attempt = 1) {
    if (!this.online) return { skipped: 'offline' };
    if (this.draining) return { skipped: 'busy' };
    this.draining = true;
    this._status({ draining: true });
    const started = Date.now();
    try {
      const ops = await this.db.pendingOps(this.ticketKey);
      if (!ops.length) {
        this._status({ draining: false, pending: 0 });
        return { skipped: 'empty' };
      }
      const sentIds = ops.map((o) => o.opId);
      this._log('sync', `开始补传 ${ops.length} 条操作`, { reason, attempt });

      const controller = new AbortController();
      const to = setTimeout(() => controller.abort(), this.requestTimeoutMs);
      let resp;
      try {
        resp = await api.sync(
          { ticketKey: this.ticketKey, ops, clientId: this.nodeId },
          { signal: controller.signal, clientId: this.nodeId }
        );
      } finally {
        clearTimeout(to);
      }

      // 成功：持久化权威快照，删除本批 opId。
      if (resp && resp.order) {
        await this.db.putSnapshot({ ...resp.order, ticketKey: resp.order.ticketKey || this.ticketKey });
      }
      await this.db.deleteOps(sentIds);
      const remaining = await this.db.pendingCount(this.ticketKey);

      this._log('sync', `补传完成：服务端采纳 ${resp.applied}，去重 ${resp.deduped}，版本 v${resp.version}`, {
        remaining,
      });
      this.lastError = null;
      this._status({ draining: false, pending: remaining, version: resp.version, lastSuccessAt: Date.now() });
      if (this.channel) this.channel.postMessage({ type: 'drained', node: this.nodeId, at: Date.now() });
      if (this.hooks.onChange) this.hooks.onChange({ reason: 'drained', result: resp });
      return { applied: resp.applied, deduped: resp.deduped, version: resp.version, remaining, durationMs: Date.now() - started };
    } catch (e) {
      this.lastError = e;
      const isNet = e && (e.isNetwork || e.code === 'NETWORK' || e.name === 'AbortError');
      if (isNet) this.online = typeof navigator !== 'undefined' ? navigator.onLine !== false : this.online;
      // 瞬态网络错误：在短窗口内快速重试几次（复连瞬间网络未就绪是常见情形）。
      // 退避刻意压低总时长，确保主控能在饥饿兜底窗口内抢先成功。
      if (isNet && attempt < this.quickRetries) {
        this.draining = false;
        const delay = [0, 20, 40, 70, 110, 160, 220][attempt] ?? 250;
        await new Promise((r) => setTimeout(r, delay));
        this.online = true;
        return this._drainOnce(reason, attempt + 1);
      }
      this._log('sync', `补传失败（${isNet ? '网络' : e.code || '错误'}），队列保留`, { error: String(e && e.message) });
      this._status({ draining: false, lastError: String(e && e.message) });
      const pending = await this.db.pendingCount(this.ticketKey).catch(() => -1);
      this._status({ pending });
      return { error: String(e && e.message), pending, network: isNet };
    } finally {
      this.draining = false;
      if (this._rerunRequested) {
        this._rerunRequested = false;
        // 本轮排空期间有新操作到达：立即追加一轮（微任务，避免递归栈积压）
        setTimeout(() => {
          if (this.online) this.requestDrain('rerun');
        }, 0);
      }
    }
  }

  // 手动强制排空（测试用）：绕过周期延迟
  async drainNow() {
    return this.requestDrain('manual');
  }

  destroy() {
    if (this.timer) clearInterval(this.timer);
    if (this.channel) this.channel.close();
  }
}
