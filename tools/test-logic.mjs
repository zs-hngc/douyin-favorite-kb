/**
 * 核心逻辑测试：用 vm 加载 content 侧脚本（受控 DOM 桩），验证
 *   - 收藏状态判定（含实测 data-e2e-state）
 *   - 缺失字段标注与「不编造」
 *   - 状态驱动采集：基线不采 / off→on 跃迁采集 / 去重 / 取消收藏不采
 *   - 无视频ID兜底、手动兜底
 *   - 多信号源视频ID解析
 * 运行：node tools/test-logic.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
const check = (name, fn) => { fn(); console.log('  PASS  ' + name); pass++; };

class FakeElement {
  constructor(tag) {
    this.tagName = tag;
    this.attrs = {};
    this.textContent = '';
    this.innerText = '';
    this.parentElement = null;
    this.childNodes = [];
    this.className = '';
    this.style = { cssText: '' };
    this.innerHTML = '';
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
  matches(sel) {
    const m = sel.match(/^\[([^=\]]+)=["']?([^"'\]]+)["']?\]$/);
    return m ? this.attrs[m[1]] === m[2] : false;
  }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  appendChild(c) { this.childNodes.push(c); c.parentElement = this; return c; }
  attachShadow() { return { appendChild() {} }; }
}

function makeCtx() {
  const handlers = {};
  const sent = [];
  const intervals = [];
  const ctx = {
    console: { log() {}, info() {}, warn() {}, error() {}, table() {} },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: (fn) => { intervals.push(fn); return intervals.length; },
    clearInterval: () => {},
    location: {
      href: 'https://www.douyin.com/video/7123456789012345678',
      origin: 'https://www.douyin.com'
    },
    Element: FakeElement,
    MutationObserver: class { observe() {} disconnect() {} },
    document: {
      addEventListener: (t, h) => { (handlers[t] ||= []).push(h); },
      querySelector: () => null,
      querySelectorAll: () => (ctx.__favorites || []),
      getElementById: () => null,
      createElement: (t) => new FakeElement(t),
      contains: (el) => !!el && el._detached !== true,
      body: new FakeElement('body'),
      documentElement: new FakeElement('html')
    },
    chrome: {
      runtime: {
        sendMessage: (m, cb) => { sent.push(m); if (cb) cb({ ok: true }); },
        onMessage: { addListener() {} }
      },
      storage: {
        local: { get: (k, cb) => cb({}), set() {} },
        onChanged: { addListener() {} }
      }
    }
  };
  vm.createContext(ctx);
  return { ctx, handlers, sent, intervals };
}

function loadContent(ctx) {
  const files = [
    ['src/shared', 'protocol-shim.js'],
    ['src/content', 'selectors.js'],
    ['src/content', 'extractor.js'],
    ['src/content', 'summarize.js'],
    ['src/content', 'collector.js']
  ];
  for (const [dir, f] of files) {
    vm.runInContext(fs.readFileSync(path.join(root, dir, f), 'utf8'), ctx, { filename: f });
  }
}

function favButton(state = 'video-player-no-collect', text = '66') {
  const b = new FakeElement('div');
  b.setAttribute('data-e2e', 'video-player-collect');
  b.setAttribute('data-e2e-state', state);
  b.className = 'EThJy8ra XKK13vtj Xqh4iy6l';
  b.innerText = text;
  b.innerHTML = '<svg></svg>' + text;
  return b;
}

/** 给按钮挂一个含视频链接的卡片，便于稳定 id / videoId 解析 */
function attachCard(ctx, btn, videoId) {
  const card = new FakeElement('div');
  const link = new FakeElement('a');
  link.setAttribute('href', '/video/' + videoId);
  card.querySelectorAll = () => [link];
  card.querySelector = () => link;
  card.appendChild(link);
  btn.parentElement = card;
  card.appendChild(btn);
  return card;
}

