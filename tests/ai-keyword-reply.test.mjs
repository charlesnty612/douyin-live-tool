// 关键词固定话术：命中即发预设文本并短路 AI；未命中完全走原 AI 链路。
// 覆盖 8 类行为：命中/未命中、大小写与空白归一、首个命中、空配置无效、停用项不生效、
// 同一条评论只回一次、发送失败路径；另加持久化往返与「校验只有服务端一处」的单点化核对。
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AIReplyEngine } from '../miniapp/node/lib/ai-reply.mjs';
import { normalizeKeywordReply, matchKeywordReply, keywordReplyLimits, KEYWORD_REPLY_MAX_ITEMS, KEYWORD_REPLY_KEYWORD_MAX, KEYWORD_REPLY_TEXT_MAX } from '../miniapp/node/lib/keyword-reply.mjs';
import { ok, fail, SendUnconfirmed } from '../miniapp/node/lib/result.mjs';
import { clientSource } from './_client-source.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

let pass = 0;
const fails = [];
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); return; }
  fails.push(name + (extra === undefined ? '' : ' :: ' + JSON.stringify(extra)));
  console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra));
};
const eq = (name, actual, expected) => check(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected });

// 引擎替身：agent 只记录调用次数；send 可注入成功/失败/未确认
function makeEngine({ agent, send } = {}) {
  const calls = [];
  const sends = [];
  const agentImpl = agent || {
    run: async (input) => { calls.push(input); return { text: 'AI 生成文本', sessionId: 's' }; },
  };
  const engine = new AIReplyEngine({
    agent: agentImpl,
    logger: { warn() {}, info() {}, error() {} },
    emit() {},
    send: async (content) => {
      sends.push(content);
      return send ? send(content) : ok(true);
    },
  });
  return { engine, calls, sends };
}
const startWith = (engine, cfg) => {
  engine.setConfig({ autoSend: true, perMinute: 30, ...cfg });
  engine.start();
};

// ===== 1) 命中关键词：发预设文本，且一次都不调用 AI =====
{
  const { engine, calls, sends } = makeEngine();
  startWith(engine, { keywordReply: [{ keyword: '价格', text: '亲，价格看下方链接', enabled: true }] });
  await engine.onComment({ content: '这个价格多少', nick_name: '甲' });
  eq('1.1 命中即发预设文本', sends, ['亲，价格看下方链接']);
  eq('1.2 命中不调用 AI 生成', calls.length, 0);
  eq('1.3 计入已发送', engine.snapshot().stats.sent, 1);
  eq('1.4 没有被算成 AI 生成', engine.snapshot().stats.generated, 0);
  eq('1.5 不产生待确认候选', engine.snapshot().pending.length, 0);
}

// ===== 2) 未命中：完全走原 AI 链路（生成 → 发送），行为不变 =====
{
  const { engine, calls, sends } = makeEngine();
  startWith(engine, { keywordReply: [{ keyword: '发货', text: '今天就发', enabled: true }] });
  await engine.onComment({ content: '在吗主播', nick_name: '乙' });
  eq('2.1 未命中调用 AI 生成', calls.length, 1);
  eq('2.2 未命中发送 AI 文本', sends, ['AI 生成文本']);
  eq('2.3 计为一条 AI 生成', engine.snapshot().stats.generated, 1);
}

// ===== 2b) 触发词闸门未被重构破坏：没配固定话术时行为与改造前一致 =====
{
  const { engine, calls, sends } = makeEngine();
  startWith(engine, { triggerKeywords: ['价格'] });
  await engine.onComment({ content: '在吗主播', nick_name: '寅' });
  eq('2b.1 触发词不匹配时不回', sends, []);
  eq('2b.2 触发词不匹配时也不调用 AI', calls.length, 0);
  check('2b.3 计为跳过', engine.snapshot().stats.skipped >= 1, engine.snapshot().stats);
  await engine.onComment({ content: '这个价格多少', nick_name: '卯' });
  eq('2b.4 触发词匹配仍走 AI', sends, ['AI 生成文本']);
  eq('2b.5 触发词匹配只生成一次', calls.length, 1);
}

// ===== 2c) 排除词是安全阀：命中固定话术也不得绕过 =====
{
  const { engine, calls, sends } = makeEngine();
  startWith(engine, {
    excludeKeywords: ['退款'],
    keywordReply: [{ keyword: '价格', text: '固定话术', enabled: true }],
  });
  await engine.onComment({ content: '价格不合适要退款', nick_name: '辰' });
  eq('2c.1 排除词优先：固定话术不发', sends, []);
  eq('2c.2 排除词优先：AI 也不生成', calls.length, 0);
  await engine.onComment({ content: '价格多少', nick_name: '巳' });
  eq('2c.3 不含排除词时固定话术照常发', sends, ['固定话术']);
}

