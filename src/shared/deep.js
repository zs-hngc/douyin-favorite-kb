/**
 * 深度整理核心（纯函数，SW 与管理台共用，可单测）
 * ---------------------------------------------------------------------------
 * 要解决的问题（2026-12-11 用户实测反馈）：
 *   「整理不太好，因为都不知道整理不了视频里面的核心内容。比如一个科普视频，
 *     如何能够让它整理出来视频里面的关键内容？」
 * 取证结论：旧链路的输入只有 title/description/author/topics，摘要就是「标题 — 描述」
 * 截断，LLM 的 prompt 也只发这些文本并禁止编造。科普视频的知识在口播音频与画面
 * 文字里，DOM 里没有 —— 输出信息量不可能超过输入，换个更强的模型也解决不了。
 *
 * 本模块的路线（用户选定）：把「用户主动补充的字幕 / 文案」升为一等输入，
 * 产出科普向结构化知识，并对每一段标注依据来源，杜绝把推断写成事实。
 *
 * 合规红线（务必保持）：
 *   - 只处理用户主动粘贴/导入的文本，以及页面已渲染的可见文本；
 *   - 不下载视频、不解码音轨、不做 ASR / OCR、不构造站点接口请求；
 *   - LLM 模式下外发的仍然只是文本（补充材料 + 可见文本），绝不含视频文件；
 *   - 材料不足时明确写「无法整理」，不编造核心结论。
 */
export const DEEP_FIELDS = Object.freeze([
  { key: 'coreConclusion', label: '核心结论', kind: 'text', hint: '这条视频最想让人接受的一个判断' },
  { key: 'keyPoints', label: '关键知识点', kind: 'list', hint: '支撑结论的事实、数据、机制' },
  { key: 'steps', label: '论证 / 演示步骤', kind: 'list', hint: '怎么得出结论：实验、推导、操作流程' },
  { key: 'glossary', label: '术语表', kind: 'glossary', hint: '材料里真实出现过的术语及解释' },
  { key: 'conditions', label: '适用条件与局限', kind: 'list', hint: '结论成立的前提、边界、例外' },
  { key: 'uncertainties', label: '存疑点', kind: 'list', hint: '材料没说清、需回看或另查的问题' }
]);

/** 来源标记：UI 会把每段依据显示成徽标，避免「模型归纳」被当成视频原话 */
export const SOURCE_LABELS = Object.freeze({
  supplement: '补充材料',
  page: '页面可见文本',
  model: '模型归纳',
  local: '本地规则提取',
  unknown: '来源未标注'
});

export const MIN_MATERIAL_CHARS = 20;   // 短于这个长度视为「没有可用转写」
export const MAX_MATERIAL_CHARS = 100000; // 防止超大文本把 prompt 撑爆

const NOISE = /^(点赞|关注|转发|评论|收藏|双击|家人们|老铁|感谢观看|谢谢观看|求关注|下期见|记得|一键三连|点个|支持的|喜欢的|哈+|啊+|嗯+|哦+)/;

function str(x) { return typeof x === 'string' ? x.trim() : ''; }
function list(x) { return Array.isArray(x) ? x.map(str).filter(Boolean) : []; }
function nowIso(meta) { return (meta && meta.generatedAt) || new Date().toISOString(); }