console.log('\n[1/6] ID 解析与收藏状态判定');
{
  const { ctx } = makeCtx();
  loadContent(ctx);
  const S = ctx.DYKB.DYSelectors;
  check('解析 /video/<id>', () =>
    assert.equal(S.extractId('https://www.douyin.com/video/7123456789012345678'), '7123456789012345678'));
  check('解析 modal_id', () =>
    assert.equal(S.extractId('https://www.douyin.com/user/x?modal_id=7123456789012345678'), '7123456789012345678'));
  check('/note/<id> 可解析', () =>
    assert.equal(S.extractId('https://www.douyin.com/note/7123456789012345678'), '7123456789012345678'));
  check('无 ID 返回 null', () => assert.equal(S.extractId('https://www.douyin.com/'), null));

  const off = favButton('video-player-no-collect');
  const on = favButton('video-player-is-collected');
  check('no-collect → off', () => assert.equal(S.readFavoriteState(off).state, 'off'));
  check('is-collected → on', () => assert.equal(S.readFavoriteState(on).state, 'on'));
  check('data-e2e-state 优先级最高', () => assert.ok(S.readFavoriteState(on).mark.indexOf('data-e2e-state') === 0));

  const legacy = new FakeElement('button');
  legacy.setAttribute('aria-label', '收藏');
  check('旧式 aria-label 仍兼容', () => assert.equal(S.readFavoriteState(legacy).state, 'off'));
  legacy.setAttribute('aria-checked', 'true');
  check('aria-checked → on', () => assert.equal(S.readFavoriteState(legacy).state, 'on'));
}

console.log('\n[2/6] 缺失字段标注：不给猜测值');
{
  const { ctx } = makeCtx();
  loadContent(ctx);
  const raw = { title: null, desc: null, author: null, publish: null, stats: null, topics: [], coverUrl: null };
  const loc = { videoId: '7123456789012345678', href: 'https://www.douyin.com/video/7123456789012345678', surface: 'detail', card: null };
  const fields = ctx.DYKB.DYExtractor.buildFields(loc, raw, new Date().toISOString());
  check('无可见标题 → missing', () => assert.equal(fields.title.status, ctx.DYKB.STATUS.MISSING));
  check('ID 来自 URL → ok', () => assert.equal(fields.videoId.status, ctx.DYKB.STATUS.OK));
  const kn = ctx.DYKB.DYSummarizer.build(fields, 'detail');
  check('无文本 → 摘要 insufficient', () => assert.equal(kn.summary.status, 'insufficient'));
  check('固定标注画面/字幕/时长/关键帧缺失', () => {
    const keys = kn.missingFields.map(x => x.key);
    for (const k of ['videoContentSummary', 'transcript', 'duration', 'keyFrames']) assert.ok(keys.includes(k), k);
  });
  check('关键点不编造', () => assert.equal(kn.keyPoints[0].text, null));
}

console.log('\n[3/6] 状态驱动：基线不采 / off→on 跃迁采集 / 去重 / 取消不采');
{
  const { ctx, sent } = makeCtx();
  ctx.location.href = 'https://www.douyin.com/'; // 首页信息流，无 URL 视频 ID
  loadContent(ctx);
  ctx.DYKB.DYCollector.start();
  const rescan = ctx.__DYKB__.rescan;
  const upserts = () => sent.filter(m => m.type === ctx.DYKB.MSG.ENTRY_UPSERT);

  // 三个同名按钮：两个未收藏，一个已收藏（基线）
  const b1 = favButton('video-player-no-collect', '5699');
  const b2 = favButton('video-player-is-collected', '6370');
  const b3 = favButton('video-player-no-collect', '52');
  ctx.__favorites = [b1, b2, b3];
  attachCard(ctx, b1, '1111111111111111111');
  attachCard(ctx, b2, '2222222222222222222');
  attachCard(ctx, b3, '3333333333333333333');

  rescan(); // 建立基线
  check('基线扫描不采集任何条目', () => assert.equal(upserts().length, 0));
  check('跟踪了 3 个按钮', () => assert.equal(ctx.__DYKB__.diagnose().trackedButtons, 3));

  // 取消收藏（on→off）：不采集
  b2.setAttribute('data-e2e-state', 'video-player-no-collect');
  rescan();
  check('取消收藏不采集', () => assert.equal(upserts().length, 0));

  // b1 被用户收藏：off→on
  b1.setAttribute('data-e2e-state', 'video-player-is-collected');
  b1.innerText = '5700';
  rescan();
  check('off→on 跃迁采集 1 条', () => assert.equal(upserts().length, 1));
  check('采集到的是对应视频ID', () => assert.equal(upserts()[0].entry.videoId, '1111111111111111111'));

  // 同一按钮重复扫描：去重
  rescan();
  check('8 秒内不重复采集', () => assert.equal(upserts().length, 1));

  // 另一按钮收藏：再采 1 条
  b3.setAttribute('data-e2e-state', 'video-player-is-collected');
  rescan();
  check('另一视频收藏再采 1 条', () => assert.equal(upserts().length, 2));
}

