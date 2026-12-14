/**
 * 本地知识库管理台：列表 / 搜索 / 筛选 / 时间分级 / 批量删除 / 详情 / 手动补全 / 导入导出 / 诊断
 * 安全约束：所有站点来源文本一律用 textContent 写入，绝不 innerHTML 渲染不可信内容。
 * 时间分级按「首次收藏时间」的本地自然日分桶，桶定义集中在 shared/time.js（纯函数，可单测）。
 * 批量删除：勾选集合只在本页内存（不持久化），一次消息交给 SW 用单个 IndexedDB 事务删除。
 */
import { MSG, STATUS, API_PRESETS, normalizeReply, backendCapable } from '../shared/protocol.js';
import { groupByTimeBucket, bucketCounts, bucketOf, timeBucketLabel } from '../shared/time.js';
import { DEEP_FIELDS, parseSupplement, hasTranscript } from '../shared/deep.js';

const $ = (id) => document.getElementById(id);
const send = (type, extra = {}) => new Promise((resolve) => {
  chrome.runtime.sendMessage({ type, ...extra }, (r) => {
    // lastError 必须在回调内同步读取；后台不回复时给出可操作指引，不再吞成「未知错误」
    resolve(normalizeReply(r, chrome.runtime.lastError));
  });
});

const LABELS = {
  videoId: '视频 ID', sourceUrl: '原链接', favoriteAt: '收藏时间', title: '标题',
  description: '描述文案', author: '作者', topics: '主题标签', publishAt: '发布时间',
  stats: '互动计数', coverUrl: '封面链接'
};

let ALL = [];
let STORE_STATS = null;
let VIEW = 'all';
let ACTIVE_TAG = null;
let ACTIVE_BUCKET = null;   // 侧栏「时间分级」单选筛选；null = 全部时间
let CURRENT = null;
let VISIBLE = [];           // 最近一次 render 的可见行，供「全选当前结果」使用
const SELECTED = new Set(); // 勾选待批量删除的 id，仅内存态，页面关闭即清空

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function fieldValue(e, key) {
  const f = e && e.fields && e.fields[key];
  return f && f.value ? f.value : null;
}
function hasEdits(e) {
  const u = e.userEdits || {};
  return !!(u.title || (u.topics && u.topics.length) || u.notes);
}
function displayTitle(e) {
  return (e.userEdits && e.userEdits.title) || fieldValue(e, 'title') || '（无可见标题）';
}
function displayTopics(e) {
  const u = e.userEdits;
  if (u && Array.isArray(u.topics) && u.topics.length) return u.topics;
  return fieldValue(e, 'topics') || [];
}
function displayNotes(e) {
  const u = e.userEdits;
  if (u && u.notes) return u.notes;
  const n = e.knowledge && e.knowledge.notes;
  return n ? [n.memoryAnchor, n.reviewPrompt].filter(Boolean).join('\n') : '';
}
function fmtTime(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '时间未知' : d.toLocaleString('zh-CN');
}
function splitList(s) {
  return String(s || '').split(/[,，、]/).map(x => x.trim()).filter(Boolean);
}
function statusClass(s) {
  return s === STATUS.OK ? 'st-ok' : s === STATUS.PARTIAL ? 'st-partial' : 'st-missing';
}

/**
 * 与后台握手：确认「真正在跑的」service worker 支持批量删除。
 * 刷新管理台页面不会重启 MV3 的 SW，所以必须问后台本人，而不是看前台页面版本。
 */
// 所有「需要后台配合」的新消息都登记在这里；旧后台缺任意一项即判定未更新
const REQUIRED_CAPS = [MSG.ENTRY_DELETE_BATCH, MSG.DEEP_ANALYZE, MSG.DEEP_ANALYZE_BATCH];

async function checkBackend() {
  const r = await send(MSG.PING);
  if (!r.ok) return { ok: false, error: r.error };
  const missing = REQUIRED_CAPS.filter(c => !backendCapable(r, c));
  if (missing.length) {
    return {
      ok: false,
      error: `后台服务仍是旧版本（当前 ${r.version || '版本未知'}），缺少能力：${missing.join(' / ')}。\n` +
        '请在 edge://extensions 找到「抖音收藏 · 本地知识库」点「重新加载」，再刷新本页。'
    };
  }
  return { ok: true, version: r.version };
}

function renderBackendStatus(result) {
  const n = $('backendStatus');
  if (!n) return;
  if (result.ok) {
    n.className = 'backend-status ok';
    n.textContent = `后台 v${result.version || '?'} 已就绪`;
    n.title = 'service worker 版本与前台一致，批量删除可用';
    n.onclick = null;
  } else {
    n.className = 'backend-status err';
    n.textContent = '后台未更新，批量删除 / 深度整理不可用';
    n.title = result.error;
    n.onclick = () => alert(result.error);
  }
}

async function load() {
  const [listR, stR] = await Promise.all([
    send(MSG.ENTRY_LIST), send(MSG.DIAGNOSE_STORE)
  ]);
  ALL = listR.ok ? (listR.entries || []) : [];
  STORE_STATS = stR.ok ? stR.data : null;
  renderSidebar();
  render();
  checkBackend().then(renderBackendStatus); // 不阻塞列表渲染
}

