// 穿层回归（第②③④项）：真实 HTTP 路由 → server.mjs → DouyinDomain → 会话(page) → 能力替身。
// 只验证"接线是否真的通、防护是否真的生效"，不触发任何真实外部业务：
//   · 红包投放用替身，测试绝不点真实投放；
//   · 开播探测不启定时器轮询真实站点，直接驱动边沿；
//   · 遮挡守卫只断言轮询的启停，不点任何按钮。
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { start } from '../miniapp/node/server.mjs';
import { ok, fail } from '../miniapp/node/lib/result.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');

let pass = 0;
const fails = [];
const check = (name, cond, detail) => {
  if (cond) { pass++; return; }
  fails.push(name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
};

// ---------- 会话与能力替身 ----------
const log = [];
const fakePage = (tag) => ({
  tag, isClosed: () => false, on() {}, off() {},
  evaluate: async () => ({ readyState: 'complete', hasBody: true }),
  async $() { return null; }, async $$() { return []; },
});
function seedSession(domain, key) {
  const s = { tag: key, page: fakePage(key), context: { isClosed: () => false, on() {}, async close() {} }, userDataDir: 'stub:' + key };
  domain.runtime.contexts.set(key, s);
  return s;
}
let previewSeq = 0;
const deps = {
  connectPage: async (page, _s, { identity } = {}) => { log.push({ op: 'connectPage', identity, page: page.tag }); return ok(true); },
  login: async (_p, _s, opts = {}) => { log.push({ op: 'login', identity: opts.identity }); return ok(true); },
  getAccountName: async (_p, { identity } = {}) => ok('name-' + identity),
  isLive: async () => { log.push({ op: 'isLive' }); return ok(true); },
  performPopup: async (page, id) => { log.push({ op: 'performPopup', id, page: page.tag }); return ok(true); },
  cancelPopup: async () => ok(true),
  fetchGoodsList: async () => ok({ items: [{ id: 101, name: 'A' }], skipped: 0 }),
  // 关键：记录每条消息的 pinTop（逐条置顶契约）
  postComment: async (page, msg, opts = {}) => {
    log.push({ op: 'postComment', msg: String(msg), pinTop: opts?.pinTop === true, page: page.tag });
    return ok(true);
  },
  startControlListener: (page) => { log.push({ op: 'listen', page: page.tag }); return () => log.push({ op: 'listen-stop' }); },
  startCompassListener: async () => ok({ stop: async () => {} }),
  listAvailable: async () => ok([]),
  listLive: async () => ok([]),
  addGoods: async () => ok({ items: [] }),
  removeGoods: async () => ok({ items: [] }),
  previewRedPacket: async () => {
    previewSeq += 1;
    log.push({ op: 'previewRedPacket', n: previewSeq });
    return ok({ identity: '测试红包', amount: 5.88, count: 100, rawText: 'x' });
  },
  sendRedPacket: async (page, opts = {}) => {
    log.push({ op: 'sendRedPacket', duration: opts.duration, expectation: opts.expectation });
    return ok({ voided: 0, ...opts.expectation, duration: opts.duration });
  },
};
const fakeAgent = { models: async () => ({ models: [], default: null }), run: async () => ({ text: 'x', sessionId: 's' }) };

function request(port, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname,
      headers: data ? { 'content-type': 'application/json', 'x-miniapp-request': '1', 'content-length': Buffer.byteLength(data) } : {} },
    (res) => {
      let buf = ''; res.setEncoding('utf8');
      res.on('data', c => { buf += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(buf); } catch {} resolve({ status: res.statusCode, body: json }); });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const waitFor = async (fn, ms = 3000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return true; await new Promise(r => setTimeout(r, 15)); }
  return false;
};

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-wiring-'));
const app = await start({
  listen: { port: 0, host: '127.0.0.1' },
  dataDir: tmpRoot, logger: { info() {}, warn() {}, error() {} },
  signal: new AbortController().signal, pluginRoot: PLUGIN_ROOT, agent: fakeAgent,
});
const { port, domain } = app;
domain.deps = deps;
domain.runtime.getSession = async (sk) => ok(seedSession(domain, sk));
const post = (p, body) => request(port, 'POST', p, body);
const getState = async () => (await request(port, 'GET', '/api/state')).body?.data;

