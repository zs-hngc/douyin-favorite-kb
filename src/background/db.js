/**
 * 扩展源 IndexedDB 存储层
 * ---------------------------------------------------------------------------
 * 数据落在 chrome-extension://<id> 源下：站点脚本读不到，清理站点数据不会丢。
 * 主键用 id（douyin_<videoId>），重复收藏幂等 upsert，保留首次收藏时间。
 * 用户手动补全（userEdits / tags）在重新采集时不会被覆盖。
 */
import { DB_NAME, DB_VERSION, STORE_ENTRIES } from '../shared/protocol.js';

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_ENTRIES)) {
        const store = db.createObjectStore(STORE_ENTRIES, { keyPath: 'id' });
        store.createIndex('favoriteAt', 'firstFavoriteAt', { unique: false });
        store.createIndex('author', 'fields.author.value', { unique: false });
        store.createIndex('tags', 'tags', { unique: false, multiEntry: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB 升级被其他标签页阻塞'));
  });
  return dbPromise;
}

function run(storeName, mode, fn) {
  return openDB().then(db => new Promise((resolve, reject) => {
    let out;
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    try {
      const req = fn(store);
      if (req && typeof req.onsuccess !== 'undefined') {
        req.onsuccess = () => { out = req.result; };
        req.onerror = () => reject(req.error);
      }
    } catch (e) {
      reject(e);
      return;
    }
    tx.oncomplete = () => resolve(out);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('事务被中止'));
  }));
}

export async function get(id) {
  return (await run(STORE_ENTRIES, 'readonly', s => s.get(id))) || null;
}

export async function list() {
  const rows = await run(STORE_ENTRIES, 'readonly', s => s.getAll());
  return (rows || []).sort((a, b) =>
    String(b.firstFavoriteAt || '').localeCompare(String(a.firstFavoriteAt || '')));
}

export async function count() {
  return (await run(STORE_ENTRIES, 'readonly', s => s.count())) || 0;
}

export async function upsert(entry) {
  if (!entry || !entry.id) throw new Error('entry.id 缺失');
  const old = await get(entry.id);
  const now = new Date().toISOString();
  const hasUserEdits = old && old.userEdits &&
    Object.values(old.userEdits).some(v => v !== null && v !== undefined && v !== '');

  // 后处理结果（AI 整理 / 深度整理）不是「页面可见信息」：重新收藏同一视频时，
  // 新采集的 entry.knowledge 只有本地规则结果，若直接覆盖会丢掉用户花时间整理的内容。
  // 显式保留这几个字段；补充材料放在 userEdits 里，已被 hasUserEdits 逻辑一并保留。
  const keptKnowledge = {};
  if (old && old.knowledge) {
    for (const k of ['ai', 'aiError', 'aiErrorAt', 'deep', 'deepError', 'deepErrorAt']) {
      if (old.knowledge[k] !== undefined) keptKnowledge[k] = old.knowledge[k];
    }
  }

  const next = {
    ...entry,
    knowledge: { ...(entry.knowledge || {}), ...keptKnowledge },
    firstFavoriteAt: (old && old.firstFavoriteAt) || entry.firstFavoriteAt,
    createdAt: (old && old.createdAt) || entry.createdAt,
    lastSeenAt: now,
    updatedAt: now,
    tags: entry.tags && entry.tags.length ? entry.tags : ((old && old.tags) || []),
    userEdits: hasUserEdits ? old.userEdits :
      (entry.userEdits || { title: null, topics: null, notes: null, editedAt: null })
  };
  await run(STORE_ENTRIES, 'readwrite', s => s.put(next));
  return next;
}

export async function patch(id, changes) {
  const old = await get(id);
  if (!old) throw new Error('条目不存在: ' + id);
  const next = {
    ...old,
    ...changes,
    userEdits: { ...(old.userEdits || {}), ...(changes.userEdits || {}) },
    tags: Array.isArray(changes.tags) ? changes.tags : (old.tags || []),
    updatedAt: new Date().toISOString()
  };
  await run(STORE_ENTRIES, 'readwrite', s => s.put(next));
  return next;
}

export async function remove(id) {
  await run(STORE_ENTRIES, 'readwrite', s => s.delete(id));
}

/**
 * 批量删除：单个 readwrite 事务内删除全部 id。
 * ---------------------------------------------------------------------------
 * 逐条开事务会让 MV3 service worker 被反复唤醒，且中途失败会留下半删状态；
 * 一个事务要么全成要么全回滚。id 先去重，避免重复 delete 产生无谓请求。
 * 返回实际提交的 id 数（不是 IndexedDB 的受影响行数，deleted 不存在的键不算错）。
 */
export async function removeMany(ids) {
  const uniq = [...new Set((Array.isArray(ids) ? ids : []).filter(Boolean))];
  if (!uniq.length) return 0;
  await run(STORE_ENTRIES, 'readwrite', s => {
    for (const id of uniq) s.delete(id);
    // 不返回 request：run() 会在 tx.oncomplete 时 resolve，事务覆盖所有 delete
  });
  return uniq.length;
}

export async function clear() {
  await run(STORE_ENTRIES, 'readwrite', s => s.clear());
}

export async function importEntries(entries) {
  let n = 0;
  for (const e of (Array.isArray(entries) ? entries : [])) {
    if (e && e.id && e.schemaVersion === 1) {
      try { await upsert(e); n++; } catch (_) { /* 跳过损坏条目 */ }
    }
  }
  return n;
}

export async function stats() {
  const rows = await list();
  const tagCount = Object.create(null);
  let missingTotal = 0;
  let sumComplete = 0;
  rows.forEach(r => {
    (r.tags || []).forEach(t => { tagCount[t] = (tagCount[t] || 0) + 1; });
    const kn = r.knowledge || {};
    missingTotal += (kn.missingFields || []).length;
    sumComplete += kn.completeness || 0;
  });
  return {
    total: rows.length,
    avgCompleteness: rows.length ? Math.round(sumComplete / rows.length) : 0,
    totalMissingFields: missingTotal,
    tags: Object.entries(tagCount)
      .sort((a, b) => b[1] - a[1])
      .map(([name, c]) => ({ name, count: c }))
  };
}
