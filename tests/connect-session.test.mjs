// Phase 2 回归：连接/授权状态机（单飞、失败复位、授权成功不等于已连接、代次作废）
// 与会话复用判定（headless 变化 / 页面关闭 / 上下文关闭）、中控台 URL 判定。
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DouyinDomain } from '../miniapp/node/lib/domain.mjs';
import { ok, fail } from '../miniapp/node/lib/result.mjs';
import { sessionNeedsRebuild } from '../miniapp/node/lib/browser-runtime.mjs';
import { isControlUrlFor, AUTHORIZE_REDIRECT_ALLOWLIST, isAuthorizeLandingFor } from '../miniapp/node/lib/identity.mjs';

let pass = 0;
const fails = [];
const check = (name, cond, detail) => {
  if (cond) { pass++; return; }
  fails.push(name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
};
const noopLogger = { info() {}, warn() {}, error() {} };

const fakePage = (tag) => ({ tag, isClosed: () => false, on() {}, off() {}, async close() {} });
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
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-conn-'));
  roots.push(dataDir);
  const d = new DouyinDomain({ dataDir, logger: noopLogger, emit() {}, agent: null, deps: { ...baseDeps(), platform: 'win32' } });
  await d.init();
  let seq = 0;
  d.runtime.getSession = async (sk) => {
    const page = fakePage(sk + '#' + (++seq));
    d.runtime.contexts.set(sk, { page, context: { isClosed: () => false, on() {}, async close() {} }, headless: false, sessionId: seq });
    return ok({ page });
  };
  return { d, dataDir };
};

