/**
 * 深度整理集成测试（v2.3.0）
 * 运行：node tools/test-deep-llm.mjs
 * ---------------------------------------------------------------------------
 * 与 test-deep.mjs 的分工：那边测纯函数，这里 mock chrome.storage / fetch / IndexedDB，
 * 实际运行 llm.analyzeDeep 与 db.upsert，验证三条关键行为：
 *   ① 没有转写材料时绝不发 LLM 请求（不拿标题硬凑）；
 *   ② 外发内容只有文本，LLM 失败回退本地兜底且不抛错；
 *   ③ 重新收藏同一视频时，用户补充材料与深度整理结果不会被覆盖丢失。
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0;
const check = (name, fn) => { fn(); console.log('  PASS  ' + name); pass++; };

const LONG = '这是一段足够长的科普视频转写文本：惯性是物体保持原有运动状态的性质，质量越大惯性越大，物体在不受外力时保持匀速直线运动。';

// ---- mock chrome.storage.local ----
const storage = {};
globalThis.chrome = {
  storage: {
    local: {
      get: async (keys) => {
        const out = {};
        for (const k of (Array.isArray(keys) ? keys : [keys])) if (k in storage) out[k] = storage[k];
        return out;
      },
      set: async (obj) => { Object.assign(storage, obj); }
    }
  }
};

// ---- mock fetch：可切换为抛错，记录每次请求体 ----
let fetchCalls = [];
let fetchShouldFail = false;
const DEEP_JSON = {
  coreConclusion: '物体在不受外力时保持匀速直线运动',
  keyPoints: ['惯性是固有属性', '质量越大惯性越大'],
  steps: ['观察滑块', '减小摩擦力'],
  glossary: [{ term: '惯性', explain: '保持原有运动状态的性质' }],
  conditions: ['仅惯性参考系成立'],
  uncertainties: [],
  sources: { coreConclusion: 'supplement', keyPoints: 'supplement', steps: 'model', glossary: 'page', conditions: 'model', uncertainties: 'model' }
};
globalThis.fetch = async (url, opts) => {
  opts = opts || {};
  fetchCalls.push({ url, opts });
  if (fetchShouldFail) throw new TypeError('Failed to fetch');
  return {
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: JSON.stringify(DEEP_JSON) } }] }),
    text: async () => ''
  };
};

// ---- 极简 IndexedDB 桩：记录 put，并允许预设「旧条目」----
let currentOld = null;
const puts = [];
// request 必须在微任务里触发 onsuccess，run() 才会把 req.result 收进 out
const makeReq = (result) => {
  const r = { result, onsuccess: null, onerror: null };
  queueMicrotask(() => { if (r.onsuccess) r.onsuccess(); });
  return r;
};
const store = {
  get() { return makeReq(currentOld); },
  put(v) { puts.push(v); return makeReq(undefined); },
  getAll() { return makeReq([]); },
  count() { return makeReq(0); },
  delete() {},
  createIndex() {}
};
globalThis.indexedDB = {
  open() {
    const req = {
      result: {
        objectStoreNames: { contains: () => true },
        createObjectStore: () => ({ createIndex() {} }),
        transaction() {
          const tx = { oncomplete: null, onerror: null, onabort: null, objectStore: () => store };
          // 用宏任务：让 request 的 onsuccess（微任务）先把 out 填好，再 resolve
          setTimeout(() => { if (tx.oncomplete) tx.oncomplete(); }, 0);
          return tx;
        }
      },
      onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null
    };
    queueMicrotask(() => { if (req.onsuccess) req.onsuccess(); });
    return req;
  }
};

const llm = await import(pathToFileURL(path.join(root, 'src/background/llm.js')).href);
const db = await import(pathToFileURL(path.join(root, 'src/background/db.js')).href);

const READY = {
  enabled: true, mode: 'vision', endpoint: 'https://api.deepseek.com/chat/completions',
  apiKey: 'sk-test', model: 'deepseek-flash', temperature: 0.2, timeoutMs: 20000
};
const bareEntry = (extra) => ({
  id: 'douyin_1', videoId: '1', sourceUrl: 'https://www.douyin.com/video/1',
  firstFavoriteAt: '2026-01-01T00:00:00.000Z',
  fields: { title: { value: '一个科普视频' }, description: { value: '讲惯性' }, author: { value: '张三' } },
  knowledge: { summary: { text: '标题 — 描述' }, keyPoints: [], missingFields: [], completeness: 30 },
  userEdits: { title: null, topics: null, notes: null, editedAt: null },
  tags: [], ...(extra || {})
});
const withMaterial = () => bareEntry({ userEdits: { title: null, topics: null, notes: null, supplement: { text: LONG, source: 'paste' } } });
const lastPrompt = () => {
  const body = JSON.parse(fetchCalls[fetchCalls.length - 1].opts.body);
  return body.messages[body.messages.length - 1].content;
};

console.log('\n[1/4] analyzeDeep：无转写材料时绝不外发');
{
  fetchCalls = []; fetchShouldFail = false;
  const r = await llm.analyzeDeep(bareEntry(), READY);
  check('返回 no-transcript，不发任何请求', () => {
    assert.equal(r.knowledge.deep.status, 'no-transcript');
    assert.equal(fetchCalls.length, 0);
  });
  check('6 段结果全空，不拿标题包装成「读懂了视频」', () => {
    assert.equal(r.knowledge.deep.fields.coreConclusion.value, '');
    assert.deepEqual(r.knowledge.deep.fields.keyPoints.value, []);
  });
  check('原有本地摘要仍在，未被破坏', () =>
    assert.equal(r.knowledge.summary.text, '标题 — 描述'));
}

console.log('\n[2/4] analyzeDeep：纯本地兜底与 LLM 成功路径');
{
  fetchCalls = []; fetchShouldFail = false;
  const local = await llm.analyzeDeep(withMaterial(), { ...READY, mode: 'local' });
  check('纯本地模式零外发，返回 partial-local', () => {
    assert.equal(local.knowledge.deep.status, 'partial-local');
    assert.equal(fetchCalls.length, 0);
  });
  check('本地兜底不编造核心结论', () =>
    assert.equal(local.knowledge.deep.fields.coreConclusion.value, ''));

  const r = await llm.analyzeDeep(withMaterial(), READY);
  check('配置 API + 有材料 → 调 LLM 并返回 ok', () => {
    assert.equal(r.knowledge.deep.status, 'ok');
    assert.equal(fetchCalls.length, 1);
    assert.equal(r.knowledge.deep.fields.coreConclusion.value, DEEP_JSON.coreConclusion);
  });
  check('提示词带上补充材料而非只有标题', () => {
    assert.match(lastPrompt(), /惯性是物体保持原有运动状态/);
    assert.match(lastPrompt(), /一个科普视频/);
  });
  check('提示词保留「不编造 / 标来源」约束', () => {
    assert.match(lastPrompt(), /不要编造/);
    assert.match(lastPrompt(), /sources/);
  });
  check('结果每段带来源徽标', () => {
    assert.equal(r.knowledge.deep.fields.coreConclusion.sourceLabel, '补充材料');
    assert.equal(r.knowledge.deep.fields.steps.sourceLabel, '模型归纳');
  });
}

console.log('\n[3/4] 外发内容与失败回退');
{
  fetchCalls = []; fetchShouldFail = false;
  await llm.analyzeDeep(withMaterial(), READY);
  const rawBody = fetchCalls[0].opts.body;
  check('外发只有文本：无视频文件 / blob / 媒体地址', () => {
    assert.doesNotMatch(rawBody, /blob:|\.mp4|videoUrl|videoFile/i);
    assert.match(rawBody, /惯性是物体保持原有运动状态/);
  });
  check('只发用户自配 endpoint', () =>
    assert.match(fetchCalls[0].url, /^https:\/\/api\.deepseek\.com\/chat\/completions$/));

  fetchCalls = []; fetchShouldFail = true;
  const r = await llm.analyzeDeep(withMaterial(), READY);
  check('LLM 失败不抛错，回退本地兜底', () =>
    assert.equal(r.knowledge.deep.status, 'partial-local'));
  check('失败原因写入 deepError 便于排查', () => assert.match(r.knowledge.deepError, /无法连接|Failed to fetch/));
  check('失败时原有摘要仍在', () => assert.equal(r.knowledge.summary.text, '标题 — 描述'));
  fetchShouldFail = false;
}

console.log('\n[4/4] 源码接线 + 重新收藏不丢整理结果（实跑 db.upsert）');
{
  const proto = read('src/shared/protocol.js');
  const sw = read('src/background/service-worker.js');
  const dbSrc = read('src/background/db.js');
  const llmSrc = read('src/background/llm.js');
  check('协议定义 DEEP_ANALYZE / DEEP_ANALYZE_BATCH', () => {
    assert.match(proto, /DEEP_ANALYZE:\s*'DYKB:DEEP_ANALYZE'/);
    assert.match(proto, /DEEP_ANALYZE_BATCH:\s*'DYKB:DEEP_ANALYZE_BATCH'/);
  });
  check('SW 有单条与批量路由，且批量只处理有材料的条目', () => {
    assert.match(sw, /case MSG\.DEEP_ANALYZE:/);
    assert.match(sw, /case MSG\.DEEP_ANALYZE_BATCH:/);
    assert.match(sw, /entries\.filter\(hasTranscript\)/);
  });
  check('llm.js 引入 deep.js 并实现无材料拦截', () => {
    assert.match(llmSrc, /from '\.\.\/shared\/deep\.js'/);
    assert.match(llmSrc, /if \(!src\.hasTranscript\)/);
  });
  check('db.js 显式保留 knowledge.deep 等后处理字段', () =>
    assert.match(dbSrc, /keptKnowledge/));

  currentOld = {
    id: 'douyin_1',
    firstFavoriteAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    tags: ['已读'],
    userEdits: {
      title: null, topics: null, notes: '我的笔记', editedAt: '2026-02-01T00:00:00.000Z',
      supplement: { text: LONG, source: 'srt' }
    },
    knowledge: {
      summary: { text: '旧本地摘要' },
      deep: { status: 'ok', fields: { coreConclusion: { value: '结论' } } },
      ai: { summary: 'AI 摘要' }
    }
  };
  const fresh = {
    id: 'douyin_1', schemaVersion: 1,
    firstFavoriteAt: '2026-12-11T00:00:00.000Z',
    createdAt: '2026-12-11T00:00:00.000Z',
    knowledge: { summary: { text: '新采集的本地摘要' }, keyPoints: [], missingFields: [], completeness: 30 },
    userEdits: { title: null, topics: null, notes: null, editedAt: null },
    tags: []
  };
  const saved = await db.upsert(fresh);
  check('重新收藏后新的本地摘要生效', () =>
    assert.equal(saved.knowledge.summary.text, '新采集的本地摘要'));
  check('深度整理结果被保留，不被新采集覆盖', () =>
    assert.equal(saved.knowledge.deep.status, 'ok'));
  check('旧 AI 整理结果也被保留（顺带修复同类丢失）', () =>
    assert.equal(saved.knowledge.ai.summary, 'AI 摘要'));
  check('用户补充材料与手动笔记被保留', () => {
    assert.equal(saved.userEdits.supplement.text, LONG);
    assert.equal(saved.userEdits.notes, '我的笔记');
  });
  check('首次收藏时间不被「重新收藏」刷新', () =>
    assert.equal(saved.firstFavoriteAt, '2026-01-01T00:00:00.000Z'));
}

console.log(`\n✓ 全部 ${pass} 项深度整理集成测试通过\n`);
