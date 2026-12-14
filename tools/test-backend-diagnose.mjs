/**
 * 后台诊断与能力握手测试（v2.2.1）
 * 运行：node tools/test-backend-diagnose.mjs
 * ---------------------------------------------------------------------------
 * 背景：用户实测「批量删除失败：未知错误」。根因是 MV3 的 service worker 未在
 * 扩展重载前更新，旧 SW 不认识 ENTRY_DELETE_BATCH 且静默不 reply；前台又把
 * undefined 吞成 { ok:false }，连 chrome.runtime.lastError 都没读。
 * 本测试同时验证：纯函数行为 + 源码接线（防止只改 UI 没改后台 / 前台）。
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0;
const check = (name, fn) => { fn(); console.log('  PASS  ' + name); pass++; };

const P = await import(pathToFileURL(path.join(root, 'src/shared/protocol.js')).href);

console.log('\n[1/4] normalizeReply：不再吞掉后台真实原因');
{
  const r1 = P.normalizeReply(undefined, { message: 'Could not establish connection.' });
  check('lastError 优先，返回可定位的中文提示', () => {
    assert.equal(r1.ok, false);
    assert.match(r1.error, /扩展后台通信失败/);
    assert.match(r1.error, /Could not establish connection/);
  });
  check('即使有 reply，lastError 存在也判失败', () =>
    assert.equal(P.normalizeReply({ ok: true, pong: true }, { message: '连接断开' }).ok, false));
  check('lastError 为字符串时也能 String 化', () =>
    assert.match(P.normalizeReply(undefined, 'boom').error, /boom/));
  const reply = { ok: true, entries: [1] };
  check('正常 reply 原样透传', () =>
    assert.strictEqual(P.normalizeReply(reply, undefined), reply));
  check('后台显式失败信息不被覆盖', () =>
    assert.strictEqual(P.normalizeReply({ ok: false, error: '条目不存在' }, undefined).error, '条目不存在'));
  const r4 = P.normalizeReply(undefined, undefined);
  check('后台不回复时给出可操作指引，而非「未知错误」', () => {
    assert.equal(r4.ok, false);
    assert.match(r4.error, /后台未返回响应/);
    assert.match(r4.error, /edge:\/\/extensions/);
    assert.match(r4.error, /重新加载/);
    assert.doesNotMatch(r4.error, /^未知错误$/);
  });
  check('reply=null 与 undefined 同样处理', () =>
    assert.match(P.normalizeReply(null, undefined).error, /后台未返回响应/));
  check('lastError 为 null 不误判', () =>
    assert.strictEqual(P.normalizeReply({ ok: true }, null).ok, true));
}

console.log('\n[2/4] pingReply / SW_CAPABILITIES：后台自报版本与能力');
{
  check('SW_CAPABILITIES 含批量删除且已冻结', () => {
    assert.ok(P.SW_CAPABILITIES.includes(P.MSG.ENTRY_DELETE_BATCH));
    assert.ok(Object.isFrozen(P.SW_CAPABILITIES));
  });
  check('v2.3.0 新增的两条深度整理能力也已登记', () => {
    assert.ok(P.SW_CAPABILITIES.includes(P.MSG.DEEP_ANALYZE));
    assert.ok(P.SW_CAPABILITIES.includes(P.MSG.DEEP_ANALYZE_BATCH));
  });
  const r = P.pingReply('2.2.1');
  check('PING 回复带 ok / pong / version', () => {
    assert.equal(r.ok, true);
    assert.equal(r.pong, true);
    assert.equal(r.version, '2.2.1');
  });
  check('PING 回复带 capabilities 副本', () => {
    assert.ok(Array.isArray(r.capabilities));
    assert.ok(r.capabilities.includes(P.MSG.ENTRY_DELETE_BATCH));
    assert.notStrictEqual(r.capabilities, P.SW_CAPABILITIES);
  });
  check('能力副本被篡改不影响常量', () => {
    r.capabilities.push('FAKE');
    assert.ok(!P.SW_CAPABILITIES.includes('FAKE'));
  });
  check('version 缺失时为 null', () => assert.equal(P.pingReply().version, null));
}

console.log('\n[3/4] backendCapable：区分新后台与旧后台');
{
  const fresh = P.pingReply('2.2.1');
  check('新后台识别批量删除能力', () =>
    assert.equal(P.backendCapable(fresh, P.MSG.ENTRY_DELETE_BATCH), true));
  check('旧后台（无 capabilities）判 false', () =>
    assert.equal(P.backendCapable({ ok: true, pong: true }, P.MSG.ENTRY_DELETE_BATCH), false));
  check('capabilities 非数组判 false', () =>
    assert.equal(P.backendCapable({ ok: true, capabilities: 'x' }, P.MSG.ENTRY_DELETE_BATCH), false));
  check('未登记的能力判 false', () =>
    assert.equal(P.backendCapable(fresh, 'DYKB:NOT_EXIST'), false));
  check('失败回复判 false', () =>
    assert.equal(P.backendCapable({ ok: false, capabilities: [P.MSG.ENTRY_DELETE_BATCH] },
      P.MSG.ENTRY_DELETE_BATCH), false));
  check('null / undefined 回复判 false', () => {
    assert.equal(P.backendCapable(null, P.MSG.ENTRY_DELETE_BATCH), false);
    assert.equal(P.backendCapable(undefined, P.MSG.ENTRY_DELETE_BATCH), false);
  });
  // 端到端语义：模拟「新前台 + 旧后台」的 PING，前台必须拦下批量删除
  check('旧后台 PING 会被拦下，不会发出批量删除消息', () =>
    assert.equal(P.backendCapable({ ok: true, pong: true, version: '2.1.0' },
      P.MSG.ENTRY_DELETE_BATCH), false));
}

console.log('\n[4/4] 源码接线：协议 / SW / 前台三处必须同时改到');
{
  const proto = read('src/shared/protocol.js');
  const sw = read('src/background/service-worker.js');
  const dash = read('src/dashboard/dashboard.js');
  const html = read('src/dashboard/index.html');
  check('protocol.js 导出四个新符号', () => {
    for (const s of ['SW_CAPABILITIES', 'pingReply', 'backendCapable', 'normalizeReply'])
      assert.match(proto, new RegExp('export (const|function) ' + s + '\\b'));
  });
  check('SW 引用了 pingReply 并报告运行时版本', () => {
    assert.match(sw, /import[^;]*pingReply[^;]*from '\.\.\/shared\/protocol\.js'/);
    assert.match(sw, /pingReply\(chrome\.runtime\.getManifest\(\)\.version\)/);
  });
  check('SW 对未知消息明确 reply（不再静默 return）', () => {
    const start = sw.indexOf('if (!KNOWN.has(type))');
    const seg = sw.slice(start, sw.indexOf('(async () => {', start));
    assert.match(seg, /reply\(\{/);
    assert.match(seg, /重新加载/);
  });
  check('前台 send 同步读取 lastError 并归一化', () => {
    assert.match(dash, /normalizeReply\(r,\s*chrome\.runtime\.lastError\)/);
    assert.doesNotMatch(dash, /resolve\(r \|\| \{ ok: false \}\)/);
  });
  check('前台加载时做后台握手并渲染状态', () => {
    assert.match(dash, /checkBackend\(\)\.then\(renderBackendStatus\)/);
    assert.match(dash, /\$\('backendStatus'\)/);
  });
  check('批量删除前先握手，失败即拦截', () => {
    assert.match(dash, /const backend = await checkBackend\(\)/);
    assert.match(dash, /if \(!backend\.ok\)/);
  });
  check('管理台有后台状态徽标节点', () => assert.match(html, /id="backendStatus"/));
  // 不写死具体版本号（升级即崩）；只校验是合法 semver 且不低于本次修复起点
  check('manifest 版本为合法 semver 且 >= 2.2.1', () => {
    const v = JSON.parse(read('manifest.json')).version;
    assert.match(v, /^\d+\.\d+\.\d+$/);
    const [a, b, c] = v.split('.').map(Number);
    assert.ok(a > 2 || (a === 2 && (b > 2 || (b === 2 && c >= 1))), '版本过低：' + v);
  });
}

console.log(`\n✓ 全部 ${pass} 项通过\n`);