try {
  // ===== 1. 单飞：同一账号同时只允许一条连接链 =====
  {
    const { d } = await makeDomain();
    let release;
    d.deps.connectPage = () => new Promise((resolve) => { release = resolve; });
    const first = d.connect('talent', 'acc1');
    await new Promise(r => setTimeout(r, 30));
    const second = await d.connect('talent', 'acc1');
    check('1.1 连接中再次连接返回 BUSY', second.ok === false && second.error.code === 'BUSY', second.error?.code);
    check('1.2 连接中状态为 connecting', d.connectStateOf('talent', 'acc1') === 'connecting', d.connectStateOf('talent', 'acc1'));
    release(ok(true));
    const r1 = await first;
    check('1.3 原连接正常完成', r1.ok === true, r1);
    check('1.4 完成后状态为 connected', d.connectStateOf('talent', 'acc1') === 'connected', d.connectStateOf('talent', 'acc1'));
    await d.dispose();
  }

  // ===== 2. 连接失败必须复位（不能留下「说已连接、没有会话」）=====
  {
    const { d } = await makeDomain();
    d.deps.connectPage = async () => fail(new Error('模拟连接失败'));
    const r = await d.connect('talent', 'acc1');
    check('2.1 连接失败返回失败', r.ok === false, r);
    check('2.2 connected 复位为 false', d.state.runtime.connected === false, d.state.runtime);
    check('2.3 无会话时 authorized 一并复位', d.state.runtime.authorized === false, d.state.runtime.authorized);
    check('2.4 accountName 清空', d.state.runtime.accountName === '', d.state.runtime.accountName);
    check('2.5 连接状态为 failed', d.connectStateOf('talent', 'acc1') === 'failed', d.connectStateOf('talent', 'acc1'));
    await d.dispose();
  }

  // ===== 3. 已连接后重新授权：connected 必须变成 false（授权≠连上中控台）=====
  {
    const { d } = await makeDomain();
    await d.connect('talent', 'acc1');
    check('3.1 先连接成功', d.state.runtime.connected === true);
    const r = await d.authorize('talent', 'acc1');
    check('3.2 重新授权成功', r.ok === true, r);
    check('3.3 authorized=true', d.state.runtime.authorized === true);
    check('3.4 connected 必须为 false（需要用户再点连接）', d.state.runtime.connected === false, d.state.runtime.connected);
    await d.dispose();
  }

  // ===== 4. 授权失败同样复位 =====
  {
    const { d } = await makeDomain();
    await d.connect('talent', 'acc1');
    d.deps.login = async () => fail(new Error('模拟扫码超时'));
    const r = await d.authorize('talent', 'acc1');
    check('4.1 授权失败返回失败', r.ok === false && /扫码超时/.test(r.error.message), r.error?.message);
    check('4.2 connected 复位', d.state.runtime.connected === false, d.state.runtime.connected);
    check('4.3 会话已关闭', d.runtime.listSessions().length === 0, d.runtime.listSessions());
    await d.dispose();
  }

  // ===== 5. 代次作废：连接中途断开，在途连接不得回写状态 =====
  {
    const { d } = await makeDomain();
    let release;
    d.deps.connectPage = () => new Promise((resolve) => { release = resolve; });
    const inflight = d.connect('talent', 'acc1');
    await new Promise(r => setTimeout(r, 30));
    await d.disconnect();
    release(ok(true));
    const r = await inflight;
    check('5.1 被断开作废的连接返回失败', r.ok === false && r.error.code === 'ABORTED', r.error?.code);
    check('5.2 不得把 connected 写成 true', d.state.runtime.connected === false, d.state.runtime.connected);
    check('5.3 不得写回账号', d.state.runtime.accountId === null, d.state.runtime.accountId);
    await d.dispose();
  }

  // ===== 6. 失败时绝不回填账号记录为「已连接」=====
  {
    const { d } = await makeDomain();
    d.deps.connectPage = async () => fail(new Error('x'));
    await d.connect('talent', 'ghost');
    check('6.1 失败不产生假账号记录', !d.state.accounts.some(a => a.id === 'ghost'), d.state.accounts);
    await d.dispose();
  }

  // ===== 7. 会话复用判定（纯函数，getSession 用的同一份）=====
  {
    const alive = { context: { isClosed: () => false }, page: { isClosed: () => false }, headless: false };
    check('7.1 健康会话 + 同模式 → 复用', sessionNeedsRebuild(alive, false).rebuild === false);
    check('7.2 headless 变化 → 重建', sessionNeedsRebuild(alive, true).rebuild === true && sessionNeedsRebuild(alive, true).reason === 'headless-changed');
    check('7.3 页面已关闭 → 重建', sessionNeedsRebuild({ ...alive, page: { isClosed: () => true } }, false).reason === 'page-closed');
    check('7.4 上下文已关闭 → 重建', sessionNeedsRebuild({ ...alive, context: { isClosed: () => true } }, false).reason === 'context-closed');
    check('7.5 页面缺失 → 重建', sessionNeedsRebuild({ ...alive, page: null }, false).reason === 'page-closed');
    check('7.6 无会话 → 新建（不走重建分支）', sessionNeedsRebuild(null, false) === undefined || sessionNeedsRebuild(null, false).rebuild === false);
  }

  // ===== 8. 中控台 URL 判定只看路径（query 里的正常字段不能误杀）=====
  {
    const base = 'https://buyin.jinritemai.com/dashboard/live/control';
    check('8.1 纯中控台 URL 通过', isControlUrlFor('talent', base) === true);
    check('8.2 query 带 login_status 仍通过', isControlUrlFor('talent', base + '?login_status=1&enter_from=pc') === true, base);
    check('8.3 query 带 error_code=0 仍通过', isControlUrlFor('talent', base + '?error_code=0') === true);
    check('8.4 路径含 login 仍判否', isControlUrlFor('talent', base + '/login/callback') === false);
    check('8.5 路径含 risk 判否', isControlUrlFor('talent', 'https://buyin.jinritemai.com/dashboard/live/control/risk') === false);
    check('8.6 跨身份地址判否', isControlUrlFor('talent', 'https://fxg.jinritemai.com/ffa/buyin/dashboard/live/control') === false);
    check('8.7 授权落地白名单仍为空（未取证不猜域）', Array.isArray(AUTHORIZE_REDIRECT_ALLOWLIST) && AUTHORIZE_REDIRECT_ALLOWLIST.length === 0);
    check('8.8 未知域落地判否', isAuthorizeLandingFor('talent', 'https://unknown.example/login') === false);
  }
} finally {
  for (const dir of roots) { try { await fs.rm(dir, { recursive: true, force: true }); } catch {} }
}

console.log('SUMMARY', pass, 'passed,', fails.length, 'failed');
for (const f of fails) console.log('  FAIL', f);
process.exit(fails.length ? 1 : 0);