console.log('\n[4/6] 无视频ID兜底：不放弃，标注缺失');
{
  const { ctx, sent } = makeCtx();
  ctx.location.href = 'https://www.douyin.com/';
  loadContent(ctx);
  ctx.DYKB.DYCollector.start();
  const upserts = () => sent.filter(m => m.type === ctx.DYKB.MSG.ENTRY_UPSERT);

  const b = favButton('video-player-no-collect', '52');
  ctx.document.querySelectorAll = () => [b];
  ctx.__favorites = [b];
  // 卡片文本用于稳定 id
  const card = new FakeElement('div');
  card.innerText = '一个没有链接的视频卡片标题内容';
  b.parentElement = card;
  ctx.__DYKB__.rescan(); // 基线
  b.setAttribute('data-e2e-state', 'video-player-is-collected');
  ctx.__DYKB__.rescan(); // 跃迁
  check('无视频ID仍落库', () => assert.equal(upserts().length, 1));
  check('videoId 标注为 missing', () => {
    const e = upserts()[0].entry;
    assert.equal(e.fields.videoId.status, ctx.DYKB.STATUS.MISSING);
    assert.ok(e.id.startsWith('douyin_fp_'));
  });
}

console.log('\n[5/6] 多信号源视频ID + 手动兜底');
{
  const { ctx, sent } = makeCtx();
  loadContent(ctx);
  const S = ctx.DYKB.DYSelectors;
  check('aweme_id 参数解析', () =>
    assert.equal(S.extractId('https://www.douyin.com/?aweme_id=7123456789012345678'), '7123456789012345678'));

  // og:url meta 兜底
  ctx.location.href = 'https://www.douyin.com/?recommend=1';
  const meta = new FakeElement('meta');
  meta.setAttribute('property', 'og:url');
  meta.setAttribute('content', 'https://www.douyin.com/video/7123456789012345678');
  ctx.document.querySelectorAll = (sel) => (sel.indexOf('og:url') >= 0 ? [meta] : []);
  check('og:url meta 兜底', () => {
    const r = S.resolveVideoId();
    assert.equal(r.id, '7123456789012345678');
    assert.equal(r.source, 'meta');
  });

  // 手动兜底：DOM 事件触发
  ctx.document.querySelectorAll = () => [];
  ctx.DYKB.DYCollector.start();
  const handlers = {};
  // 重新拿 addEventListener 记录（start 已注册 dykb-collect-now）
  const before = sent.filter(m => m.type === ctx.DYKB.MSG.ENTRY_UPSERT).length;
  const r = ctx.__DYKB__.collectNow();
  check('collectNow 返回 ok', () => assert.equal(r.ok, true));
  check('手动兜底落库 1 条', () =>
    assert.equal(sent.filter(m => m.type === ctx.DYKB.MSG.ENTRY_UPSERT).length, before + 1));
}

