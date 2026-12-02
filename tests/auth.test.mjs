import { login, CONNECT_TIMEOUT_MS, LOGIN_TIMEOUT_MS } from '../miniapp/node/lib/douyin-dom.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
};

// 替身页面：复刻 waitForSelector 的 signal/timeout 语义（超时抛 TimeoutError，abort 抛 AbortError）
function makePage({ loggedInAfterMs = 0, honourSignal = true } = {}) {
  const state = { gotos: [], waitOpts: [], closed: false, current: 'https://fxg.jinritemai.com/login/common?extra=%7B%22target_url%22%3A%22https%3A%2F%2Ffxg.jinritemai.com%2Fffa%2Fbuyin%2Fdashboard%2Flive%2Fcontrol%22%7D' };
  const page = {
    isClosed: () => state.closed,
    url: () => state.current,
    async goto(url, opts) { state.gotos.push({ url, timeout: opts?.timeout }); state.current = url; },
    async waitForSelector(sel, opts = {}) {
      state.waitOpts.push({ sel, timeout: opts.timeout, hasSignal: Boolean(opts.signal) });
      if (!Number.isFinite(opts.timeout) || opts.timeout <= 0) {
        // 无限等待：只有 abort 能结束（复刻 timeout:0 的危险语义）
        if (opts.signal && honourSignal) {
          return new Promise((_, reject) => {
            opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
          });
        }
        return new Promise(() => {});
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (loggedInAfterMs > 0) resolve({ textContent: async () => '账号名' });
          else reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
        }, Math.min(opts.timeout, loggedInAfterMs > 0 ? loggedInAfterMs : opts.timeout));
        if (opts.signal && honourSignal) {
          opts.signal.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
        }
      });
    },
    async waitForURL() { return new Promise(() => {}); },
  };
  return { page, state };
}

// 1) 登录等待必须有界：timeout 不得为 0（原缺陷）
{
  const { page, state } = makePage({ loggedInAfterMs: 500 });
  const r = await login(page, undefined, { timeoutMs: 5000 });
  check('login succeeds when account appears', r.ok === true);
  const opt = state.waitOpts[0];
  check('wait timeout is finite (not 0)', Number.isFinite(opt.timeout) && opt.timeout > 0, opt);
  check('default timeout is bounded', Number.isFinite(LOGIN_TIMEOUT_MS) && LOGIN_TIMEOUT_MS > 0, LOGIN_TIMEOUT_MS);
  check('connect timeout bounded', Number.isFinite(CONNECT_TIMEOUT_MS) && CONNECT_TIMEOUT_MS > 0);
}

// 2) 超时必须是明确错误，而不是永久挂起
{
  const { page } = makePage({ loggedInAfterMs: 0 });
  const t0 = Date.now();
  const r = await login(page, undefined, { timeoutMs: 300 });
  const ms = Date.now() - t0;
  check('timeout returns a Result (no hang)', ms < 2000, { ms });
  check('timeout fails with readable reason', r.ok === false && /扫码授权超时/.test(r.error.message), r.error?.message);
}

// 3) 取消：signal 必须透传到等待，abort 后返回取消
{
  const { page, state } = makePage({ loggedInAfterMs: 0 });
  const controller = new AbortController();
  const p = login(page, controller.signal, { timeoutMs: 10000 });
  await new Promise(r => setTimeout(r, 120));
  check('signal forwarded to waitForSelector', state.waitOpts[0].hasSignal === true);
  controller.abort();
  const r = await p;
  check('abort returns failure (not success)', r.ok === false, r.ok);
}

// 4) domain.authorize：强制可见、可取消、失败清理浏览器会话
{
  const dataDir = path.join(os.tmpdir(), 'auth-test-' + Date.now());
  await fs.mkdir(dataDir, { recursive: true });
  const { DouyinDomain } = await import('../miniapp/node/lib/domain.mjs');
  const d = new DouyinDomain({ dataDir, logger: { info() {}, warn() {}, error() {} }, emit() {}, agent: null });
  await d.init();

  // 用替身替换浏览器运行时：记录 headless 参数与会话清理
  const seen = { headless: [], closed: [] };
  d.runtime.getSession = async (accountId, opts = {}) => {
    seen.headless.push(opts.headless);
    const { page } = makePage({ loggedInAfterMs: 0 });
    // 假上下文必须能 newPage：生产 authorize 走 runtime.newTab 在账号作用域新开登录页，
    // 只给 close 会让 newTab 必然失败，测出生产上不存在的失败。
    const context = { close: async () => {}, newPage: async () => makePage({ loggedInAfterMs: 0 }).page };
    // 入参已是 domain 算好的会话键（identity::accountId），不能再套一次 sessionKey，
    // 否则键会变成 merchant::merchant::acc1，runtime.newTab 查不到会话。
    d.runtime.contexts.set(accountId, { page, context });
    return { ok: true, value: { page, context } };
  };
  d.runtime.closeSession = async (accountId) => { seen.closed.push(accountId); };

  // 4a) 即便调用方想 headless，授权也必须开可见窗口
  const p1 = d.authorize('merchant', 'acc1', { timeoutMs: 300 });
  await new Promise(r => setTimeout(r, 150));
  check('authorize forces visible browser', seen.headless[0] === false, seen.headless);

  // 4b) 取消授权 → 返回取消 + 清理会话
  const c = await d.cancelAuthorize('merchant', 'acc1');
  check('cancel accepted', c.ok === true);
  const r1 = await p1;
  check('cancel returns failure', r1.ok === false);
  check('cancel closes browser session', seen.closed.includes('merchant::acc1'), seen.closed);

  // 4c) 超时同样清理会话
  seen.closed.length = 0;
  const r2 = await d.authorize('merchant', 'acc2', { timeoutMs: 250 });
  check('timeout returns failure', r2.ok === false);
  check('timeout closes browser session', seen.closed.includes('merchant::acc2'), seen.closed);

  // 4d) 同一账号并发授权被拒绝
  const p3 = d.authorize('merchant', 'acc3', { timeoutMs: 300 });
  await new Promise(r => setTimeout(r, 80));
  const dup = await d.authorize('merchant', 'acc3', { timeoutMs: 300 });
  check('concurrent authorize rejected', dup.ok === false && /正在.*授权中/.test(dup.error.message), dup.error?.message);
  await d.cancelAuthorize('merchant', 'acc3');
  await p3;

  await d.runtime.dispose();
  await fs.rm(dataDir, { recursive: true, force: true });
}

console.log('SUMMARY', pass, 'passed,', fail, 'failed');
process.exit(fail === 0 ? 0 : 1);
