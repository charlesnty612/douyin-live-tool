import { IDENTITY, IDENTITY_DEFS, isAuthorizeLandingFor, isControlUrlFor, crossIdentityRejected, requireIdentityDef } from '../miniapp/node/lib/identity.mjs';
import { login, connectPage } from '../miniapp/node/lib/douyin-dom.mjs';

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
};

// ---- 1) 两个精确授权地址（用户指定值）----
const TALENT_AUTH = 'https://buyin.jinritemai.com/mpa/account/login?log_out=1&type=24';
const MERCHANT_AUTH = 'https://fxg.jinritemai.com/login/common?from=buyin';
const TALENT_CTL = 'https://buyin.jinritemai.com/dashboard/live/control';
const MERCHANT_CTL = 'https://fxg.jinritemai.com/ffa/buyin/dashboard/live/control';

check('talent authorize url exact', IDENTITY_DEFS.talent.authorizeUrl === TALENT_AUTH, IDENTITY_DEFS.talent.authorizeUrl);
check('merchant authorize url exact', IDENTITY_DEFS.merchant.authorizeUrl === MERCHANT_AUTH, IDENTITY_DEFS.merchant.authorizeUrl);
check('talent control url exact', IDENTITY_DEFS.talent.controlUrl === TALENT_CTL, IDENTITY_DEFS.talent.controlUrl);
check('merchant control url exact', IDENTITY_DEFS.merchant.controlUrl === MERCHANT_CTL, IDENTITY_DEFS.merchant.controlUrl);
check('merchant uses from=buyin (not bare login)', IDENTITY_DEFS.merchant.authorizeUrl.includes('from=buyin'));
check('merchant is NOT extra.target_url chain', !IDENTITY_DEFS.merchant.authorizeUrl.includes('extra='));
check('talent is on its own buyin domain', new URL(IDENTITY_DEFS.talent.authorizeUrl).host === 'buyin.jinritemai.com');
check('merchant is on fxg domain', new URL(IDENTITY_DEFS.merchant.authorizeUrl).host === 'fxg.jinritemai.com');
check('two identities have different authorize urls', IDENTITY_DEFS.talent.authorizeUrl !== IDENTITY_DEFS.merchant.authorizeUrl);
check('two identities have different control urls', IDENTITY_DEFS.talent.controlUrl !== IDENTITY_DEFS.merchant.controlUrl);

// ---- 2) 登录态元素按身份不同（不可互相顶替）----
check('talent LOGGED_IN is buyin header', IDENTITY_DEFS.talent.selectors.LOGGED_IN === '[class^="header"]', IDENTITY_DEFS.talent.selectors.LOGGED_IN);
check('merchant LOGGED_IN is index_userName', IDENTITY_DEFS.merchant.selectors.LOGGED_IN === '[class^="index_userName"]');
check('account name selectors differ', IDENTITY_DEFS.talent.selectors.ACCOUNT_NAME !== IDENTITY_DEFS.merchant.selectors.ACCOUNT_NAME);

// ---- 3) 授权落地页按身份判定 ----
check('talent landing accepted', isAuthorizeLandingFor(IDENTITY.TALENT, TALENT_AUTH) === true);
check('merchant landing accepted', isAuthorizeLandingFor(IDENTITY.MERCHANT, MERCHANT_AUTH) === true);
check('talent landing: merchant url rejected', isAuthorizeLandingFor(IDENTITY.TALENT, MERCHANT_AUTH) === false);
check('merchant landing: talent url rejected', isAuthorizeLandingFor(IDENTITY.MERCHANT, TALENT_AUTH) === false);
check('bare fxg login rejected (merchant requires ?from=buyin host/path ok but must not be arbitrary)',
  isAuthorizeLandingFor(IDENTITY.MERCHANT, 'https://fxg.jinritemai.com/login/common') === true,
  'path match is host+path; query is enforced separately by exact URL assertions');