// ===== 3) 归一化：首尾空白 + 大小写不敏感（关键词侧与评论侧都归一）=====
{
  const { engine, sends } = makeEngine();
  // 保存时的空白由 normalizeKeywordReply 去掉
  startWith(engine, { keywordReply: [{ keyword: '  HeLLo  ', text: '  你好呀  ', enabled: true }] });
  eq('3.1 关键词与文本保存时去首尾空白', engine.snapshot().keywordReply, [{ keyword: 'HeLLo', text: '你好呀', enabled: true }]);
  await engine.onComment({ content: '  大家 hello 一起看  ', nick_name: '丙' });
  eq('3.2 大小写不敏感 + 评论去空白后命中', sends, ['你好呀']);

  const { engine: e2, sends: s2 } = makeEngine();
  startWith(e2, { keywordReply: [{ keyword: 'ABC', text: '收到', enabled: true }] });
  await e2.onComment({ content: 'abc', nick_name: '丁' });
  eq('3.3 纯大小写差异也命中', s2, ['收到']);
}

// ===== 4) 多个命中取配置顺序的第一个 =====
{
  const { engine, sends } = makeEngine();
  startWith(engine, { keywordReply: [
    { keyword: '价格', text: '第一条', enabled: true },
    { keyword: '多少钱', text: '第二条', enabled: true },
  ] });
  await engine.onComment({ content: '价格多少钱啊', nick_name: '戊' });
  eq('4.1 首个命中生效', sends, ['第一条']);
}

