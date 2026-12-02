// 穿层回归：真实 HTTP 路由 → server.mjs → DouyinDomain → 会话(page) → DOM 能力替身。
// 语义（用户 2026-12-01 确认）：达人 / 抖店商家是「当次二选一」——
//   · 两类登录态与账号数据可分别持久保存；
//   · 运行时只能有一个活动身份（一套会话、一组任务、一个 AI 绑定）；
//   · 切换前若有任务或进行中的授权，必须先停止/取消，并有清晰提示。
// 因此本文件不把「两个身份同时有活动会话/任务」当目标，而是分别验证两个选项与切换互斥。
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { start } from '../miniapp/node/server.mjs';
import { ok } from '../miniapp/node/lib/result.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');

let pass = 0;
const fails = [];
const check = (name, cond, detail) => {
  if (cond) { pass++; return; }
  fails.push(name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
};
const eq = (name, actual, expected) =>
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);

// ---------- 替身：只记录「哪一路会话被调用」 ----------
const log = [];
const listeners = new Map();
const fakePage = (tag) => ({ tag, isClosed: () => false, on() {}, off() {} });
function seedSession(domain, key) {
  const closed = { v: false };
  const s = {
    tag: key,
    page: fakePage(key),
    context: { isClosed: () => closed.v, on() {}, async close() { closed.v = true; }, async newPage() { return fakePage(key + '#tab'); } },
    userDataDir: 'stub:' + key,
  };
  domain.runtime.contexts.set(key, s);
  return s;
}
const deps = {
  connectPage: async (page, _sig, { identity } = {}) => { log.push({ op: 'connectPage', identity, page: page.tag }); return ok(true); },
  login: async (page, _sig, opts = {}) => { log.push({ op: 'login', identity: opts.identity, page: page.tag }); return ok(true); },
  getAccountName: async (_page, { identity } = {}) => ok('name-' + identity),
  isLive: async () => ok(false),
  performPopup: async (page, id) => { log.push({ op: 'performPopup', page: page.tag, id }); return ok(true); },
  cancelPopup: async (page, id) => { log.push({ op: 'cancelPopup', page: page.tag, id }); return ok(true); },
  fetchGoodsList: async (page) => { log.push({ op: 'fetchGoodsList', page: page.tag }); return ok({ items: [{ id: 101, name: 'A' }, { id: 102, name: 'B' }], skipped: 0 }); },
  postComment: async (page, msg) => { log.push({ op: 'postComment', page: page.tag, msg: String(msg) }); return ok(false); },
  startControlListener: (page, onComment) => {
    log.push({ op: 'listen', page: page.tag });
    listeners.set(page.tag, onComment);
    return () => { log.push({ op: 'listen-stop', page: page.tag }); listeners.delete(page.tag); };
  },
  startCompassListener: async (page) => ok({ stop: async () => { log.push({ op: 'listen-stop', page: page.tag }); } }),
  listAvailable: async (page) => { log.push({ op: 'listAvailable', page: page.tag }); return ok([{ id: 1 }]); },
  listLive: async (page) => { log.push({ op: 'listLive', page: page.tag }); return ok([{ id: 2 }]); },
  addGoods: async (page, ids) => { log.push({ op: 'addGoods', page: page.tag, ids }); return ok({ items: ids.map(id => ({ id, status: 'added' })) }); },
  removeGoods: async (page, ids) => { log.push({ op: 'removeGoods', page: page.tag, ids }); return ok({ items: ids.map(id => ({ id, status: 'removed' })) }); },
};
const fakeAgent = {
  models: async () => ({ models: [], default: null }),
  run: async () => ({ text: '好的亲', sessionId: 'stub-session' }),
};

function request(port, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, method, path: pathname,
      headers: data ? { 'content-type': 'application/json', 'x-miniapp-request': '1', 'content-length': Buffer.byteLength(data) } : {},
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', c => { buf += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(buf); } catch { json = null; }
        resolve({ status: res.statusCode, body: json });
      });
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

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-route-'));
const app = await start({
  listen: { port: 0, host: '127.0.0.1' },
  dataDir: tmpRoot,
  logger: { info() {}, warn() {}, error() {} },
  signal: new AbortController().signal,
  pluginRoot: PLUGIN_ROOT,
  agent: fakeAgent,
});
const { port, domain } = app;
domain.deps = deps;
domain.runtime.getSession = async (sk) => ok(seedSession(domain, sk));

const post = (p, body) => request(port, 'POST', p, body);
const getState = async () => (await request(port, 'GET', '/api/state')).body?.data;
const contexts = () => [...domain.runtime.contexts.keys()].sort();