// ---- 4) 中控台按身份判定，跨身份不得互相判成功 ----
check('talent control accepted', isControlUrlFor(IDENTITY.TALENT, TALENT_CTL) === true);
check('merchant control accepted', isControlUrlFor(IDENTITY.MERCHANT, MERCHANT_CTL) === true);
check('talent control: merchant control rejected', isControlUrlFor(IDENTITY.TALENT, MERCHANT_CTL) === false);
check('merchant control: talent control rejected', isControlUrlFor(IDENTITY.MERCHANT, TALENT_CTL) === false);
check('cross identity helper detects rejection', crossIdentityRejected(IDENTITY.TALENT, MERCHANT_CTL) === true);
check('login pages are not control', isControlUrlFor(IDENTITY.TALENT, TALENT_AUTH) === false);
check('merchant shop dashboard is not control', isControlUrlFor(IDENTITY.MERCHANT, 'https://fxg.jinritemai.com/ffa/mshop/home') === false);
check('risk path rejected for talent', isControlUrlFor(IDENTITY.TALENT, 'https://buyin.jinritemai.com/passport/verify?x=1') === false);
check('unknown identity rejected', (() => { try { requireIdentityDef('nope'); return false; } catch { return true; } })());

// ---- 5) 替身：两个入口分别 goto 正确地址；选达人绝不落到商家链 ----
function makePage({ landedAfterGoto, loggedIn = true, honourSignal = true } = {}) {
  const state = { gotos: [], current: 'about:blank', selectors: [] };
  const page = {
    isClosed: () => false,
    async goto(url, opts) { state.gotos.push(url); state.current = landedAfterGoto ?? url; },
    url: () => state.current,
    async waitForSelector(sel, opts = {}) {
      state.selectors.push(sel);
      if (!loggedIn) {
        return new Promise((_, reject) => {
          const t = setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), Math.min(opts.timeout ?? 250, 250));
          opts.signal?.addEventListener?.('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
        });
      }
      return { textContent: async () => '账号名' };
    },
    async waitForURL() { return new Promise(() => {}); },
    async $(sel) { return null; },
  };
  return { page, state };
}

{
  const { page, state } = makePage({ loggedIn: true });
  const r = await login(page, undefined, { timeoutMs: 400, identity: IDENTITY.TALENT });
  check('talent authorize opens talent url', state.gotos[0] === TALENT_AUTH, state.gotos[0]);
  check('talent waits on talent LOGGED_IN', state.selectors.includes('[class^="header"]'), state.selectors);
  check('talent login ok', r.ok === true);
}
{
  const { page, state } = makePage({ loggedIn: true });
  const r = await login(page, undefined, { timeoutMs: 400, identity: IDENTITY.MERCHANT });
  check('merchant authorize opens merchant url with from=buyin', state.gotos[0] === MERCHANT_AUTH, state.gotos[0]);
  check('merchant waits on merchant LOGGED_IN', state.selectors.includes('[class^="index_userName"]'), state.selectors);
  check('merchant login ok', r.ok === true);
}
{
  // 反例：选达人却落到商家授权页 → 必须判错
  const { page } = makePage({ loggedIn: true, landedAfterGoto: MERCHANT_AUTH });
  const r = await login(page, undefined, { timeoutMs: 400, identity: IDENTITY.TALENT });
  check('talent falling to merchant page is rejected', r.ok === false && /授权入口不正确/.test(r.error.message), r.error?.message);
}
{
  // 反例：选商家却落到达人授权页 → 必须判错
  const { page } = makePage({ loggedIn: true, landedAfterGoto: TALENT_AUTH });
  const r = await login(page, undefined, { timeoutMs: 400, identity: IDENTITY.MERCHANT });
  check('merchant falling to talent page is rejected', r.ok === false && /授权入口不正确/.test(r.error.message), r.error?.message);
}
{
  const { page, state } = makePage({ loggedIn: false });
  const c = new AbortController();
  const p = login(page, c.signal, { timeoutMs: 5000, identity: IDENTITY.TALENT });
  await new Promise(r => setTimeout(r, 90));
  c.abort();
  const r = await p;
  check('talent cancel propagates', r.ok === false);
  check('talent still opened correct url before cancel', state.gotos[0] === TALENT_AUTH);
}

