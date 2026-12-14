/**
 * 深度整理纯函数测试（v2.3.0）
 * 运行：node tools/test-deep.mjs
 * ---------------------------------------------------------------------------
 * 覆盖：字幕解析（srt/vtt/纯文本/滚动去重/截断）、输入优先级与「无转写」判定、
 *       提示词不编造约束、结果归一化的来源标注、本地兜底不编造核心结论。
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0;
const check = (name, fn) => { fn(); console.log('  PASS  ' + name); pass++; };

const D = await import(pathToFileURL(path.join(root, 'src/shared/deep.js')).href);

const LONG = '这是一段足够长的科普视频转写文本，用来判定确实拿到了口播内容而不是只有标题。';

console.log('\n[1/6] parseSupplement：字幕解析');
{
  const srt = [
    '1', '00:00:01,000 --> 00:00:03,500', '牛顿第一定律说的是惯性', '',
    '2', '00:00:03,500 --> 00:00:06,000', '牛顿第一定律说的是惯性', '',
    '3', '00:00:06,000 --> 00:00:09,000', '任何物体都保持匀速直线运动状态'
  ].join('\n');
  const a = D.parseSupplement(srt, 'lecture.srt');
  check('SRT 识别类型与时间轴', () => {
    assert.equal(a.sourceType, 'srt');
    assert.equal(a.hasTimeline, true);
    assert.equal(a.segments.length, 3);
    assert.equal(a.segments[0].start, '00:00:01,000');
  });
  check('SRT 去掉序号与时间码，不含 -->', () => {
    assert.doesNotMatch(a.text, /-->|^\d+$/m);
    assert.match(a.text, /惯性/);
  });
  check('滚动字幕重复行被去重（2 行而非 3 行）', () =>
    assert.equal(a.lineCount, 2));

  const vtt = [
    'WEBVTT', '', '00:00:01.000 --> 00:00:04.000',
    '<c>光的折射</c>发生在两种介质交界处', '',
    '00:00:04.000 --> 00:00:07.000', '入射角等于反射角'
  ].join('\n');
  const b = D.parseSupplement(vtt, 'lecture.vtt');
  check('VTT 识别类型并去掉 WEBVTT 头', () => {
    assert.equal(b.sourceType, 'vtt');
    assert.doesNotMatch(b.text, /WEBVTT/);
  });
  check('VTT 去掉内联标签 <c>', () => {
    assert.doesNotMatch(b.text, /<[^>]*>/);
    assert.match(b.text, /光的折射发生在两种介质交界处/);
  });

  const c = D.parseSupplement('第一行\n\n第二行\n第二行\n', 'note.txt');
  check('纯文本按行清理 + 去重', () => {
    assert.equal(c.sourceType, 'text');
    assert.equal(c.hasTimeline, false);
    assert.equal(c.lineCount, 2);
  });
  const d = D.parseSupplement('这是一个\n这是一个较长的句子', '');
  check('滚动累积行取更完整的一句', () => {
    assert.equal(d.lineCount, 1);
    assert.equal(d.text, '这是一个较长的句子');
  });
  check('空输入返回空结构且不抛错', () => {
    const e = D.parseSupplement('', '');
    assert.equal(e.text, '');
    assert.equal(e.charCount, 0);
    assert.equal(e.segments.length, 0);
  });
  check('超长文本被截断并标记', () => {
    const e = D.parseSupplement('甲'.repeat(D.MAX_MATERIAL_CHARS + 50), 'big.txt');
    assert.equal(e.truncated, true);
    assert.equal(e.charCount, D.MAX_MATERIAL_CHARS);
    assert.equal(e.segments.length, 0);
  });
}

console.log('\n[2/6] buildDeepSource / hasTranscript：输入优先级与拦截');
{
  const withSup = { userEdits: { supplement: { text: LONG, source: 'paste' } }, fields: { subtitle: { value: '页面字幕' }, title: { value: '标题' } } };
  const a = D.buildDeepSource(withSup);
  check('用户补充材料优先于页面字幕', () => {
    assert.equal(a.material, LONG);
    assert.equal(a.materialSource, 'supplement');
  });
  check('有材料时 hasTranscript=true', () => assert.equal(D.hasTranscript(withSup), true));
  check('页面文本只含可见字段，不含视频二进制或媒体地址', () => {
    assert.match(a.pageText, /标题/);
    assert.doesNotMatch(JSON.stringify(a), /blob:|\.mp4|videoUrl/i);
  });

  const withCaption = { fields: { subtitle: { value: LONG }, title: { value: '标题' } } };
  check('无补充材料时可用页面已渲染字幕', () => {
    const b = D.buildDeepSource(withCaption);
    assert.equal(b.materialSource, 'page-caption');
    assert.equal(D.hasTranscript(withCaption), true);
  });

  const bare = { fields: { title: { value: '一个科普视频' }, description: { value: '讲惯性' }, author: { value: '张三' } } };
  check('只有标题/描述时判定为无转写（核心结论不可得）', () => {
    const c = D.buildDeepSource(bare);
    assert.equal(c.hasTranscript, false);
    assert.equal(D.hasTranscript(bare), false);
  });
  check('过短文本不算有效转写', () =>
    assert.equal(D.hasTranscript({ userEdits: { supplement: { text: '太短' } }, fields: {} }), false));
  check('缺字段的条目不抛错', () => {
    assert.equal(D.hasTranscript(null), false);
    assert.equal(D.hasTranscript({}), false);
  });
}

console.log('\n[3/6] noTranscriptResult：明确说「整理不了」，不假装读懂视频');
{
  const r = D.noTranscriptResult({ generatedAt: '2026-12-11T00:00:00.000Z' });
  check('status 为 no-transcript', () => assert.equal(r.status, 'no-transcript'));
  check('6 个结构化字段全部为空（不编造）', () => {
    assert.equal(D.DEEP_FIELDS.length, 6);
    D.DEEP_FIELDS.forEach(d => {
      const v = r.fields[d.key].value;
      assert.ok(v === '' || (Array.isArray(v) && v.length === 0), d.key + ' 不应有内容');
    });
  });
  check('caveat 明确提示补充字幕/文案', () => {
    assert.match(r.caveat, /无法整理出视频里的核心内容/);
    assert.match(r.caveat, /\.srt/);
  });
  check('generatedAt 可注入（纯函数可测）', () =>
    assert.equal(r.generatedAt, '2026-12-11T00:00:00.000Z'));
}

console.log('\n[4/6] buildDeepPrompt：只依据材料 + 逐段标注来源 + 禁止编造');
{
  const src = D.buildDeepSource({ userEdits: { supplement: { text: LONG } }, fields: { title: { value: '惯性科普' } } });
  const p = D.buildDeepPrompt(src);
  check('提示词包含补充材料与页面文本', () => {
    assert.match(p, /匀速直线运动状态|足够长的科普/);
    assert.match(p, /惯性科普/);
  });
  check('提示词要求只依据材料、不得编造', () => {
    assert.match(p, /不要编造/);
    assert.match(p, /只依据这些材料/);
  });
  check('提示词要求严格 JSON 且逐段标来源', () => {
    assert.match(p, /严格只输出 JSON/);
    assert.match(p, /sources/);
    assert.match(p, /supplement=用户补充/);
  });
  check('提示词要求材料不足时写进存疑点', () =>
    assert.match(p, /材料不足/));
  check('提示词不含视频文件/下载/ASR 相关指令', () =>
    assert.doesNotMatch(p, /下载视频|解码音轨|ASR|OCR/));
}

console.log('\n[5/6] normalizeDeepResult：类型收敛与来源徽标');
{
  const parsed = {
    coreConclusion: '物体在不受外力时保持匀速直线运动',
    keyPoints: ['惯性是物体的固有属性', 42, '', null, '质量越大惯性越大'],
    steps: ['先观察滑块', '再改变摩擦力'],
    glossary: [{ term: '惯性', explain: '物体保持运动状态的性质' }, '惯性定律', null],
    conditions: ['仅在惯性参考系成立'],
    uncertainties: ['未说明微观尺度是否适用'],
    sources: { coreConclusion: 'supplement', keyPoints: 'supplement', steps: 'model', glossary: 'page', conditions: 'model', uncertainties: 'BAD_VALUE' }
  };
  const r = D.normalizeDeepResult(parsed, { model: 'deepseek-flash', mode: 'vision', materialSource: 'supplement' });
  check('coreConclusion 为字符串', () =>
    assert.equal(r.fields.coreConclusion.value, '物体在不受外力时保持匀速直线运动'));
  check('数组里的非字符串被过滤', () =>
    assert.deepEqual(r.fields.keyPoints.value, ['惯性是物体的固有属性', '质量越大惯性越大']));
  check('glossary 兼容对象与字符串', () => {
    assert.equal(r.fields.glossary.value.length, 2);
    assert.equal(r.fields.glossary.value[0].term, '惯性');
    assert.equal(r.fields.glossary.value[1].term, '惯性定律');
  });
  check('每段带来源 key 与中文标签', () => {
    assert.equal(r.fields.coreConclusion.source, 'supplement');
    assert.equal(r.fields.coreConclusion.sourceLabel, '补充材料');
    assert.equal(r.fields.steps.sourceLabel, '模型归纳');
    assert.equal(r.fields.glossary.sourceLabel, '页面可见文本');
  });
  check('非法来源回退为 unknown 而不是崩溃', () => {
    assert.equal(r.fields.uncertainties.source, 'unknown');
    assert.equal(r.fields.uncertainties.sourceLabel, '来源未标注');
  });
  check('caveat 区分「模型归纳」与视频原话', () =>
    assert.match(r.caveat, /不是视频原话/));
  check('空对象输入不抛错且 6 段齐全', () => {
    const e = D.normalizeDeepResult({}, {});
    assert.equal(D.DEEP_FIELDS.length, Object.keys(e.fields).length);
    assert.equal(e.fields.coreConclusion.value, '');
  });
}

console.log('\n[6/6] localDeepFallback：零外发兜底，但绝不编造结论');
{
  const material = LONG + '。惯性是物体保持原有运动状态的性质。质量越大惯性越大。点赞关注下期见！';
  const src = D.buildDeepSource({ userEdits: { supplement: { text: material } }, fields: {} });
  const r = D.localDeepFallback(src, { generatedAt: '2026-12-11T00:00:00.000Z' });
  check('status 为 partial-local（不是 ok）', () => assert.equal(r.status, 'partial-local'));
  check('核心结论留空，不编造', () => assert.equal(r.fields.coreConclusion.value, ''));
  check('论证步骤留空，不还原', () => assert.deepEqual(r.fields.steps.value, []));
  check('知识点来自材料原句', () =>
    assert.ok(r.fields.keyPoints.value.some(s => /惯性是物体保持原有运动状态/.test(s))));
  check('口水话被过滤', () =>
    assert.ok(!r.fields.keyPoints.value.some(s => /点赞关注/.test(s))));
  check('术语候选来自「X是Y」句式', () =>
    assert.ok(r.fields.glossary.value.some(g => /惯性/.test(g.term))));
  check('存疑点明确写出本地规则的局限', () =>
    assert.ok(r.fields.uncertainties.value.some(s => /不做结论归纳/.test(s))));
  check('caveat 说明零外发且不构成完整理解', () => {
    assert.match(r.caveat, /零外发/);
    assert.match(r.caveat, /不构成对视频内容的完整理解/);
  });
  check('每段来源标为本地规则提取', () =>
    D.DEEP_FIELDS.forEach(d => assert.equal(r.fields[d.key].source, 'local')));
  check('源码接线：DEEP_FIELDS 与 SOURCE_LABELS 已冻结', () => {
    assert.ok(Object.isFrozen(D.DEEP_FIELDS));
    assert.ok(Object.isFrozen(D.SOURCE_LABELS));
  });
}

console.log(`\n✓ 全部 ${pass} 项深度整理测试通过\n`);
