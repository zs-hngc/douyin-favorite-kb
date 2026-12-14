/**
 * 时间分级逻辑测试（纯函数，Node 环境直接 import ESM）
 * 运行：node tools/test-time.mjs
 * 覆盖：自然日边界、无效时间不编造、分组守恒与顺序、侧栏计数、跨月/闰年边界。
 */
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const timeUrl = pathToFileURL(path.join(root, 'src/shared/time.js')).href;
const T = await import(timeUrl);

let pass = 0;
const check = (name, fn) => { fn(); console.log('  PASS  ' + name); pass++; };

// 固定「现在」为本地 2026-12-11 14:53，避免测试依赖运行当天日期
const NOW = new Date(2026, 11, 11, 14, 53, 41);
const daysAgo = (n) => new Date(NOW.getTime() - n * 86400000).toISOString();
const at = (y, m, d, h = 9, mi = 0) => new Date(y, m, d, h, mi).toISOString();

console.log('\n[1/4] 分桶定义与单条判定');
{
  check('5 个桶且 key 唯一、顺序固定', () => {
    assert.equal(T.TIME_BUCKETS.length, 5);
    assert.deepEqual(T.TIME_BUCKETS.map(b => b.key),
      ['today', 'week', 'month', 'older', 'unknown']);
    assert.equal(new Set(T.TIME_BUCKET_KEYS).size, 5);
  });
  check('今天 09:00 → today', () => assert.equal(T.bucketOf(at(2026, 11, 11, 9), NOW), 'today'));
  check('今天 00:00 整 → today', () => assert.equal(T.bucketOf(at(2026, 11, 11, 0, 0), NOW), 'today'));
  check('昨天 23:59 → week（自然日边界，不是滚动 24 小时）', () =>
    assert.equal(T.bucketOf(at(2026, 11, 10, 23, 59), NOW), 'week'));
  check('7 天前 → week', () => assert.equal(T.bucketOf(daysAgo(7), NOW), 'week'));
  check('8 天前 → month', () => assert.equal(T.bucketOf(daysAgo(8), NOW), 'month'));
  check('30 天前 → month', () => assert.equal(T.bucketOf(daysAgo(30), NOW), 'month'));
  check('31 天前 → older', () => assert.equal(T.bucketOf(daysAgo(31), NOW), 'older'));
  check('365 天前 → older', () => assert.equal(T.bucketOf(daysAgo(365), NOW), 'older'));
  check('缺失 / 非法时间 → unknown（不编造）', () => {
    for (const v of ['', null, undefined, 'not-a-date', 0, {}]) {
      assert.equal(T.bucketOf(v, NOW), 'unknown', String(v));
    }
  });
  check('未来时间（时钟偏差）→ today', () =>
    assert.equal(T.bucketOf(new Date(NOW.getTime() + 3 * 86400000).toISOString(), NOW), 'today'));
  check('未知 key 的标签回退为「时间未知」', () =>
    assert.equal(T.timeBucketLabel('nope'), '时间未知'));
}

console.log('\n[2/4] 分组：互斥、守恒、顺序、空桶');
{
  const mk = (id, iso) => ({ id, firstFavoriteAt: iso });
  const rows = [
    mk('t1', daysAgo(0)), mk('t2', at(2026, 11, 11, 8)),
    mk('w1', daysAgo(1)), mk('w2', daysAgo(7)),
    mk('m1', daysAgo(8)),
    mk('o1', daysAgo(31)),
    mk('u1', null), mk('u2', 'bad')
  ];
  const groups = T.groupByTimeBucket(rows, NOW);
  check('始终返回全部 5 个桶（含空桶）', () => assert.equal(groups.length, 5));
  check('各桶计数正确且互斥', () => {
    assert.deepEqual(groups.map(g => g.count), [2, 2, 1, 1, 2]);
    assert.equal(groups.reduce((s, g) => s + g.count, 0), rows.length);
  });
  check('每个条目只出现在一个桶', () => {
    const ids = groups.flatMap(g => g.entries.map(e => e.id));
    assert.equal(new Set(ids).size, rows.length);
  });
  check('组内保持传入顺序（不二次排序）', () => {
    assert.deepEqual(groups[0].entries.map(e => e.id), ['t1', 't2']);
    assert.deepEqual(groups[4].entries.map(e => e.id), ['u1', 'u2']);
  });
  check('未知时间进 unknown 桶', () =>
    assert.deepEqual(groups[4].entries.map(e => e.id), ['u1', 'u2']));
  check('分组不改写原条目对象', () => {
    assert.deepEqual(Object.keys(rows[0]).sort(), ['firstFavoriteAt', 'id']);
    assert.equal(groups[0].entries[0], rows[0]);
  });
  check('空数组 / 非数组 → 5 个空桶', () => {
    for (const v of [[], null, undefined, 'x']) {
      const g = T.groupByTimeBucket(v, NOW);
      assert.equal(g.length, 5);
      assert.ok(g.every(x => x.count === 0 && x.entries.length === 0));
    }
  });
}

console.log('\n[3/4] 侧栏计数');
{
  const rows = [
    { firstFavoriteAt: daysAgo(0) }, { firstFavoriteAt: daysAgo(2) },
    { firstFavoriteAt: daysAgo(20) }, { firstFavoriteAt: daysAgo(99) },
    { firstFavoriteAt: '' }
  ];
  const c = T.bucketCounts(rows, NOW);
  check('计数与分组一致', () => {
    const g = T.groupByTimeBucket(rows, NOW);
    for (const x of g) assert.equal(c[x.key], x.count);
  });
  check('总数守恒', () => assert.equal(Object.values(c).reduce((a, b) => a + b, 0), rows.length));
  check('空库全部为 0 而不是缺字段', () => {
    const z = T.bucketCounts([], NOW);
    assert.deepEqual(z, { today: 0, week: 0, month: 0, older: 0, unknown: 0 });
  });
}

console.log('\n[4/4] 跨月 / 跨年 / 闰年边界');
{
  check('跨年：2025-12-31 相对 2026-01-01 → week', () =>
    assert.equal(T.bucketOf(at(2025, 11, 31, 23), new Date(2026, 0, 1, 8)), 'week'));
  check('跨月：2026-11-30 相对 2026-12-01 → week', () =>
    assert.equal(T.bucketOf(at(2026, 10, 30, 9), new Date(2026, 11, 1, 9)), 'week'));
  check('闰年：2024-02-29 相对 2024-03-01 → week', () =>
    assert.equal(T.bucketOf(at(2024, 1, 29, 9), new Date(2024, 2, 1, 9)), 'week'));
  check('闰年：2024-02-01 相对 2024-03-01 → month（29 天）', () =>
    assert.equal(T.bucketOf(at(2024, 1, 1, 9), new Date(2024, 2, 1, 9)), 'month'));
  check('不传 now 时用系统时间且不抛错', () =>
    assert.ok(['today', 'week', 'month', 'older'].includes(T.bucketOf(new Date().toISOString()))));
}

console.log('\n' + (pass ? `✓ ${pass} 项时间分级测试通过` : '✗ 无测试通过'));
