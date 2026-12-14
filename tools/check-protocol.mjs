/**
 * 静态自检：协议常量一致性 + manifest 文件引用完整性 + JS 语法检查 + 管理台 DOM 引用
 * 运行：node tools/check-protocol.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const exists = (p) => fs.existsSync(path.join(root, p));

let failed = 0;
const ok = (m) => console.log('  PASS  ' + m);
const bad = (m) => { console.error('  FAIL  ' + m); failed++; };

/** 从源码文本中提取 MSG = Object.freeze({ KEY: 'VALUE', ... }) 的键值 */
function parseMsg(src) {
  const block = src.match(/MSG\s*=\s*Object\.freeze\(\{([\s\S]*?)\}\)/);
  if (!block) return null;
  const out = {};
  const re = /([A-Z][A-Z0-9_]*)\s*:\s*'([^']+)'/g;
  let m;
  while ((m = re.exec(block[1]))) out[m[1]] = m[2];
  return out;
}

console.log('\n[1/6] 协议常量一致性');
const shim = parseMsg(read('src/shared/protocol-shim.js'));
const esm = parseMsg(read('src/shared/protocol.js'));
if (!shim || !esm) {
  bad('无法解析 MSG 常量块');
} else {
  for (const [k, v] of Object.entries(shim)) {
    if (esm[k] !== v) bad(`MSG.${k} 不一致：shim=${v} esm=${esm[k]}`);
  }
  ok(`content 侧 ${Object.keys(shim).length} 个消息类型均与 ESM 侧一致`);
  if (!shim.ENTRY_UPSERT) bad('shim 缺少 ENTRY_UPSERT');
  if (!shim.SETTINGS_GET) bad('shim 缺少 SETTINGS_GET');
  // v2.2.0：批量删除消息只需 ESM 侧有（content 世界用不到），但必须真的存在
  if (!esm.ENTRY_DELETE_BATCH) bad('ESM 协议缺少 ENTRY_DELETE_BATCH');
  else ok('批量删除消息 ENTRY_DELETE_BATCH 已在 ESM 协议中定义');
}

console.log('\n[2/6] manifest 引用完整性');
let manifest;
try {
  manifest = JSON.parse(read('manifest.json'));
  ok('manifest.json 是合法 JSON');
} catch (e) {
  bad('manifest.json 解析失败：' + e.message);
}
if (manifest) {
  if (manifest.manifest_version !== 3) bad('manifest_version 必须为 3');
  // 类型敏感字段：Chrome 对 minimum_chrome_version 类型校验很严，数字会报
  // "Invalid value for minimum_chrome_version"，必须写成字符串。
  if (manifest.minimum_chrome_version !== undefined &&
      typeof manifest.minimum_chrome_version !== 'string') {
    bad('minimum_chrome_version 必须是字符串（写成数字会导致扩展加载失败）');
  }
  for (const k of ['name', 'version', 'description']) {
    if (typeof manifest[k] !== 'string') bad(`manifest.${k} 必须是字符串`);
  }
  const refs = [
    manifest.background?.service_worker,
    manifest.action?.default_popup,
    manifest.options_page,
    ...Object.values(manifest.icons || {}),
    ...Object.values(manifest.action?.default_icon || {}),
    ...(manifest.content_scripts || []).flatMap(c => c.js || [])
  ].filter(Boolean);
  for (const r of new Set(refs)) {
    if (!exists(r)) bad('manifest 引用不存在：' + r);
  }
  ok(`manifest 引用的 ${new Set(refs).size} 个文件均存在`);

  const perms = manifest.permissions || [];
  const forbidden = ['cookies', 'webRequest', 'declarativeNetRequest', '<all_urls>'];
  for (const p of perms) if (forbidden.includes(p)) bad('出现不必要的敏感权限：' + p);
  // 外发是 opt-in：不得声明强制 host_permissions，只能用 optional_* 让用户运行时授权
  if ((manifest.host_permissions || []).length) bad('不应声明强制 host_permissions（外发必须 opt-in）');
  const opt = manifest.optional_host_permissions || [];
  if (!opt.length) bad('外发模式下应有 optional_host_permissions 供用户显式授权');
  ok('权限列表保持最小化：' + JSON.stringify(perms) + '，可选域 ' + JSON.stringify(opt));
}

