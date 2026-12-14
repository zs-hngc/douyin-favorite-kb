/**
 * Service Worker：消息路由 + 落库 + 角标
 * ---------------------------------------------------------------------------
 * MV3 的 SW 随时会被回收，本文件不持有任何长期内存状态：
 *   设置 → chrome.storage.local；知识条目 → 扩展源 IndexedDB。
 * 默认零外发；仅当用户显式配置 API 并开启增强时，才由 llm.js 向用户自配的
 * endpoint 发起请求（发送主动收藏视频的可见文本）。不读 Cookie，不收集浏览行为。
 */
import { MSG, SETTINGS_KEY, PENDING_KEY, isApiReady, pingReply } from '../shared/protocol.js';
import { hasTranscript } from '../shared/deep.js';
import * as db from './db.js';
import * as llm from './llm.js';

const KNOWN = new Set(Object.values(MSG));

async function refreshBadge() {
  try {
    const n = await db.count();
    await chrome.action.setBadgeText({ text: n > 0 ? String(n) : '' });
    await chrome.action.setBadgeBackgroundColor({ color: '#e75480' });
  } catch (_) { /* 角标失败不影响主流程 */ }
}

/** content 侧重试也失败时的兜底队列，由 SW 启动时补写 */
async function drainPending() {
  try {
    const r = await chrome.storage.local.get([PENDING_KEY]);
    const q = r[PENDING_KEY] || [];
    if (!q.length) return;
    for (const e of q) {
      try { await db.upsert(e); } catch (_) { /* 跳过损坏条目 */ }
    }
    await chrome.storage.local.set({ [PENDING_KEY]: [] });
    await refreshBadge();
  } catch (_) {}
}

chrome.runtime.onInstalled.addListener(() => {
  (async () => {
    const r = await chrome.storage.local.get([SETTINGS_KEY]);
    if (!r[SETTINGS_KEY]) await chrome.storage.local.set({ [SETTINGS_KEY]: { enabled: true } });
    await drainPending();
    await refreshBadge();
  })();
});

