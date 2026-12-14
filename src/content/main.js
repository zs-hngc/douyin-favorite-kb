/**
 * content script 入口
 * ---------------------------------------------------------------------------
 * manifest.json 的 js 数组顺序即依赖顺序：
 *   protocol-shim → selectors → extractor → summarizer → collector → main
 * 这里只做装配与自检，不含业务逻辑。
 */
(function () {
  'use strict';
  var NS = globalThis.DYKB;
  if (!NS || !NS.DYCollector) {
    console.warn('[DYKB] 依赖未就绪，采集链路未启动');
    return;
  }
  NS.DYCollector.start();

  // 注入标记写在 DOM 上（DOM 是两个世界共享的），用户在普通页面控制台
  // 敲 document.documentElement.getAttribute('data-dykb') 即可验证注入是否成功。
  // __DYKB__ 挂在隔离世界 globalThis 上，主世界控制台访问不到，不能用它判断注入。
  try {
    document.documentElement.setAttribute('data-dykb', '1');
  } catch (_) {}

  console.info('[DYKB] 已启动。验证注入请在控制台敲 document.documentElement.getAttribute("data-dykb")，应返回 "1"。');
})();
