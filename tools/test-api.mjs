/**
 * API 配置与 LLM 增强逻辑测试（Node 环境，mock chrome.storage / fetch）
 * 运行：node tools/test-api.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
const check = (name, fn) => { fn(); console.log('  PASS  ' + name); pass++; };

// ---- mock chrome.storage.local ----
const store = {};
globalThis.chrome = {
  storage: {
    local: {
      get: async (keys) => {
        const out = {};
        for (const k of (Array.isArray(keys) ? keys : [keys])) {
          if (k in store) out[k] = store[k];
        }
        return out;
      },
      set: async (obj) => { Object.assign(store, obj); }
    }
  }
};

// ---- mock fetch（OpenAI 兼容响应；GET /models 返回模型清单）----
let fetchCalls = [];
const MODEL_LIST = {
  object: 'list',
  data: [
    { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', object: 'model', owned_by: 'deepseek' },
    { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', object: 'model', owned_by: 'deepseek' },
    { id: 'deepseek-flash', name: '重复项', object: 'model', owned_by: 'deepseek' }
  ]
};
globalThis.fetch = async (url, opts) => {
  opts = opts || {};
  fetchCalls.push({ url, opts });
  if ((opts.method || 'GET').toUpperCase() === 'GET' || /\/models/.test(String(url))) {
    return { ok: true, status: 200, json: async () => MODEL_LIST, text: async () => '' };
  }
  const body = JSON.parse(opts.body);
  const lastMsg = body.messages[body.messages.length - 1].content;
  if (lastMsg.indexOf('connected') >= 0) {
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"ok":"connected"}' } }] }), text: async () => '' };
  }
  return {
    ok: true,
    json: async () => ({
      choices: [{ message: { content: JSON.stringify({
        summary: 'AI 摘要', keyPoints: ['要点一', '要点二'], topics: ['AI'], notes: '复习笔记'
      }) } }]
    }),
    text: async () => ''
  };
};

const llmUrl = pathToFileURL(path.join(root, 'src/background/llm.js')).href;
const llm = await import(llmUrl);

console.log('\n[1/4] 默认配置：默认关闭、零外发');
{
  const cfg = await llm.getApiConfig();
  check('默认 enabled=false', () => assert.equal(cfg.enabled, false));
  check('默认 mode=local', () => assert.equal(cfg.mode, 'local'));
  check('默认无 endpoint/key', () => assert.ok(!cfg.endpoint && !cfg.apiKey));
}

console.log('\n[2/4] 保存配置与 isApiReady 门槛');
{
  const saved = await llm.setApiConfig({
    enabled: true, mode: 'llm', endpoint: 'https://api.deepseek.com/v1/chat/completions',
    apiKey: 'sk-test', model: 'deepseek-chat', temperature: 0.5
  });
  check('配置已写入本地 storage', () => assert.equal(store.apiConfig.apiKey, 'sk-test'));
  check('mode 合法值被保留', () => assert.equal(saved.mode, 'llm'));
  const { isApiReady } = await import(pathToFileURL(path.join(root, 'src/shared/protocol.js')).href);
  check('完整配置 isApiReady=true', () => assert.equal(isApiReady(saved), true));
  check('关闭时 isApiReady=false', () => assert.equal(isApiReady({ ...saved, enabled: false }), false));
  check('local 模式 isApiReady=false', () => assert.equal(isApiReady({ ...saved, mode: 'local' }), false));
  check('缺 key 时 isApiReady=false', () => assert.equal(isApiReady({ ...saved, apiKey: '' }), false));
}

console.log('\n[3/4] 测试连接与请求头');
{
  const reply = await llm.testConnection({
    endpoint: 'https://api.deepseek.com/v1/chat/completions', apiKey: 'sk-test', model: 'deepseek-chat'
  });
  check('测试连接返回模型回复', () => assert.equal(reply, 'connected'));
  const last = fetchCalls[fetchCalls.length - 1];
  check('使用 POST', () => assert.equal(last.opts.method, 'POST'));
  check('带 Bearer 认证', () => assert.ok(last.opts.headers.Authorization.indexOf('sk-test') >= 0));
  check('请求体含 model', () => assert.equal(JSON.parse(last.opts.body).model, 'deepseek-chat'));
}

console.log('\n[4/4] 增强条目：写入 knowledge.ai，失败回退不抛错');
{
  const cfg = await llm.getApiConfig();
  const entry = {
    id: 'douyin_1',
    fields: {
      title: { value: '测试视频' }, author: { value: '作者' },
      description: { value: '一段描述' }, topics: { value: ['AI'] }
    },
    knowledge: { summary: '本地摘要', completeness: 50 }
  };
  const enhanced = await llm.enhanceEntry(entry, cfg);
  check('保留原始 knowledge.summary', () => assert.equal(enhanced.knowledge.summary, '本地摘要'));
  check('写入 knowledge.ai', () => assert.ok(enhanced.knowledge.ai));
  check('AI 摘要来自模型', () => assert.equal(enhanced.knowledge.ai.summary, 'AI 摘要'));
  check('标记来源为用户自配 API', () => assert.equal(enhanced.knowledge.ai.source, 'user-configured-api'));
  check('记录模式与模型', () => {
    assert.equal(enhanced.knowledge.ai.mode, 'llm');
    assert.equal(enhanced.knowledge.ai.model, 'deepseek-chat');
  });

  // fetch 抛错时回退为 aiError，不抛出
  globalThis.fetch = async () => { throw new Error('network down'); };
  const failed = await llm.enhanceEntry(entry, cfg);
  check('网络失败回退为 aiError 而非抛错', () => assert.ok(failed.knowledge.aiError));
  check('失败时原摘要仍在', () => assert.equal(failed.knowledge.summary, '本地摘要'));
}

console.log('\n[5/5] 端点自动补全 + 温度限幅 + 404 中文提示（用户实测踩坑）');
{
  const P = await import(pathToFileURL(path.join(root, 'src/shared/protocol.js')).href);
  check('DeepSeek 根域补全 /chat/completions', () => {
    assert.equal(P.normalizeEndpoint('https://api.deepseek.com'),
      'https://api.deepseek.com/chat/completions');
  });
  check('DeepSeek /v1 补全', () => {
    assert.equal(P.normalizeEndpoint('https://api.deepseek.com/v1'),
      'https://api.deepseek.com/v1/chat/completions');
  });
  check('百炼根域补全 compatible-mode', () => {
    assert.equal(P.normalizeEndpoint('https://dashscope.aliyuncs.com'),
      'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
  });
  check('完整路径不重复补全', () => {
    assert.equal(P.normalizeEndpoint('https://api.openai.com/v1/chat/completions'),
      'https://api.openai.com/v1/chat/completions');
  });
  check('预设不再写死模型名（避免版本过时）', () => {
    assert.equal(P.API_PRESETS.deepseek.models.length, 0);
    assert.equal(P.API_PRESETS.qwen.models.length, 0);
  });
  check('deriveModelsEndpoint 由 chat 地址推导 /models', () => {
    assert.equal(P.deriveModelsEndpoint('https://api.deepseek.com'),
      'https://api.deepseek.com/models');
    assert.equal(P.deriveModelsEndpoint('https://api.openai.com/v1/chat/completions'),
      'https://api.openai.com/v1/models');
    assert.equal(P.deriveModelsEndpoint('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'),
      'https://dashscope.aliyuncs.com/compatible-mode/v1/models');
  });
  check('温度限幅到 0~1（用户填 2 被压回 1）', async () => {
    const cfg = await llm.setApiConfig({
      enabled: true, mode: 'llm', endpoint: 'https://api.deepseek.com',
      apiKey: 'sk-test', model: 'deepseek-v4-flash', temperature: 2
    });
    assert.equal(cfg.temperature, 1);
    assert.equal(cfg.endpoint, 'https://api.deepseek.com/chat/completions');
  });

  // 404 → 中文提示
  globalThis.fetch = async () => ({
    ok: false, status: 404,
    text: async () => '{"error":{"message":"Not Found","type":"not_found_error"}}'
  });
  const cfg = await llm.getApiConfig();
  let msg = '';
  try { await llm.testConnection(cfg); } catch (e) { msg = e.message; }
  check('404 给出中文可操作提示并带实际请求 URL', () => {
    assert.ok(msg.indexOf('404') >= 0, msg);
    assert.ok(msg.indexOf('chat/completions') >= 0, msg);
    assert.ok(msg.indexOf('https://api.deepseek.com/chat/completions') >= 0, msg);
  });

  // 401 → Key 提示
  globalThis.fetch = async () => ({ ok: false, status: 401, text: async () => 'unauthorized' });
  let msg2 = '';
  try { await llm.testConnection(cfg); } catch (e) { msg2 = e.message; }
  check('401 提示检查 API Key', () => assert.ok(msg2.indexOf('API Key') >= 0, msg2));
}

console.log('\n[6/6] 动态模型列表 + 根域名 404 兜底（v2.1 实测修复）');
{
  const P = await import(pathToFileURL(path.join(root, 'src/shared/protocol.js')).href);
  // 还原可用的 fetch（上一组把 fetch 改成了 401 mock）
  globalThis.fetch = async (url, opts) => {
    opts = opts || {};
    fetchCalls.push({ url, opts });
    if ((opts.method || 'GET').toUpperCase() === 'GET' || /\/models/.test(String(url))) {
      return { ok: true, status: 200, json: async () => MODEL_LIST, text: async () => '' };
    }
    const body = JSON.parse(opts.body || '{}');
    const last = (body.messages && body.messages[body.messages.length - 1] || {}).content || '';
    if (last.indexOf('connected') >= 0)
      return { ok: true, json: async () => ({ choices: [{ message: { content: '{"ok":"connected"}' } }] }), text: async () => '' };
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{}' } }] }), text: async () => '' };
  };

  const r = await llm.listModels({
    endpoint: 'https://api.deepseek.com', apiKey: 'sk-test', model: ''
  });
  check('listModels 从 /models 拉取成功', () => assert.equal(r.ok, true));
  check('模型 ID 按接口实时返回（含 V4.1 展示名对应的 deepseek-flash）', () => {
    assert.ok(r.models.some(m => m.id === 'deepseek-flash'));
  });
  check('展示名与调用 ID 分开保留', () => {
    const m = r.models.find(x => x.id === 'deepseek-flash');
    assert.equal(m.name, 'DeepSeek-V4.1-Flash');
  });
  check('重复模型 ID 已去重', () => {
    assert.equal(r.models.filter(m => m.id === 'deepseek-flash').length, 1);
  });
  check('预设服务商用显式 modelsEndpoint', () => {
    assert.equal(r.url, 'https://api.deepseek.com/models');
  });
  check('缺少 API Key 时给出明确提示', async () => {
    const bad = await llm.listModels({ endpoint: 'https://api.deepseek.com', apiKey: '' });
    assert.equal(bad.ok, false);
    assert.ok(bad.error.indexOf('API Key') >= 0);
  });

  // 关键回归：测试连接传「根域名」也必须被补全，不能再 404
  await llm.testConnection({
    endpoint: 'https://api.deepseek.com', apiKey: 'sk-test', model: 'deepseek-flash'
  });
  const lastUrl = fetchCalls[fetchCalls.length - 1].url;
  check('测试连接对根域名自动补全路径（404 根因）', () => {
    assert.equal(lastUrl, 'https://api.deepseek.com/chat/completions');
  });
  check('getApiConfig 读历史根域名配置也补全', async () => {
    store.apiConfig = { ...(store.apiConfig || {}), endpoint: 'https://api.deepseek.com' };
    const cfg = await llm.getApiConfig();
    assert.equal(cfg.endpoint, 'https://api.deepseek.com/chat/completions');
  });
}

console.log('\n' + (pass ? `✓ ${pass} 项 API 测试通过` : '✗ 无测试通过'));
