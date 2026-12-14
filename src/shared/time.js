/**
 * 时间分级：按「首次收藏时间」把条目分到互斥的桶里
 * ---------------------------------------------------------------------------
 * 只用于管理台的展示 / 筛选 / 批量选择，不改写条目数据，也不推测缺失的时间。
 * 分桶按「本地自然日 00:00」计算（不是滚动 7*24 小时）：
 *   用户说「今天」指的是日历上的今天，用滚动小时会出现「23 小时前却算昨天」的困惑。
 * 桶之间互斥且有序：今天 / 近7天(1~7天前) / 近30天(8~30天前) / 更早(31天前起) / 时间未知。
 * 「时间未知」独立成桶，遵守项目「缺失字段明确标注、绝不编造」的约定。
 */
export const TIME_BUCKETS = Object.freeze([
  Object.freeze({ key: 'today', label: '今天', hint: '今天 00:00 之后收藏' }),
  Object.freeze({ key: 'week', label: '近 7 天', hint: '1~7 天前（不含今天）' }),
  Object.freeze({ key: 'month', label: '近 30 天', hint: '8~30 天前' }),
  Object.freeze({ key: 'older', label: '更早', hint: '31 天前及更早' }),
  Object.freeze({ key: 'unknown', label: '时间未知', hint: '收藏时间缺失，不做推测' })
]);

export const TIME_BUCKET_KEYS = Object.freeze(TIME_BUCKETS.map(b => b.key));

/** 归一到当天 00:00（本地时区） */
function dayStart(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/** 两个自然日相差天数：同一天=0，昨天=1；round 抵消夏令时带来的 ±1 小时 */
function dayDiff(now, t) {
  return Math.round((dayStart(now) - dayStart(t)) / 86400000);
}

/** 单个条目的桶 key。iso 无效或缺失一律返回 'unknown' */
export function bucketOf(iso, now = new Date()) {
  const t = new Date(iso || '');
  if (Number.isNaN(t.getTime())) return 'unknown';
  const diff = dayDiff(now, t);
  if (diff <= 0) return 'today'; // 今天，或系统时钟偏差导致的「未来」时间
  if (diff <= 7) return 'week';
  if (diff <= 30) return 'month';
  return 'older';
}

export function timeBucketLabel(key) {
  const b = TIME_BUCKETS.find(x => x.key === key);
  return b ? b.label : '时间未知';
}

/**
 * 分组：始终返回全部 5 个桶（含空桶），便于侧栏直接显示 0。
 * entries 通常已按 firstFavoriteAt 降序，组内保持传入顺序，不再二次排序。
 */
export function groupByTimeBucket(entries, now = new Date()) {
  const groups = TIME_BUCKETS.map(b => ({ ...b, count: 0, entries: [] }));
  const byKey = Object.fromEntries(groups.map(g => [g.key, g]));
  for (const e of (Array.isArray(entries) ? entries : [])) {
    const g = byKey[bucketOf(e && e.firstFavoriteAt, now)] || byKey.unknown;
    g.entries.push(e);
    g.count++;
  }
  return groups;
}

/** 侧栏计数：{ today: n, week: n, ... } */
export function bucketCounts(entries, now = new Date()) {
  const out = {};
  for (const g of groupByTimeBucket(entries, now)) out[g.key] = g.count;
  return out;
}