try {
  // ===== 1. 选项 A：达人授权后即为唯一活动身份 =====
  const a1 = await post('/api/authorize', { identity: 'talent', accountId: 'default' });
  check('1.1 达人授权成功', a1.status === 200 && a1.body?.ok === true, a1.body);
  let s = await getState();
  eq('1.2 活动身份=达人', s.active.identity, 'talent');
  eq('1.3 只有一条账号记录', s.accounts.map(a => a.key), ['talent::default']);
  check('1.4 该记录标记为活动', s.accounts[0].active === true, s.accounts[0]);

  const c1 = await post('/api/connect', { identity: 'talent', accountId: 'default', headless: true });
  check('1.5 达人连接成功', c1.status === 200, c1.body);
  check('1.6 连接的是 buyin 中控台', c1.body?.data?.controlUrl === 'https://buyin.jinritemai.com/dashboard/live/control', c1.body?.data?.controlUrl);
  eq('1.7 只有一条会话', contexts(), ['talent::default']);

  // ===== 2. 缺身份的全路由矩阵：明确拒绝且零副作用 =====
  const markMatrix = log.length;
  const identityRoutes = [
    ['/api/connect', { accountId: 'default' }],
    ['/api/authorize', { accountId: 'default' }],
    ['/api/goods', { accountId: 'default' }],
    ['/api/popup/start', { accountId: 'default', config: { goodsItems: [{ id: 101 }] } }],
    ['/api/popup/jump', { accountId: 'default', position: 1 }],
    ['/api/comment/start', { accountId: 'default', config: { messages: [{ content: 'hi' }] } }],
    ['/api/comment/send', { accountId: 'default', messages: ['hi'] }],
    ['/api/listener/start', { accountId: 'default', config: { source: 'control' } }],
    ['/api/listener/reply', { accountId: 'default', content: 'hi' }],
    ['/api/shelf/available', { accountId: 'default' }],
    ['/api/shelf/live', { accountId: 'default' }],
    ['/api/shelf/add', { accountId: 'default', ids: ['1'] }],
    ['/api/shelf/remove', { accountId: 'default', ids: ['1'] }],
    ['/api/task/stop', { accountId: 'default', type: 'popup' }],
    ['/api/ai/start', { accountId: 'default' }],
    ['/api/purge', { accountId: 'default' }],
    ['/api/identity/switch', { accountId: 'default' }],
  ];
  for (const [route, body] of identityRoutes) {
    const r = await post(route, body);
    const msg = String(r.body?.error || '');
    check(`2.${route} 缺身份被拒`, r.status === 400 && msg.includes('未知身份'), `status=${r.status} err=${msg}`);
  }
  eq('2.18 缺身份调用没有 DOM 副作用', log.length, markMatrix);
  eq('2.19 缺身份调用没有新开会话', contexts(), ['talent::default']);

  // ===== 3. 切到商家：无任务时应清干净达人会话，但不留并行 =====
  const sw = await post('/api/identity/switch', { identity: 'merchant', accountId: 'default' });
  check('3.1 无任务时允许切换', sw.status === 200 && sw.body?.data?.switched === true, sw.body);
  eq('3.2 切换后活动身份=商家', (await getState()).active.identity, 'merchant');
  eq('3.3 达人会话已关闭，无并行会话', contexts(), []);

  const a2 = await post('/api/authorize', { identity: 'merchant', accountId: 'default' });
  check('3.4 商家授权成功', a2.status === 200, a2.body);
  s = await getState();
  eq('3.5 两条账号数据分别保留', s.accounts.map(a => a.key).sort(), ['merchant::default', 'talent::default']);
  eq('3.6 只有商家是活动记录', s.accounts.filter(a => a.active).map(a => a.key), ['merchant::default']);
  check('3.7 达人记录未被覆盖', s.accounts.find(a => a.key === 'talent::default')?.name === 'name-talent', s.accounts);

  const c2 = await post('/api/connect', { identity: 'merchant', accountId: 'default', headless: true });
  check('3.8 商家连接成功', c2.status === 200, c2.body);
  check('3.9 连接的是 fxg 商家链', c2.body?.data?.controlUrl === 'https://fxg.jinritemai.com/ffa/buyin/dashboard/live/control', c2.body?.data?.controlUrl);
  eq('3.10 仍只有一条会话', contexts(), ['merchant::default']);

  // ===== 4. 非活动身份的业务请求必须被拒（选项互斥） =====
  const crossGoods = await post('/api/goods', { identity: 'talent', accountId: 'default' });
  check('4.1 非活动身份读取商品被拒', crossGoods.status === 400 && /当前活动身份是抖店商家/.test(String(crossGoods.body?.error)), crossGoods.body);
  const crossSend = await post('/api/comment/send', { identity: 'talent', accountId: 'default', messages: ['x'] });
  check('4.2 非活动身份批量发言被拒', crossSend.status === 400 && /当前活动身份/.test(String(crossSend.body?.error)), crossSend.body);
  const crossAi = await post('/api/ai/start', { identity: 'talent', accountId: 'default' });
  check('4.3 非活动身份启动 AI 被拒', crossAi.status === 400 && /当前活动身份/.test(String(crossAi.body?.error)), crossAi.body);
  const crossShelf = await post('/api/shelf/add', { identity: 'talent', accountId: 'default', ids: ['1'] });
  check('4.4 非活动身份上车被拒', crossShelf.status === 400 && /当前活动身份/.test(String(crossShelf.body?.error)), crossShelf.body);

  // ===== 5. 商家身份下的点名 / 批量发言 / 手动回复 =====
  const p2 = await post('/api/popup/start', { identity: 'merchant', accountId: 'default', config: { goodsItems: [{ id: 201, name: 'C' }], displayMs: 300, gapMs: 0, scheduler: { interval: 400 } } });
  check('5.1 商家讲解启动', p2.status === 200 && p2.body?.data?.total === 1, p2.body);
  const markJump = log.length;
  const j1 = await post('/api/popup/jump', { identity: 'merchant', accountId: 'default', position: 1 });
  check('5.2 点名第 1 个成功（旧代码此处 ReferenceError）', j1.status === 200 && j1.body?.data?.goodsId === 201, j1.body);
  check('5.3 点名落在商家会话', log.slice(markJump).some(e => e.op === 'performPopup' && e.page === 'merchant::default' && e.id === 201), log.slice(markJump));
  const j2 = await post('/api/popup/jump', { identity: 'merchant', accountId: 'default', position: 2 });
  check('5.4 越界序号明确失败', j2.status === 400 && String(j2.body?.error).includes('超出范围'), j2.body);

  const markSend = log.length;
  const b1 = await post('/api/comment/send', { identity: 'merchant', accountId: 'default', messages: ['一句', '二句'], count: 2 });
  check('5.5 批量发言返回条数', b1.status === 200 && b1.body?.data?.sent === 4, b1.body);
  eq('5.6 四条都发在商家会话', [...new Set(log.slice(markSend).filter(e => e.op === 'postComment').map(e => e.page))], ['merchant::default']);
  eq('5.7 内容未被当成身份/账号', log.slice(markSend).filter(e => e.op === 'postComment').map(e => e.msg), ['一句', '二句', '一句', '二句']);

  const markReply = log.length;
  const rp = await post('/api/listener/reply', { identity: 'merchant', accountId: 'default', content: '手动回复' });
  check('5.8 手动回复成功（旧代码整链失败）', rp.status === 200 && rp.body?.data?.sent === 1, rp.body);
  eq('5.9 回复落在商家会话', log.slice(markReply).filter(e => e.op === 'postComment').map(e => e.page + '|' + e.msg), ['merchant::default|手动回复']);

  // ===== 6. 有任务在跑时切换必须被拦下并说明 =====
  const swBlocked = await post('/api/identity/switch', { identity: 'talent', accountId: 'default' });
  check('6.1 有任务时切换被拒 409', swBlocked.status === 409 && swBlocked.body?.code === 'NEED_STOP', swBlocked.body);
  check('6.2 提示说明是哪个任务', /商品讲解/.test(String(swBlocked.body?.error)), swBlocked.body?.error);
  eq('6.3 阻断项列出任务', (swBlocked.body?.blockers || []).map(b => b.type), ['popup']);
  check('6.4 商家任务仍在运行', domain.tasks.get('merchant::default:popup')?.isRunning() === true);

  const authBlocked = await post('/api/authorize', { identity: 'talent', accountId: 'default' });
  check('6.5 直接调授权也被同一守卫拦下', authBlocked.status === 400 && /未结束的操作/.test(String(authBlocked.body?.error)), authBlocked.body);
  eq('6.6 被拦下后活动身份仍是商家', (await getState()).active.identity, 'merchant');

  // ===== 7. force 切换：停掉旧身份任务与会话，不留并行 =====
  const forced = await post('/api/identity/switch', { identity: 'talent', accountId: 'default', force: true });
  check('7.1 force 切换成功', forced.status === 200 && forced.body?.data?.switched === true, forced.body);
  eq('7.2 切换来源是商家', forced.body?.data?.from, 'merchant');
  eq('7.3 活动身份=达人', (await getState()).active.identity, 'talent');
  check('7.4 商家任务已停止', !domain.tasks.get('merchant::default:popup')?.isRunning(), 'merchant task still running');
  eq('7.5 商家会话已关闭', contexts(), []);
  check('7.6 切换后 AI 未运行', domain.ai.config.enabled === false);
  const stoppedState = (await getState()).runtime.tasks;
  eq('7.7 商家任务状态记为 stopped', stoppedState['merchant::default:popup'], 'stopped');

  // ===== 8. 切回达人后其账号数据与配置仍在（持久保存） =====
  const c3 = await post('/api/connect', { identity: 'talent', accountId: 'default', headless: true });
  check('8.1 达人可直接重连（登录态保留）', c3.status === 200, c3.body);
  eq('8.2 会话只有达人', contexts(), ['talent::default']);
  await post('/api/comment/start', { identity: 'talent', accountId: 'default', config: { messages: [{ content: '话术' }], scheduler: { interval: 1000 } } });
  s = await getState();
  check('8.3 配置按身份::账号分键', Boolean(s.configs['talent::default']?.comment), Object.keys(s.configs).join(','));
  check('8.4 商家配置不与达人混用', s.configs['merchant::default']?.comment === undefined, s.configs['merchant::default']);
  const st = await post('/api/task/stop', { identity: 'talent', accountId: 'default', type: 'comment' });
  check('8.5 停止返回命中结果', st.status === 200 && st.body?.data?.found === true, st.body);
  const stWrong = await post('/api/task/stop', { identity: 'merchant', accountId: 'default', type: 'comment' });
  // 契约（本轮收紧）：未命中运行中任务必须 404 + TASK_NOT_FOUND，绝不返回 ok 让用户以为刹车生效
  check('8.6 用另一身份停止不会命中（404，不谎报已停止）',
    stWrong.status === 404 && stWrong.body?.code === 'TASK_NOT_FOUND', stWrong.body);
  const stNoId = await post('/api/task/stop', { accountId: 'default', type: 'comment' });
  check('8.7 停止缺身份被拒', stNoId.status === 400 && /未知身份/.test(String(stNoId.body?.error)), stNoId.body);

  // ===== 9. 监听解绑：中控台监听返回的是解绑函数 =====
  const ls = await post('/api/listener/start', { identity: 'talent', accountId: 'default', config: { source: 'control' } });
  check('9.1 监听启动', ls.status === 200, ls.body);
  check('9.2 监听绑到达人会话', listeners.has('talent::default'));
  const markUnbind = log.length;
  await post('/api/task/stop', { identity: 'talent', accountId: 'default', type: 'listener' });
  check('9.3 停止监听真正解绑（旧代码 .stop?.() 空转）', log.slice(markUnbind).some(e => e.op === 'listen-stop' && e.page === 'talent::default'), log.slice(markUnbind));
  check('9.4 解绑后回调已移除', !listeners.has('talent::default'));

  // ===== 10. AI：只绑定活动身份，只发该身份会话 =====
  await post('/api/ai/config', { config: { autoSend: true, perMinute: 30 } });
  const ai1 = await post('/api/ai/start', { identity: 'talent', accountId: 'default' });
  check('10.1 AI 绑定活动身份启动', ai1.status === 200 && ai1.body?.data?.bind?.identity === 'talent', ai1.body);
  await post('/api/listener/start', { identity: 'talent', accountId: 'default', config: { source: 'control' } });
  const markAi = log.length;
  listeners.get('talent::default')?.({ content: '这个多少钱', nick_name: '甲' });
  check('10.2 评论触发 AI 并发送', await waitFor(() => log.slice(markAi).some(e => e.op === 'postComment' && e.page === 'talent::default')), log.slice(markAi));
  eq('10.3 AI 回复落在达人会活', [...new Set(log.slice(markAi).filter(e => e.op === 'postComment').map(e => e.page))], ['talent::default']);
  eq('10.4 发送的是真实生成文本', log.slice(markAi).filter(e => e.op === 'postComment').map(e => e.msg), ['好的亲']);

  // 未绑定身份的评论不参与生成（即使回调被误触发）
  const markCross = log.length;
  domain.onComment('merchant', 'default', { content: '在吗', nick_name: '乙' });
  await new Promise(r => setTimeout(r, 120));
  eq('10.5 非绑定身份的评论不发送', log.slice(markCross).filter(e => e.op === 'postComment').length, 0);

  // ===== 11. 待确认回复：按候选来源，切身份后不会串到新身份 =====
  await post('/api/ai/config', { config: { autoSend: false } });
  await post('/api/ai/start', { identity: 'talent', accountId: 'default' });
  listeners.get('talent::default')?.({ content: '有优惠吗', nick_name: '丙' });
  check('11.1 产生候选回复', await waitFor(() => domain.ai.pending.length > 0), 'no pending');
  const cand = domain.ai.pending[0];
  eq('11.2 候选记住来源身份', cand?.bind, { identity: 'talent', accountId: 'default' });
  const forced2 = await post('/api/identity/switch', { identity: 'merchant', accountId: 'default', force: true });
  check('11.3 切换到商家（停掉达人监听与 AI）', forced2.status === 200, forced2.body);
  check('11.4 切换后达人会话已关闭', !domain.runtime.contexts.has('talent::default'));
  // 用户 2026-12-01 决定：待确认回复随切换作废并清空，不允许「切回来再发」
  eq('11.5 切换时报告作废条数', forced2.body?.data?.discardedPending, 1);
  eq('11.6 候选列表已清空', domain.ai.pending.length, 0);
  eq('11.7 快照里也看不到旧候选', (await getState()).ai.pending.length, 0);
  const markConfirm = log.length;
  const cf = await post('/api/ai/confirm', { id: cand.id });
  check('11.8 已作废的候选无法再发送', cf.status === 400 && /不存在或已处理/.test(String(cf.body?.error)), cf.body);
  eq('11.9 没有把回复发到任何会话', log.slice(markConfirm).filter(e => e.op === 'postComment').length, 0);

  // ===== 11b. 同身份换账号同样换发送目标：候选一并作废 =====
  await post('/api/identity/switch', { identity: 'talent', accountId: 'default' });
  await post('/api/connect', { identity: 'talent', accountId: 'default', headless: true });
  await post('/api/ai/config', { config: { autoSend: false } });
  await post('/api/ai/start', { identity: 'talent', accountId: 'default' });
  await post('/api/listener/start', { identity: 'talent', accountId: 'default', config: { source: 'control' } });
  listeners.get('talent::default')?.({ content: '还有货吗', nick_name: '丁' });
  check('11b.1 产生候选', await waitFor(() => domain.ai.pending.length === 1), domain.ai.pending.length);
  // 有监听在跑时，同身份换账号默认必须被拦下（不能悄悄停掉用户的任务）
  const swRefused = await post('/api/identity/switch', { identity: 'talent', accountId: 'other' });
  check('11b.2 有监听在跑时换账号被 409 NEED_STOP 拦下',
    swRefused.status === 409 && swRefused.body?.code === 'NEED_STOP', swRefused.body);
  const swAcc = await post('/api/identity/switch', { identity: 'talent', accountId: 'other', force: true });
  check('11b.3 显式 force 换账号返回作废条数', swAcc.status === 200 && swAcc.body?.data?.discardedPending === 1, swAcc.body);
  eq('11b.4 换账号后候选清空', domain.ai.pending.length, 0);
  // 回到 default 便于后续清除用例
  await post('/api/identity/switch', { identity: 'talent', accountId: 'default' });

  // ===== 12. 清除：可按身份分别清，且不牵连另一身份数据 =====
  const pgT = await post('/api/purge', { identity: 'talent', accountId: 'default' });
  check('12.1 清除达人成功（旧代码整条路由失败）', pgT.status === 200 && pgT.body?.ok === true, pgT.body);
  s = await getState();
  eq('12.2 只剩商家账号数据', s.accounts.map(a => a.key), ['merchant::default']);
  check('12.3 达人配置已删', s.configs['talent::default'] === undefined, Object.keys(s.configs).join(','));
  check('12.4 商家配置保留', Boolean(s.configs['merchant::default']), Object.keys(s.configs).join(','));

  const pgAll = await post('/api/purge', { scope: 'all' });
  check('12.5 全清成功', pgAll.status === 200 && pgAll.body?.ok === true, pgAll.body);
  s = await getState();
  eq('12.6 账号数据清空', s.accounts, []);
  eq('12.7 会话清空', contexts(), []);
  eq('12.8 活动身份清空', s.active.identity, null);
  check('12.9 全清后无残留任务', Object.keys(domain.tasks).length === 0 && domain.tasks.size === 0);
} finally {
  try { await app.dispose(); } catch {}
  try { await fs.rm(tmpRoot, { recursive: true, force: true }); } catch {}
}

console.log('route-contract: ' + pass + ' passed, ' + fails.length + ' failed');
for (const f of fails) console.log('  FAIL ' + f);
console.log('SUMMARY ' + pass + ' passed, ' + fails.length + ' failed');
process.exit(fails.length ? 1 : 0);