function cleanLine(s) {
  return String(s || '')
    .replace(/<[^>]*>/g, '')                 // VTT 内联标签 <c>, <v ...>
    .replace(/&(?:nbsp|amp|lt|gt|quot);/g, ' ')
    .replace(/[\u200b\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const TIME_RE = /(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3})\s*-->/;
const SEQ_RE = /^\d+$/;
const VTT_META_RE = /^(?:WEBVTT|NOTE|STYLE|REGION|align:|position:|line:|size:|vertical:)/i;

/**
 * 解析用户导入 / 粘贴的字幕或文案。
 * 支持 .srt / .vtt（去序号、时间码、内联标签，合并滚动字幕重复行）与纯文本。
 * 返回 { text, segments, sourceType, hasTimeline, charCount, lineCount, truncated, fileName }。
 * 纯函数：不读文件、不联网；文件读取由管理台的 FileReader 完成后把字符串传进来。
 */
export function parseSupplement(raw, fileName) {
  const name = String(fileName || '').toLowerCase();
  const input = String(raw || '').replace(/\r\n?/g, '\n');
  const looksTimed = TIME_RE.test(input);
  const sourceType = /\.vtt$/.test(name) || (!/\.srt$/.test(name) && /^WEBVTT/m.test(input))
    ? 'vtt'
    : (/\.srt$/.test(name) || looksTimed ? 'srt' : 'text');

  let text = '';
  let segments = [];

  if (sourceType === 'text') {
    const lines = input.split('\n').map(cleanLine).filter(Boolean);
    text = dedupeRolling(lines).join('\n');
  } else {
    // 按空行切 cue；VTT 的 NOTE / STYLE 块整块跳过
    const blocks = input.split(/\n{2,}/);
    for (const block of blocks) {
      if (VTT_META_RE.test(block.trim().split('\n')[0])) continue;
      let start = '';
      const lines = [];
      for (const rawLine of block.split('\n')) {
        const m = rawLine.match(TIME_RE);
        if (m) { start = m[1]; continue; }
        if (SEQ_RE.test(rawLine.trim()) || VTT_META_RE.test(rawLine.trim())) continue;
        const c = cleanLine(rawLine);
        if (c) lines.push(c);
      }
      const joined = dedupeRolling(lines).join(' ');
      if (!joined) continue;
      segments.push({ start: start || null, text: joined });
    }
    text = dedupeRolling(segments.map(s => s.text)).join('\n');
  }

  let truncated = false;
  if (text.length > MAX_MATERIAL_CHARS) {
    text = text.slice(0, MAX_MATERIAL_CHARS);
    truncated = true;
  }
  return {
    text,
    segments: truncated ? [] : segments,
    sourceType,
    hasTimeline: segments.length > 0,
    charCount: text.length,
    lineCount: text ? text.split('\n').length : 0,
    truncated,
    fileName: String(fileName || '')
  };
}

/**
 * 滚动字幕常见形态：下一 cue 重复上一句，或逐字累积成更长的一句。
 * 这里做保守去重：完全相同跳过；新行是上一行的扩展则替换；上一行更全则跳过新行。
 */
function dedupeRolling(lines) {
  const out = [];
  for (const line of lines) {
    if (!line) continue;
    const prev = out[out.length - 1];
    if (prev && line === prev) continue;
    if (prev && line.startsWith(prev) && line.length > prev.length) { out[out.length - 1] = line; continue; }
    if (prev && prev.startsWith(line) && prev.length > line.length) continue;
    out.push(line);
  }
  return out;
}

/**
 * 从条目组装深度整理的输入。
 * 优先级：用户补充材料 > 页面已渲染字幕 > 仅可见文本（此时判定为无转写）。
 * 返回对象里不含任何视频二进制 / 媒体 URL，只有文本。
 */
export function buildDeepSource(entry) {
  const u = (entry && entry.userEdits) || {};
  const sup = u.supplement && typeof u.supplement === 'object' ? u.supplement : null;
  const f = (entry && entry.fields) || {};
  const val = (k) => {
    const v = f[k] && f[k].value;
    return Array.isArray(v) ? v.join(' / ') : (v ? String(v) : '');
  };

  const supText = sup ? str(sup.text) : '';
  const pageCaption = str(val('subtitle'));
  const material = supText || pageCaption;
  const materialSource = supText ? 'supplement' : (pageCaption ? 'page-caption' : 'none');

  const pageParts = [
    val('title') && '标题：' + val('title'),
    val('author') && '作者：' + val('author'),
    val('description') && '描述：' + val('description'),
    val('topics') && '话题：' + val('topics')
  ].filter(Boolean);

  return {
    material,
    materialSource,
    supplement: sup,
    pageText: pageParts.join('\n') || '（页面未提供可见文本）',
    hasTranscript: material.length >= MIN_MATERIAL_CHARS,
    charCount: material.length
  };
}

export function hasTranscript(entry) {
  return buildDeepSource(entry).hasTranscript;
}

/** 没有转写材料时返回的结构：明确说「整理不了」，绝不生成看起来像读懂了视频的内容 */
export function noTranscriptResult(meta) {
  const fields = {};
  DEEP_FIELDS.forEach(d => {
    fields[d.key] = { value: d.kind === 'text' ? '' : [], kind: d.kind, source: 'unknown', sourceLabel: SOURCE_LABELS.unknown };
  });
  return {
    status: 'no-transcript',
    generatedBy: 'none',
    model: null,
    mode: null,
    generatedAt: nowIso(meta),
    fields,
    caveat: '视频内容未获取：当前只有页面标题 / 描述等可见文本，无法整理出视频里的核心内容。' +
      '请先在详情里补充字幕或文案（粘贴抖音复制的文案，或导入 .srt / .vtt / .txt），再点「深度整理本条」。',
    materialSource: 'none'
  };
}

/**
 * 科普向结构化提示词。
 * 关键点：① 只依据材料；② 每段标注依据来源；③ 找不到依据就进存疑点，不许补写；
 *         ④ 术语只收材料里出现过的；⑤ 严格 JSON。
 */
export function buildDeepPrompt(src) {
  return [
    '你是科普内容整理助手。下面是一条用户主动收藏的短视频的「补充材料」（用户手动粘贴或导入的字幕 / 文案），',
    '以及页面上可见的文本。请只依据这些材料整理，不要编造视频里没有出现的内容。',
    '目标：让一个没看过视频的人，能抓住这条科普视频的核心内容、依据与边界。',
    '严格只输出 JSON，不要 Markdown 代码块，不要解释性文字。格式：',
    JSON.stringify({
      coreConclusion: '一句话核心结论',
      keyPoints: ['知识点1', '知识点2'],
      steps: ['论证或演示步骤1'],
      glossary: [{ term: '术语', explain: '材料中的解释' }],
      conditions: ['适用条件 / 局限 / 例外'],
      uncertainties: ['材料没说清、需回看或另查的问题'],
      sources: {
        coreConclusion: 'supplement | page | model',
        keyPoints: 'supplement | page | model',
        steps: 'supplement | page | model',
        glossary: 'supplement | page | model',
        conditions: 'supplement | page | model',
        uncertainties: 'supplement | page | model'
      }
    }),
    '规则：',
    '1. 每一条都要能在材料中找到依据；找不到依据的内容不要写进结论或知识点，改放进 uncertainties。',
    '2. sources 标注该段的主要依据：supplement=用户补充的字幕/文案，page=页面可见文本，model=基于前两者的归纳。',
    '3. 术语表只收录材料中真实出现过的术语，解释必须来自材料。',
    '4. 材料不足时相应字段给空字符串 / 空数组，并在 uncertainties 写明「材料不足，无法判断」。',
    '5. coreConclusion 必须是一句话；若材料不足以得出唯一结论，留空字符串并说明原因。',
    '',
    '--- 补充材料（用户主动提供，' + (src.materialSource === 'supplement' ? '手动粘贴/导入' : '页面已渲染字幕') + '）---',
    src.material || '（无）',
    '',
    '--- 页面可见文本（仅供参考，不是视频内容）---',
    src.pageText
  ].join('\n');
}

/** 归一化 LLM 返回：强制类型、过滤脏数据、每段补来源标签 */
export function normalizeDeepResult(parsed, meta) {
  const p = (parsed && typeof parsed === 'object') ? parsed : {};
  const rawSources = (p.sources && typeof p.sources === 'object') ? p.sources : {};
  const allowed = new Set(Object.keys(SOURCE_LABELS));
  const srcOf = (k) => (allowed.has(rawSources[k]) ? rawSources[k] : 'unknown');

  const glossary = Array.isArray(p.glossary) ? p.glossary
    .map(x => (x && typeof x === 'object')
      ? { term: str(x.term), explain: str(x.explain) }
      : { term: str(x), explain: '' })
    .filter(x => x.term) : [];

  const values = {
    coreConclusion: str(p.coreConclusion),
    keyPoints: list(p.keyPoints),
    steps: list(p.steps),
    glossary,
    conditions: list(p.conditions),
    uncertainties: list(p.uncertainties)
  };

  const fields = {};
  DEEP_FIELDS.forEach(d => {
    const source = srcOf(d.key);
    fields[d.key] = { value: values[d.key], kind: d.kind, source, sourceLabel: SOURCE_LABELS[source] };
  });

  return {
    status: 'ok',
    generatedBy: 'llm',
    model: (meta && meta.model) || null,
    mode: (meta && meta.mode) || null,
    generatedAt: nowIso(meta),
    fields,
    caveat: '整理依据为用户补充的字幕 / 文案与页面可见文本，插件未解码视频画面与音频。' +
      '标注「模型归纳」的内容是模型基于材料的概括，不是视频原话；关键结论请回看原链接核实。',
    materialSource: (meta && meta.materialSource) || 'supplement'
  };
}

/**
 * 纯本地规则兜底（未配置 API 或请求失败时）。
 * 诚实边界：只做句子切分与术语候选，不生成「核心结论」、不还原论证步骤 ——
 * 这两件需要语义归纳，本地规则做不到，硬写就是编造。
 */
export function localDeepFallback(src, meta) {
  const material = (src && src.material) || '';
  const sentences = material
    .split(/[。！？!?\n；;｜|]+/)
    .map(s => s.replace(/\s+/g, ' ').trim())
    .filter(s => s.length >= 6 && !NOISE.test(s));

  const keyPoints = sentences.slice(0, 8);
  const glossary = [];
  // 长模式放前面：'是指' / '指的是' 要整体命中，否则会被单字 '是' 抢先切开
  const termRe = /([\u4e00-\u9fa5A-Za-z0-9]{2,14}?)\s*(?:指的是|是指|称为|叫做|是|指|即)\s*([^。；;\n]{2,80})/g;
  let m;
  while ((m = termRe.exec(material)) && glossary.length < 12) {
    glossary.push({ term: m[1], explain: m[2].trim() });
  }

  const fields = {};
  // 空值必须按 kind 区分：文本段给 ''，列表/术语段给 []，否则 UI 遍历时类型不一致
  DEEP_FIELDS.forEach(d => {
    fields[d.key] = { value: d.kind === 'text' ? '' : [], kind: d.kind, source: 'local', sourceLabel: SOURCE_LABELS.local };
  });
  fields.keyPoints = { value: keyPoints, kind: 'list', source: 'local', sourceLabel: SOURCE_LABELS.local };
  fields.glossary = { value: glossary, kind: 'glossary', source: 'local', sourceLabel: SOURCE_LABELS.local };
  fields.uncertainties = {
    value: [
      '本地规则不做结论归纳与论证还原：核心结论、演示步骤、适用条件需人工填写或配置 LLM 后重新整理。',
      '以上知识点是原句切分结果，未经语义校验，请回看原链接核实。'
    ],
    kind: 'list', source: 'local', sourceLabel: SOURCE_LABELS.local
  };

  return {
    status: 'partial-local',
    generatedBy: 'local-rules-deep-v1',
    model: null,
    mode: 'local',
    generatedAt: nowIso(meta),
    fields,
    caveat: '当前为纯本地规则提取（零外发），只做了句子切分与术语候选，未做模型归纳，' +
      '不构成对视频内容的完整理解。配置并开启 LLM / 深度整理后可得到完整的结构化结果。',
    materialSource: (src && src.materialSource) || 'none'
  };
}