console.log('\n[3/6] JS 语法检查');
const jsFiles = [];
function walk(dir) {
  for (const name of fs.readdirSync(path.join(root, dir))) {
    const rel = path.join(dir, name);
    const st = fs.statSync(path.join(root, rel));
    if (st.isDirectory()) walk(rel);
    else if (name.endsWith('.js') || name.endsWith('.mjs')) jsFiles.push(rel);
  }
}
walk('src');
walk('tools');
let syntaxOk = 0;
for (const f of jsFiles) {
  try {
    execFileSync(process.execPath, ['--check', path.join(root, f)], { stdio: 'pipe' });
    syntaxOk++;
  } catch (e) {
    bad('语法错误 ' + f + ': ' + String(e.stderr || e.message).split('\n')[0]);
  }
}
ok(`${syntaxOk}/${jsFiles.length} 个 JS 文件语法通过`);

console.log('\n[4/6] 管理台 DOM 引用完整性');
{
  // dashboard.js 大量使用 $('id')，拼错一个 id 在扩展里只会静默报错，故做静态校验
  const html = read('src/dashboard/index.html');
  const js = read('src/dashboard/dashboard.js');
  const ids = new Set();
  for (const m of js.matchAll(/\$\('([A-Za-z0-9_-]+)'\)/g)) ids.add(m[1]);
  const missing = [...ids].filter(id => !new RegExp(`id=["']${id}["']`).test(html));
  if (!ids.size) bad('未从 dashboard.js 解析到任何 DOM id 引用');
  else if (missing.length) bad('dashboard.js 引用了 index.html 中不存在的 id：' + missing.join(', '));
  else ok(`${ids.size} 个 $(id) 引用均存在于 index.html`);

  // 新增的时间分级 / 批量条关键 id 必须齐全
  const required = ['bulkBar', 'chkSelectAllFiltered', 'btnSelectInverse', 'btnSelectClear',
    'bulkCount', 'btnBulkDelete', 'timeNav', 'timeToday', 'timeWeek', 'timeMonth',
    'timeOlder', 'timeUnknown'];
  const absent = required.filter(id => !new RegExp(`id=["']${id}["']`).test(html));
  if (absent.length) bad('v2.2.0 新增 DOM 节点缺失：' + absent.join(', '));
  else ok('时间分级与批量操作条的 12 个关键节点齐全');
}