chrome.runtime.onStartup.addListener(() => {
  (async () => { await drainPending(); await refreshBadge(); })();
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const type = msg && msg.type;
  if (!type) return;
  if (!KNOWN.has(type)) {
    // 不能静默 return：前台只会拿到 undefined，最终显示成无信息量的「未知错误」。
    // 明确回复「后台版本过旧」，用户才知道要去 edge://extensions 重新加载扩展。
    reply({
      ok: false,
      error: `后台不认识消息 ${type}（当前后台版本 ${chrome.runtime.getManifest().version}）。` +
        '通常是扩展源码已更新但 service worker 未重载，请在 edge://extensions 点该扩展的「重新加载」。'
    });
    return;
  }

  (async () => {
    switch (type) {
      case MSG.PING:
        // 报告「真正在跑的后台」版本与能力，供前台做版本握手
        return pingReply(chrome.runtime.getManifest().version);

      case MSG.ENTRY_UPSERT: {
        let entry = msg.entry;
        // 用户显式开启 API 增强时，落库前用自配模型整理（失败回退本地结果）
        try {
          const cfg = await llm.getApiConfig();
          if (isApiReady(cfg)) entry = await llm.enhanceEntry(entry, cfg);
        } catch (_) { /* 增强失败不影响落库 */ }
        const saved = await db.upsert(entry);
        await refreshBadge();
        return { ok: true, entry: saved };
      }
      case MSG.ENTRY_LIST:
        return { ok: true, entries: await db.list() };
      case MSG.ENTRY_GET:
        return { ok: true, entry: await db.get(msg.id) };
      case MSG.ENTRY_PATCH:
        return { ok: true, entry: await db.patch(msg.id, msg.patch || {}) };
      case MSG.ENTRY_DELETE:
        await db.remove(msg.id);
        await refreshBadge();
        return { ok: true };
      case MSG.ENTRY_DELETE_BATCH: {
        const deleted = await db.removeMany(msg.ids);
        await refreshBadge();
        return { ok: true, deleted };
      }
      case MSG.ENTRY_IMPORT: {
        const n = await db.importEntries(msg.entries);
        await refreshBadge();
        return { ok: true, imported: n };
      }
      case MSG.SETTINGS_GET: {
        const r = await chrome.storage.local.get([SETTINGS_KEY]);
        return { ok: true, settings: r[SETTINGS_KEY] || { enabled: true } };
      }
      case MSG.SETTINGS_SET: {
        const r = await chrome.storage.local.get([SETTINGS_KEY]);
        const settings = { ...(r[SETTINGS_KEY] || { enabled: true }), ...(msg.settings || {}) };
        await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
        return { ok: true, settings };
      }
      case MSG.DIAGNOSE_STORE:
        return { ok: true, data: await db.stats() };
      case MSG.DRAIN_PENDING:
        await drainPending();
        return { ok: true };

      // ---- API 配置与 AI 增强（外发 opt-in）----
      case MSG.API_CONFIG_GET:
        return { ok: true, config: await llm.getApiConfig() };
      case MSG.API_CONFIG_SET:
        return { ok: true, config: await llm.setApiConfig(msg.config || {}) };
      case MSG.API_TEST: {
        try {
          const reply = await llm.testConnection(msg.config || {});
          const cfg = await llm.getApiConfig();
          await llm.setApiConfig({ ...cfg, lastTest: { ok: true, at: new Date().toISOString() } });
          return { ok: true, reply };
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        }
      }
      case MSG.API_MODELS:
        return await llm.listModels(msg.config || {});
      case MSG.AI_ENHANCE: {
        const entry = await db.get(msg.id);
        if (!entry) return { ok: false, error: '条目不存在' };
        const cfg = await llm.getApiConfig();
        if (!isApiReady(cfg)) return { ok: false, error: '请先在设置中配置并开启 API 增强' };
        const enhanced = await llm.enhanceEntry(entry, cfg);
        const saved = await db.patch(msg.id, { knowledge: enhanced.knowledge });
        return { ok: true, entry: saved };
      }
      case MSG.AI_ENHANCE_BATCH: {
        const cfg = await llm.getApiConfig();
        if (!isApiReady(cfg)) return { ok: false, error: '请先在设置中配置并开启 API 增强' };
        const entries = await db.list();
        let enhanced = 0, failed = 0;
        for (const e of entries) {
          try {
            const out = await llm.enhanceEntry(e, cfg);
            if (out.knowledge && out.knowledge.ai) {
              await db.patch(e.id, { knowledge: out.knowledge });
              enhanced++;
            } else failed++;
          } catch (_) { failed++; }
        }
        return { ok: true, enhanced, failed };
      }

      // ---- v2.3.0 深度整理：以用户补充的字幕/文案为主输入 ----
      case MSG.DEEP_ANALYZE: {
        const entry = await db.get(msg.id);
        if (!entry) return { ok: false, error: '条目不存在' };
        const cfg = await llm.getApiConfig();
        const out = await llm.analyzeDeep(entry, cfg);
        const saved = await db.patch(msg.id, { knowledge: out.knowledge });
        return { ok: true, entry: saved, deep: saved.knowledge && saved.knowledge.deep };
      }
      case MSG.DEEP_ANALYZE_BATCH: {
        // 只整理有补充材料的条目；没有材料的明确跳过，不拿标题/描述硬凑
        const cfg = await llm.getApiConfig();
        const entries = await db.list();
        const targets = entries.filter(hasTranscript);
        let done = 0, failed = 0;
        for (const e of targets) {
          try {
            const out = await llm.analyzeDeep(e, cfg);
            await db.patch(e.id, { knowledge: out.knowledge });
            done++;
          } catch (_) { failed++; }
        }
        return { ok: true, done, failed, skipped: entries.length - targets.length, total: entries.length };
      }

      // ---- 收藏夹一键导入：转发给抖音 tab 的 content script ----
      case MSG.IMPORT_COLLECTIONS: {
        // 放宽匹配：抖音可能用 www / 无 www / 不同路径，逐一按 hostname 过滤更稳
        let all = [];
        try { all = await chrome.tabs.query({}); } catch (_) {}
        const tabs = all.filter(t => {
          try { return /(^|\.)douyin\.com$/i.test(new URL(t.url || '').hostname); }
          catch (_) { return false; }
        });
        if (!tabs.length) {
          return { ok: false, error: '没有找到已打开的抖音页面。请先打开自己的收藏夹页，再点「扫描当前页」。' };
        }
        // 优先收藏夹/个人页，其余按最近激活顺序兜底
        tabs.sort((a, b) => {
          const score = t => (/collect|favorite|user\/self/i.test(t.url || '') ? 0 : 1);
          return score(a) - score(b) || (b.lastAccessed || 0) - (a.lastAccessed || 0);
        });
        let lastErr = '';
        for (const tab of tabs) {
          try {
            const r = await chrome.tabs.sendMessage(tab.id, { type: MSG.IMPORT_COLLECTIONS });
            if (r) return r;
            lastErr = '页面返回空响应';
          } catch (e) {
            lastErr = String((e && e.message) || e);
          }
        }
        return {
          ok: false,
          error: '未能与抖音页面通信（' + lastErr + '）。' +
            '常见原因：页面是在扩展重新加载之前打开的。请刷新抖音标签页后重试。' +
            ' 已尝试 ' + tabs.length + ' 个抖音标签页。'
        };
      }
      default:
        return { ok: false, error: '未处理的消息类型: ' + type };
    }
  })().then(reply).catch(e => reply({ ok: false, error: String((e && e.message) || e) }));

  return true; // 保持消息通道，等待异步回复
});
