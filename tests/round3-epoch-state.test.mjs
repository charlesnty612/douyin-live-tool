// 第三轮修复回归：P1-1 授权/连接 epoch 竞态 + P1-5 连接状态复位
// 全部用进程内替身，绝不触发真实平台操作（不扫码/不发言/不投放/不上车下车）。
// 每条都能在「把对应修复改回缺陷版」时变红（突变验证）。
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DouyinDomain } from '../miniapp/node/lib/domain.mjs';
import { ok } from '../miniapp/node/lib/result.mjs';

let pass = 0;
const fails = [];
const check = (name, cond, detail) => {
  if (cond) { pass++; return; }
  fails.push(name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
};
const noopLogger = { info() {}, warn() {}, error() {} };

const baseDeps = () => ({
  connectPage: async () => ok(true),
  login: async () => ok(true),
  getAccountName: async () => ok('acc'),
  isLive: async () => ok(false),
  performPopup: async () => ok(true),
  cancelPopup: async () => ok(true),
  fetchGoodsList: async () => ok({ items: [], skipped: 0 }),
  postComment: async () => ok(false),
  startControlListener: () => () => {},
  startCompassListener: async () => ok({ stop: async () => {} }),
  listAvailable: async () => ok([]), listLive: async () => ok([]),
  addGoods: async () => ok({ items: [] }), removeGoods: async () => ok({ items: [] }),
  previewRedPacket: async () => ok({ identity: 'x', amount: 1, count: 1 }),
  sendRedPacket: async () => ok({}),
});

const roots = [];
const makeDomain = async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-r3-epoch-'));
  roots.push(dataDir);
  const d = new DouyinDomain({ dataDir, logger: noopLogger, emit() {}, agent: null, deps: { ...baseDeps(), platform: 'win32' } });
  await d.init();
  let seq = 0;
  d.runtime.getSession = async (sk) => {
    const page = { tag: sk + '#' + (++seq), isClosed: () => false, on() {}, off() {}, async close() {} };
    d.runtime.contexts.set(sk, { page, context: { isClosed: () => false, on() {}, async close() {} }, headless: false, sessionId: seq });
    return ok({ page });
  };
  d.runtime.purgeAccount = async () => ok(true);
  return d;
};

try {
  // ===== A：connect 在途（keepOnlySession 的 await 处）purge 账号 A =====
  {
    const d = await makeDomain();
    d.keepOnlySession = async () => {
      const r = await d.purgeAccount('talent', 'acc1');
      if (!r.ok) throw new Error('purge failed: ' + r.error.message);
    };
    const r = await d.connect('talent', 'acc1');
    check('A1 connect 在途 purge 后返回 ABORTED', r.ok === false && r.error.code === 'ABORTED', { ok: r.ok, code: r.error?.code, msg: r.error?.message });
    check('A2 账号未被写回 state.accounts', !d.state.accounts.some(a => a.id === 'acc1'), d.state.accounts);
    check('A3 connectStateOf(A) === disconnected', d.connectStateOf('talent', 'acc1') === 'disconnected', d.connectStateOf('talent', 'acc1'));
    await d.dispose();
  }

  // ===== B：authorize 在途（getAccountName 的 await 处）disconnect =====
  {
    const d = await makeDomain();
    d.deps.getAccountName = async () => {
      const sk = d.sessionKey('talent', 'acc1');
      d.authControllers.get(sk)?.abort();
      d.authControllers.delete(sk);
      await d.disconnect();
      return ok('acc');
    };
    const r = await d.authorize('talent', 'acc1');
    check('B1 authorize 在途 disconnect 后返回 ABORTED', r.ok === false && r.error.code === 'ABORTED', { ok: r.ok, code: r.error?.code, msg: r.error?.message });
    check('B2 账号未被写回 state.accounts', !d.state.accounts.some(a => a.id === 'acc1'), d.state.accounts);
    check('B3 authorized 未置真', d.state.runtime.authorized !== true, d.state.runtime.authorized);
    await d.dispose();
  }

  // ===== C：disconnect 后状态立刻 disconnected 且收到一次转换事件 =====
  {
    const d = await makeDomain();
    const events = [];
    d.emit = (t, p) => events.push({ t, p });
    await d.connect('talent', 'acc1');
    const key = d.sessionKey('talent', 'acc1');
    await d.disconnect();
    check('C1 disconnect 后状态 disconnected', d.connectStateOf('talent', 'acc1') === 'disconnected', d.connectStateOf('talent', 'acc1'));
    const transitions = events.filter(e => e.t === 'connect-state' && e.p.key === key && e.p.state === 'disconnected' && e.p.previous === 'connected');
    check('C2 收到一次 connected→disconnected 转换事件', transitions.length === 1, { count: transitions.length, all: events.filter(e => e.t === 'connect-state') });
    await d.dispose();
  }

  // ===== D：purge 后 connectStates 里 key 被删除 =====
  {
    const d = await makeDomain();
    await d.connect('talent', 'acc1');
    const key = d.sessionKey('talent', 'acc1');
    await d.purgeAccount('talent', 'acc1');
    check('D1 purge 后 key 不存在', d.connectStates.has(key) === false, [...d.connectStates.keys()]);
    await d.dispose();
  }

  // ===== E：switch 到会话仍存活的账号时，原账号状态不被误置断开 =====
  {
    const d = await makeDomain();
    await d.connect('talent', 'acc1');
    d.runtime.closeSession = async () => {};
    d.state.accounts.push({ id: 'acc2', identity: 'talent', platform: 'douyin', name: 'B' });
    await d.switchIdentity('talent', 'acc2', { force: true });
    check('E1 会话存活的原账号状态保持 connected', d.connectStateOf('talent', 'acc1') === 'connected', d.connectStateOf('talent', 'acc1'));
    await d.dispose();
  }
} finally {
  for (const dir of roots) { try { await fs.rm(dir, { recursive: true, force: true }); } catch {} }
}

console.log('SUMMARY', pass, 'passed,', fails.length, 'failed');
for (const f of fails) console.log('  FAIL', f);
process.exit(fails.length ? 1 : 0);
