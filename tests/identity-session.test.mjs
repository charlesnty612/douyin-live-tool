import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
};

const TALENT_AUTH = 'https://buyin.jinritemai.com/mpa/account/login?log_out=1&type=24';
const MERCHANT_AUTH = 'https://fxg.jinritemai.com/login/common?from=buyin';

// 替身页面：记录打开过的每个 URL，登录态元素按身份放行
function makePage({ failLogin = false } = {}) {
  const state = { gotos: [], current: 'about:blank', dirs: [] };
  const page = {
    isClosed: () => false,
    async goto(url) { state.gotos.push(url); state.current = url; },
    url: () => state.current,
    async waitForSelector(sel, opts = {}) {
      if (failLogin) {
        return new Promise((_, rej) => {
          const t = setTimeout(() => rej(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), Math.min(opts.timeout ?? 200, 200));
          opts.signal?.addEventListener?.('abort', () => { clearTimeout(t); rej(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
        });
      }
      return { textContent: async () => '账号名' };
    },
    async $(sel) { return null; },
  };
  return { page, state };
}

// 替身浏览器上下文：必须复刻生产的 newPage。
// runtime.newTab 依赖它把登录页开在「账号作用域」新标签里；
// 如果只给 close，newTab 必然失败，测出来的是生产上不存在的失败。
function makeContext({ failLogin = false } = {}) {
  return { close: async () => {}, newPage: async () => makePage({ failLogin }).page };
}

async function makeDomain() {
  const dataDir = path.join(os.tmpdir(), 'id-dom-' + Date.now() + '-' + Math.random());
  await fs.mkdir(dataDir, { recursive: true });
  const { DouyinDomain } = await import('../miniapp/node/lib/domain.mjs');
  const events = [];
  const d = new DouyinDomain({ dataDir, logger: { info() {}, warn() {}, error() {} }, emit: (t, p) => events.push({ t, p }), agent: null });
  await d.init();
  return { d, events, dataDir };
}

// ---- 1) 两会话键不同，且各自独立 userDataDir（cookie 不串）----
{
  const { d, dataDir } = await makeDomain();
  const skT = d.sessionKey('talent', 'default');
  const skM = d.sessionKey('merchant', 'default');
  check('session keys differ by identity', skT !== skM, { skT, skM });
  check('talent key carries identity', skT.startsWith('talent::'));
  check('merchant key carries identity', skM.startsWith('merchant::'));
  const dirT = d.runtime.userDataDir(skT);
  const dirM = d.runtime.userDataDir(skM);
  check('userDataDir differs per identity', dirT !== dirM, { dirT, dirM });
  check('userDataDir under browser-profiles', dirT.includes('browser-profiles') && dirM.includes('browser-profiles'));
  await d.runtime.dispose(); await fs.rm(dataDir, { recursive: true, force: true });
}

// ---- 2) 授权：身份贯穿到打开的 URL 与账号记录 ----
{
  const { d, events, dataDir } = await makeDomain();
  const opened = [];
  d.runtime.getSession = async (sessionKey) => {
    const { page, state } = makePage();
    state.dirs.push(sessionKey);
    d.runtime.contexts.set(sessionKey, { page, context: makeContext() });
    opened.push(sessionKey);
    return { ok: true, value: { page, context: { close: async () => {} } } };
  };
  const r = await d.authorize('talent', 'default', { timeoutMs: 300 });
  check('talent authorize ok', r.ok === true, r.error?.message);
  check('talent authorize returns authorizeUrl', r.value.authorizeUrl === TALENT_AUTH, r.value?.authorizeUrl);
  check('talent session key used for browser', opened[0] === 'talent::default', opened);
  const accT = d.snapshot().accounts.find(a => a.id === 'default');
  check('account records talent identity', accT && accT.identity === 'talent', accT);
  check('runtime identity is talent', d.snapshot().runtime.identity === 'talent');
  const ev = events.find(e => e.t === 'auth' && e.p.status === 'awaiting_scan');
  check('awaiting_scan event carries identity label', ev && ev.p.identity === 'talent' && /达人/.test(ev.p.label || ''), ev?.p);

  // 同一账号切商家授权：必须使用商家会话键与商家 URL，不覆盖达人登录态
  opened.length = 0;
  const r2 = await d.authorize('merchant', 'default', { timeoutMs: 300 });
  check('merchant authorize ok', r2.ok === true, r2.error?.message);
  check('merchant authorize returns merchant url', r2.value.authorizeUrl === MERCHANT_AUTH, r2.value?.authorizeUrl);
  check('merchant uses separate session key', opened[0] === 'merchant::default', opened);
  check('runtime identity switched to merchant', d.snapshot().runtime.identity === 'merchant');
  await d.runtime.dispose(); await fs.rm(dataDir, { recursive: true, force: true });
}

// ---- 3) 未知身份必须拒绝，不得猜默认 ----
{
  const { d, dataDir } = await makeDomain();
  const r = await d.authorize('boss', 'default', { timeoutMs: 200 });
  check('unknown identity rejected', r.ok === false && /未知身份/.test(r.error.message), r.error?.message);
  const r2 = await d.connect(undefined, 'default', {});
  check('missing identity rejected on connect', r2.ok === false && /未知身份/.test(r2.error.message), r2.error?.message);
  await d.runtime.dispose(); await fs.rm(dataDir, { recursive: true, force: true });
}

// ---- 4) 跨身份不假连接：达人连接落在商家中控台必须失败 ----
{
  const { d, dataDir } = await makeDomain();
  const opened = [];
  d.runtime.getSession = async (sk) => {
    const page = {
      isClosed: () => false,
      async goto(url) { page._cur = 'https://fxg.jinritemai.com/ffa/buyin/dashboard/live/control'; },
      url: () => page._cur || 'about:blank',
      async waitForURL() { return new Promise(() => {}); },
      async waitForSelector(sel) { return { textContent: async () => '账号' }; },
      async $(sel) { return null; },
    };
    d.runtime.contexts.set(sk, { page, context: makeContext() });
    opened.push(sk);
    return { ok: true, value: { page, context: { close: async () => {} } } };
  };
  d.runtime.closeSession = async () => {};
  const r = await d.connect('talent', 'default', { headless: true });
  check('talent connect on merchant control fails', r.ok === false, r.error?.message);
  check('failure message names identity', /达人/.test(r.error.message || ''), r.error?.message);
  await d.runtime.dispose(); await fs.rm(dataDir, { recursive: true, force: true });
}

// ---- 5) 取消/失败按身份清理，且不误伤另一身份 ----
{
  const { d, dataDir } = await makeDomain();
  d.runtime.getSession = async (sk) => {
    const { page } = makePage({ failLogin: true });
    d.runtime.contexts.set(sk, { page, context: makeContext({ failLogin: true }) });
    return { ok: true, value: { page, context: { close: async () => {} } } };
  };
  const closed = [];
  d.runtime.closeSession = async (sk) => { closed.push(sk); };
  const r = await d.authorize('talent', 'default', { timeoutMs: 200 });
  check('talent timeout fails', r.ok === false);
  check('timeout closes only talent session', closed.length === 1 && closed[0] === 'talent::default', closed);

  // 取消商家授权：只取消商家。
  // 先显式切换身份（跨身份切换会按设计关闭旧身份的会话），再清空记录，
  // 这样下面断言的「关闭了谁」只反映取消授权本身，而不是身份切换的副作用。
  await d.switchIdentity('merchant', 'default');
  closed.length = 0;
  const p = d.authorize('merchant', 'default', { timeoutMs: 5000 });
  await new Promise(res => setTimeout(res, 80));
  await d.cancelAuthorize('merchant', 'default');
  const r2 = await p;
  check('merchant cancel fails result', r2.ok === false);
  check('cancel closes only merchant session', closed[0] === 'merchant::default', closed);

  // 不带身份取消：清理该账号所有进行中授权（同样先显式切回达人身份）
  await d.switchIdentity('talent', 'default');
  closed.length = 0;
  const p1 = d.authorize('talent', 'default', { timeoutMs: 5000 });
  await new Promise(res => setTimeout(res, 80));
  const any = await d.cancelAnyAuthorize('default');
  check('cancelAnyAuthorize ok', any.ok === true);
  const r3 = await p1;
  check('cancelAny fails that authorize', r3.ok === false);
  await d.runtime.dispose(); await fs.rm(dataDir, { recursive: true, force: true });
}

// ---- 6) 任务键按身份隔离：同名任务互不覆盖 ----
{
  const { d, dataDir } = await makeDomain();
  const kT = d.key('talent', 'default', 'popup');
  const kM = d.key('merchant', 'default', 'popup');
  check('task key differs by identity', kT !== kM, { kT, kM });
  check('task key keeps identity prefix', kT.startsWith('talent::') && kM.startsWith('merchant::'));
  await d.runtime.dispose(); await fs.rm(dataDir, { recursive: true, force: true });
}

// ---- 7) 重开不自动执行外部业务（两身份均停止）----
{
  const { d, dataDir } = await makeDomain();
  d.setTaskState('talent', 'default', 'popup', 'running');
  await d.publish();
  await d.runtime.dispose();
  const reopened = new (await import('../miniapp/node/lib/domain.mjs')).DouyinDomain({
    dataDir, logger: { info() {}, warn() {}, error() {} }, emit: () => {}, agent: null,
  });
  await reopened.init();
  const tasks = reopened.snapshot().runtime.tasks;
  check('reopen stops all tasks including identity-keyed', Object.values(tasks).every(s => s === 'stopped'), tasks);
  await reopened.runtime.dispose(); await fs.rm(dataDir, { recursive: true, force: true });
}

console.log('SUMMARY', pass, 'passed,', fail, 'failed');
process.exit(fail === 0 ? 0 : 1);
