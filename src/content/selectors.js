/**
 * 抖音网页版 DOM 适配层 —— 所有站点选择器集中在本文件
 * ---------------------------------------------------------------------------
 * ⚠️ 选择器依据抖音公开可见的语义结构编写，并非实测快照。抖音改版后，
 *    只需在本文件重验/调整，其余模块零改动。诊断面板会显示各选择器命中数。
 *
 * 硬约束：
 *   - 只用语义锚点：aria-label / title / data-e2e / role / 稳定文案 / 语义 class 片段
 *   - 禁用 Vue scoped（data-v-xxxx）、React __jsx、构建期哈希类名
 *   - 多策略并列出错回退，不依赖单一选择器
 */
(function () {
  'use strict';

  var NS = globalThis.DYKB;
  if (!NS) return;

  // ---- 收藏按钮：按优先级排列 ----
  // 实测快照（2026-12-10，douyin.com/?recommend=1）：推荐流视频卡片右侧的收藏按钮
  // 是 <div data-e2e="video-player-collect">，无 aria-label/title，class 为构建哈希。
  // 因此以 data-e2e 语义属性为锚点，绝不依赖哈希 class。站点改版需重验本清单。
  var FAV_BUTTON = [
    '[data-e2e="video-player-collect"]',
    '[data-e2e="video-favorite"]',
    '[data-e2e="favorite-button"]',
    '[data-e2e="collect-button"]',
    '[data-e2e="video-collect"]',
    '[data-e2e="favorite-icon"]',
    '[data-e2e="favorite"]',
    '[data-e2e*="favorite" i]',
    '[data-e2e*="collect" i]',
    '[aria-label*="收藏"]',
    '[title*="收藏"]',
    '[aria-label*="favorite" i]',
    '[title*="favorite" i]',
    '[class*="favorite-btn" i]',
    '[class*="collect-btn" i]',
    '[class*="favorite-icon" i]'
  ];

  var TITLE = [
    '[data-e2e="video-desc"]',
    '[data-e2e="video-title"]',
    '[data-e2e="browse-video-desc"]',
    '[data-e2e="feed-video-desc"]',
    'h1[class*="title" i]',
    '[class*="video-title" i]',
    '[class*="desc" i][class*="video" i]',
    // 抖音推荐流卡片可能用 span/p 包裹标题
    '[class*="title" i][class*="feed" i]',
    '[class*="title" i][class*="card" i]'
  ];

  var DESC = [
    '[data-e2e="video-desc"]',
    '[data-e2e="video-description"]',
    '[data-e2e="browse-video-desc"]',
    '[class*="video-desc" i]',
    '[class*="description" i]',
    // 推荐流中描述可能与标题在同一容器
    '[class*="content" i][class*="video" i]'
  ];

  var AUTHOR = [
    '[data-e2e="video-author"]',
    '[data-e2e="user-name"]',
    '[data-e2e="video-user"]',
    '[data-e2e="browse-author"]',
    '[data-e2e="feed-author"]',
    '[class*="author" i]',
    '[class*="nickname" i]',
    '[class*="user-name" i]',
    // 抖音卡片作者通常在头像旁边
    'a[href*="/user/"] span',
    '[class*="name" i][class*="author" i]'
  ];

  var TOPIC = [
    '[data-e2e="video-tag"]',
    '[data-e2e="video-topic"]',
    'a[href*="/topic/"]',
    'a[href*="/hashtag/"]',
    '[class*="topic" i]',
    '[class*="hashtag" i]',
    '[class*="tag" i][class*="video" i]'
  ];

  var PUBLISH = [
    'time[datetime]',
    '[data-e2e="video-publish-time"]',
    '[data-e2e="browse-video-time"]',
    '[class*="publish-time" i]',
    '[class*="create-time" i]',
    '[class*="date" i][class*="video" i]'
  ];

  // 字幕（页面已渲染的 CC 字幕/文案）；选择器为实测快照，站点改版需重验
  var SUBTITLE = [
    '[data-e2e*="caption" i]',
    '[data-e2e*="subtitle" i]',
    '[class*="caption" i]',
    '[class*="subtitle" i]',
    '[class*="cc-text" i]'
  ];

  var STATS = [
    '[data-e2e="video-like-count"]',
    '[data-e2e="like-count"]',
    '[data-e2e="video-comment-count"]',
    '[data-e2e="video-share-count"]',
    '[data-e2e="video-collect-count"]',
    '[class*="like-count" i]',
    '[class*="comment-count" i]',
    '[class*="digg-count" i]',
    '[class*="count" i][class*="video" i]'
  ];

  function txt(el) {
    if (!el) return '';
    return String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function matchesAny(el, sels) {
    for (var i = 0; i < sels.length; i++) {
      try { if (el.matches(sels[i])) return sels[i]; } catch (_) { /* 忽略非法选择器 */ }
    }
    return null;
  }

  function firstText(root, sels) {
    if (!root) return null;
    for (var i = 0; i < sels.length; i++) {
      try {
        var el = root.querySelector(sels[i]);
        if (!el) continue;
        var t = txt(el);
        if (t) return { text: t, selector: sels[i] };
      } catch (_) { /* 忽略非法选择器 */ }
    }
    return null;
  }

  function allTexts(root, sels) {
    var out = [];
    if (!root) return out;
    for (var i = 0; i < sels.length; i++) {
      try {
        var els = root.querySelectorAll(sels[i]);
        for (var j = 0; j < els.length; j++) {
          var t = txt(els[j]);
          if (t) out.push({ text: t, selector: sels[i] });
        }
      } catch (_) { /* 忽略非法选择器 */ }
    }
    return out;
  }

  /** 从 URL / 链接中解析视频 ID。抖音视频 ID 通常为 6 位以上纯数字。 */
  function extractId(input) {
    var s = String(input || '');
    // /video/<id> 或 /note/<id>
    var m = s.match(/\/video\/(\d{6,})/);
    if (m) return m[1];
    m = s.match(/\/note\/(\d{6,})/);
    if (m) return m[1];
    // 查询参数中的各种 ID 名
    m = s.match(/[?&](?:modal_id|vid|video_id|aweme_id|item_id|aweme-id|video-id)=(\d{6,})/);
    if (m) return m[1];
    // 抖音分享短链跳转后可能带 /discover?modal_id=xxx
    m = s.match(/\/discover[?#].*?(?:modal_id|vid)=(\d{6,})/);
    if (m) return m[1];
    // 纯数字串（分享链接/页面内 id 属性传入）
    if (/^\d{6,}$/.test(s.trim())) return s.trim();
    return null;
  }

  /**
   * 多信号源解析视频 ID：直播间/弹层页 URL 常没有 /video/<id>，
   * 此时从页面 DOM（meta / canonical / 卡片链接 / data-* 属性）兜底。
   * 只读取已渲染在页面上的信息，不构造任何请求。
   */
  function resolveVideoId() {
    var id = extractId(location.href);
    if (id) return { id: id, source: 'url' };

    // meta / canonical
    try {
      var metas = document.querySelectorAll('meta[property="og:url"],meta[property="og:video"],link[rel="canonical"]');
      for (var i = 0; i < metas.length; i++) {
        var v = metas[i].getAttribute('content') || metas[i].getAttribute('href') || '';
        id = extractId(v);
        if (id) return { id: id, source: 'meta' };
      }
    } catch (_) {}

    // 页面里的视频链接 / data-* id
    try {
      var nodes = document.querySelectorAll('a[href*="/video/"],a[href*="modal_id="],[data-video-id],[data-aweme-id],[data-id]');
      for (var j = 0; j < nodes.length; j++) {
        var href = nodes[j].getAttribute('href') || '';
        id = extractId(href);
        if (!id) {
          var d = nodes[j].getAttribute('data-video-id') || nodes[j].getAttribute('data-aweme-id') || '';
          if (/^\d{6,}$/.test(d)) id = d;
        }
        if (id) return { id: id, source: 'dom' };
      }
    } catch (_) {}

    return { id: null, source: 'none' };
  }

  /** 点击目标 → 收藏按钮（兼容点到 SVG / 内部 span 的情况） */
  function closestFavoriteButton(target) {
    if (!target || !(target instanceof Element)) return null;
    var el = target;
    for (var i = 0; i < 8 && el; i++, el = el.parentElement) {
      if (matchesAny(el, FAV_BUTTON)) return el;
      var t = txt(el);
      // 纯文案按钮兜底（图标+文案很常见）
      if (t && t.length <= 10 && /^(已)?收藏$|收藏到|取消收藏/.test(t)) return el;
      // 抖音等 SPA 常用 role=button + aria-label，无 data-e2e
      if (el.getAttribute && el.getAttribute('role') === 'button' &&
          /收藏|favorite|collect/i.test((el.getAttribute('aria-label') || '') + ' ' + t)) return el;
    }
    return null;
  }

  /**
   * 读取收藏状态：on = 已收藏 / off = 未收藏 / unknown = 无法判定
   *
   * 实测快照（2026-12-10，douyin.com 首页信息流）：
   * <div data-e2e="video-player-collect" data-e2e-state="video-player-no-collect">  未收藏
   * <div data-e2e="video-player-collect" data-e2e-state="video-player-is-collected"> 已收藏
   * data-e2e-state 是抖音明确暴露的语义状态属性，最可靠，优先级最高。
   * 其余（文案/aria/class/SVG/计数）作为兼容其他页面形态的兜底。
   */
  function readFavoriteState(btn) {
    if (!btn) return { state: 'unknown', mark: 'no-button' };

    // 最高优先级：抖音官方语义状态属性
    // 实测：data-e2e-state="video-player-is-collected" 已收藏
    //        data-e2e-state="video-player-no-collect" 未收藏
    var ds = btn.getAttribute && btn.getAttribute('data-e2e-state');
    if (ds) {
      if (/is-collected|collected|favorited|saved/i.test(ds)) return { state: 'on', mark: 'data-e2e-state:' + ds };
      if (/no-collect|not-collect|uncollect/i.test(ds)) return { state: 'off', mark: 'data-e2e-state:' + ds };
    }

    // 抖音推荐流按钮是 <div data-e2e="video-player-collect">，无文案、无 aria、class 为哈希。
    // 需要多重信号兜底：

    var aria = (btn.getAttribute && btn.getAttribute('aria-label')) || '';
    var title = (btn.getAttribute && btn.getAttribute('title')) || '';
    var btnText = txt(btn);
    var combined = (aria + ' ' + title + ' ' + btnText).trim();
    var pressed = btn.getAttribute && btn.getAttribute('aria-pressed');
    var checked = btn.getAttribute && btn.getAttribute('aria-checked');
    var cls = String(btn.className || '');

    // SVG 信号检测：抖音收藏后 SVG 的 fill / style 会变化
    var svgHit = false;
    var svgOff = false;
    try {
      var svg = btn.querySelector('svg');
      if (svg) {
        var svgCls = String(svg.getAttribute('class') || '');
        var svgFill = String(svg.getAttribute('fill') || '');
        var svgStyle = String(svg.getAttribute('style') || '');
        var svgColor = '';
        try { svgColor = getComputedStyle(svg).color || ''; } catch (_) {}
        var svgSig = svgCls + ' ' + svgFill + ' ' + svgStyle + ' ' + svgColor;
        svgHit = /active|selected|favorited|collected|currentColor/i.test(svgSig);
        // 某些站点的 SVG 未收藏态用灰色（#999, rgb(153,153,153) 等）
        svgOff = /#999|#aaa|#ccc|rgb\(153|rgb\(170|rgb\(204|rgba\(.*,?\s*0\.\d/i.test(svgSig) && !svgHit;
      }
    } catch (_) {}

    // 文案匹配（中文 + 英文）
    if (/已收藏|已加入收藏|取消收藏|已收集|favorited|collected|saved/i.test(combined)) {
      return { state: 'on', mark: 'label' };
    }
    if (pressed === 'true' || checked === 'true') return { state: 'on', mark: 'aria' };
    if (/(^|\s)(active|selected|favorited|is-favorited|is-collected|checked|collected)(\s|$)/i.test(cls)) {
      return { state: 'on', mark: 'class' };
    }
    if (svgHit) return { state: 'on', mark: 'svg' };

    // data-* 属性兜底（部分站点用 data-collected / data-favorite 等自定义属性）
    var dataAttrs = ['data-collected', 'data-favorited', 'data-favorite', 'data-saved', 'data-is-collect'];
    for (var i = 0; i < dataAttrs.length; i++) {
      var dv = btn.getAttribute && btn.getAttribute(dataAttrs[i]);
      if (dv === 'true' || dv === '1' || dv === 'yes') return { state: 'on', mark: dataAttrs[i] };
      if (dv === 'false' || dv === '0' || dv === 'no') { /* 继续检查其他信号 */ }
    }

    if (/收藏|favorite|collect/i.test(combined)) return { state: 'off', mark: 'label' };
    if (pressed === 'false' || checked === 'false') return { state: 'off', mark: 'aria' };
    if (svgOff) return { state: 'off', mark: 'svg-gray' };
    return { state: 'unknown', mark: 'none' };
  }

  /**
   * 收藏按钮状态指纹：抖音推荐流的收藏按钮是 <div data-e2e="video-player-collect">，
   * 无文案、无 aria、class 为构建哈希，无法从语义判断收藏态。
   * 但收藏动作必然改变按钮内部（SVG 填充 / class / 计数文案），故用「指纹变化」
   * 作为状态切换的可靠信号——不依赖任何具体 class 名，抗改版。
   */
  function collectFingerprint(btn) {
    if (!btn) return { cls: '', html: '', count: null, state: null };
    var cls = String(btn.className || '');
    var html = '';
    var count = null;
    try { html = btn.innerHTML || ''; } catch (_) {}
    // data-e2e-state 是最可靠的状态指纹分量
    var state = btn.getAttribute && btn.getAttribute('data-e2e-state');
    // 提取按钮内的数字（如收藏数 66 / 67），作为收藏/取消的方向判据
    var t = txt(btn);
    var m = t.match(/(\d+(?:\.\d+)?)\s*(万|w|k)?/i);
    if (m) count = m[1] + (m[2] ? m[2].toLowerCase() : '');
    return { cls: cls, html: html, count: count, state: state };
  }

  /** 按钮在页面同名按钮中的索引，用于重渲染后按位置重新定位同一个按钮 */
  function favoriteButtonIndex(btn) {
    if (!btn) return -1;
    try {
      var all = document.querySelectorAll('[data-e2e="video-player-collect"], [data-e2e*="favorite" i], [data-e2e*="collect" i]');
      for (var i = 0; i < all.length; i++) if (all[i] === btn) return i;
    } catch (_) {}
    return -1;
  }

  /** 按索引取回重渲染后的同名按钮（首页信息流有多个同名收藏按钮） */
  function favoriteButtonByIndex(index) {
    if (index < 0) return null;
    try {
      var all = document.querySelectorAll('[data-e2e="video-player-collect"], [data-e2e*="favorite" i], [data-e2e*="collect" i]');
      return all[index] || null;
    } catch (_) { return null; }
  }

  /** 从指纹里解析计数为可比较的数值（万/w/k 换算） */
  function countValue(count) {
    if (count == null) return null;
    var m = String(count).match(/(\d+(?:\.\d+)?)(万|w|k)?/i);
    if (!m) return null;
    var n = parseFloat(m[1]);
    var unit = (m[2] || '').toLowerCase();
    if (unit === '万' || unit === 'w') n *= 10000;
    else if (unit === 'k') n *= 1000;
    return n;
  }

  /** 诊断用：把页面上所有疑似收藏按钮的原始信号抓出来（只输出属性与短文案，
   * 不输出用户视频内容）。用于定位「点了但没落库」时到底是没命中按钮，
   * 还是状态信号不被识别。
   */
  function probeFavorites() {
    var seen = [];
    var out = [];
    try {
      var all = document.querySelectorAll('[data-e2e],[aria-label],[title],[class*="favorite" i],[class*="collect" i]');
      for (var i = 0; i < all.length; i++) {
        var el = all[i];
        var sig = (el.getAttribute('data-e2e') || '') + '|' + (el.getAttribute('aria-label') || '') +
          '|' + (el.getAttribute('title') || '') + '|' + String(el.className || '').slice(0, 60);
        if (!/收藏|favorite|collect/i.test(sig)) continue;
        if (seen.indexOf(el) >= 0) continue;
        seen.push(el);
        var st = readFavoriteState(el);
        out.push({
          tag: el.tagName,
          dataE2e: el.getAttribute('data-e2e'),
          aria: el.getAttribute('aria-label'),
          title: el.getAttribute('title'),
          cls: String(el.className || '').slice(0, 60),
          state: st.state,
          mark: st.mark,
          el: el
        });
      }
    } catch (_) {}
    return out.slice(0, 12);
  }

  /**
   * 从收藏按钮定位到所属视频：
   *   - 详情页：pathname 里有 /video/<id>
   *   - 推荐流卡片：从按钮向上最多 12 层找含 /video/ 链接的最小容器
   *   - 抖音首页信息流：卡片容器可能没有 data-video-id，需多信号源兜底
   */
  function locateVideo(btn) {
    var href = location.href;
    var id = extractId(href);
    var surface = id ? 'detail' : 'unknown';
    var card = null;

    var el = btn && btn.parentElement;
    for (var i = 0; el && i < 12; i++, el = el.parentElement) {
      var cid = null;
      var h = null;

      // 1) 容器自身或子元素上的 data-* id 属性（抖音卡片常用）
      //    扩大搜索范围：抖音可能用 data-aweme-id, data-vid, data-item-id 等
      var attrNames = ['data-video-id', 'data-id', 'data-aweme-id', 'data-vid',
                        'data-item-id', 'data-aweme_id', 'data-feed-item-id'];
      for (var k = 0; k < attrNames.length; k++) {
        var v = el.getAttribute && el.getAttribute(attrNames[k]);
        if (v && /^\d{6,}$/.test(String(v))) { cid = String(v); break; }
      }

      // 2) 任意带 /video/<数字> 或 modal_id= 的链接
      if (!cid) {
        var a = null;
        try { a = el.querySelector('a[href*="/video/"], a[href*="modal_id="], a[href*="aweme_id="], [href*="/video/"]'); } catch (_) {}
        var candidate = a || (el.getAttribute && el.getAttribute('href') && /\/video\//.test(el.getAttribute('href')) ? el : null);
        if (candidate) {
          h = candidate.getAttribute('href') || '';
          cid = extractId(h);
        }
      }

      // 3) 抖音首页信息流：卡片内的视频封面链接也可能包含 ID
      if (!cid) {
        try {
          var imgs = el.querySelectorAll('a[href*="/video/"] img, img[src*="aweme"]');
          var parentLink = null;
          for (var m = 0; m < imgs.length; m++) {
            parentLink = imgs[m].closest && imgs[m].closest('a[href]');
            if (parentLink) {
              var imgHref = parentLink.getAttribute('href') || '';
              cid = extractId(imgHref);
              if (cid) { h = imgHref; break; }
            }
          }
        } catch (_) {}
      }

      if (!cid) continue;
      if (h) { try { href = new URL(h, location.origin).href; } catch (_) { href = h; } }
      else { href = 'https://www.douyin.com/video/' + cid; }
      id = cid;
      card = el;
      surface = 'card';
      break;
    }

    if (surface === 'detail') {
      try { href = new URL(location.href, location.origin).href; } catch (_) {}
    }

    // 最后兜底：首页信息流卡片链接结构多变，若上面没解析到，用页面级信号源
    var idSource = surface === 'detail' ? 'url' : (card ? 'card' : null);
    if (!id && btn) {
      var r = resolveVideoId();
      if (r.id) {
        id = r.id;
        idSource = 'page:' + r.source;
        href = 'https://www.douyin.com/video/' + r.id;
        if (!card) surface = 'page-fallback';
      }
    }
    return { card: card, surface: surface, videoId: id, href: href, idSource: idSource };
  }

  /** 读取当前页面/卡片已渲染的可见信息，不做任何推断或编造 */
  function readVisible(loc) {
    var scope = loc.surface === 'card' && loc.card ? loc.card : document;

    var title = firstText(scope, TITLE);
    var desc = firstText(scope, DESC);
    var author = firstText(scope, AUTHOR);
    var publish = firstText(scope, PUBLISH);
    var stats = firstText(scope, STATS);
    var topics = allTexts(scope, TOPIC);
    // 字幕：可能有多段，取全部并按顺序拼接（只取已渲染文本，不构造请求）
    var subtitles = allTexts(scope, SUBTITLE);

    var coverUrl = null;
    if (loc.card) {
      try {
        var img = loc.card.querySelector('img[src]');
        if (img) coverUrl = img.getAttribute('src');
      } catch (_) {}
    }
    if (!coverUrl) {
      try {
        var meta = document.querySelector('meta[property="og:image"], meta[name="twitter:image"]');
        if (meta) coverUrl = meta.getAttribute('content');
      } catch (_) {}
    }

    return {
      title: title,
      desc: desc,
      author: author,
      publish: publish,
      stats: stats,
      topics: topics,
      subtitles: subtitles,
      coverUrl: coverUrl
    };
  }

  /** 诊断用：返回选择器清单，供面板统计命中数（不输出任何页面文本） */
  function describeSelectors() {
    return {
      favoriteButton: FAV_BUTTON.slice(),
      title: TITLE.slice(),
      desc: DESC.slice(),
      author: AUTHOR.slice(),
      topic: TOPIC.slice(),
      publish: PUBLISH.slice(),
      stats: STATS.slice()
    };
  }

  function countHits() {
    var groups = describeSelectors();
    var out = {};
    for (var k in groups) {
      if (!Object.prototype.hasOwnProperty.call(groups, k)) continue;
      var n = 0;
      for (var i = 0; i < groups[k].length; i++) {
        try { n += document.querySelectorAll(groups[k][i]).length; } catch (_) {}
      }
      out[k] = n;
    }
    return out;
  }

  /** 列出页面上所有收藏按钮（去重），供状态驱动扫描使用 */
  function listFavoriteButtons() {
    var out = [];
    var sels = [
      '[data-e2e="video-player-collect"]',
      '[data-e2e*="favorite" i]',
      '[data-e2e*="collect" i]',
      '[aria-label*="收藏"]',
      '[title*="收藏"]'
    ];
    var seen = [];
    for (var i = 0; i < sels.length; i++) {
      try {
        var all = document.querySelectorAll(sels[i]);
        for (var j = 0; j < all.length; j++) {
          if (seen.indexOf(all[j]) < 0) { seen.push(all[j]); out.push(all[j]); }
        }
      } catch (_) {}
    }
    return out;
  }

  /**
   * 给收藏按钮生成稳定标识：优先用所属视频卡片的 id，否则用卡片内标题文本。
   * 用于在多次扫描间识别「同一个按钮」，从而发现状态从 off→on 的跃迁。
   */
  function buttonStableId(btn, index) {
    var loc = locateVideo(btn);
    if (loc.videoId) return 'vid:' + loc.videoId;
    // 无视频 id 时，向上找卡片，取标题/描述文本做指纹（不含数字，避免计数变化干扰）
    var el = btn && btn.parentElement;
    for (var i = 0; el && i < 12; i++, el = el.parentElement) {
      var t = txt(el).replace(/\d+/g, '').slice(0, 120);
      if (t.length >= 6) {
        var h = 0;
        for (var k = 0; k < t.length; k++) h = (h * 31 + t.charCodeAt(k)) | 0;
        return 'txt:' + Math.abs(h).toString(36) + '#' + index;
      }
    }
    return 'idx:' + index;
  }

  /**
   * 列出当前页已渲染的「视频卡片」（收藏夹 / 个人主页 / 搜索结果等网格页通用）。
   * ---------------------------------------------------------------------------
   * 关键修正：收藏夹页是视频封面网格，卡片里根本没有 video-player-collect
   * 收藏按钮（那是播放器信息流里的控件）。因此导入不能靠「找收藏按钮」，
   * 而应扫描页面上指向视频的链接 + 带 data-* 视频 ID 的卡片容器。
   * 只用通用语义（href / data-* / 语义容器），不依赖任何站点专用哈希 class。
   * 返回可直接喂给 normalizeEntry 的 loc 数组。
   */
  function listVideoCards() {
    var out = [];
    var seen = Object.create(null);
    var rawLinks = 0;

    // 1) 所有带 href 的元素（不只 a，兼容 div[href] 之类）
    var nodes = [];
    try { nodes = Array.prototype.slice.call(document.querySelectorAll('a[href], [href]')); } catch (_) {}
    rawLinks = nodes.length;

    function pushLoc(videoId, href, cardEl, source) {
      if (!videoId || seen[videoId]) return;
      seen[videoId] = 1;
      var h = String(href || '');
      // 先做纯字符串规范化，不依赖 new URL（部分环境/桩里没有该全局）
      if (h.charAt(0) === '/') h = (location.origin || 'https://www.douyin.com') + h;
      try { h = new URL(h, location.origin).href; } catch (_) {}
      if (!/^https?:\/\//i.test(h)) h = 'https://www.douyin.com/video/' + videoId;
      out.push({
        card: cardEl || null,
        surface: cardEl ? 'card' : 'page-fallback',
        videoId: videoId,
        href: h,
        idSource: source
      });
    }

    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var h = '';
      try { h = el.getAttribute('href') || ''; } catch (_) {}
      if (!h || h.charAt(0) === '#') continue;
      var cid = extractId(h);
      if (!cid) continue;
      // 向上找最小的「卡片容器」：含图片或足够文本，且不是整页
      var card = null;
      var p = el;
      for (var k = 0; p && k < 8; k++, p = p.parentElement) {
        if (p === document.body || p === document.documentElement) break;
        var hasImg = false;
        try { hasImg = !!p.querySelector('img'); } catch (_) {}
        var t = '';
        try { t = txt(p); } catch (_) {}
        if (hasImg || t.length >= 12) { card = p; break; }
      }
      pushLoc(cid, h, card || el.parentElement, 'card-link');
    }

    // 2) 无 href、但卡片自带 data-* 视频 ID 的容器（部分改版后的收藏夹）
    var idAttrs = ['data-video-id', 'data-aweme-id', 'data-aweme_id', 'data-item-id',
                   'data-vid', 'data-id', 'data-feed-item-id'];
    try {
      var attrNodes = document.querySelectorAll(
        idAttrs.map(function (a) { return '[' + a + ']'; }).join(','));
      for (var j = 0; j < attrNodes.length; j++) {
        var nd = attrNodes[j];
        var v = null;
        for (var q = 0; q < idAttrs.length; q++) {
          var vv = nd.getAttribute(idAttrs[q]);
          if (vv && /^\d{6,}$/.test(String(vv))) { v = String(vv); break; }
        }
        if (v) pushLoc(v, 'https://www.douyin.com/video/' + v, nd, 'card-data-id');
      }
    } catch (_) {}

    return { cards: out, rawLinks: rawLinks };
  }

  globalThis.DYKB.DYSelectors = Object.freeze({
    extractId: extractId,
    closestFavoriteButton: closestFavoriteButton,
    readFavoriteState: readFavoriteState,
    locateVideo: locateVideo,
    readVisible: readVisible,
    describeSelectors: describeSelectors,
    countHits: countHits,
    probeFavorites: probeFavorites,
    collectFingerprint: collectFingerprint,
    countValue: countValue,
    resolveVideoId: resolveVideoId,
    favoriteButtonIndex: favoriteButtonIndex,
    favoriteButtonByIndex: favoriteButtonByIndex,
    listFavoriteButtons: listFavoriteButtons,
    buttonStableId: buttonStableId,
    listVideoCards: listVideoCards
  });
})();