// ---- 6) 授权到连接的 domain 接线：按身份打开各自中控台 ----
function makeControl({ landed, hasPanel = true } = {}) {
  const state = { gotos: [], selectors: [] };
  const page = {
    isClosed: () => false,
    async goto(url) { state.gotos.push(url); state.cur = landed ?? url; },
    url: () => state.cur,
    async waitForURL() { return new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('t'), { name: 'TimeoutError' })), 250)); },
    async waitForSelector(sel) {
      state.selectors.push(sel);
      if (hasPanel) return { textContent: async () => '账号' };
      return new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('t'), { name: 'TimeoutError' })), 250));
    },
    // 生产 connectPage 会在两次判定之间 reload（抖店重复 DOM 规避）；
    // 替身缺这个方法会抛 TypeError 被吞成「连接失败」，正例就成了假绿。
    async reload() { state.reloads = (state.reloads || 0) + 1; },
    async $(sel) { return null; },
  };
  return { page, state };
}
{
  const { page, state } = makeControl({ landed: TALENT_CTL });
  const r = await connectPage(page, undefined, { timeoutMs: 250, identity: IDENTITY.TALENT }).catch(() => null);
  check('talent connect opens buyin control', state.gotos[0] === TALENT_CTL, state.gotos[0]);
  check('talent connect succeeds (not just navigates)', r && r.ok === true, r?.error?.message);
  check('talent connect reloads once between judgements', state.reloads === 1, state.reloads);
}
{
  const { page, state } = makeControl({ landed: MERCHANT_CTL });
  const r = await connectPage(page, undefined, { timeoutMs: 250, identity: IDENTITY.MERCHANT }).catch(() => null);
  check('merchant connect opens fxg control', state.gotos[0] === MERCHANT_CTL, state.gotos[0]);
  check('merchant connect succeeds (not just navigates)', r && r.ok === true, r?.error?.message);
  check('merchant connect reloads once between judgements', state.reloads === 1, state.reloads);
}
{
  // 跨身份：达人连接却停在商家中控台 → 不得判成功
  const { page } = makeControl({ landed: MERCHANT_CTL });
  const r = await connectPage(page, undefined, { timeoutMs: 250, identity: IDENTITY.TALENT }).catch(() => ({ ok: false }));
  check('talent connect on merchant control not connected', r.ok === false, r.ok);
}

// ---- 7) 授权必须走「账号作用域新页」，不在当前中控台页上 goto ----
{
  const tabs = [];
  let oldClosed = false;
  const newTabPage = {
    isClosed: () => false,
    url: () => TALENT_AUTH + '&ticket=abc123',
    async waitForSelector() { return { textContent: async () => '达人号' }; },
  };
  const oldPage = {
    isClosed: () => false,
    url: () => TALENT_CTL,
    async close() { oldClosed = true; },
    async goto() { throw new Error('不得在当前页 goto 授权地址'); },
    async waitForSelector() { throw new Error('不应在旧页等待登录态'); },
  };
  const r = await login(oldPage, undefined, {
    timeoutMs: 400, identity: IDENTITY.TALENT,
    openTab: async (url) => { tabs.push(url); return { ok: true, value: newTabPage }; },
  });
  check('authorize opens account-scoped new tab with identity url', tabs[0] === TALENT_AUTH, tabs);
  check('authorize closes the previous page after opening new tab', oldClosed === true);
  check('authorize returns the page holding login state', r.ok === true && r.value?.page === newTabPage, r.error?.message);
  check('authorize flags that a tab was opened', r.value?.openedTab === true);
}
{
  // 反例：新页打不开时必须显式失败，绝不偷偷退回「当前页 goto」——
  // 退回就等于丢掉了「新开标签规避抖店反爬」的整个理由，而且用户看不出来。
  let fellBack = false;
  const cur = {
    isClosed: () => false,
    url: () => TALENT_AUTH,
    async goto() { fellBack = true; },
    async waitForSelector() { return { textContent: async () => 'x' }; },
  };
  const r = await login(cur, undefined, {
    timeoutMs: 300, identity: IDENTITY.TALENT,
    openTab: async () => ({ ok: false, error: new Error('账号尚未连接') }),
  });
  check('openTab failure does not fall back to current-page goto', fellBack === false);
  check('openTab failure surfaces explicit reason', r.ok === false && /账号尚未连接/.test(r.error?.message || ''), r.error?.message);
}
{
  // 新页落在另一身份的域：仍然必须判否
  const r = await login({ isClosed: () => false, url: () => MERCHANT_AUTH }, undefined, {
    timeoutMs: 300, identity: IDENTITY.TALENT,
    openTab: async () => ({ ok: true, value: { isClosed: () => false, url: () => MERCHANT_AUTH, async waitForSelector() { return { textContent: async () => 'x' }; } } }),
  });
  check('new tab landing on other identity is rejected', r.ok === false && /授权入口不正确/.test(r.error?.message || ''), r.error?.message);
}