// ===== 5) 空配置/超限一律无效（服务端单点校验）=====
{
  const bad = [
    [[{ keyword: '   ', text: '文本' }], '空关键词被拒'],
    [[{ keyword: '价格', text: '   ' }], '空文本被拒'],
    [[{ keyword: '价格' }], '缺文本被拒'],
    [[{ keyword: 'x', text: 'y' }, null], '非对象项被拒'],
    ['not-array', '非数组被拒'],
  ];
  for (const [raw, name] of bad) {
    const r = normalizeKeywordReply(raw);
    check('5.1 ' + name, r.ok === false && typeof r.error === 'string' && r.error.length > 0, r);
  }
  const tooMany = Array.from({ length: KEYWORD_REPLY_MAX_ITEMS + 1 }, (_, i) => ({ keyword: 'k' + i, text: 't' }));
  check('5.2 条数超上限被拒', normalizeKeywordReply(tooMany).ok === false);
  check('5.3 关键词超长被拒', normalizeKeywordReply([{ keyword: 'x'.repeat(KEYWORD_REPLY_KEYWORD_MAX + 1), text: 't' }]).ok === false);
  check('5.4 文本超长被拒', normalizeKeywordReply([{ keyword: 'k', text: 'x'.repeat(KEYWORD_REPLY_TEXT_MAX + 1) }]).ok === false);
  eq('5.5 空数组是合法配置（等于没配）', normalizeKeywordReply([]), { ok: true, value: [] });

  // 引擎层：坏配置必须抛错，绝不静默写入
  const { engine } = makeEngine();
  let threw = null;
  try { engine.setConfig({ keywordReply: [{ keyword: '', text: '文本' }] }); } catch (e) { threw = e; }
  check('5.6 setConfig 拒绝空关键词', Boolean(threw) && /关键词为空/.test(threw.message), threw?.message);
  eq('5.7 被拒后原配置不变', engine.snapshot().keywordReply, []);

  // 服务端路由层：坏配置不落盘（configs.ai 里不出现这条）
  const dataDir = path.join(os.tmpdir(), 'ai-keyword-bad-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  await fs.mkdir(dataDir, { recursive: true });
  const { DouyinDomain } = await import('../miniapp/node/lib/domain.mjs');
  const d = new DouyinDomain({ dataDir, logger: { info() {}, warn() {}, error() {} }, emit() {}, agent: null });
  await d.init();
  const rejected = await d.aiSetConfig({ keywordReply: [{ keyword: '价格', text: '  ' }] });
  check('5.8 路由层返回失败而不是静默保存', rejected.ok === false && /预设文本为空/.test(rejected.error.message), rejected.error?.message);
  const saved = JSON.parse(await fs.readFile(path.join(dataDir, 'state.json'), 'utf8'));
  eq('5.9 被拒的坏配置没有落盘', saved.configs.ai?.keywordReply ?? [], []);
  await d.runtime.dispose();
  await fs.rm(dataDir, { recursive: true, force: true });
}

// ===== 6) 停用项不参与匹配：评论落到 AI 链路 =====
{
  const { engine, calls, sends } = makeEngine();
  startWith(engine, { keywordReply: [{ keyword: '价格', text: '固定话术', enabled: false }] });
  await engine.onComment({ content: '价格多少', nick_name: '己' });
  eq('6.1 停用项不发固定话术', sends, ['AI 生成文本']);
  eq('6.2 停用项不影响 AI 生成', calls.length, 1);
  eq('6.3 纯函数层面也跳过停用项', matchKeywordReply([{ keyword: '价格', text: 't', enabled: false }], '价格'), null);

  // 停用一条、启用另一条：只有启用的那条生效
  const { engine: e2, sends: s2 } = makeEngine();
  startWith(e2, { keywordReply: [
    { keyword: '价格', text: '停用的', enabled: false },
    { keyword: '价格', text: '启用的', enabled: true },
  ] });
  await e2.onComment({ content: '价格', nick_name: '庚' });
  eq('6.4 跳过停用项后命中启用项', s2, ['启用的']);
}

// ===== 7) 同一条评论只回一次（沿用既有去重，命中路径同样只发一次）=====
{
  const { engine, sends } = makeEngine();
  startWith(engine, { keywordReply: [{ keyword: '价格', text: '固定话术', enabled: true }] });
  const c = { content: '价格多少', nick_name: '辛' };
  await engine.onComment(c);
  await engine.onComment(c);
  eq('7.1 同一条评论只发一次', sends, ['固定话术']);
  check('7.2 第二次被计为跳过', engine.snapshot().stats.skipped >= 1, engine.snapshot().stats);
  // 换一条真实新评论仍能回：证明上面不是「路径失效」
  await engine.onComment({ content: '价格还能便宜吗', nick_name: '辛' });
  eq('7.3 新评论照常命中', sends.length, 2);

  // 有 msg_id 时按 id 去重：同 id 不同文本也只回一次
  const { engine: e2, sends: s2 } = makeEngine();
  startWith(e2, { keywordReply: [{ keyword: '价格', text: '固定话术', enabled: true }] });
  await e2.onComment({ msg_id: 'm-1', content: '价格', nick_name: '壬' });
  await e2.onComment({ msg_id: 'm-1', content: '价格 再说一次', nick_name: '壬' });
  eq('7.4 按 msg_id 去重', s2.length, 1);
}

// ===== 8) 发送失败路径：沿用既有失败/未确认处理，不另开重试链 =====
{
  // 8a 明确失败：计失败、不进待确认、不重试
  const { engine, sends } = makeEngine({ send: async () => fail(new Error('发送被平台拒绝')) });
  const events = [];
  engine.emit = (_t, p) => events.push(p);
  startWith(engine, { keywordReply: [{ keyword: '价格', text: '固定话术', enabled: true }] });
  await engine.onComment({ content: '价格', nick_name: '癸' });
  eq('8.1 失败时只尝试发送一次（无重试链）', sends.length, 1);
  eq('8.2 失败计入 failed', engine.snapshot().stats.failed, 1);
  eq('8.3 失败不产生待确认候选', engine.snapshot().pending.length, 0);
  check('8.4 失败事件带原始错误文案', events.some(e => e.phase === 'failed' && e.error === '发送被平台拒绝'), events);

  // 8b 未确认：既不报已发也不重试，进待核查
  const { engine: e2, sends: s2 } = makeEngine({ send: async () => fail(SendUnconfirmed()) });
  const ev2 = [];
  e2.emit = (_t, p) => ev2.push(p);
  startWith(e2, { keywordReply: [{ keyword: '价格', text: '固定话术', enabled: true }] });
  await e2.onComment({ content: '价格', nick_name: '子' });
  eq('8.5 未确认也只发一次', s2.length, 1);
  eq('8.6 未确认进入待人工核查', e2.snapshot().pending.length, 1);
  check('8.7 待核查条目带 unconfirmed 标记', e2.snapshot().pending[0]?.unconfirmed === true, e2.snapshot().pending[0]);
  eq('8.8 未确认不计入已发送', e2.snapshot().stats.sent, 0);

  // 8c 发送期间 stop()：代次已变，SendUnconfirmed 的候选不得回插 pending（防止污染新会话）
  let stoppedEngine = null;
  const { engine: e3, sends: s3 } = makeEngine({
    send: async () => { stoppedEngine.stop(); return fail(SendUnconfirmed()); },
  });
  stoppedEngine = e3;
  startWith(e3, { keywordReply: [{ keyword: '价格', text: '固定话术', enabled: true }] });
  await e3.onComment({ content: '价格', nick_name: '丑' });
  eq('8c.1 仍只发送一次', s3.length, 1);
  eq('8c.2 stop 后 SendUnconfirmed 不进 pending', e3.snapshot().pending.length, 0);
  eq('8c.3 pendingConfirm 计数未增加', e3.snapshot().stats.pendingConfirm, 0);
  eq('8c.4 failed 仍如实计数', e3.snapshot().stats.failed, 1);
}

// ===== 9) 持久化往返：configs.ai.keywordReply 随现有读写一起走 =====
{
  const dataDir = path.join(os.tmpdir(), 'ai-keyword-roundtrip-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  await fs.mkdir(dataDir, { recursive: true });
  const { DouyinDomain } = await import('../miniapp/node/lib/domain.mjs');
  const mk = () => new DouyinDomain({ dataDir, logger: { info() {}, warn() {}, error() {} }, emit() {}, agent: null });

  const d1 = mk();
  await d1.init();
  const items = [{ keyword: '价格', text: '亲，价格看下方链接', enabled: true }, { keyword: '发货', text: '今天发', enabled: false }];
  const r = await d1.aiSetConfig({ keywordReply: items, perMinute: 9 });
  check('9.1 保存成功', r.ok === true, r);
  const saved = JSON.parse(await fs.readFile(path.join(dataDir, 'state.json'), 'utf8'));
  eq('9.2 落在 configs.ai.keywordReply（不另建存储）', saved.configs.ai?.keywordReply, items);
  check('9.3 没有把固定话术塞进 configs.ai.ai', !('ai' in (saved.configs.ai || {})));
  await d1.runtime.dispose();

  const d2 = mk();
  await d2.init();
  const snap = d2.snapshot().ai;
  eq('9.4 重开后恢复（含停用位）', snap.keywordReply, items);
  check('9.5 重开仍是停止态', snap.enabled === false && snap.running === false, { enabled: snap.enabled, running: snap.running });
  eq('9.6 上限随快照下发', snap.keywordLimits, keywordReplyLimits());
  await d2.runtime.dispose();
  await fs.rm(dataDir, { recursive: true, force: true });
}

// ===== 10) 磁盘脏数据：丢弃并留痕，不阻塞启动 =====
{
  const dataDir = path.join(os.tmpdir(), 'ai-keyword-dirty-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(path.join(dataDir, 'state.json'), JSON.stringify({
    accounts: [], configs: { ai: { keywordReply: [{ keyword: '', text: 'x' }], prompt: '保存的提示词' } }, listenerState: {},
  }, null, 2), 'utf8');
  const warns = [];
  const { DouyinDomain } = await import('../miniapp/node/lib/domain.mjs');
  const d = new DouyinDomain({ dataDir, logger: { info() {}, warn(m) { warns.push(String(m)); }, error() {} }, emit() {}, agent: null });
  await d.init();
  eq('10.1 坏固定话术被丢弃', d.snapshot().ai.keywordReply, []);
  eq('10.2 同一条配置里的其他字段仍保留', d.snapshot().ai.prompt, '保存的提示词');
  check('10.3 丢弃时留下告警', warns.some(w => /关键词固定话术无效/.test(w)), warns);
  await d.runtime.dispose();
  await fs.rm(dataDir, { recursive: true, force: true });
}

