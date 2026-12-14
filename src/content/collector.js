/**
 * 主动收藏检测与采集编排（v2：状态驱动）
 * ---------------------------------------------------------------------------
 * 旧版靠「捕获点击瞬间 + 观察按钮状态」判定，被抖音 SPA 重渲染、多同名按钮、
 * 点击时序反复击穿。v2 改为状态驱动：
 *   1. 周期扫描页面上所有收藏按钮（data-e2e="video-player-collect" 等）；
 *   2. 为每个按钮算稳定标识（视频ID 或卡片文本指纹），记录其收藏态；
 *   3. 一旦发现某按钮从「未收藏」跃迁到「已收藏」（data-e2e-state 变化），
 *      这就是用户主动收藏的确定事实 → 立即采集该按钮所属视频卡片。
 *
 * 这条链路不依赖点击捕获时机、不依赖按钮节点是否重渲染、不依赖 URL 里有视频ID。
 * 合规：只处理用户主动触发的 off→on 跃迁；页面初次加载的既有已收藏项记为基线，
 * 不采集；取消收藏（on→off）不采集。
 */
(function () {
  'use strict';

  var NS = globalThis.DYKB;
  if (!NS || !NS.DYSelectors || !NS.DYExtractor || !NS.DYSummarizer) return;
  var MSG = NS.MSG;
  var sel = NS.DYSelectors;

  var SCAN_INTERVAL = 400;      // 状态扫描周期（ms）
  var DEDUP_WINDOW = 8000;      // 同一视频去重窗口

  var state = {
    enabled: true,
    snapshots: new Map(),       // stableId -> { state, at }
    seenCollected: new Map(),   // stableId -> 上次采集时间（去重）
    started: false,
    poll: null,
    stats: {
      scans: 0,           // 扫描次数
      buttons: 0,         // 最近一次扫描到的按钮数
      transitions: 0,     // 检测到 off→on 跃迁次数
      collected: 0,       // 实际触发采集
      saved: 0,           // 落库成功
      fallbackSend: 0,    // 走本地兜底队列
      manual: 0,          // 手动兜底
      noId: 0             // 采集时没拿到视频ID（已用卡片兜底，不再是拦截）
    },
    lastEvent: null
  };

  function hash(s) {
    var h = 0, str = String(s);
    for (var i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
    return Math.abs(h).toString(36);
  }

  function normalizeEntry(loc, raw, favoriteAt) {
    var fields = NS.DYExtractor.buildFields(loc, raw, favoriteAt);
    var knowledge = NS.DYSummarizer.build(fields, loc.surface);
    var id = 'douyin_' + (loc.videoId || hash(favoriteAt + '|' + loc.href));
    return {
      schemaVersion: NS.SCHEMA_VERSION,
      id: id,
      videoId: loc.videoId,
      sourceUrl: loc.href,
      surface: loc.surface,
      firstFavoriteAt: favoriteAt,
      lastSeenAt: favoriteAt,
      fields: fields,
      knowledge: knowledge,
      userEdits: { title: null, topics: null, notes: null, editedAt: null },
      tags: [],
      createdAt: favoriteAt,
      updatedAt: favoriteAt
    };
  }

  function fallbackToStorage(entry) {
    state.stats.fallbackSend++;
    try {
      chrome.storage.local.get(['pendingEntries'], function (r) {
        var q = r.pendingEntries || [];
        q.push(entry);
        chrome.storage.local.set({ pendingEntries: q.slice(-50) });
      });
    } catch (_) {}
  }

  function send(entry, silent) {
    try {
      chrome.runtime.sendMessage({ type: MSG.ENTRY_UPSERT, entry: entry }, function (resp) {
        if (chrome.runtime.lastError) {
          fallbackToStorage(entry);
          return;
        }
        if (resp && resp.ok) {
          state.stats.saved++;
          if (!silent) toast('已存入本地知识库');
        }
      });
    } catch (_) {
      fallbackToStorage(entry);
    }
  }

  /** Shadow DOM 轻提示，不污染站点样式 */
  function toast(message) {
    try {
      var host = document.getElementById('__dykb_toast_host');
      if (!host) {
        host = document.createElement('div');
        host.id = '__dykb_toast_host';
        host.style.cssText = 'position:fixed;top:16px;right:16px;z-index:2147483647;pointer-events:none;';
        var box = document.createElement('div');
        box.className = 'dykb-toast';
        host.appendChild(box);
        var sr = host.attachShadow({ mode: 'open' });
        var st = document.createElement('style');
        st.textContent = '.t{font:13px/1.5 system-ui,sans-serif;background:rgba(30,22,30,.94);color:#ffd9e6;' +
          'padding:9px 15px;border-radius:11px;border:1px solid rgba(255,183,206,.38);' +
          'box-shadow:0 8px 28px rgba(0,0,0,.35);opacity:0;transform:translateY(-6px);transition:.2s}' +
          '.t.show{opacity:1;transform:none}';
        sr.appendChild(st);
        sr.appendChild(box);
        (document.body || document.documentElement).appendChild(host);
        host._box = box;
      }
      var b = host._box;
      b.textContent = message;
      b.className = 't show';
      clearTimeout(host._timer);
      host._timer = setTimeout(function () { b.className = 't'; }, 2400);
    } catch (_) {}
  }

  /** 采集某个刚被收藏的按钮所属视频 */
  function collectButton(btn, stableId) {
    state.stats.collected++;
    var loc = sel.locateVideo(btn);
    if (!loc.videoId) {
      state.stats.noId++;
      // 关键：不再因无 ID 放弃。用稳定标识生成 ID 与链接占位，字段里照实标注缺失。
      loc.videoId = null;
      loc.href = loc.href && loc.href !== location.href ? loc.href : '';
      loc.surface = loc.surface === 'detail' ? 'detail' : 'card-fallback';
    }
    var raw = sel.readVisible(loc);
    var entry = normalizeEntry(loc, raw, new Date().toISOString());
    // 视频ID/原链接拿不到时，明确标注为缺失，不编造
    if (!loc.videoId) {
      entry.fields.videoId = { value: null, status: NS.STATUS.MISSING, source: null, note: '页面未暴露视频ID，条目以卡片指纹标识' };
      entry.id = 'douyin_fp_' + hash(stableId);
    }
    if (!entry.sourceUrl) {
      entry.fields.sourceUrl = { value: null, status: NS.STATUS.MISSING, source: null, note: '页面未提供该视频的直接链接' };
    }
    state.lastEvent = {
      at: new Date().toISOString(), stableId: stableId, outcome: 'collected',
      videoId: loc.videoId, surface: loc.surface
    };
    send(entry);
  }

  /** 核心：扫描所有收藏按钮，检测 off→on 跃迁 */
  function scan() {
    if (!state.enabled) return;
    state.stats.scans++;
    var buttons = sel.listFavoriteButtons ? sel.listFavoriteButtons() : [];
    state.stats.buttons = buttons.length;

    for (var i = 0; i < buttons.length; i++) {
      var btn = buttons[i];
      var st = sel.readFavoriteState(btn);
      if (st.state === 'unknown') continue;

      var stableId = sel.buttonStableId ? sel.buttonStableId(btn, i) : ('idx:' + i);
      var prev = state.snapshots.get(stableId);

      if (!prev) {
        // 基线：页面已有的收藏态，只记录不采集
        state.snapshots.set(stableId, { state: st.state, at: Date.now() });
        continue;
      }

      if (prev.state !== 'on' && st.state === 'on') {
        // 检测到主动收藏跃迁
        state.stats.transitions++;
        state.snapshots.set(stableId, { state: 'on', at: Date.now() });
        var lastCollect = state.seenCollected.get(stableId) || 0;
        if (Date.now() - lastCollect < DEDUP_WINDOW) continue;
        state.seenCollected.set(stableId, Date.now());
        collectButton(btn, stableId);
      } else if (prev.state !== st.state) {
        // 其他状态变化（如取消收藏 on→off），仅更新基线，不采集
        state.snapshots.set(stableId, { state: st.state, at: Date.now() });
      }
    }
  }

  /** 手动兜底：主世界通过 DOM 事件触发，抓当前页可见信息入库 */
  function collectNow() {
    var btn = null;
    var buttons = sel.listFavoriteButtons ? sel.listFavoriteButtons() : [];
    // 优先取「已收藏」的按钮，其次第一个
    for (var i = 0; i < buttons.length; i++) {
      if (sel.readFavoriteState(buttons[i]).state === 'on') { btn = buttons[i]; break; }
    }
    if (!btn) btn = buttons[0] || null;
    var loc = sel.locateVideo(btn);
    if (!loc.videoId && sel.resolveVideoId) {
      var r = sel.resolveVideoId();
      if (r.id) { loc.videoId = r.id; loc.href = 'https://www.douyin.com/video/' + r.id; loc.surface = 'manual'; }
    }
    if (!loc.videoId) {
      toast('未解析到视频ID，已按页面指纹入库');
      loc.surface = loc.surface === 'detail' ? 'detail' : 'manual-fallback';
    }
    var raw = sel.readVisible(loc);
    var entry = normalizeEntry(loc, raw, new Date().toISOString());
    if (!loc.videoId) {
      entry.fields.videoId = { value: null, status: NS.STATUS.MISSING, source: null, note: '页面未暴露视频ID，条目以页面指纹标识' };
      entry.id = 'douyin_fp_' + hash('manual|' + (location.href + '|' + entry.firstFavoriteAt));
    }
    if (!entry.sourceUrl) {
      entry.fields.sourceUrl = { value: null, status: NS.STATUS.MISSING, source: null, note: '页面未提供直接链接' };
    }
    state.stats.manual++;
    send(entry);
    toast('已手动存入本地知识库');
    return { ok: true, entry: entry };
  }

  /**
   * 收藏夹一键导入：扫描当前页「已渲染」的视频卡片，不构造请求、不自动翻页。
   * ---------------------------------------------------------------------------
   * v2.1 修复（导入一直失败的根因）：
   *   旧实现只找 data-e2e="video-player-collect" 且状态为 is-collected 的按钮。
   *   但收藏夹 / 个人主页是视频封面网格，卡片里根本没有这个播放器控件，
   *   所以永远扫到 0 条。改为扫描指向视频的链接 + data-* 视频 ID 的卡片容器，
   *   这是所有抖音列表页通用的语义结构，不依赖站点专用 class。
   * 合规：只读当前页已渲染 DOM；不翻页、不构造接口请求、不读取他人账号数据。
   */
  function scanCollections() {
    var diag = {
      pageUrl: location.href,
      rawLinks: 0,
      cards: 0,
      favoriteButtons: 0,
      collected: 0,
      added: 0,
      skipped: 0,
      reason: ''
    };

    var locs = [];
    var seenKey = Object.create(null);

    // 主路径：视频卡片（收藏夹 / 个人主页 / 搜索结果）
    if (sel.listVideoCards) {
      var r = sel.listVideoCards();
      diag.rawLinks = r.rawLinks || 0;
      var cards = r.cards || [];
      diag.cards = cards.length;
      for (var i = 0; i < cards.length; i++) {
        if (seenKey[cards[i].videoId]) continue;
        seenKey[cards[i].videoId] = 1;
        locs.push(cards[i]);
      }
    }

    // 补充路径：信息流播放器里的「已收藏」按钮（详情页/推荐流）
    var buttons = sel.listFavoriteButtons ? sel.listFavoriteButtons() : [];
    diag.favoriteButtons = buttons.length;
    for (var b = 0; b < buttons.length; b++) {
      if (sel.readFavoriteState(buttons[b]).state !== 'on') continue;
      var bloc = sel.locateVideo(buttons[b]);
      if (!bloc.videoId || seenKey[bloc.videoId]) continue;
      seenKey[bloc.videoId] = 1;
      locs.push(bloc);
    }

    if (!locs.length) {
      diag.reason = diag.rawLinks === 0
        ? '当前页没有可识别的视频链接，且没有已收藏按钮。请确认已打开「自己的收藏夹」页面并等待卡片加载完成（插件不自动翻页）。'
        : ('当前页有 ' + diag.rawLinks + ' 个链接，但没有解析出视频 ID（链接格式可能已改版）。');
      state.lastEvent = { at: new Date().toISOString(), outcome: 'import-collections-empty', diag: diag };
      return { ok: true, data: diag };
    }

    var favoriteAt = new Date().toISOString();
    locs.forEach(function (loc) {
      var raw = sel.readVisible(loc);
      var entry = normalizeEntry(loc, raw, favoriteAt);
      if (!loc.videoId) {
        entry.fields.videoId = { value: null, status: NS.STATUS.MISSING, source: null, note: '收藏夹卡片未暴露视频ID' };
        entry.id = 'douyin_fp_' + hash(loc.href || loc.card);
      }
      if (!entry.sourceUrl) {
        entry.fields.sourceUrl = { value: null, status: NS.STATUS.MISSING, source: null, note: '收藏夹卡片未提供直接链接' };
      }
      send(entry, true);   // 批量导入不逐条弹提示
    });

    diag.collected = locs.length;
    diag.added = locs.length;   // 幂等 upsert：重复项会更新并保留首次收藏时间
    diag.skipped = diag.rawLinks - locs.length;
    diag.reason = '已扫描当前页已渲染的视频卡片并写入知识库（重复视频由幂等 upsert 合并）。';

    state.lastEvent = { at: favoriteAt, outcome: 'import-collections', diag: diag };
    return { ok: true, data: diag };
  }

  function diagnostics(verbose) {
    var out = {
      enabled: state.enabled,
      href: location.href,
      videoId: sel.resolveVideoId ? sel.resolveVideoId() : sel.extractId(location.href),
      selectorHits: sel.countHits(),
      buttonCount: state.stats.buttons,
      trackedButtons: state.snapshots.size,
      stats: Object.assign({}, state.stats),
      lastEvent: state.lastEvent,
      favoriteButtons: sel.probeFavorites ? sel.probeFavorites() : [],
      note: '仅输出计数、按钮属性与信号，不输出视频标题/作者等用户内容'
    };
    if (verbose) {
      console.log('[DYKB] 诊断：', out);
      console.table(out.stats);
    }
    return out;
  }

  function start() {
    if (state.started) return;
    state.started = true;

    // 立即建立基线扫描（此时已收藏的不采集）
    scan();
    // 周期扫描：检测 off→on 跃迁
    state.poll = setInterval(scan, SCAN_INTERVAL);
    // DOM 变化时也触发一次，缩短发现延迟
    try {
      var obs = new MutationObserver(function () { scan(); });
      obs.observe(document.body || document.documentElement, {
        attributes: true, childList: true, subtree: true,
        attributeFilter: ['data-e2e-state', 'class', 'data-e2e']
      });
    } catch (_) {}

    // 设置读取与即时同步
    try {
      chrome.runtime.sendMessage({ type: MSG.SETTINGS_GET }, function (resp) {
        if (resp && resp.ok && resp.settings) state.enabled = resp.settings.enabled !== false;
      });
      chrome.storage.onChanged.addListener(function (changes, area) {
        if (area === 'local' && changes['settings']) {
          var s = changes['settings'].newValue;
          if (s && typeof s.enabled === 'boolean') state.enabled = s.enabled;
        }
      });
    } catch (_) {}

    chrome.runtime.onMessage.addListener(function (msg, sender, reply) {
      if (!msg) return;
      if (msg.type === MSG.SETTINGS_SET && typeof msg.enabled === 'boolean') {
        state.enabled = msg.enabled;
        reply({ ok: true, enabled: state.enabled });
        return true;
      }
      if (msg.type === MSG.DIAGNOSE_PAGE) {
        reply({ ok: true, data: diagnostics(false) });
        return true;
      }
      if (msg.type === MSG.IMPORT_COLLECTIONS) {
        reply(scanCollections());
        return true;
      }
    });

    // 主世界可用：DOM 事件触发手动兜底
    document.addEventListener('dykb-collect-now', function () { collectNow(); });

    globalThis.__DYKB__ = {
      diagnose: function () { return diagnostics(true); },
      collectNow: collectNow,
      scanCollections: scanCollections,
      rescan: scan,
      setEnabled: function (v) { state.enabled = !!v; },
      version: '2.0.0'
    };
  }

  globalThis.DYKB.DYCollector = Object.freeze({ start: start, diagnostics: diagnostics });
})();