function renderSidebar() {
  $('navAll').textContent = String(ALL.length);
  $('navLow').textContent = String(ALL.filter(e => (e.knowledge?.completeness ?? 0) < 60).length);
  $('navEdited').textContent = String(ALL.filter(hasEdits).length);

  const tags = STORE_STATS ? STORE_STATS.tags : [];
  const box = $('tagList');
  box.replaceChildren();
  if (!tags.length) {
    box.appendChild(el('span', 'side-note', '暂无标签'));
  } else {
    tags.forEach(t => {
      const b = el('button', 'tag-chip' + (ACTIVE_TAG === t.name ? ' active' : ''),
        `${t.name} (${t.count})`);
      b.onclick = () => {
        ACTIVE_TAG = ACTIVE_TAG === t.name ? null : t.name;
        renderSidebar();
        render();
      };
      box.appendChild(b);
    });
  }
  // 时间分级侧栏：计数基于全库（与「全部条目」口径一致），点击只做筛选，数字本身不变
  const counts = bucketCounts(ALL);
  $('timeToday').textContent = String(counts.today || 0);
  $('timeWeek').textContent = String(counts.week || 0);
  $('timeMonth').textContent = String(counts.month || 0);
  $('timeOlder').textContent = String(counts.older || 0);
  $('timeUnknown').textContent = String(counts.unknown || 0);
  document.querySelectorAll('#timeNav .nav-item').forEach(b => {
    b.classList.toggle('active', b.dataset.bucket === ACTIVE_BUCKET);
  });
  renderSummary(ALL.length);
}

function renderSummary(shown) {
  const base = STORE_STATS
    ? `共 ${STORE_STATS.total} 条 · 平均完整度 ${STORE_STATS.avgCompleteness}% · 缺失字段 ${STORE_STATS.totalMissingFields} 处`
    : '';
  const bucket = ACTIVE_BUCKET ? ` · 时间：${timeBucketLabel(ACTIVE_BUCKET)}` : '';
  $('summary').textContent = `${base} · 当前显示 ${shown} 条${bucket}`;
}

/** 批量操作条：计数、删除按钮可用性、「全选当前结果」三态 */
function updateBulkBar() {
  const n = SELECTED.size;
  const vis = new Set(VISIBLE.map(e => e.id));
  // 明确提示「筛不掉的选择」，防止切换视图后误以为只删当前看到的这几条
  const hidden = [...SELECTED].filter(id => !vis.has(id)).length;
  $('bulkCount').textContent = `已选 ${n} 条` +
    (hidden ? `（其中 ${hidden} 条不在当前结果内）` : '');
  const btn = $('btnBulkDelete');
  btn.disabled = n === 0;
  btn.textContent = n ? `删除选中 (${n})` : '删除选中';
  const allSel = vis.size > 0 && [...vis].every(id => SELECTED.has(id));
  const someSel = [...vis].some(id => SELECTED.has(id));
  $('chkSelectAllFiltered').checked = allSel;
  $('chkSelectAllFiltered').indeterminate = !allSel && someSel;
}

/** 时间分组标题：等级 + 口径说明 + 条数 + 「选中本组」 */
function groupHeader(g) {
  const wrap = el('div', 'time-group');
  const hd = el('div', 'time-group-hd');
  hd.appendChild(el('span', 'tg-title', g.label));
  hd.appendChild(el('span', 'tg-hint', g.hint));
  hd.appendChild(el('span', 'tg-count', `${g.count} 条`));
  const sel = el('button', 'tg-select', '选中本组');
  sel.onclick = (ev) => {
    ev.stopPropagation();
    g.entries.forEach(e => SELECTED.add(e.id));
    render();
  };
  hd.appendChild(sel);
  wrap.appendChild(hd);
  return wrap;
}

/** 单张卡片：右上角复选框；点复选框不打开详情 */
function cardOf(e, bucketKey) {
  const card = el('div', 'card' + (SELECTED.has(e.id) ? ' selected' : ''));
  const chk = el('input', 'card-check');
  chk.type = 'checkbox';
  chk.checked = SELECTED.has(e.id);
  chk.title = '选中此条以批量删除';
  chk.onclick = (ev) => {
    ev.stopPropagation();
    if (chk.checked) SELECTED.add(e.id); else SELECTED.delete(e.id);
    card.classList.toggle('selected', chk.checked);
    updateBulkBar();
  };
  card.appendChild(chk);

  card.appendChild(el('h3', '', displayTitle(e)));
  const author = fieldValue(e, 'author') || '作者未知';
  const complete = e.knowledge?.completeness ?? 0;
  const meta = el('div', 'meta',
    `${author} · ${fmtTime(e.firstFavoriteAt)} · 完整度 ${complete}% · `);
  meta.appendChild(el('span', 'time-badge tb-' + bucketKey, timeBucketLabel(bucketKey)));
  // v2.3.0：一眼看出这条有没有「视频内容输入」以及整理到了哪一步
  if (hasTranscript(e)) meta.appendChild(el('span', 'mini-badge ok', '已补材料'));
  const ds = e.knowledge && e.knowledge.deep && e.knowledge.deep.status;
  if (ds === 'ok') meta.appendChild(el('span', 'mini-badge ok', '已深度整理'));
  else if (ds === 'partial-local') meta.appendChild(el('span', 'mini-badge', '本地整理'));
  card.appendChild(meta);

  const summary = e.knowledge && e.knowledge.summary;
  card.appendChild(el('div', 'snippet', (summary && summary.text) || '（页面可见信息不足，未生成摘要）'));

  const chips = el('div', 'chips');
  displayTopics(e).slice(0, 5).forEach(t => chips.appendChild(el('span', 'chip', '#' + t)));
  (e.tags || []).forEach(t => chips.appendChild(el('span', 'chip', '[[' + t + ']]')));
  if (chips.childNodes.length) card.appendChild(chips);

  const bar = el('div', 'bar');
  const fill = el('i');
  fill.style.width = complete + '%';
  bar.appendChild(fill);
  card.appendChild(bar);

  card.onclick = () => openDetail(e);
  return card;
}

