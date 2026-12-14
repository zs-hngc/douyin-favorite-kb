/** popup：快捷查看与总开关。所有 DOM 文本用 textContent 写入，不渲染站点富文本。 */
import { MSG } from '../shared/protocol.js';

const $ = (id) => document.getElementById(id);
const send = (type, extra = {}) => new Promise((resolve) => {
  chrome.runtime.sendMessage({ type, ...extra }, (r) => resolve(r || { ok: false }));
});

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function shortTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '时间未知';
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

async function init() {
  const [s, listR, stR] = await Promise.all([
    send(MSG.SETTINGS_GET), send(MSG.ENTRY_LIST), send(MSG.DIAGNOSE_STORE)
  ]);

  $('enabled').checked = !!(s.settings && s.settings.enabled !== false);
  const entries = listR.ok ? (listR.entries || []) : [];
  const st = stR.ok ? stR.data : null;
  $('total').textContent = entries.length + ' 条' + (st ? ` · 完整度 ${st.avgCompleteness}%` : '');

  const box = $('recent');
  box.replaceChildren();
  if (!entries.length) {
    box.appendChild(el('div', 'placeholder', '还没有条目。去抖音主动收藏一个视频试试。'));
  } else {
    entries.slice(0, 4).forEach((e) => {
      const card = el('div', 'item');
      const title = (e.userEdits && e.userEdits.title) ||
        (e.fields && e.fields.title && e.fields.title.value) || '（无可见标题）';
      card.appendChild(el('div', 't', title));
      const author = (e.fields && e.fields.author && e.fields.author.value) || '作者未知';
      const complete = (e.knowledge && e.knowledge.completeness) || 0;
      card.appendChild(el('div', 'm', `${author} · ${shortTime(e.firstFavoriteAt)} · 完整度 ${complete}%`));
      box.appendChild(card);
    });
  }
}

$('enabled').addEventListener('change', async (ev) => {
  // 只改设置；content 侧通过 chrome.storage.onChanged 即时感知，无需 tabs 权限
  await send(MSG.SETTINGS_SET, { settings: { enabled: ev.target.checked } });
});

$('openDashboard').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('src/dashboard/index.html') });
});

init();
