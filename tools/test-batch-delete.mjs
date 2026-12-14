/**
 * 批量删除测试（mock IndexedDB，实际运行 db.removeMany）
 * 运行：node tools/test-batch-delete.mjs
 * 重点：这是不可撤销操作，必须验证「单个 readwrite 事务 + id 去重 + 空输入不建事务」，
 *       以及 service worker / 管理台 / 协议三处接线是否真的连上（防止只改了 UI 没改后端）。
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0;
const check = (name, fn) => { fn(); console.log('  PASS  ' + name); pass++; };

// ---- 极简 IndexedDB 桩：只记录事务与 delete 调用 ----
const state = { openCalls: 0, txCount: 0, modes: [], deletes: [], puts: [] };
const store = {
  delete(id) { state.deletes.push(id); }, // 不返回 request：模拟 delete 后立即由事务提交
  put(v) { state.puts.push(v); }
};
function makeDb() {
  return {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => ({ createIndex() {} }),
    transaction(name, mode) {
      state.txCount++;
      state.modes.push(mode);
      const tx = { oncomplete: null, onerror: null, onabort: null, objectStore: () => store };
      // run() 会先同步执行 fn(store)，再挂 oncomplete；微任务刚好在之后触发
      queueMicrotask(() => { if (tx.oncomplete) tx.oncomplete(); });
      return tx;
    }
  };
}
globalThis.indexedDB = {
  open() {
    state.openCalls++;
    const req = { result: makeDb(), onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
    queueMicrotask(() => { if (req.onsuccess) req.onsuccess(); });
    return req;
  }
};

const dbUrl = pathToFileURL(path.join(root, 'src/background/db.js')).href;
const db = await import(dbUrl);

console.log('\n[1/3] removeMany：单事务、去重、返回条数');
{
  const n = await db.removeMany(['a', 'b', 'a', '', null, undefined, 'b']);
  check('返回去重后的条数 2', () => assert.equal(n, 2));
  check('只开了 1 个事务（不是每 id 一个）', () => assert.equal(state.txCount, 1));
  check('事务模式为 readwrite', () => assert.deepEqual(state.modes, ['readwrite']));
  check('delete 只收到去重且非空的 id', () => assert.deepEqual(state.deletes, ['a', 'b']));
  check('DB 只打开一次（模块级复用）', () => assert.equal(state.openCalls, 1));
}

console.log('\n[2/3] 空输入 / 后续调用 / 单条删除兼容');
{
  const txBefore = state.txCount;
  const n0 = await db.removeMany([]);
  check('空数组返回 0 且不建事务', () => {
    assert.equal(n0, 0);
    assert.equal(state.txCount, txBefore);
  });
  const n1 = await db.removeMany(null);
  check('非数组返回 0 且不建事务', () => {
    assert.equal(n1, 0);
    assert.equal(state.txCount, txBefore);
  });
  const n2 = await db.removeMany(['c']);
  check('后续调用各用 1 个事务', () => {
    assert.equal(n2, 1);
    assert.equal(state.txCount, txBefore + 1);
    assert.deepEqual(state.deletes, ['a', 'b', 'c']);
  });
  await db.remove('single');
  check('单条 remove 仍走 1 个事务（旧功能未受影响）', () => {
    assert.equal(state.txCount, txBefore + 2);
    assert.ok(state.deletes.includes('single'));
  });
}

console.log('\n[3/3] 三处接线完整性（静态校验，防止只改 UI 没改后端）');
{
  const proto = read('src/shared/protocol.js');
  const sw = read('src/background/service-worker.js');
  const dash = read('src/dashboard/dashboard.js');
  const html = read('src/dashboard/index.html');

  check('协议定义了 ENTRY_DELETE_BATCH', () =>
    assert.ok(proto.includes("ENTRY_DELETE_BATCH: 'DYKB:ENTRY_DELETE_BATCH'")));
  check('SW 有批量删除路由', () => assert.ok(/case MSG\.ENTRY_DELETE_BATCH:/.test(sw)));
  check('SW 调用 db.removeMany(msg.ids) 并刷新角标', () => {
    const seg = sw.split('case MSG.ENTRY_DELETE_BATCH:')[1].split('case MSG.')[0];
    assert.ok(seg.includes('db.removeMany(msg.ids)'));
    assert.ok(seg.includes('refreshBadge()'));
  });
  check('管理台发送 ids 数组', () =>
    assert.ok(dash.includes('send(MSG.ENTRY_DELETE_BATCH, { ids })')));
  check('删除前二次确认并提示不可撤销 / 备份', () => {
    const seg = dash.split("$('btnBulkDelete').onclick")[1].split('// ---- 时间分级')[0];
    assert.ok(seg.includes('confirm('));
    assert.ok(seg.includes('不可撤销'));
    assert.ok(seg.includes('导出 JSON'));
  });
  check('删除按钮初始为 disabled', () =>
    assert.ok(/id="btnBulkDelete"[^>]*disabled/.test(html)));
  check('管理台引用了时间分级纯函数', () =>
    assert.ok(dash.includes("from '../shared/time.js'")));
}

console.log('\n' + (pass ? `✓ ${pass} 项批量删除测试通过` : '✗ 无测试通过'));