function render() {
  const q = $('search').value.trim().toLowerCase();
  const NOW = new Date(); // 一次取值，保证筛选判定与分组的桶边界完全一致
  const rows = ALL.filter(e => {
    if (VIEW === 'low' && (e.knowledge?.completeness ?? 0) >= 60) return false;
    if (VIEW === 'edited' && !hasEdits(e)) return false;
    if (ACTIVE_TAG && !(e.tags || []).includes(ACTIVE_TAG)) return false;
    if (ACTIVE_BUCKET && bucketOf(e.firstFavoriteAt, NOW) !== ACTIVE_BUCKET) return false;
    if (q) {
      const n = e.knowledge && e.knowledge.notes;
      const hay = [
        displayTitle(e), fieldValue(e, 'author') || '', e.sourceUrl || '',
        displayTopics(e).join(' '), displayNotes(e),
        n ? (n.searchKeywords || []).join(' ') : ''
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  VISIBLE = rows;

  const box = $('list');
  box.replaceChildren();
  $('empty').hidden = rows.length > 0;
  if (!rows.length) {
    $('empty').textContent = ALL.length
      ? '没有匹配的条目，试试更换关键词或筛选条件。'
      : '还没有条目。在抖音网页版主动收藏一个视频后，条目会自动出现在这里。';
    renderSummary(0);
    updateBulkBar();
    return;
  }

  // 按时间桶分组：每个桶的标题独占一整行，桶内卡片按原顺序（收藏时间降序）排列
  const groups = groupByTimeBucket(rows, NOW).filter(g => g.count > 0);
  groups.forEach(g => {
    box.appendChild(groupHeader(g));
    g.entries.forEach(e => box.appendChild(cardOf(e, g.key)));
  });

  renderSummary(rows.length);
  updateBulkBar();
}

function section(title) {
  const s = el('section', 'sec');
  s.appendChild(el('h3', 'sec-h', title));
  return s;
}

/** 深度整理单条：调后台 → 重新加载 → 打开详情；按状态给可操作提示，不假装整理成功 */
async function runDeepAnalyze(e) {
  if (!e) return;
  const backend = await checkBackend();
  if (!backend.ok) { alert('无法深度整理：\n' + backend.error); return; }
  const r = await send(MSG.DEEP_ANALYZE, { id: e.id });
  if (!r.ok) { alert('深度整理失败：' + (r.error || '未知错误')); return; }
  await load();
  openDetail(r.entry || CURRENT);
  const st = r.deep && r.deep.status;
  if (st === 'no-transcript') alert('还没有补充字幕 / 文案：请先粘贴或导入并保存，再点深度整理。');
  else if (st === 'partial-local') alert('当前为纯本地规则结果（零外发）：只做了句子切分与术语候选，' +
    '核心结论与论证步骤需配置 LLM 后重新整理。');
}

function openDetail(e) {
  CURRENT = e;
  const body = $('detailBody');
  body.replaceChildren();

  // 基本信息
  const s0 = section('基本信息');
  s0.appendChild(el('p', '', displayTitle(e)));
  const link = el('a', 'link', e.sourceUrl || '（原链接缺失）');
  link.href = e.sourceUrl || '#';
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  s0.appendChild(link);
  s0.appendChild(el('p', '', `作者：${fieldValue(e, 'author') || '—'}　收藏时间：${fmtTime(e.firstFavoriteAt)}`));
  body.appendChild(s0);

  // ---- v2.3.0 内容来源：视频核心内容的唯一可靠输入 ----
  const sm = section('内容来源 / 补充材料（字幕 · 文案）');
  const sup = (e.userEdits && e.userEdits.supplement) || null;
  const supText = sup && typeof sup.text === 'string' ? sup.text : '';
  if (!hasTranscript(e)) {
    sm.appendChild(el('div', 'caveat warn-caveat',
      '视频内容未获取：当前只有页面标题 / 描述等可见文本，整理不出视频里的核心内容。' +
      '请粘贴抖音「分享 → 复制文案」的文本，或导入 .srt / .vtt / .txt 字幕文件。'));
  } else {
    sm.appendChild(el('div', 'field-note',
      `已有材料：${sup ? (sup.sourceLabel || sup.source || '手动补充') : '页面已渲染字幕'} · ${supText.length} 字` +
      (sup && sup.importedAt ? ' · ' + fmtTime(sup.importedAt) : '')));
  }
  sm.appendChild(el('p', 'hint',
    '科普视频的知识在口播与画面里，页面 DOM 没有。插件不下载视频、不做 ASR / OCR；' +
    '你主动提供的文本才是整理依据。纯本地模式零外发；开启 LLM 后，这些文本会随可见文本一起发给你自配的模型。'));

  const ta = el('textarea', 'sup-text');
  ta.rows = 6;
  ta.placeholder = '粘贴视频字幕 / 文案；或点「导入字幕文件」选择 .srt、.vtt、.txt';
  ta.value = supText;
  sm.appendChild(ta);

  const supHint = el('div', 'field-note', '');
  let importMeta = null;
  const fileInput = el('input');
  fileInput.type = 'file';
  fileInput.accept = '.srt,.vtt,.txt,text/plain';
  fileInput.hidden = true;
  fileInput.onchange = () => {
    const f = fileInput.files && fileInput.files[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      const parsed = parseSupplement(String(reader.result || ''), f.name);
      ta.value = parsed.text;
      importMeta = { fileName: f.name, sourceType: parsed.sourceType, hasTimeline: parsed.hasTimeline };
      supHint.textContent = `已解析 ${f.name}：${parsed.lineCount} 行 / ${parsed.charCount} 字` +
        (parsed.hasTimeline ? '（含时间轴）' : '') + (parsed.truncated ? '，已截断到上限' : '') + '。记得点「保存材料」。';
    };
    reader.onerror = () => { supHint.textContent = '文件读取失败，请改用粘贴文本。'; };
    reader.readAsText(f, 'utf-8');
  };

  // 材料变了旧的 deep 结果就失效：保存 / 清空时一并移除，避免展示基于旧材料的结论
  const cleanKnowledge = () => {
    const kn = { ...(e.knowledge || {}) };
    delete kn.deep; delete kn.deepError; delete kn.deepErrorAt;
    return kn;
  };
  const saveSupplement = async (text, thenDeep) => {
    const supplement = text ? {
      text,
      source: importMeta ? importMeta.sourceType : (sup && sup.source) || 'paste',
      sourceLabel: importMeta ? '导入 ' + importMeta.fileName : (sup && sup.sourceLabel) || '手动粘贴',
      fileName: importMeta ? importMeta.fileName : (sup && sup.fileName) || '',
      hasTimeline: importMeta ? importMeta.hasTimeline : !!(sup && sup.hasTimeline),
      charCount: text.length,
      importedAt: new Date().toISOString()
    } : null;
    const r = await send(MSG.ENTRY_PATCH, {
      id: e.id,
      patch: {
        knowledge: cleanKnowledge(),
        userEdits: { ...(e.userEdits || {}), supplement, editedAt: new Date().toISOString() }
      }
    });
    if (!r.ok) { alert('保存失败：' + (r.error || '未知错误')); return; }
    await load();
    if (thenDeep) { await runDeepAnalyze(r.entry); return; }
    openDetail(r.entry);
    supHint.textContent = '材料已保存到本机。';
  };

  const supActions = el('div', 'actions');
  const btnImportSup = el('button', 'ghost', '导入字幕文件');
  btnImportSup.onclick = () => fileInput.click();
  const btnSaveSup = el('button', 'btn-primary', '保存材料');
  btnSaveSup.onclick = () => saveSupplement(ta.value.trim(), false);
  const btnSaveDeep = el('button', 'ghost', '保存并深度整理');
  btnSaveDeep.onclick = () => saveSupplement(ta.value.trim(), true);
  const btnClearSup = el('button', 'ghost btn-danger', '清空材料');
  btnClearSup.onclick = async () => {
    if (!confirm('清空补充材料会同时移除本条已有的深度整理结果，确定吗？')) return;
    await saveSupplement('', false);
  };
  supActions.append(btnImportSup, btnSaveSup, btnSaveDeep, btnClearSup);
  sm.append(fileInput, supActions, supHint);
  body.appendChild(sm);

  // ---- 科普向结构化整理结果（6 段，每段带来源徽标）----
  const deep = e.knowledge && e.knowledge.deep;
  if (deep) {
    const sd = section('科普向结构化整理');
    const stLabel = deep.status === 'ok' ? '已完成结构化整理'
      : deep.status === 'partial-local' ? '本地规则结果（未配置 LLM，仅供参考）'
        : '未整理：视频内容未获取';
    sd.appendChild(el('div', 'deep-status ds-' + (deep.status || 'none'), stLabel));
    if (deep.caveat) sd.appendChild(el('div', 'caveat', deep.caveat));
    if (deep.status !== 'no-transcript') {
      DEEP_FIELDS.forEach(d => {
        const f = deep.fields && deep.fields[d.key];
        if (!f) return;
        const block = el('div', 'deep-block');
        const hd = el('div', 'deep-hd');
        hd.appendChild(el('b', '', d.label));
        hd.appendChild(el('span', 'deep-src src-' + (f.source || 'unknown'), f.sourceLabel || '来源未标注'));
        block.appendChild(hd);
        const v = f.value;
        if (d.kind === 'text') {
          block.appendChild(el('p', 'deep-val', v || '（材料不足，未生成结论；本地规则不编造结论）'));
        } else if (d.kind === 'glossary') {
          const ul = el('ul', 'deep-list');
          (Array.isArray(v) ? v : []).forEach(g => ul.appendChild(el('li', '', `${g.term}：${g.explain || '材料未给出解释'}`)));
          block.appendChild(ul.childNodes.length ? ul : el('p', 'deep-empty', '（材料中未识别到术语）'));
        } else {
          const ul = el('ul', 'deep-list');
          (Array.isArray(v) ? v : []).forEach(x => ul.appendChild(el('li', '', x)));
          block.appendChild(ul.childNodes.length ? ul : el('p', 'deep-empty', '（无）'));
        }
        sd.appendChild(block);
      });
    }
    if (deep.model) sd.appendChild(el('div', 'field-note', `模型：${deep.model} · ${deep.generatedAt || ''}`));
    if (e.knowledge.deepError) sd.appendChild(el('div', 'caveat', '上次整理失败（已回退本地结果）：' + e.knowledge.deepError));
    body.appendChild(sd);
  }

  // 摘要
  const s1 = section('内容摘要（基于可见文本）');
  const summary = e.knowledge && e.knowledge.summary;
  s1.appendChild(el('p', '', (summary && summary.text) || '（未生成：页面可见信息不足）'));
  if (summary && summary.note) s1.appendChild(el('p', '', summary.note));
  body.appendChild(s1);

  // 关键信息点
  const s2 = section('关键信息点');
  const ul = el('ul');
  const kps = (e.knowledge && e.knowledge.keyPoints) || [];
  kps.forEach(p => ul.appendChild(el('li', '', p.text || p.note || '（缺失）')));
  s2.appendChild(ul);
  body.appendChild(s2);

  // 主题标签
  const s3 = section('主题标签');
  const topics = displayTopics(e);
  s3.appendChild(el('p', '', topics.length ? topics.map(t => '#' + t).join('  ') : '（无）'));
  body.appendChild(s3);

  // 复习笔记
  const s4 = section('复习 / 检索笔记');
  const notes = e.knowledge && e.knowledge.notes;
  if (notes) {
    s4.appendChild(el('p', '', '记忆锚点：' + (notes.memoryAnchor || '—')));
    s4.appendChild(el('p', '', '检索关键词：' + ((notes.searchKeywords || []).join(' / ') || '—')));
    s4.appendChild(el('p', '', '回看提示：' + (notes.reviewPrompt || '—')));
  }
  if (displayNotes(e)) s4.appendChild(el('p', '', '我的笔记：' + displayNotes(e)));
  s4.appendChild(el('div', 'caveat',
    notes && notes.caveat ? notes.caveat : '本条目仅由页面可见文本整理，未包含视频画面、语音与字幕信息。'));
  body.appendChild(s4);

  // AI 整理结果（用户显式配置 API 后才有）
  const ai = e.knowledge && e.knowledge.ai;
  const aiErr = e.knowledge && e.knowledge.aiError;
  if (ai || aiErr) {
    const sa = section('AI 整理（你配置的模型）');
    if (ai) {
      if (ai.summary) sa.appendChild(el('p', '', '摘要：' + ai.summary));
      if (ai.keyPoints && ai.keyPoints.length) {
        const ulAi = el('ul');
        ai.keyPoints.forEach(p => ulAi.appendChild(el('li', '', p)));
        sa.appendChild(ulAi);
      }
      if (ai.topics && ai.topics.length) sa.appendChild(el('p', '', '标签：' + ai.topics.map(t => '#' + t).join(' ')));
      if (ai.notes) sa.appendChild(el('p', '', '笔记：' + ai.notes));
      sa.appendChild(el('div', 'field-note', `来源：${ai.mode} / ${ai.model} · ${ai.generatedAt || ''}`));
    }
    if (aiErr) sa.appendChild(el('div', 'caveat', 'AI 整理失败（本地结果已保留）：' + aiErr));
    body.appendChild(sa);
  }

  // 原始可见字段
  const s5 = section('原始可见字段与缺失标注');
  const grid = el('div', 'field-grid');
  Object.entries(e.fields || {}).forEach(([key, f]) => {
    const row = el('div', 'field-row');
    row.appendChild(el('span', 'field-k', LABELS[key] || key));
    const v = f && f.value;
    const shown = Array.isArray(v) ? v.join(' / ') : (v ? String(v) : '—');
    row.appendChild(el('span', 'field-v ' + statusClass(f && f.status), shown));
    if (f && f.note) row.appendChild(el('div', 'field-note', f.note));
    grid.appendChild(row);
  });
  s5.appendChild(grid);
  body.appendChild(s5);

  // 缺失字段清单
  const s6 = section('缺失字段（明确标注，不做编造）');
  const ml = el('ul', 'missing-list');
  const missing = (e.knowledge && e.knowledge.missingFields) || [];
  missing.forEach(m => {
    const li = el('li');
    li.appendChild(el('b', '', m.label || m.key));
    li.appendChild(document.createTextNode('：' + (m.reason || '页面不可见')));
    ml.appendChild(li);
  });
  s6.appendChild(ml.childNodes.length ? ml : el('p', '', '无缺失字段'));
  body.appendChild(s6);

  // 手动补全
  const s7 = section('手动补全（仅写入本地，不影响原始采集值）');
  const form = el('div', 'edit-grid');
  const mk = (label, tag, value) => {
    const wrap = el('div');
    wrap.appendChild(el('label', '', label));
    const input = el(tag);
    if (tag === 'textarea') { input.rows = 3; input.value = value || ''; }
    else input.value = value || '';
    wrap.appendChild(input);
    form.appendChild(wrap);
    return input;
  };
  const inTitle = mk('标题', 'input', (e.userEdits && e.userEdits.title) || fieldValue(e, 'title') || '');
  const inTopics = mk('主题标签（逗号分隔）', 'input', displayTopics(e).join(', '));
  const inTags = mk('自定义分类标签（逗号分隔）', 'input', (e.tags || []).join(', '));
  const inNotes = mk('我的复习笔记', 'textarea', (e.userEdits && e.userEdits.notes) || '');

  const actions = el('div', 'actions');
  const save = el('button', 'btn-primary', '保存补全');
  save.onclick = async () => {
    const r = await send(MSG.ENTRY_PATCH, {
      id: e.id,
      patch: {
        tags: splitList(inTags.value),
        userEdits: {
          title: inTitle.value.trim() || null,
          topics: splitList(inTopics.value),
          notes: inNotes.value.trim() || null,
          editedAt: new Date().toISOString()
        }
      }
    });
    if (r.ok) {
      await load();
      openDetail(r.entry);
      alert('已保存到本地知识库');
    } else {
      alert('保存失败：' + (r.error || '未知错误'));
    }
  };
  const del = el('button', 'ghost btn-danger', '删除该条目');
  del.onclick = async () => {
    if (!confirm('确定从本地知识库删除这条记录？此操作不可撤销。')) return;
    const r = await send(MSG.ENTRY_DELETE, { id: e.id });
    if (r.ok) {
      SELECTED.delete(e.id); // 单条删掉的条目不能留在批量选择集合里
      $('detail').hidden = true;
      await load();
    } else {
      alert('删除失败：' + (r.error || '未知错误'));
    }
  };
  actions.appendChild(save);
  actions.appendChild(del);
  form.appendChild(actions);
  s7.appendChild(form);
  body.appendChild(s7);

  $('detail').hidden = false;
}

function download(name, text, mime) {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function toMarkdown(entries) {
  return entries.map(e => {
    const k = e.knowledge || {};
    return [
      '# ' + displayTitle(e),
      '',
      '- 原链接：' + (e.sourceUrl || '—'),
      '- 作者：' + (fieldValue(e, 'author') || '—'),
      '- 收藏时间：' + fmtTime(e.firstFavoriteAt),
      '- 完整度：' + (k.completeness || 0) + '%',
      '- 自定义标签：' + ((e.tags || []).join(' / ') || '无'),
      '',
      '## 摘要',
      (k.summary && k.summary.text) || '（未生成）',
      '',
      '## 关键信息点',
      ...((k.keyPoints || []).map(p => '- ' + (p.text || p.note || '缺失'))),
      '',
      '## 主题标签',
      displayTopics(e).map(t => '#' + t).join(' ') || '（无）',
      '',
      '## 复习笔记',
      displayNotes(e) || '（无）',
      '',
      '## 缺失字段',
      ...((k.missingFields || []).map(m => '- ' + (m.label || m.key) + '：' + (m.reason || ''))),
      ''
    ].join('\n');
  }).join('\n---\n\n');
}

/* ============ 视图切换 ============ */
function switchTool(tool) {
  const views = { library: 'viewLibrary', collections: 'viewCollections', settings: 'viewSettings' };
  for (const [key, id] of Object.entries(views)) $(id).hidden = (key !== tool);
  document.querySelectorAll('#toolNav .nav-item').forEach(b => {
    b.classList.toggle('active', b.dataset.tool === tool);
  });
  if (tool === 'library') {
    document.querySelectorAll('#nav .nav-item').forEach(b => {
      b.classList.toggle('active', b.dataset.view === VIEW);
    });
  }
  if (tool === 'settings') loadApiConfig();
}

/* ============ API 配置 ============ */
function modeFromRadio() {
  const r = document.querySelector('input[name="mode"]:checked');
  return r ? r.value : 'local';
}
function detectPreset(endpoint) {
  const url = String(endpoint || '').toLowerCase();
  for (const [key, p] of Object.entries(API_PRESETS)) {
    if (key === 'custom' || !p.endpoint) continue;
    const host = new URL(p.endpoint).hostname;
    if (url.indexOf(host) >= 0) return key;
  }
  return 'custom';
}
function applyApiFields(cfg) {
  const mode = cfg.mode || 'local';
  const radio = document.querySelector(`input[name="mode"][value="${mode}"]`);
  if (radio) radio.checked = true;
  $('apiEndpoint').value = cfg.endpoint || '';
  $('apiKey').value = cfg.apiKey || '';
  $('apiModel').value = cfg.model || '';
  $('apiTemp').value = cfg.temperature ?? 0.2;
  $('apiPreset').value = detectPreset(cfg.endpoint);
  $('apiFields').style.display = mode === 'local' ? 'none' : '';
}
function applyPreset(key) {
  const p = API_PRESETS[key];
  if (!p) return;
  // 只填接口地址：模型名一律由 /models 实时拉取或用户手填，绝不写死。
  if (p.endpoint) $('apiEndpoint').value = p.endpoint;
  $('apiModelList').innerHTML = '';
  setStatus('apiStatus',
    `${p.label}：接口地址已填好。请填 API Key 后点「拉取模型列表」获取当前可用模型` +
    (p.doc ? `；模型文档：${p.doc}` : '。'), null);
}

/** 从服务商 GET /models 实时拉取模型，填进 datalist；不覆盖用户已填的模型名 */
async function fetchModels() {
  const cfg = collectApiConfig();
  if (!cfg.endpoint || !cfg.apiKey) {
    setStatus('apiStatus', '请先填写接口地址和 API Key，再拉取模型列表。', false);
    return;
  }
  // /models 也需要目标域授权
  try {
    const origin = new URL(cfg.endpoint).origin + '/*';
    await chrome.permissions.request({ origins: [origin] });
  } catch (_) {}
  setStatus('apiStatus', '正在拉取模型列表…', null);
  const r = await send(MSG.API_MODELS, { config: cfg });
  if (!r.ok || !Array.isArray(r.models) || !r.models.length) {
    setStatus('apiStatus', '拉取失败：' + (r.error || '未返回模型列表') +
      ' 你可以直接在「模型名」里手动填写服务商控制台给出的 ID。', false);
    return;
  }
  const dl = $('apiModelList');
  dl.innerHTML = '';
  r.models.forEach(m => {
    const o = document.createElement('option');
    o.value = m.id;
    if (m.name && m.name !== m.id) o.label = m.name;
    dl.appendChild(o);
  });
  if (!$('apiModel').value.trim()) $('apiModel').value = r.models[0].id;
  setStatus('apiStatus',
    `已获取 ${r.models.length} 个模型（来源 ${r.url || 'GET /models'}）。点击「模型名」输入框可下拉选择，也可手填。` +
    (r.error ? ' ' + r.error : ''), true);
}
async function loadApiConfig() {
  const r = await send(MSG.API_CONFIG_GET);
  if (r.ok && r.config) applyApiFields(r.config);
}
function collectApiConfig() {
  return {
    enabled: modeFromRadio() !== 'local',
    mode: modeFromRadio(),
    endpoint: $('apiEndpoint').value.trim(),
    apiKey: $('apiKey').value.trim(),
    model: $('apiModel').value.trim(),
    temperature: Math.max(0, Math.min(1, parseFloat($('apiTemp').value) || 0))
  };
}
function setStatus(id, text, ok) {
  const n = $(id);
  n.hidden = false;
  n.className = 'api-status ' + (ok === true ? 'ok' : ok === false ? 'err' : '');
  n.textContent = text;
}

/* ============ 收藏夹导入 ============ */
async function scanCollections() {
  const box = $('importResult');
  box.hidden = false;
  box.className = 'import-result';
  box.textContent = '正在扫描当前页…';
  // 先让用户在抖音收藏夹页，然后 SW 转发给该 tab 的 content script 扫描
  const r = await send(MSG.IMPORT_COLLECTIONS);
  if (!r.ok) {
    setStatus('importResult', '导入失败：' + (r.error || '请先打开抖音收藏夹页并重新加载扩展'), false);
    return;
  }
  const d = r.data || {};
  const n = d.collected ?? d.scanned ?? 0;
  box.className = 'import-result ' + (n > 0 ? 'ok' : '');
  if (d.pageUrl) box.dataset.pageUrl = d.pageUrl;
  box.textContent =
    `扫描完成：识别到 ${d.cards ?? 0} 个视频卡片，写入 ${d.added ?? 0} 条` +
    `（页面链接 ${d.rawLinks ?? 0} 个，已收藏按钮 ${d.favoriteButtons ?? 0} 个，跳过 ${d.skipped ?? 0} 个）。\n` +
    (d.reason ? `说明：${d.reason}` : '') +
    (d.pageUrl ? `\n当前页：${d.pageUrl}` : '');
}

function bind() {
  $('search').addEventListener('input', render);

  // ---- 批量删除：全选当前结果 / 反选 / 清空 / 删除选中 ----
  $('chkSelectAllFiltered').onchange = (ev) => {
    if (ev.target.checked) VISIBLE.forEach(e => SELECTED.add(e.id));
    else VISIBLE.forEach(e => SELECTED.delete(e.id));
    render();
  };
  $('btnSelectInverse').onclick = () => {
    VISIBLE.forEach(e => {
      if (SELECTED.has(e.id)) SELECTED.delete(e.id); else SELECTED.add(e.id);
    });
    render();
  };
  $('btnSelectClear').onclick = () => { SELECTED.clear(); render(); };
  $('btnBulkDelete').onclick = async () => {
    const ids = [...SELECTED];
    if (!ids.length) return;
    const scope = ACTIVE_BUCKET ? `\n当前筛选：${timeBucketLabel(ACTIVE_BUCKET)}` : '';
    if (!confirm(`确定从本地知识库删除选中的 ${ids.length} 条记录？\n` +
      `此操作不可撤销，建议先「导出 JSON」备份。${scope}`)) return;
    // 删除不可撤销：先确认后台确实是新版，避免旧 SW 静默不响应只留下一句「未知错误」
    const backend = await checkBackend();
    if (!backend.ok) { alert('无法批量删除：\n' + backend.error); return; }
    const r = await send(MSG.ENTRY_DELETE_BATCH, { ids });
    if (!r.ok) { alert('批量删除失败：' + (r.error || '未知错误')); return; }
    SELECTED.clear();
    if (CURRENT && ids.includes(CURRENT.id)) $('detail').hidden = true;
    await load();
    alert(`已删除 ${r.deleted ?? ids.length} 条本地记录。`);
  };

  // ---- 时间分级侧栏：单选切换，与「视图 / 标签 / 搜索」叠加生效 ----
  document.querySelectorAll('#timeNav .nav-item').forEach(b => {
    b.onclick = () => {
      ACTIVE_BUCKET = ACTIVE_BUCKET === b.dataset.bucket ? null : b.dataset.bucket;
      switchTool('library');
      renderSidebar();
      render();
    };
  });

  // 工具视图切换
  document.querySelectorAll('#toolNav .nav-item').forEach(b => {
    b.onclick = () => switchTool(b.dataset.tool);
  });
  $('nav').addEventListener('click', (e) => {
    const b = e.target.closest('.nav-item');
    if (!b) return;
    switchTool('library');
  });

  // API 设置：模式切换显示/隐藏字段；预设自动填充
  document.querySelectorAll('input[name="mode"]').forEach(r => {
    r.addEventListener('change', () => {
      $('apiFields').style.display = modeFromRadio() === 'local' ? 'none' : '';
    });
  });
  $('apiPreset').addEventListener('change', (e) => applyPreset(e.target.value));
  $('btnFetchModels').onclick = fetchModels;

  // API 设置
  $('btnSaveApi').onclick = async () => {
    const cfg = collectApiConfig();
    if (cfg.enabled && (!cfg.endpoint || !cfg.apiKey || !cfg.model)) {
      setStatus('apiStatus', 'LLM / 深度模式需要填写接口地址、API Key 和模型名。', false);
      return;
    }
    // 外发模式需要目标域的访问权限，向用户请求（可拒绝，拒绝则没法外发）
    if (cfg.enabled && cfg.endpoint) {
      try {
        const origin = new URL(cfg.endpoint).origin + '/*';
        const granted = await chrome.permissions.request({ origins: [origin] });
        if (!granted) {
          setStatus('apiStatus', '你拒绝了接口域的访问授权，AI 增强不会生效。配置仍已保存。', false);
        }
      } catch (_) {}
    }
    const r = await send(MSG.API_CONFIG_SET, { config: cfg });
    setStatus('apiStatus', r.ok
      ? '配置已保存到本机。' + (cfg.enabled ? ' 之后新收藏的视频会用该 API 整理。' : ' 当前为纯本地模式，零外发。')
      : '保存失败：' + (r.error || '未知错误'), r.ok);
  };
  $('btnTestApi').onclick = async () => {
    setStatus('apiStatus', '正在测试连接…', null);
    const r = await send(MSG.API_TEST, { config: collectApiConfig() });
    setStatus('apiStatus', r.ok ? '连接成功：' + (r.reply || '模型已响应') : '连接失败：' + (r.error || '未知错误'), r.ok);
  };
  $('btnEnhanceAll').onclick = async () => {
    setStatus('enhanceStatus', '正在整理，请稍候…', null);
    const r = await send(MSG.AI_ENHANCE_BATCH);
    if (!r.ok) { setStatus('enhanceStatus', '失败：' + (r.error || '未知错误'), false); return; }
    setStatus('enhanceStatus', `完成：成功 ${r.enhanced || 0} 条，失败 ${r.failed || 0} 条。`, true);
    await load();
  };
  $('btnEnhanceOne').onclick = async () => {
    if (!CURRENT) return;
    setStatus('enhanceStatus', '正在整理本条…', null);
    const r = await send(MSG.AI_ENHANCE, { id: CURRENT.id });
    if (!r.ok) { setStatus('enhanceStatus', '失败：' + (r.error || '未知错误'), false); return; }
    await load();
    openDetail(r.entry || CURRENT);
  };
  $('btnDeepOne').onclick = () => { if (CURRENT) runDeepAnalyze(CURRENT); };
  $('btnDeepAll').onclick = async () => {
    const backend = await checkBackend();
    if (!backend.ok) { setStatus('deepStatus', '无法整理：' + backend.error, false); return; }
    setStatus('deepStatus', '正在整理有补充材料的条目…', null);
    const r = await send(MSG.DEEP_ANALYZE_BATCH);
    if (!r.ok) { setStatus('deepStatus', '失败：' + (r.error || '未知错误'), false); return; }
    setStatus('deepStatus',
      `完成：整理 ${r.done || 0} 条，跳过无材料 ${r.skipped || 0} 条，失败 ${r.failed || 0} 条。`, true);
    await load();
  };

  // 收藏夹导入
  $('btnScanCollections').onclick = scanCollections;
  $('btnOpenDouyin').onclick = () => {
    chrome.tabs.create({ url: 'https://www.douyin.com/user/self?showTab=collect' });
  };

  document.querySelectorAll('#nav .nav-item').forEach(b => {
    b.onclick = () => {
      document.querySelectorAll('#nav .nav-item').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      VIEW = b.dataset.view;
      render();
    };
  });
  $('closeDetail').onclick = () => { $('detail').hidden = true; };
  $('closeDiag').onclick = () => { $('diagPanel').hidden = true; };

  $('btnExportJson').onclick = () => {
    download('douyin-kb-' + new Date().toISOString().slice(0, 10) + '.json',
      JSON.stringify({ schemaVersion: 1, exportedAt: new Date().toISOString(), entries: ALL },
        null, 2), 'application/json');
  };
  $('btnExportMd').onclick = () => {
    download('douyin-kb-' + new Date().toISOString().slice(0, 10) + '.md',
      toMarkdown(ALL), 'text/markdown;charset=utf-8');
  };
  $('btnImport').onclick = () => $('importFile').click();
  $('importFile').onchange = async (ev) => {
    const file = ev.target.files && ev.target.files[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const arr = Array.isArray(data) ? data : (data.entries || []);
      const r = await send(MSG.ENTRY_IMPORT, { entries: arr });
      alert('导入完成：新增/更新 ' + (r.imported || 0) + ' 条');
      await load();
    } catch (err) {
      alert('导入失败：' + (err && err.message ? err.message : String(err)));
    }
    ev.target.value = '';
  };

  $('btnDiagnose').onclick = async () => {
    const r = await send(MSG.DIAGNOSE_STORE);
    const box = $('diagBody');
    box.replaceChildren();
    const d = r.ok ? r.data : null;
    box.appendChild(el('p', '', d
      ? `存储条目：${d.total} 条；平均完整度：${d.avgCompleteness}%；缺失字段合计：${d.totalMissingFields} 处`
      : '诊断失败：' + (r.error || '未知错误')));
    box.appendChild(el('b', '', '验证插件是否已注入抖音页面：'));
    box.appendChild(el('p', '', '在抖音标签页按 F12 打开控制台，输入 document.documentElement.getAttribute("data-dykb") 。返回 "1" 表示已注入；返回 null 说明注入失败（检查：扩展已启用、已点「重新加载」、地址是 www.douyin.com、不是 InPrivate 窗口）。'));
    box.appendChild(el('p', '', '若返回 "1" 但收藏无反应：在控制台敲 document.querySelectorAll(\'[data-e2e*="collect" i],[data-e2e*="favorite" i]\').length ，返回 0 说明选择器没匹配上。实测抖音推荐流为 data-e2e="video-player-collect"，已内置。若仍为 0，把页面截图发我更新适配层。'));
    box.appendChild(el('p', '', '手动兜底（已注入时）：在抖音视频页收藏后，控制台输入 document.dispatchEvent(new CustomEvent("dykb-collect-now")) 即可立即入库。注意：插件的诊断对象 __DYKB__ 在隔离世界，普通控制台访问不到，不要用它验证。'));
    box.appendChild(el('p', '', '合规边界：本插件不读取 Cookie、不发起网络请求、不采集未主动收藏的视频。'));
    $('diagPanel').hidden = false;
  };
}

bind();
load();
