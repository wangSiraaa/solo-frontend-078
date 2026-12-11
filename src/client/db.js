// 浏览器端持久化：IndexedDB 作为双页签共享的“待发操作日志”。
// 同一浏览器上下文内，两个页签共享同一 origin 的 IndexedDB，
// 因此左页签的修改与右页签的领料操作天然汇入同一队列；
// 刷新/关闭任一页签都不会丢，因为数据落在磁盘型存储而非页面内存。
//
// 关键点：
//  - ops 只存“待发”操作；成功补传后立即删除（同步完结即清空待发队列）。
//  - meta 里维护全局 lastHlc，通过 IDB readwrite 事务的串行化，保证跨页签
//    HLC 严格单调递增 —— 这是“多步增删改按因果先后收敛”的基础。
//  - snapshots 缓存服务端已确认的权威快照，供离线时本地叠加待发操作渲染。

const DB_NAME = 'county-repair-console';
const DB_VERSION = 1;

export class DraftDB {
  constructor() {
    this.db = null;
  }

  async open() {
    if (this.db) return this.db;
    this.db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('ops')) {
          const ops = db.createObjectStore('ops', { keyPath: 'opId' });
          ops.createIndex('ticketKey', 'ticketKey', { unique: false });
          ops.createIndex('hlc', 'hlc', { unique: false });
        }
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('snapshots')) {
          db.createObjectStore('snapshots', { keyPath: 'ticketKey' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this.db;
  }

  _tx(stores, mode) {
    return this.db.transaction(stores, mode);
  }

  _req(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async _getMeta(key) {
    const tx = this._tx(['meta'], 'readonly');
    const r = await this._req(tx.objectStore('meta').get(key));
    return r ? r.value : undefined;
  }

  // 原子地分配下一个 HLC（跨页签串行）
  async nextHlc(makeHlc) {
    return new Promise((resolve, reject) => {
      const tx = this._tx(['meta'], 'readwrite');
      const store = tx.objectStore('meta');
      const get = store.get('lastHlc');
      let out;
      get.onsuccess = () => {
        const last = get.result ? get.result.value : null;
        out = makeHlc(last);
        store.put({ key: 'lastHlc', value: out });
      };
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => reject(tx.error);
    });
  }

  async addOp(op) {
    return new Promise((resolve, reject) => {
      const tx = this._tx(['ops'], 'readwrite');
      tx.objectStore('ops').put(op);
      tx.oncomplete = () => resolve(op);
      tx.onerror = () => reject(tx.error);
    });
  }

  async addOps(ops) {
    if (!ops.length) return;
    return new Promise((resolve, reject) => {
      const tx = this._tx(['ops'], 'readwrite');
      const store = tx.objectStore('ops');
      for (const op of ops) store.put(op);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async pendingOps(ticketKey) {
    return new Promise((resolve, reject) => {
      const tx = this._tx(['ops'], 'readonly');
      const store = tx.objectStore('ops');
      const req = ticketKey
        ? store.index('ticketKey').getAll(ticketKey)
        : store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async pendingCount(ticketKey) {
    const ops = await this.pendingOps(ticketKey);
    return ops.length;
  }

  async deleteOps(opIds) {
    if (!opIds.length) return;
    return new Promise((resolve, reject) => {
      const tx = this._tx(['ops'], 'readwrite');
      const store = tx.objectStore('ops');
      for (const id of opIds) store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async distinctTicketKeys() {
    const ops = await this.pendingOps();
    return [...new Set(ops.map((o) => o.ticketKey))];
  }

  async getSnapshot(ticketKey) {
    const tx = this._tx(['snapshots'], 'readonly');
    const r = await this._req(tx.objectStore('snapshots').get(ticketKey));
    return r || null;
  }

  async putSnapshot(snapshot) {
    if (!snapshot || !snapshot.ticketKey) return;
    return new Promise((resolve, reject) => {
      const tx = this._tx(['snapshots'], 'readwrite');
      tx.objectStore('snapshots').put(snapshot);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async clearSnapshots() {
    return new Promise((resolve, reject) => {
      const tx = this._tx(['snapshots'], 'readwrite');
      tx.objectStore('snapshots').clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async clearAll() {
    return new Promise((resolve, reject) => {
      const tx = this._tx(['ops', 'snapshots'], 'readwrite');
      tx.objectStore('ops').clear();
      tx.objectStore('snapshots').clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
}
