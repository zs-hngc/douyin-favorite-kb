/**
 * LLM 增强模块（外发 opt-in）
 * ---------------------------------------------------------------------------
 * 合规要点：
 *   - 只有用户显式配置 endpoint/key/model 且 mode != 'local' 时才会发请求；
 *   - 只发送用户主动收藏视频的「可见文本」（标题/描述/作者/话题/字幕）；
 *   - 不发 Cookie、不发账号信息、不发视频文件、不批量构造请求；
 *   - 失败一律回退到本地规则结果，不阻断收藏主流程。
 * 接口兼容 OpenAI Chat Completions（DeepSeek / OpenAI / 通义等）。
 */
import { API_CONFIG_KEY, DEFAULT_API_CONFIG, isApiReady, normalizeEndpoint,
  deriveModelsEndpoint, API_PRESETS } from '../shared/protocol.js';
import { buildDeepSource, buildDeepPrompt, normalizeDeepResult, localDeepFallback,
  noTranscriptResult } from '../shared/deep.js';

/** 读取 API 配置（合并默认值）；顺带把历史遗留的根域名补全为完整路径 */
export async function getApiConfig() {
  const r = await chrome.storage.local.get([API_CONFIG_KEY]);
  const cfg = { ...DEFAULT_API_CONFIG, ...(r[API_CONFIG_KEY] || {}) };
  cfg.endpoint = normalizeEndpoint(cfg.endpoint);
  return cfg;
}

/** 保存 API 配置；apiKey 只写本地 storage.local */
export async function setApiConfig(config) {
  const cfg = {
    enabled: !!config.enabled,
    mode: ['local', 'llm', 'vision'].includes(config.mode) ? config.mode : 'local',
    endpoint: normalizeEndpoint(config.endpoint),
    apiKey: String(config.apiKey || '').trim(),
    model: String(config.model || '').trim(),
    // 结构化整理用低温度：限幅 0~1，避免高温度导致输出飘、不遵守 JSON
    temperature: Number.isFinite(+config.temperature)
      ? Math.max(0, Math.min(1, +config.temperature)) : 0.2,
    timeoutMs: 20000,
    lastTest: config.lastTest || null
  };
  await chrome.storage.local.set({ [API_CONFIG_KEY]: cfg });
  return cfg;
}

/** 从条目里抽取要发送的可见文本（不发送用户手动补全以外的数据） */
function buildSourceText(entry) {
  const f = entry.fields || {};
  const val = (k) => (f[k] && f[k].value) || '';
  const topics = Array.isArray(val('topics')) ? val('topics').join(' / ') : '';
  // 页面已渲染的字幕字段（vision 深度整理会用到；拿不到就是空）
  const extra = f.subtitle && f.subtitle.value ? String(f.subtitle.value) : '';
  const parts = [
    val('title') && '标题：' + val('title'),
    val('author') && '作者：' + val('author'),
    val('description') && '描述：' + val('description'),
    topics && '话题：' + topics,
    extra && '字幕/补充：' + extra
  ].filter(Boolean);
  return parts.join('\n') || '（页面未提供可见文本）';
}

function buildPrompt(entry, mode) {
  const source = buildSourceText(entry);
  const deep = mode === 'vision';
  return [
    '你是知识整理助手。下面是一条用户主动收藏的短视频在页面上可见的文本信息。',
    '请仅依据这些信息整理，不要编造画面里没出现的内容；信息不足就写「可见信息不足」。',
    deep
      ? '在摘要之外，尽量提炼可执行的要点、适用场景与需要注意的地方。'
      : '输出简洁、准确。',
    '严格只输出 JSON，不要 Markdown 代码块，不要解释性文字。格式：',
    '{"summary":"...","keyPoints":["...","..."],"topics":["..."],"notes":"适合复习/检索的简短笔记"}',
    '',
    '---可见文本---',
    source
  ].join('\n');
}

