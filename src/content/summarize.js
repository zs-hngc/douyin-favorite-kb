/**
 * 纯本地规则化知识生成 —— 仅基于已提取的可见文本，零外发、零编造
 * ---------------------------------------------------------------------------
 * 摘要 = 可见标题 + 描述的文本整理，不是对视频画面/音频的理解。
 * 关键信息点 = 对可见描述分句去口水话后的前若干句。
 * 主题标签 = 页面话题节点 + 文案中的 #话题。
 * 复习笔记 = 记忆锚点 + 检索关键词 + 回看提示 + 明确的局限性说明。
 */
(function () {
  'use strict';

  var NS = globalThis.DYKB;
  if (!NS) return;
  var STATUS = NS.STATUS;

  var LABELS = {
    videoId: '视频 ID',
    sourceUrl: '原链接',
    favoriteAt: '收藏时间',
    title: '标题',
    description: '描述文案',
    author: '作者',
    topics: '主题标签',
    publishAt: '发布时间',
    stats: '互动计数',
    coverUrl: '封面链接'
  };

  // 低信息密度开场/口水话，采集到也不进关键信息点
  var NOISE = /^(点赞|关注|转发|评论|收藏|双击|家人们|老铁|感谢观看|谢谢观看|求关注|下期见|记得|一键三连|点个|支持的|喜欢的)/;

  function val(f) {
    return f && f.value ? f.value : null;
  }
  function unique(arr) {
    var seen = Object.create(null), out = [];
    arr.forEach(function (x) { if (x && !seen[x]) { seen[x] = 1; out.push(x); } });
    return out;
  }
  function splitSentences(text) {
    if (!text) return [];
    return String(text)
      .split(/[。！？!?\n；;｜|]+/)
      .map(function (s) { return s.trim(); })
      .filter(function (s) { return s.length >= 4 && !NOISE.test(s); });
  }

  function build(fields, surface) {
    var title = val(fields.title);
    var desc = val(fields.description);
    var author = val(fields.author);
    var topics = val(fields.topics) || [];

    // ---- 摘要 ----
    var basis = unique([title, desc].filter(Boolean)).join(' — ');
    var summary;
    if (basis) {
      summary = {
        text: NS.DYExtractor.clip(basis, 220),
        basis: 'visible-text',
        status: 'generated',
        note: title && desc
          ? '基于页面可见标题与描述整理，未观看视频画面/音频'
          : '仅基于可见标题整理，信息有限'
      };
    } else {
      summary = {
        text: null,
        basis: 'none',
        status: 'insufficient',
        note: '页面未提供可见标题或描述，无法生成摘要'
      };
    }

    // ---- 关键信息点 ----
    var sentences = splitSentences(desc || title);
    var keyPoints = sentences.slice(0, 8).map(function (s) {
      return { text: NS.DYExtractor.clip(s, 120), source: desc ? 'description' : 'title' };
    });
    if (!keyPoints.length && title) {
      keyPoints.push({ text: NS.DYExtractor.clip(title, 120), source: 'title' });
    }
    if (!keyPoints.length) {
      keyPoints.push({ text: null, source: null, note: '可见文本不足，无法提取关键信息点' });
    }

    // ---- 复习笔记 ----
    var anchorParts = [];
    if (title) anchorParts.push('主题「' + NS.DYExtractor.clip(title, 40) + '」');
    if (author) anchorParts.push('作者 ' + author);
    if (topics.length) anchorParts.push('标签 ' + topics.slice(0, 4).join(' / '));
    var memoryAnchor = anchorParts.length
      ? anchorParts.join('；')
      : '可见信息不足，暂无记忆锚点';

    var searchKeywords = unique([title, author].concat(topics))
      .map(function (s) { return NS.DYExtractor.clip(s, 30); })
      .slice(0, 12);

    var reviewPrompt = title
      ? '回看原链接，核对「' + NS.DYExtractor.clip(title, 30) + '」的结论、步骤与适用条件，并补充画面演示细节。'
      : '回看原链接，补充标题、核心结论与演示细节。';

    var notes = {
      memoryAnchor: memoryAnchor,
      searchKeywords: searchKeywords,
      reviewPrompt: reviewPrompt,
      caveat: '本笔记仅由页面可见文本整理，未包含视频画面、语音与字幕信息；具体结论与细节请回看原链接核实。'
    };

    // ---- 缺失字段（含浏览器环境根本拿不到的项）----
    var missingFields = [];
    Object.keys(fields).forEach(function (key) {
      var f = fields[key];
      if (!f || f.status === STATUS.MISSING || (f.status === STATUS.PARTIAL && !f.value)) {
        missingFields.push({
          key: key,
          label: LABELS[key] || key,
          reason: f && f.note ? f.note : '页面不可见'
        });
      }
    });
    NS.DYExtractor.UNAVAILABLE.forEach(function (u) { missingFields.push(u); });

    // ---- 完整度 ----
    var coreKeys = ['title', 'description', 'author', 'topics', 'publishAt', 'stats'];
    var got = coreKeys.filter(function (k) { return !!val(fields[k]); }).length;
    var completeness = Math.round(got / coreKeys.length * 100);

    return {
      summary: summary,
      keyPoints: keyPoints,
      topics: topics,
      notes: notes,
      missingFields: missingFields,
      completeness: completeness,
      surface: surface || 'unknown',
      generatedBy: 'local-rules-v1'
    };
  }

  globalThis.DYKB.DYSummarizer = Object.freeze({ build: build });
})();