try {
  // ===== 前置：授权 + 连接（达人）=====
  check('prepare authorize', (await post('/api/authorize', { identity: 'talent', accountId: 'default' })).status === 200);
  check('prepare connect', (await post('/api/connect', { identity: 'talent', accountId: 'default' })).status === 200);

  // ===== ④ 逐条置顶：messages[].pinTop 必须逐条生效 =====
  {
    const r = await post('/api/comment/start', {
      identity: 'talent', accountId: 'default',
      config: { messages: [{ content: '普通一条' }, { content: '置顶一条', pinTop: true }], scheduler: { interval: 40 }, loop: false },
    });
    check('comment start accepted', r.status === 200, r.body);
    await waitFor(() => log.filter(x => x.op === 'postComment').length >= 2, 3000);
    const posted = log.filter(x => x.op === 'postComment');
    const pinned = posted.filter(x => x.pinTop === true).map(x => x.msg);
    const plain = posted.filter(x => x.pinTop === false).map(x => x.msg);
    check('per-message pinTop reaches postComment', pinned.includes('置顶一条') && !pinned.includes('普通一条'), { pinned, plain });
    check('non-marked message stays unpinned', plain.includes('普通一条'), { pinned, plain });
    await post('/api/task/stop', { identity: 'talent', accountId: 'default', type: 'comment' });
  }

  // ===== ④ 遮挡轮询：有任务启动，无任务停止 =====
  {
    const s = domain.sessionOf('talent', 'default');
    const guard = domain.obstacleGuards.get(domain.sessionKey('talent', 'default'));
    check('obstacle guard created for session page', Boolean(guard));
    check('obstacle polling stopped after task stop', guard && guard.isPolling() === false, guard && guard.isPolling());
    await post('/api/comment/start', { identity: 'talent', accountId: 'default',
      config: { messages: [{ content: 'x' }], scheduler: { interval: 400 } } });
    check('obstacle polling starts when a task runs', guard.isPolling() === true);
    await post('/api/task/stop', { identity: 'talent', accountId: 'default', type: 'comment' });
    check('obstacle polling stops when tasks are gone', guard.isPolling() === false);
  }

  // ===== ④ 商品讲解主场景：遮挡轮询必须跟着 popup 起停 =====
  {
    const s = domain.sessionOf('talent', 'default');
    const guard = domain.obstacleGuards.get(domain.sessionKey('talent', 'default'));
    check('popup: guard exists before popup starts', Boolean(guard));
    const start = await post('/api/popup/start', {
      identity: 'talent', accountId: 'default',
      config: { goodsItems: [{ id: 101, name: 'A' }], goodsSequences: [101], displayMs: 100, gapMs: 50 },
    });
    check('popup start accepted', start.status === 200, start.body);
    check('popup start turns obstacle polling on', guard.isPolling() === true);
    await post('/api/task/stop', { identity: 'talent', accountId: 'default', type: 'popup' });
    check('popup stop turns obstacle polling off', guard.isPolling() === false);
  }

  // ===== ② 开播自动启停 =====
  {
    const cfg = await post('/api/live/config', {
      identity: 'talent', accountId: 'default',
      config: { enabled: true, autoMessage: true, autoPopup: false, autoReply: false },
    });
    check('live config saved', cfg.status === 200 && cfg.body?.data?.enabled === true, cfg.body);
    const w = await post('/api/live/watch', { identity: 'talent', accountId: 'default', enabled: true });
    check('live watch started', w.status === 200 && w.body?.data?.watching === true, w.body);
    const st1 = await getState();
    check('state exposes watching', st1.live?.watching === true, st1.live);

    // 边沿：开播 → 按已保存的发言配置启动任务
    const before = log.filter(x => x.op === 'postComment').length;
    const action = await domain.handleLiveEdge('talent::default', true, { baseline: false });
    check('edge orchestrated', action && action.taskTypes.includes('comment'), action);
    check('edge reports success with no failures', action && action.failed.length === 0, action && action.failed);
    await waitFor(() => log.filter(x => x.op === 'postComment').length > before, 3000);
    check('auto-start really started the comment task',
      log.filter(x => x.op === 'postComment').length > before);
    // 同一状态重复上报 → 去重，不再编排
    const dup = await domain.handleLiveEdge('talent::default', true, { baseline: false });
    check('duplicate same-state edge is deduped', dup === null, dup);
    await post('/api/task/stop', { identity: 'talent', accountId: 'default', type: 'comment' });
    // 下播 → 停任务
    const off = await domain.handleLiveEdge('talent::default', false, { baseline: false });
    check('live-ended edge planned stop', off && off.taskTypes.includes('comment'), off);

    const stop = await post('/api/live/watch', { identity: 'talent', accountId: 'default', enabled: false });
    check('live watch stopped', stop.status === 200);
    const st2 = await getState();
    check('state shows not watching', st2.live?.watching === false, st2.live);
    check('stop clears dedup so next same state is a fresh transition',
      domain.liveTransitions.get('talent::default') === undefined);
  }
  {
    // 勾选但没保存配置：必须如实记失败，不得假报启动。
    // 用独立账号（noconf）避免受前面 popup 用例已保存配置的影响。
    seedSession(domain, 'talent::noconf');
    await post('/api/live/config', { identity: 'talent', accountId: 'noconf',
      config: { enabled: true, autoMessage: false, autoPopup: true, autoReply: false } });
    const act = await domain.handleLiveEdge('talent::noconf', true, { baseline: false });
    check('missing task config is reported as failure',
      act && act.failed.some(t => t.includes('商品讲解')), act && act.failed);
    check('failure text is honest (says 部分失败)', act && act.text.kind === 'error', act && act.text);
  }

  // ===== ③ 红包：预览只读 → 一次性 token → 必须显式确认 =====
  {
    const pv = await post('/api/redpacket/preview', { identity: 'talent', accountId: 'default' });
    check('preview ok', pv.status === 200 && typeof pv.body?.data?.amount === 'number', pv.body);
    const token = pv.body.data.token;
    check('preview returns one-time token', typeof token === 'string' && token.startsWith('rp-'), token);
    check('preview did not send anything', !log.some(x => x.op === 'sendRedPacket'));

    const noConfirm = await post('/api/redpacket/send', { identity: 'talent', accountId: 'default', token, duration: '10分钟' });
    check('send without explicit confirm is refused', noConfirm.status === 400 && /显式确认/.test(noConfirm.body?.error), noConfirm.body);
    check('refused send did not call the flow', !log.some(x => x.op === 'sendRedPacket'));

    const sendOk = await post('/api/redpacket/send', { identity: 'talent', accountId: 'default', token, duration: '10分钟', confirm: true });
    check('send with token+confirm is accepted', sendOk.status === 200, sendOk.body);
    const sent = log.filter(x => x.op === 'sendRedPacket');
    check('flow received the previewed expectation',
      sent.length === 1 && sent[0].expectation.amount === 5.88 && sent[0].expectation.identity === '测试红包', sent);
    check('flow received the chosen duration', sent[0].duration === '10分钟', sent[0].duration);

    const reuse = await post('/api/redpacket/send', { identity: 'talent', accountId: 'default', token, duration: '10分钟', confirm: true });
    check('token is single-use', reuse.status === 400 && /预览已失效/.test(reuse.body?.error), reuse.body);
  }
  {
    // 金额 null：预览层直接拒绝，绝不进入投放
    const realPreview = deps.previewRedPacket;
    deps.previewRedPacket = async () => ok({ identity: '无金额', amount: null, count: 10 });
    const pv = await post('/api/redpacket/preview', { identity: 'talent', accountId: 'default' });
    check('null amount preview is refused', pv.status === 400 && /金额/.test(pv.body?.error), pv.body);
    deps.previewRedPacket = realPreview;
  }
  {
    // 不可逆：作废/投放已提交后必须置标记，且阻断后续预览与投放，直到人工核查清除
    const realSend = deps.sendRedPacket;
    deps.sendRedPacket = async (page, opts = {}) => {
      opts.onIrreversible?.();
      return fail(new Error('投放中途失败'));
    };
    const pv = await post('/api/redpacket/preview', { identity: 'talent', accountId: 'default' });
    const r = await post('/api/redpacket/send', { identity: 'talent', accountId: 'default', token: pv.body.data.token, duration: '10分钟', confirm: true });
    check('failure after irreversible is reported', r.status === 400 && /不可逆/.test(r.body?.error), r.body);
    const st = await getState();
    check('irreversible flag persisted in state', st.redPacket?.irreversible?.kind === 'red-packet', st.redPacket);
    const blocked = await post('/api/redpacket/preview', { identity: 'talent', accountId: 'default' });
    check('further preview blocked until manual check', blocked.status === 400 && /人工核查/.test(blocked.body?.error), blocked.body);
    const noIdentity = await post('/api/redpacket/clear-irreversible', {});
    check('clearing without identity is refused', noIdentity.status === 400, noIdentity.body);
    check('refusal message is actionable, not internal jargon',
      /请先选择身份/.test(noIdentity.body?.error || '') && !/undefined/.test(noIdentity.body?.error || ''), noIdentity.body);
    check('refused clear keeps the flag', (await getState()).redPacket?.irreversible !== null);
    // 允许一份"旧状态"兼容路径：标记缺 identity 时按当前活动身份认定归属，但仍必须给身份
    const other = await post('/api/redpacket/clear-irreversible', { identity: 'merchant', accountId: 'default' });
    check('another identity cannot clear this warning',
      other.status === 400 && /属于/.test(other.body?.error || ''), other.body);
    check('cross-identity clear attempt keeps the flag', (await getState()).redPacket?.irreversible !== null);
    const cleared = await post('/api/redpacket/clear-irreversible', { identity: 'talent', accountId: 'default' });
    check('manual check clears the flag for its own identity', cleared.status === 200, cleared.body);
    check('flag really gone', (await getState()).redPacket?.irreversible === null);
    const again = await post('/api/redpacket/preview', { identity: 'talent', accountId: 'default' });
    check('preview works again after clearing', again.status === 200, again.body);
    deps.sendRedPacket = realSend;
  }
  {
    // 切换身份必须作废旧红包快照
    const pv = await post('/api/redpacket/preview', { identity: 'talent', accountId: 'default' });
    check('preview before switch ok', pv.status === 200);
    await post('/api/disconnect', {});
    check('disconnect discards pending red packet previews', domain.redPacketSnapshot().pending.length === 0, domain.redPacketSnapshot());
  }
} catch (e) {
  fails.push('CRASH ' + (e?.stack || e?.message || String(e)));
} finally {
  try { await app.dispose(); } catch {}
  try { await fs.rm(tmpRoot, { recursive: true, force: true }); } catch {}
}

for (const f of fails) console.log('FAIL', f);
console.log('SUMMARY', pass, 'passed,', fails.length, 'failed');
process.exit(fails.length === 0 ? 0 : 1);