/** 调 OpenAI 兼容接口；返回解析后的 JSON 对象 */
async function callLLM(cfg, prompt) {
  // 请求出口统一补全路径：配置可能来自「测试连接」的临时表单输入或历史根域名配置，
  // 只在 setApiConfig 里规范化是不够的，这里再做一次兜底，杜绝 404。
  const endpoint = normalizeEndpoint(cfg.endpoint);
  if (!endpoint) throw new Error('请填写接口地址');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs || 20000);
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + cfg.apiKey
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: cfg.temperature ?? 0.2,
        messages: [
          { role: 'system', content: '你是严格输出 JSON 的知识整理助手。' },
          { role: 'user', content: prompt }
        ]
      })
    });
    if (!resp.ok) {
      const raw = (await resp.text()).slice(0, 200);
      let msg;
      if (resp.status === 401 || resp.status === 403) msg = 'API Key 无效或无权限（401/403），请检查 Key 是否正确、是否有该模型权限。';
      else if (resp.status === 404) msg = '接口返回 404：本次实际请求 ' + endpoint + '。若服务商要求 /v1 前缀，请手动把地址写成完整路径（如 https://api.deepseek.com/v1/chat/completions）；也可用「拉取模型列表」验证地址是否正确。';
      else if (resp.status === 429) msg = '请求过于频繁（429），请稍后再试。';
      else if (resp.status >= 500) msg = `服务商服务器错误（${resp.status}），请稍后再试。`;
      else if (/model/i.test(raw)) msg = '模型名可能不对：' + raw;
      else msg = `HTTP ${resp.status}：${raw}`;
      throw new Error(msg);
    }
    const data = await resp.json();
    const content = data && data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content : '';
    if (!content) throw new Error('响应无内容');
    // 兼容模型偶尔套 ```json 代码块
    const cleaned = String(content).replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    return { parsed: JSON.parse(cleaned), raw: content };
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('请求超时（20 秒），请稍后重试。');
    if (e instanceof TypeError || /Failed to fetch|NetworkError/i.test(String(e && e.message))) {
      throw new Error('无法连接到接口：可能是域名未授权、网络不通或地址错误。请确认保存配置时允许了域访问授权。');
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** 测试连接：返回模型的一句回复 */
export async function testConnection(config) {
  const cfg = { ...DEFAULT_API_CONFIG, ...config };
  if (!cfg.endpoint || !cfg.apiKey || !cfg.model) throw new Error('请填写接口地址、API Key 和模型名');
  const r = await callLLM(cfg, '请只回复 JSON：{"ok":"connected"}');
  return r.parsed.ok || r.raw.slice(0, 60);
}

/**
 * 用 AI 结果增强条目。不修改原始可见字段与用户手动补全，
 * 只写 knowledge.ai（含来源标记与生成时间），失败时写 aiError。
 */
export async function enhanceEntry(entry, config) {
  const cfg = { ...DEFAULT_API_CONFIG, ...config };
  if (!isApiReady(cfg)) throw new Error('API 未配置或未开启');
  try {
    const r = await callLLM(cfg, buildPrompt(entry, cfg.mode));
    const p = r.parsed || {};
    return {
      ...entry,
      knowledge: {
        ...(entry.knowledge || {}),
        ai: {
          enabled: true,
          mode: cfg.mode,
          model: cfg.model,
          summary: typeof p.summary === 'string' ? p.summary : null,
          keyPoints: Array.isArray(p.keyPoints) ? p.keyPoints.filter(x => typeof x === 'string') : [],
          topics: Array.isArray(p.topics) ? p.topics.filter(x => typeof x === 'string') : [],
          notes: typeof p.notes === 'string' ? p.notes : null,
          generatedAt: new Date().toISOString(),
          source: 'user-configured-api'
        }
      }
    };
  } catch (e) {
    return {
      ...entry,
      knowledge: {
        ...(entry.knowledge || {}),
        aiError: String((e && e.message) || e),
        aiErrorAt: new Date().toISOString()
      }
    };
  }
}

/**
 * 深度整理（v2.3.0）：以用户主动补充的字幕 / 文案为主输入，产出科普向结构化知识。
 * ---------------------------------------------------------------------------
 * 三条硬约束（对应用户「整理不出视频核心内容」的反馈）：
 *   1) 没有转写材料 → 不调 LLM，直接返回 no-transcript，明确写「整理不了」，
 *      绝不拿标题/描述包装成看起来读懂了视频的内容；
 *   2) 未配 API 或纯本地模式 → 走本地规则兜底，零外发，且不编造核心结论；
 *   3) 外发的仍然只是文本（补充材料 + 页面可见文本），绝不含视频文件；
 *      LLM 失败回退本地兜底并记 deepError，不阻断主流程。
 */
export async function analyzeDeep(entry, config) {
  const cfg = { ...DEFAULT_API_CONFIG, ...(config || {}) };
  const src = buildDeepSource(entry);
  const base = { ...((entry && entry.knowledge) || {}) };
  const withDeep = (deep, err, errAt) => ({
    ...entry,
    knowledge: { ...base, deep, deepError: err ?? null, deepErrorAt: errAt ?? null }
  });

  if (!src.hasTranscript) {
    return withDeep(noTranscriptResult(), null, null);
  }
  if (!isApiReady(cfg)) {
    return withDeep(localDeepFallback(src), null, null);
  }
  try {
    const r = await callLLM(cfg, buildDeepPrompt(src));
    const deep = normalizeDeepResult(r.parsed, {
      model: cfg.model, mode: cfg.mode, materialSource: src.materialSource
    });
    return withDeep(deep, null, null);
  } catch (e) {
    return withDeep(localDeepFallback(src), String((e && e.message) || e), new Date().toISOString());
  }
}

/**
 * 拉取服务商当前可用模型列表（GET /models，OpenAI 兼容）。
 * ---------------------------------------------------------------------------
 * 设计要点：模型名绝不写死。展示名（name）与调用 ID（id）可能不同，
 * 新版本（如 V4.1）随时上线、旧别名会被退役——一律以接口实时返回为准。
 * 用户仍可自由手填模型名；本接口只是提供可选清单，不参与校验。
 */
export async function listModels(config) {
  const cfg = { ...DEFAULT_API_CONFIG, ...(config || {}) };
  // 优先用预设里显式给的 modelsEndpoint（对需要 /v1、compatible-mode 前缀的服务商更准）
  let url = '';
  const chat = normalizeEndpoint(cfg.endpoint);
  if (chat) {
    for (const p of Object.values(API_PRESETS)) {
      if (p.endpoint && normalizeEndpoint(p.endpoint) === chat && p.modelsEndpoint) {
        url = p.modelsEndpoint;
        break;
      }
    }
  }
  if (!url) url = deriveModelsEndpoint(cfg.endpoint);
  if (!url) return { ok: false, models: [], error: '请先填写接口地址', url: '' };
  if (!cfg.apiKey) return { ok: false, models: [], error: '请先填写 API Key', url };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const resp = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        'Authorization': 'Bearer ' + cfg.apiKey,
        'Accept': 'application/json'
      }
    });
    if (!resp.ok) {
      const raw = (await resp.text()).slice(0, 160);
      let msg;
      if (resp.status === 401 || resp.status === 403) msg = 'API Key 无效或无权限（401/403），请检查 Key。';
      else if (resp.status === 404) msg = '该地址没有 /models 接口（404）。请在「模型名」里手动填写，以服务商控制台为准。本次请求：' + url;
      else if (resp.status === 429) msg = '请求过于频繁（429），请稍后再试。';
      else msg = `拉取失败（HTTP ${resp.status}）：${raw}`;
      return { ok: false, models: [], error: msg, url };
    }
    const data = await resp.json();
    const arr = Array.isArray(data) ? data
      : (data && Array.isArray(data.data) ? data.data
        : (data && Array.isArray(data.models) ? data.models : []));
    const models = arr.map(x => {
      const id = String((x && (x.id || x.name || x.model)) || '').trim();
      const name = String((x && (x.name || x.display_name || x.id)) || '').trim();
      return { id: id, name: name || id };
    }).filter(x => x.id);
    // 去重
    const seen = new Set();
    const uniq = models.filter(m => (seen.has(m.id) ? false : (seen.add(m.id), true)));
    return {
      ok: true,
      models: uniq,
      url,
      error: uniq.length ? '' : '接口返回了空列表，请在「模型名」里手动填写服务商控制台给出的 ID。'
    };
  } catch (e) {
    let msg;
    if (e && e.name === 'AbortError') msg = '拉取超时（12 秒）。';
    else if (e instanceof TypeError || /Failed to fetch|NetworkError/i.test(String(e && e.message)))
      msg = '无法连接 /models：请确认在「保存配置」时允许了该域名的访问授权，且地址正确。本次请求：' + url;
    else msg = String((e && e.message) || e);
    return { ok: false, models: [], error: msg, url };
  } finally {
    clearTimeout(timer);
  }
}
