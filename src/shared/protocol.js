/**
 * 协议常量与条目 schema（ESM）
 * ---------------------------------------------------------------------------
 * 供 service worker / popup / dashboard 使用。
 * 必须与 src/shared/protocol-shim.js 保持一致；由 tools/check-protocol.mjs 校验。
 * 扩展内部消息协议。默认零外发；仅当用户显式配置 API 并开启增强时，
 * service worker 才会向用户自填的 endpoint 发起请求（见 llm.js）。
 */

export const MSG = Object.freeze({
  PING: 'DYKB:PING',
  ENTRY_UPSERT: 'DYKB:ENTRY_UPSERT',
  ENTRY_LIST: 'DYKB:ENTRY_LIST',
  ENTRY_GET: 'DYKB:ENTRY_GET',
  ENTRY_PATCH: 'DYKB:ENTRY_PATCH',
  ENTRY_DELETE: 'DYKB:ENTRY_DELETE',
  // v2.2.0：管理台勾选多条后一次删除，单事务完成，避免逐条消息把 SW 唤醒 N 次
  ENTRY_DELETE_BATCH: 'DYKB:ENTRY_DELETE_BATCH',
  ENTRY_IMPORT: 'DYKB:ENTRY_IMPORT',
  SETTINGS_GET: 'DYKB:SETTINGS_GET',
  SETTINGS_SET: 'DYKB:SETTINGS_SET',
  DIAGNOSE_PAGE: 'DYKB:DIAGNOSE_PAGE',
  DIAGNOSE_STORE: 'DYKB:DIAGNOSE_STORE',
  DRAIN_PENDING: 'DYKB:DRAIN_PENDING',
  // 新增：API 配置与 AI 增强（外发opt-in）
  API_CONFIG_GET: 'DYKB:API_CONFIG_GET',
  API_CONFIG_SET: 'DYKB:API_CONFIG_SET',
  API_TEST: 'DYKB:API_TEST',
  API_MODELS: 'DYKB:API_MODELS',
  AI_ENHANCE: 'DYKB:AI_ENHANCE',
  AI_ENHANCE_BATCH: 'DYKB:AI_ENHANCE_BATCH',
  // v2.3.0：以用户主动补充的字幕/文案为主输入，产出科普向结构化知识
  DEEP_ANALYZE: 'DYKB:DEEP_ANALYZE',
  DEEP_ANALYZE_BATCH: 'DYKB:DEEP_ANALYZE_BATCH',
  IMPORT_COLLECTIONS: 'DYKB:IMPORT_COLLECTIONS',
  IMPORT_PROGRESS: 'DYKB:IMPORT_PROGRESS'
});

export const STATUS = Object.freeze({ OK: 'ok', PARTIAL: 'partial', MISSING: 'missing' });
export const SCHEMA_VERSION = 1;

export const DB_NAME = 'dykb';
export const DB_VERSION = 1;
export const STORE_ENTRIES = 'entries';
export const SETTINGS_KEY = 'settings';
export const PENDING_KEY = 'pendingEntries';
export const API_CONFIG_KEY = 'apiConfig';

/**
 * AI 增强默认配置：默认关闭、无 endpoint、无 key。
 * mode 三态：'local' | 'llm' | 'vision'
 *   local  = 纯本地规则（零外发，默认）
 *   llm    = 把可见文本发给用户自配 LLM 做摘要/知识点/标签/笔记整理
 *   vision = 在 llm 基础上，附带页面已渲染的字幕/描述做更完整整理（仍不下载视频）
 */
export const DEFAULT_API_CONFIG = Object.freeze({
  enabled: false,
  mode: 'local',
  endpoint: '',
  apiKey: '',
  model: '',
  temperature: 0.2,
  timeoutMs: 20000,
  lastTest: null
});

/**
 * 服务商预设：只固定「接口地址」，绝不固定模型名。
 * ---------------------------------------------------------------------------
 * 教训（2026-12-11 实测纠正）：写死模型名是错的。模型迭代很快，且同一模型的
 * 展示名（如 DeepSeek-V4.1-Flash）与实际调用 ID（deepseek-flash）并不相同，
 * 旧别名还会被退役。模型名一律通过 GET /models 实时拉取，用户也可自由填写。
 * 预设里的 models 仅作为「拉取失败时的兜底提示」，不参与任何校验或强制覆盖。
 */
export const API_PRESETS = Object.freeze({
  deepseek: {
    label: 'DeepSeek',
    endpoint: 'https://api.deepseek.com/chat/completions',
    modelsEndpoint: 'https://api.deepseek.com/models',
    models: [],
    doc: 'https://api-docs.deepseek.com/zh-cn/api/list-models/'
  },
  qwen: {
    label: '通义千问（阿里云百炼·北京）',
    endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    modelsEndpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/models',
    models: [],
    doc: 'https://bailian.console.aliyun.com/'
  },
  openai: {
    label: 'OpenAI',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    modelsEndpoint: 'https://api.openai.com/v1/models',
    models: [],
    doc: 'https://platform.openai.com/docs/api-reference/models'
  },
  custom: {
    label: '自定义（OpenAI 兼容）',
    endpoint: '',
    modelsEndpoint: '',
    models: [],
    doc: ''
  }
});