// ===== 11) 校验单点化：规则只在服务端一处，前端只读上限、原样提交 =====
{
  const serverSrc = await fs.readFile(path.join(ROOT, 'miniapp/node/lib/keyword-reply.mjs'), 'utf8');
  const clientSrc = clientSource();
  const html = await fs.readFile(path.join(ROOT, 'miniapp/client/index.html'), 'utf8');
  check('11.1 校验文案只在服务端模块里', /关键词为空/.test(serverSrc) && !/关键词为空/.test(clientSrc));
  check('11.2 前端不复制上限常量', !/KEYWORD_REPLY_(MAX_ITEMS|KEYWORD_MAX|TEXT_MAX)/.test(clientSrc));
  check('11.3 前端从快照读上限', /keywordLimits/.test(clientSrc) && /maxItems/.test(clientSrc));
  check('11.4 前端原样提交关键词话术', /keywordReply:\s*collectKeywordReply\(\)/.test(clientSrc));
  check('11.5 设置页有增删改与启停的容器', /id="ai-keyword-list"/.test(html) && /id="btn-ai-keyword-add"/.test(html));
  check('11.6 分区落在 AI 设置面板内', /data-panel="ai"[\s\S]*id="ai-keyword-list"/.test(html));
}

console.log('SUMMARY ' + pass + ' passed, ' + fails.length + ' failed');
process.exit(fails.length === 0 ? 0 : 1);