console.log('\n[6/6] 收藏夹一键导入（v2.1 修复：收藏夹页是卡片网格，没有收藏按钮）');
{
  const { ctx, sent } = makeCtx();
  loadContent(ctx);
  const S = ctx.DYKB.DYSelectors;

  function makeLink(href) {
    const a = new FakeElement('a');
    a.setAttribute('href', href);
    a.textContent = '视频卡片';
    const card = new FakeElement('div');
    card.textContent = '这是一个视频卡片容器有图有文字';
    card.querySelector = () => new FakeElement('img');  // 让向上找卡片第一层就命中
    card.appendChild(a);
    return a;
  }
  const links = [
    makeLink('/video/7111111111111111111'),
    makeLink('https://www.douyin.com/video/7222222222222222222'),
    makeLink('https://www.douyin.com/user/x?modal_id=7333333333333333333'),
    makeLink('/user/self'),                       // 非视频链接，应被忽略
    makeLink('/video/7111111111111111111')        // 重复，应去重
  ];
  const dataCard = new FakeElement('div');
  dataCard.setAttribute('data-video-id', '7444444444444444444');
  dataCard.textContent = '带 data 属性的卡片';

  ctx.location.href = 'https://www.douyin.com/user/self?showTab=collect';
  ctx.document.querySelectorAll = (sel) => {
    if (/href/.test(sel)) return links;
    if (/data-video-id/.test(sel)) return [dataCard];
    return [];
  };

  check('listVideoCards 识别 4 个不同视频（去重 + 忽略非视频链接）', () => {
    const r = S.listVideoCards();
    assert.equal(r.cards.length, 4);
  });
  check('listVideoCards 保留 data-* 卡片来源', () => {
    const r = S.listVideoCards();
    assert.ok(r.cards.some(c => c.videoId === '7444444444444444444' && c.idSource === 'card-data-id'));
  });
  check('listVideoCards 链接被规范化为绝对 URL', () => {
    const r = S.listVideoCards();
    assert.ok(r.cards.every(c => /^https?:\/\//.test(c.href)));
  });

  ctx.DYKB.DYCollector.start();
  const before = sent.filter(m => m.type === ctx.DYKB.MSG.ENTRY_UPSERT).length;
  const r = ctx.__DYKB__.scanCollections();
  check('导入返回 ok', () => assert.equal(r.ok, true));
  check('导入 4 条（旧实现在此场景为 0 条 → 导入失败）', () => {
    assert.equal(r.data.collected, 4);
    assert.equal(sent.filter(m => m.type === ctx.DYKB.MSG.ENTRY_UPSERT).length, before + 4);
  });
  check('导入结果带可定位诊断（页面URL/链接数/卡片数/原因）', () => {
    assert.equal(r.data.pageUrl, 'https://www.douyin.com/user/self?showTab=collect');
    assert.equal(r.data.rawLinks, 5);
    assert.ok(r.data.cards >= 4);
    assert.ok(r.data.reason.length > 0);
  });
  check('导入条目带正确视频ID与原链接', () => {
    const upserts = sent.filter(m => m.type === ctx.DYKB.MSG.ENTRY_UPSERT).slice(-4);
    assert.ok(upserts.every(m => m.entry.videoId && m.entry.sourceUrl));
  });

  // 空页面：必须给出明确原因，而不是静默 0 条
  const { ctx: ctx2, sent: sent2 } = makeCtx();
  loadContent(ctx2);
  ctx2.location.href = 'https://www.douyin.com/user/self?showTab=collect';
  ctx2.document.querySelectorAll = () => [];
  ctx2.DYKB.DYCollector.start();
  const r2 = ctx2.__DYKB__.scanCollections();
  check('空收藏夹页返回明确原因而非静默失败', () => {
    assert.equal(r2.ok, true);
    assert.equal(r2.data.collected, 0);
    assert.ok(r2.data.reason.indexOf('收藏夹') >= 0);
  });
}

console.log('\n' + (pass ? `✓ ${pass} 项逻辑测试通过` : '✗ 无测试通过'));