console.log('\n[5/6] 后台版本握手与错误诊断接线（v2.2.1）');
{
  // 用户实测「批量删除失败：未知错误」的回归防线：
  // 旧 SW 静默不 reply + 前台吞掉 lastError，会导致任何后台故障都显示成无信息失败。
  const proto = read('src/shared/protocol.js');
  const sw = read('src/background/service-worker.js');
  const dash = read('src/dashboard/dashboard.js');
  const req = ['SW_CAPABILITIES', 'pingReply', 'backendCapable', 'normalizeReply'];
  const miss = req.filter(s => !new RegExp('export (const|function) ' + s + '\\b').test(proto));
  if (miss.length) bad('protocol.js 缺少 v2.2.1 消息层符号：' + miss.join(', '));
  else ok('协议层 4 个握手 / 诊断符号齐全');

  if (!/pingReply\(chrome\.runtime\.getManifest\(\)\.version\)/.test(sw))
    bad('SW 的 PING 未上报运行时版本');
  else ok('PING 上报真正在跑的后台版本与能力');

  const start = sw.indexOf('if (!KNOWN.has(type))');
  // 必须从 start 之后找 '(async () => {'，文件更早的 onInstalled/onStartup 里也有同样字面量
  const seg = sw.slice(start, sw.indexOf('(async () => {', start));
  if (!/reply\(\{/.test(seg)) bad('SW 对未知消息仍可能静默不回复');
  else ok('未知消息明确回复，不再产生「未知错误」');

  if (!/normalizeReply\(r,\s*chrome\.runtime\.lastError\)/.test(dash))
    bad('前台 send 未同步读取 lastError');
  else ok('前台同步读取 lastError');

  if (/resolve\(r \|\| \{ ok: false \}\)/.test(dash))
    bad('前台仍存在吞掉后台错误信息的旧写法');
  else ok('前台不再把无响应吞成无信息失败');

  if (!/checkBackend\(\)\.then\(renderBackendStatus\)/.test(dash) ||
      !/const backend = await checkBackend\(\)/.test(dash))
    bad('管理台缺少加载握手或删除前握手');
  else ok('管理台加载握手 + 删除前握手齐全');
}

console.log('\n[6/6] 深度整理链路接线（v2.3.0）');
{
  // 防止「只改了 UI 没改后台」「新消息没登记能力清单」「重新收藏丢结果」三类回归
  const proto = read('src/shared/protocol.js');
  const deep = exists('src/shared/deep.js') ? read('src/shared/deep.js') : '';
  const llm = read('src/background/llm.js');
  const sw = read('src/background/service-worker.js');
  const dbSrc = read('src/background/db.js');
  const dash = read('src/dashboard/dashboard.js');
  const html = read('src/dashboard/index.html');

  if (!deep) bad('缺少 src/shared/deep.js');
  else ok('深度整理纯函数模块存在');

  if (!/DEEP_ANALYZE:\s*'DYKB:DEEP_ANALYZE'/.test(proto) ||
      !/DEEP_ANALYZE_BATCH:\s*'DYKB:DEEP_ANALYZE_BATCH'/.test(proto))
    bad('协议缺少深度整理消息');
  else ok('协议定义 DEEP_ANALYZE / DEEP_ANALYZE_BATCH');

  const caps = /SW_CAPABILITIES\s*=\s*Object\.freeze\(\[([\s\S]*?)\]\)/.exec(proto);
  const capMiss = ['ENTRY_DELETE_BATCH', 'DEEP_ANALYZE', 'DEEP_ANALYZE_BATCH']
    .filter(k => !caps || !new RegExp('MSG\\.' + k).test(caps[1]));
  if (!caps) bad('协议缺少 SW_CAPABILITIES');
  else if (capMiss.length) bad('后台能力清单未登记：' + capMiss.join(', '));
  else ok('3 条需后台配合的消息均已登记能力清单');

  const exports = ['DEEP_FIELDS', 'parseSupplement', 'buildDeepSource', 'hasTranscript',
    'buildDeepPrompt', 'normalizeDeepResult', 'localDeepFallback', 'noTranscriptResult'];
  const exMiss = exports.filter(s => !new RegExp('export (const|function) ' + s + '\\b').test(deep));
  if (exMiss.length) bad('deep.js 缺少导出：' + exMiss.join(', '));
  else ok('deep.js 8 个关键导出齐全');

  if (!/export async function analyzeDeep/.test(llm) || !/if \(!src\.hasTranscript\)/.test(llm))
    bad('llm.js 缺少 analyzeDeep 或无材料拦截');
  else ok('无转写材料时 analyzeDeep 不发 LLM 请求');

  if (!/case MSG\.DEEP_ANALYZE:/.test(sw) || !/entries\.filter\(hasTranscript\)/.test(sw))
    bad('SW 缺少深度整理路由或批量跳过无材料条目');
  else ok('SW 单条 / 批量路由齐全，无材料条目被跳过');

  if (!/keptKnowledge/.test(dbSrc)) bad('db.js 未保留深度整理结果');
  else ok('重新收藏不丢 knowledge.deep');

  if (!/from '\.\.\/shared\/deep\.js'/.test(dash) || !/DEEP_FIELDS/.test(dash))
    bad('管理台未引用 deep.js 或未渲染结构化字段');
  else ok('管理台有补充材料输入与科普向 6 段展示');

  const uiIds = ['btnDeepOne', 'btnDeepAll', 'deepStatus'];
  const absent = uiIds.filter(id => !new RegExp(`id=["']${id}["']`).test(html));
  if (absent.length) bad('深度整理 UI 节点缺失：' + absent.join(', '));
  else ok('深度整理 3 个 UI 节点齐全');

  if (!/REQUIRED_CAPS/.test(dash) || !/checkBackend\(\)/.test(dash))
    bad('新消息未纳入后台版本握手');
  else ok('新消息已纳入后台版本握手');
}

console.log('\n' + (failed ? `✗ ${failed} 项检查未通过` : '✓ 全部检查通过'));
process.exit(failed ? 1 : 0);