/**
 * 由 chat/completions 地址推导 GET /models 地址。
 * 覆盖三种常见形态，未知形态则退化到「同 origin + /models」，由用户手填兜底。
 */
export function deriveModelsEndpoint(input) {
  const s = normalizeEndpoint(input);
  if (!s) return '';
  // 已经是 models 地址（用户直接填了）
  if (/\/models\/?$/i.test(s)) return s.replace(/\/+$/, '');
  // 标准形态：.../chat/completions → .../models
  if (/\/chat\/completions$/i.test(s)) return s.replace(/\/chat\/completions$/i, '/models');
  // 兜底：取 origin，拼 /models（对需要 /v1 或 compatible-mode 前缀的服务商可能不准，
  // 因此预设里显式给了 modelsEndpoint，优先用预设值）
  try { return new URL(s).origin + '/models'; } catch (_) { return ''; }
}

/** 把用户填写的地址规范化为完整 chat completions 路径 */
export function normalizeEndpoint(input) {
  let url = String(input || '').trim().replace(/\/+$/, '');
  if (!url) return '';
  // 已是完整路径
  if (/\/chat\/completions$/i.test(url)) return url;
  // 以 /v1 结尾（DeepSeek 也兼容 /v1）
  if (/\/v1$/i.test(url)) return url + '/chat/completions';
  // 已知根域：DeepSeek 用 /chat/completions；百炼需要 compatible-mode 前缀
  if (/api\.deepseek\.com$/i.test(url)) return url + '/chat/completions';
  if (/dashscope\.aliyuncs\.com$/i.test(url)) return url + '/compatible-mode/v1/chat/completions';
  // 其他根域按 OpenAI 标准补
  return url + '/v1/chat/completions';
}

/** 判断配置是否可用于外发请求 */
export function isApiReady(cfg) {
  return !!(cfg && cfg.enabled && cfg.mode !== 'local' &&
    cfg.endpoint && cfg.apiKey && cfg.model);
}

/** 构造一个「缺失字段」占位，禁止用猜测值填充 */
export function emptyField(note) {
  return { value: null, status: STATUS.MISSING, source: null, note: note || '页面不可见' };
}

/** 构造一个字段值 */
export function field(value, status, source, note) {
  return { value: value ?? null, status, source: source || null, note: note || null };
}

/**
 * 后台能力声明与消息归一化（v2.2.1）
 * ---------------------------------------------------------------------------
 * 踩坑背景（2026-12-11 用户实测截图）：管理台时间分级 UI 已生效，但点「删除选中」
 * 弹「批量删除失败：未知错误」。根因是 MV3 的 service worker 只在「扩展重新加载 /
 * 浏览器重启」时更新，用户按 F5 刷新管理台只会重载页面 HTML/JS，不会重启 SW。
 * 于是出现「新前台 + 旧后台」：旧 SW 的 KNOWN 集合不认识 ENTRY_DELETE_BATCH，
 * 直接 return 不 reply，前台回调拿到 undefined，被 `r || { ok:false }` 吞成无信息的失败。
 *
 * 对策两条：
 *   1) PING 回复带上「真正在跑的后台」版本与支持的消息能力，前台据此提前判断；
 *   2) 归一化回调结果时必须读 chrome.runtime.lastError，杜绝「未知错误」。
 */

/**
 * 本版 SW 实际支持的消息能力；新增需要后台配合的消息时在这里登记。
 * v2.3.0 的深度整理同样是「新前台 + 旧后台」会踩的坑：不登记的话，
 * 用户按 F5 刷新管理台后点深度整理，旧 SW 不认识消息，只能事后报错。
 */
export const SW_CAPABILITIES = Object.freeze([
  MSG.ENTRY_DELETE_BATCH, MSG.DEEP_ANALYZE, MSG.DEEP_ANALYZE_BATCH
]);

/** SW 侧构造 PING 回复。version 取自运行时 manifest，代表真正在跑的后台版本 */
export function pingReply(version) {
  return { ok: true, pong: true, version: version || null, capabilities: [...SW_CAPABILITIES] };
}

/** 前台判断后台是否支持某项能力；旧后台没有 capabilities 字段，一律判 false */
export function backendCapable(reply, cap) {
  return !!(reply && reply.ok && Array.isArray(reply.capabilities) &&
    reply.capabilities.includes(cap));
}

/**
 * 归一化 chrome.runtime.sendMessage 回调结果。
 * lastError 必须在回调内同步读取，否则 Chrome 会清空它并输出 "Unchecked runtime.lastError" 警告。
 */
export function normalizeReply(reply, lastError) {
  if (lastError) {
    return { ok: false, error: '扩展后台通信失败：' + (lastError.message || String(lastError)) };
  }
  if (reply) return reply;
  return {
    ok: false,
    error: '后台未返回响应：service worker 可能仍是旧版本或未启动。' +
      '请在 edge://extensions 找到本扩展点「重新加载」，然后刷新本页。'
  };
}