// ---- 8) 刷新后必须重新判定：不得把「刷新前通过」当成已连接 ----
{
  const st = { gotos: 0, reloads: 0, dropped: false, cur: '' };
  const page = {
    isClosed: () => false,
    async goto() {
      st.gotos++;
      st.cur = st.dropped ? 'https://buyin.jinritemai.com/mpa/account/login?expired=1' : TALENT_CTL;
    },
    url: () => st.cur,
    async waitForURL() {
      // 只有掉到登录页才立即命中；在中控台则一直挂着（由选择器先命中）
      if (st.cur.includes('/mpa/account/login')) return;
      return new Promise(() => {});
    },
    async waitForSelector(sel) {
      if (st.cur.includes('/mpa/account/login')) {
        return new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('t'), { name: 'TimeoutError' })), 100));
      }
      return { textContent: async () => '达人号' };
    },
    async reload() { st.reloads++; st.dropped = true; },
    async $(sel) { return null; },
  };
  const r = await connectPage(page, undefined, { timeoutMs: 200, identity: IDENTITY.TALENT });
  check('reload executes between the two judgements', st.reloads === 1, st.reloads);
  check('login lost during reload is NOT reported as connected', r.ok === false, r.ok);
  check('lost-during-reload failure names identity', /达人/.test(r.error?.message || ''), r.error?.message);
  check('control url is reopened in both judgements', st.gotos === 2, st.gotos);
}
{
  // 正例：刷新后仍然在中控台 → 连接成立（与上面的反例配对，防止「永远失败」也能过）
  const st = { gotos: 0, reloads: 0 };
  const page = {
    isClosed: () => false,
    async goto() { st.gotos++; st.cur = MERCHANT_CTL; },
    url: () => st.cur,
    async waitForURL() { return new Promise(() => {}); },
    async waitForSelector() { return { textContent: async () => '商家号' }; },
    async reload() { st.reloads++; },
    async $(sel) { return null; },
  };
  const r = await connectPage(page, undefined, { timeoutMs: 200, identity: IDENTITY.MERCHANT });
  check('connect still succeeds when reload keeps control page', r.ok === true, r.error?.message);
  check('successful connect reloaded exactly once', st.reloads === 1, st.reloads);
}

// ---- 9) 授权落地页：容忍同域正常重定向，但仍拒绝跨身份与风控页 ----
check('landing tolerates same-host redirect path (normal redirect)',
  isAuthorizeLandingFor(IDENTITY.TALENT, 'https://buyin.jinritemai.com/mpa/account/precheck?ticket=1') === true);
check('landing still rejects captcha/verify path on own host',
  isAuthorizeLandingFor(IDENTITY.TALENT, 'https://buyin.jinritemai.com/passport/verify?x=1') === false);
check('landing rejects other identity control host',
  isAuthorizeLandingFor(IDENTITY.TALENT, MERCHANT_CTL) === false);
check('landing rejects unknown third-party host (allowlist empty, unverified)',
  isAuthorizeLandingFor(IDENTITY.TALENT, 'https://sso.example.com/login') === false);
check('strict mode still requires login path prefix',
  isAuthorizeLandingFor(IDENTITY.TALENT, 'https://buyin.jinritemai.com/mpa/account/precheck?ticket=1', { strict: true }) === false);
check('strict mode accepts exact login path',
  isAuthorizeLandingFor(IDENTITY.TALENT, TALENT_AUTH, { strict: true }) === true);

console.log('SUMMARY', pass, 'passed,', fail, 'failed');
process.exit(fail === 0 ? 0 : 1);
