// 业务闭环回归：开播探测泄漏、换账号、熔断停遮挡、
// 发送结果回查（未确认不等于已发送）、平台支持范围。
// 全部走真实 domain/server 代码 + 会话与能力替身；不触发任何真实外部业务。
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { start } from '../miniapp/node/server.mjs';
import { ok, fail, SendUnconfirmed, isSendUnconfirmed } from '../miniapp/node/lib/result.mjs';
import { postComment } from '../miniapp/node/lib/douyin-dom.mjs';
import { runWithRetry } from '../miniapp/node/lib/jobs-runtime.mjs';
import { buildQueue, prepareMessages } from '../miniapp/node/lib/tasks.mjs';
import { platformSupportError } from '../miniapp/node/lib/browser-runtime.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');

let pass = 0;
const fails = [];
const check = (name, cond, detail) => {
  if (cond) { pass++; return; }
  fails.push(name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
};
const waitFor = async (fn, ms = 4000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return true; await new Promise(r => setTimeout(r, 10)); }
  return false;
};

// ---------- 替身 ----------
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
const baseDeps = () => ({
  connectPage: async () => ok(true),
  login: async () => ok(true),
  getAccountName: async () => ok('acc'),
  isLive: async () => ok(true),
  performPopup: async () => ok(true),
  cancelPopup: async () => ok(true),
  fetchGoodsList: async () => ok({ items: [], skipped: 0 }),
  postComment: async () => ok(false),
  startControlListener: () => () => {},
  startCompassListener: async () => ok({ stop: async () => {} }),
  listAvailable: async () => ok([]),
  listLive: async () => ok([]),
  addGoods: async () => ok({ items: [] }),
  removeGoods: async () => ok({ items: [] }),
  previewRedPacket: async () => ok({ identity: 'x', amount: 1, count: 1 }),
  sendRedPacket: async (p, o) => ok({ ...o.expectation }),
});

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-loop-'));
const app = await start({
  listen: { port: 0, host: '127.0.0.1' },
  dataDir: tmpRoot, logger: { info() {}, warn() {}, error() {} },
  signal: new AbortController().signal, pluginRoot: PLUGIN_ROOT,
  agent: { models: async () => ({ models: [], default: null }), run: async () => ({ text: 'x', sessionId: 's' }) },
});
const { port, domain } = app;
const deps = baseDeps();
domain.deps = deps;
domain.runtime.getSession = async (sk) => ok(seedSession(domain, sk));
const request = (method, p, body) => new Promise((resolve, reject) => {
  const data = body === undefined ? null : JSON.stringify(body);
  const req = http.request({ host: '127.0.0.1', port, method, path: p,
    headers: data ? { 'content-type': 'application/json', 'x-miniapp-request': '1', 'content-length': Buffer.byteLength(data) } : {} },
  (res) => {
    let buf = ''; res.setEncoding('utf8');
    res.on('data', c => { buf += c; });
    res.on('end', () => { let j = null; try { j = JSON.parse(buf); } catch {} resolve({ status: res.statusCode, body: j }); });
  });
  req.on('error', reject); if (data) req.write(data); req.end();
});

