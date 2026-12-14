/**
 * 可见信息提取 + 缺失字段标注
 * ---------------------------------------------------------------------------
 * 每个字段统一为 { value, status, source, note }，status = ok | partial | missing。
 * 红线：拿不到就写 missing + 原因，绝不用猜测值填充。
 */
(function () {
  'use strict';

  var NS = globalThis.DYKB;
  if (!NS) return;
  var STATUS = NS.STATUS;

  /** 浏览器环境根本无法从页面获得的字段，逐条显式标注 */
  var UNAVAILABLE = [
    {
      key: 'videoContentSummary',
      label: '视频画面/音频的真实内容摘要',
      reason: '插件只能读取页面已渲染文本，无法解码视频画面与音频；请回看原链接补充。'
    },
    {
      key: 'transcript',
      label: '字幕 / 语音转写',
      reason: '页面未渲染完整字幕，且本插件不联网调用任何转写服务。'
    },
    {
      key: 'duration',
      label: '视频时长',
      reason: '当前可见区域未提供可靠时长字段。'
    },
    {
      key: 'keyFrames',
      label: '关键帧 / 画面要点',
      reason: '需下载并解码视频，超出本插件权限与隐私边界。'
    }
  ];

  function field(value, status, source, note) {
    return { value: value ?? null, status: status, source: source || null, note: note || null };
  }
  function missing(note) {
    return field(null, STATUS.MISSING, null, note);
  }
  function clean(s) {
    return String(s || '').replace(/[\u200b\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  }
  function clip(s, n) {
    s = clean(s);
    return s.length > n ? s.slice(0, n) + '…' : s;
  }
  function uniqueTexts(arr) {
    var seen = Object.create(null), out = [];
    arr.forEach(function (t) {
      if (t && !seen[t]) { seen[t] = 1; out.push(t); }
    });
    return out;
  }

  function buildFields(loc, raw, favoriteAt) {
    var f = {};

    f.videoId = loc.videoId
      ? field(loc.videoId, STATUS.OK, 'url', null)
      : missing('当前页面/卡片未解析出视频 ID');

    f.sourceUrl = loc.href
      ? field(loc.href, STATUS.OK, 'url', null)
      : missing('无法获取当前视频链接');

    // 收藏时刻由插件自身时钟在「状态确认为已收藏」时记录，属于可靠数据
    f.favoriteAt = field(favoriteAt, STATUS.OK, 'plugin-clock', '插件在收藏状态确认时记录');

    var title = raw.title ? clean(raw.title.text) : '';
    f.title = title
      ? field(clip(title, 200), STATUS.OK, 'page:' + raw.title.selector, null)
      : missing('页面未渲染可见标题');

    var desc = raw.desc ? clean(raw.desc.text) : '';
    f.description = desc
      ? field(clip(desc, 800), STATUS.OK, 'page:' + raw.desc.selector, null)
      : missing('页面未渲染可见描述文案');

    var author = raw.author ? clean(raw.author.text) : '';
    f.author = author
      ? field(clip(author, 60), STATUS.OK, 'page:' + raw.author.selector, null)
      : missing('页面未渲染作者昵称');

    // 话题标签：优先站点话题节点，其次从可见文案里的 #话题 提取
    var topics = [];
    var seen = Object.create(null);
    var pool = [];
    if (raw.topics && raw.topics.length) {
      raw.topics.forEach(function (t) { pool.push(clean(t.text)); });
    }
    [title, desc].forEach(function (t) {
      var ms = String(t || '').match(/#([^\s#@，。！？,.,!?]{1,30})/g);
      if (ms) ms.forEach(function (m) { pool.push(m.replace(/^#/, '')); });
    });
    pool.forEach(function (t) {
      if (t && !seen[t] && topics.length < 20) { seen[t] = 1; topics.push(t); }
    });
    f.topics = topics.length
      ? field(topics, STATUS.OK, raw.topics.length ? 'page-topic-node' : 'visible-text', null)
      : missing('页面未显示话题标签');

    var publish = raw.publish ? clean(raw.publish.text) : '';
    f.publishAt = publish
      ? field(clip(publish, 40), STATUS.PARTIAL, 'page:' + raw.publish.selector,
          '若为相对时间（如「2天前」），精确发布时间不可得')
      : missing('页面未显示发布时间');

    var stats = raw.stats ? clean(raw.stats.text) : '';
    f.stats = stats
      ? field(clip(stats, 120), STATUS.PARTIAL, 'page:' + raw.stats.selector,
          '可见计数快照，可能经过缩写（如「1.2万」），非精确值')
      : missing('页面未显示互动计数');

    f.coverUrl = raw.coverUrl
      ? field(raw.coverUrl, STATUS.OK, 'page:img-meta', '仅保存 URL，不下载图片到本地')
      : missing('页面未提供封面图链接');

    // 页面已渲染的字幕（供深度整理使用；拿不到就标缺失，不编造）
    var subs = raw.subtitles && raw.subtitles.length
      ? uniqueTexts(raw.subtitles.map(function (s) { return clean(s.text); }))
      : [];
    f.subtitle = subs.length
      ? field(subs.join('\n').slice(0, 2000), STATUS.OK, 'page:caption', '页面已渲染的字幕文本')
      : missing('页面未渲染字幕（深度整理将只用描述文案）');

    return f;
  }

  globalThis.DYKB.DYExtractor = Object.freeze({
    buildFields: buildFields,
    UNAVAILABLE: UNAVAILABLE,
    clip: clip
  });
})();