try {
  // ===== 前置：连接达人 =====
  check('prepare connect', (await request('POST', '/api/connect', { identity: 'talent', accountId: 'default' })).status === 200);

  // ===== 连接释放：disconnect 必须停全部开播 watcher =====
  {
    const r = await domain.startLiveWatch('talent', 'default', {});
    check('T1 watcher started', r.ok === true && domain.liveWatchers.size === 1, { size: domain.liveWatchers.size });
    const watcher = domain.liveWatchers.get('talent::default');
    check('T1 runtime.live recorded', Boolean(domain.state.runtime.live['talent::default']));
    check('T1 watching before disconnect', watcher.stateOf('talent::default').watching === true);

    await domain.disconnect();
    check('T1 liveWatchers cleared', domain.liveWatchers.size === 0, domain.liveWatchers.size);
    check('T1 runtime.live cleared', Object.keys(domain.state.runtime.live || {}).length === 0, domain.state.runtime.live);
    check('T1 transitions cleared', domain.liveTransitions.size === 0);
    check('T1 watcher timer stopped', watcher.stateOf('talent::default').watching === false);
    check('T1 sessions closed', domain.runtime.listSessions().length === 0);
  }

  // ===== 账号清除：purgeAccount 只停该账号的 watcher =====
  {
    const wa = domain.liveWatcherFor('talent', 'accA');
    wa.watch('talent::accA', { watch: true });
    const wm = domain.liveWatcherFor('merchant', 'accM');
    wm.watch('merchant::accM', { watch: true });
    domain.state.runtime.live ||= {};
    domain.state.runtime.live['talent::accA'] = { watch: true };
    domain.state.runtime.live['merchant::accM'] = { watch: true };
    check('T2 two watchers', domain.liveWatchers.size === 2, domain.liveWatchers.size);

    await domain.purgeAccount('talent', 'accA');
    check('T2 purged account watcher gone', !domain.liveWatchers.has('talent::accA'));
    check('T2 purged account timer stopped', wa.stateOf('talent::accA').watching === false);
    check('T2 purged account live record gone', !('talent::accA' in (domain.state.runtime.live || {})));
    check('T2 other identity watcher kept', domain.liveWatchers.has('merchant::accM'));
    wm.stopAll();
    domain.liveWatchers.clear();
  }

  // ===== 换账号：同身份换账号，必须停旧账号任务/探测并作废 AI 候选 =====
  {
    await domain.connect('talent', 'default');
    await domain.startAutoComment('talent', 'default', { messages: [{ content: '话术一条' }], scheduler: { interval: 1000 } });
    const taskKey = domain.key('talent', 'default', 'comment');
    const task = domain.tasks.get(taskKey);
    check('T3 old task running', Boolean(task && task.isRunning()));
    domain.ai.start({ identity: 'talent', accountId: 'default' });
    domain.ai.pending.push({ id: 'c1', nick: 'n', comment: 'q', reply: 'r', bind: { identity: 'talent', accountId: 'default' } });
    const lw = domain.liveWatcherFor('talent', 'default');
    lw.watch('talent::default', { watch: true });
    domain.state.runtime.live ||= {};
    domain.state.runtime.live['talent::default'] = { watch: true };

    // 契约（本轮收紧）：同身份换账号时旧账号有任务在跑 → 默认 409 NEED_STOP，
    // 只有显式 force 才停任务；不允许「连一下就把用户正在跑的自动发言打断」。
    const refused = await domain.connect('talent', 'other');
    check('T3 换账号默认被拒绝（旧账号有任务在跑）', refused.ok === false && refused.error.code === 'NEED_STOP', { ok: refused.ok, code: refused.error?.code, value: refused.value });
    check('T3 被拒时旧任务继续运行', task.isRunning() === true);
    await domain.connect('talent', 'other', { force: true });
    check('T3 old comment task stopped', task.isRunning() === false);
    check('T3 old task handle removed', !domain.tasks.has(taskKey));
    check('T3 ai disabled on account switch', domain.ai.config.enabled === false);
    check('T3 ai candidates discarded', domain.ai.pending.length === 0, domain.ai.pending.length);
    check('T3 old live watcher gone', !domain.liveWatchers.has('talent::default'));
    check('T3 old live record gone', !('talent::default' in (domain.state.runtime.live || {})));
    check('T3 new account active', domain.state.runtime.accountId === 'other');
  }

  // ===== 同账号重连：同账号重连不得误停 =====
  {
    await domain.connect('talent', 'other');
    await domain.startAutoComment('talent', 'other', { messages: [{ content: '话术一条' }], scheduler: { interval: 1000 } });
    const t = domain.tasks.get(domain.key('talent', 'other', 'comment'));
    check('T4 task running before reconnect', Boolean(t && t.isRunning()));
    const again = await domain.connect('talent', 'other');
    check('T4 same-account reconnect keeps task', Boolean(t) && t.isRunning() === true);
    // 已连接且页面健康时重复连接是幂等操作：不 reload（不会打断在跑任务），也不谎报重新连接
    check('T4 重复连接幂等返回 already', again.ok === true && again.value?.already === true, again.value);
    await domain.stopTask('talent', 'other', 'comment');
  }

  // ===== 熔断停机：熔断停机后遮挡轮询必须停止 =====
  // 用监听任务验证：它每轮立即失败（页面已关闭）且不套重试，5 次熔断可在毫秒级触发；
  // 自动发言路径同样是 onEvent 'stopped' → refreshObstacle，同一条修复。
  {
    const s = domain.sessionOf('talent', 'other');
    check('T5 session present', Boolean(s && s.page));
    s.page.isClosed = () => true;
    await domain.startListener('talent', 'other', { source: 'control', scheduler: { interval: 20 } });
    const t = domain.tasks.get(domain.key('talent', 'other', 'listener'));
    const guard = domain.obstacleGuardFor('talent', 'other', s.page);
    check('T5 obstacle polling started', guard.isPolling() === true);
    const tripped = await waitFor(() => t && t.isRunning() === false, 8000);
    check('T5 breaker stopped task', tripped === true, { failures: t && t.failures });
    check('T5 obstacle polling stopped after breaker', guard.isPolling() === false);
    check('T5 task state stopped', domain.state.runtime.tasks[domain.key('talent', 'other', 'listener')] === 'stopped');
    s.page.isClosed = () => false;
  }

  // ===== 发送回查：postComment 前检查 + 填写回查 + 结果回查 =====
  const mkCommentPage = (opts = {}) => {
    const state = { value: '', clicks: 0, disabled: opts.disabled === true, loseFill: opts.loseFill === true, clears: opts.clears !== false };
    const ta = {
      isVisible: async () => true,
      fill: async (v) => { state.value = state.loseFill ? '被平台改写' : v; },
      inputValue: async () => state.value,
      press: async () => { state.clicks++; },
      dispatchEvent: async () => {},
    };
    const btn = { isDisabled: async () => state.disabled, dispatchEvent: async () => { state.clicks++; if (state.clears) state.value = ''; } };
    const page = {
      isClosed: () => false,
      async $() { return ta; },
    };
    return { page, state, btn, ta, withBtn: { isClosed: () => false, async $(sel) { return sel.includes('textarea') ? ta : (sel.includes('inputSuffix') || sel.includes('commentSubmit') ? btn : null); } } };
  };
  {
    const a = mkCommentPage();
    const ra = await postComment(a.withBtn, '正常内容');
    check('T6 confirmed send ok', ra.ok === true, ra.error?.message);
    check('T6 submit clicked once', a.state.clicks === 1);

    const b = mkCommentPage({ clears: false });
    const rb = await postComment(b.withBtn, '未清空内容');
    check('T6 not-cleared is NOT success', rb.ok === false);
    check('T6 not-cleared marked unconfirmed', isSendUnconfirmed(rb.error), rb.error?.name);

    const c = mkCommentPage({ disabled: true });
    const rc = await postComment(c.withBtn, '按钮不可用');
    check('T6 disabled submit fails', rc.ok === false && rc.error.name === 'ElementDisabledError', rc.error?.name);
    check('T6 disabled submit not clicked', c.state.clicks === 0);

    const d = mkCommentPage({ loseFill: true });
    const rd = await postComment(d.withBtn, '填写回查');
    check('T6 fill mismatch rejected', rd.ok === false && rd.error.name === 'ElementContentMismatchedError', rd.error?.name);
    check('T6 mismatch not clicked', d.state.clicks === 0);

    const e = mkCommentPage();
    const re = await postComment(e.withBtn, '   ');
    check('T6 empty content rejected', re.ok === false && re.error.name === 'EmptyCommentError', re.error?.name);
    check('T6 empty content not clicked', e.state.clicks === 0);
  }

  // ===== 未确认不重试：未确认结果不重试 =====
  {
    let n1 = 0;
    const r1 = await runWithRetry(async () => { n1++; return fail(SendUnconfirmed()); },
      { maxRetries: 3, retryDelay: 1, shouldRetry: (e) => !isSendUnconfirmed(e) });
    check('T7 unconfirmed not retried', n1 === 1 && r1.ok === false && isSendUnconfirmed(r1.error), { n1 });

    let n2 = 0;
    await runWithRetry(async () => { n2++; return fail(SendUnconfirmed()); }, { maxRetries: 2, retryDelay: 1 });
    check('T7 without predicate it would retry (guard proves the predicate matters)', n2 === 3, { n2 });
  }

  // ===== 批量遇未确认：批量发送遇未确认，立刻停下并如实分开报 =====
  {
    let calls = 0;
    deps.postComment = async () => { calls++; return calls === 2 ? fail(SendUnconfirmed()) : ok(false); };
    const r = await domain.sendBatch('talent', 'other', ['一条', '二条', '三条'], 1);
    check('T8 batch reports unconfirmed failure', r.ok === false && r.error.code === 'SEND_UNCONFIRMED', r.error?.message);
    check('T8 batch message says confirmed count', /已确认发送 1 条/.test(r.error.message), r.error?.message);
    check('T8 batch message says manual check', /未确认/.test(r.error.message) && /核查/.test(r.error.message), r.error?.message);
    check('T8 batch stops after uncertain one', calls === 2, { calls });
    check('T8 batch does not claim later ones sent', !/已发送 3 条/.test(r.error.message));
    deps.postComment = async () => ok(false);
  }

  // ===== 自动发言遇未确认：自动发言遇未确认，停任务并标 stopped/unconfirmed =====
  {
    deps.postComment = async () => fail(SendUnconfirmed());
    await domain.startAutoComment('talent', 'other', { messages: [{ content: '未确认一条' }], scheduler: { interval: 30 } });
    const t = domain.tasks.get(domain.key('talent', 'other', 'comment'));
    const stopped = await waitFor(() => t.isRunning() === false, 3000);
    check('T9 unconfirmed stops auto comment', stopped === true);
    check('T9 task state not left running', domain.state.runtime.tasks[domain.key('talent', 'other', 'comment')] === 'stopped');
    check('T9 no retry storm', (t.failures ?? 0) <= 1, { failures: t.failures });
    deps.postComment = async () => ok(false);
  }

  // ===== 平台支持范围：平台支持范围 =====
  {
    check('T10 win32 supported', platformSupportError('win32') === null);
    for (const p of ['darwin', 'linux']) {
      const msg = platformSupportError(p);
      check('T10 ' + p + ' clearly unsupported', typeof msg === 'string' && /只支持 Windows/.test(msg) && new RegExp(p).test(msg), msg);
    }
    const darwin = new (Object.getPrototypeOf(domain).constructor)({
      dataDir: path.join(tmpRoot, 'darwin'), logger: { info() {}, warn() {}, error() {} }, emit() {},
      agent: null, deps: { platform: 'darwin' },
    });
    await darwin.init();
    check('T10 darwin snapshot carries block reason', typeof darwin.snapshot().runtime.platformBlocked === 'string');
    const c = await darwin.connect('talent', 'default');
    check('T10 darwin connect rejected before browser', c.ok === false && /Windows/.test(c.error.message), c.error?.message);
    const a = await darwin.authorize('talent', 'default');
    check('T10 darwin authorize rejected before browser', a.ok === false && /Windows/.test(a.error.message), a.error?.message);
    check('T10 win32 snapshot not blocked', domain.snapshot().runtime.platformBlocked === null);
    await darwin.runtime.dispose();
  }

  // ===== T11/minor：口径与拒绝 =====
  {
    const q = buildQueue({ goodsItems: [{ id: 1, displayMs: 1000, gapMs: 0 }], gapMs: 0 });
    check('T11 gap 0 preserved (UI says 空档可设 0)', q[0].gapMs === 0, q[0]);
    const q2 = buildQueue({ goodsItems: [{ id: 2, gapMs: undefined }], gapMs: undefined });
    check('T11 missing gap falls back to 500', q2[0].gapMs === 500, q2[0]);

    const bad = await domain.stopTask('talent', 'other', 'bogus');
    check('T11 unknown task type rejected', bad.ok === false && /未知的任务类型/.test(bad.error.message), bad.error?.message);

    const empty = prepareMessages({ messages: [{ content: '   ' }] });
    check('T11 empty messages rejected', empty.ok === false && /至少一条/.test(empty.error.message), empty.error?.message);

    await domain.purgeAccount('talent', 'other');
    const leftovers = Object.keys(domain.state.runtime.tasks || {}).filter(k => k.startsWith('talent::other:'));
    check('T11 purged account task states cleared', leftovers.length === 0, leftovers);
  }

  // ===== 未确认透传：服务端把「未确认」的 code 透传（附加字段，向后兼容）=====
  {
    await domain.connect('talent', 'srv');
    deps.postComment = async () => fail(SendUnconfirmed());
    const r = await request('POST', '/api/comment/send', { identity: 'talent', accountId: 'srv', messages: ['一条'] });
    check('T12 http 400 for unconfirmed', r.status === 400, r.status);
    check('T12 code passed through', r.body?.code === 'SEND_UNCONFIRMED', r.body);
    check('T12 message tells manual check', /核查/.test(r.body?.error || ''), r.body?.error);
    deps.postComment = async () => ok(false);
  }
} finally {
  try { await domain.dispose(); } catch {}
  try { await fs.rm(tmpRoot, { recursive: true, force: true }); } catch {}
}

console.log('SUMMARY', pass, 'passed,', fails.length, 'failed');
for (const f of fails) console.log('  FAIL', f);
process.exit(fails.length ? 1 : 0);
