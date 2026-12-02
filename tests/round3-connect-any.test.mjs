// 第三轮修复回归：P1-10 connectOnce 的 race 误判与不可取消
// 全部进程内替身，不触发真实平台操作。经 connectPage 间接覆盖 connectOnce。
import { connectPage } from '../miniapp/node/lib/douyin-dom.mjs';
import { isAbort } from '../miniapp/node/lib/result.mjs';

let pass = 0; const fails = [];
const check = (name, cond, detail) => { if (cond) { pass++; return; } fails.push(name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail))); };
const CONTROL_URL = 'https://buyin.jinritemai.com/dashboard/live/control';

function makePage(mode) {
  const page = {
    isClosed: () => false,
    goto: async () => {},
    waitForURL: (regex, opts) => new Promise((resolve, reject) => {
      if (mode === 'urlReject' || mode === 'allReject') return reject(new Error('navigation'));
      if (mode === 'urlHit' || mode === 'selReject') return setTimeout(resolve, 200);
      setTimeout(() => reject(new Error('timeout')), (opts && opts.timeout) || 3000);
    }),
    waitForSelector: (sel, opts) => new Promise((resolve, reject) => {
      if (opts && opts.state === 'attached') return resolve({});
      if (mode === 'selReject' || mode === 'urlHit') return reject(new Error('Execution context was destroyed'));
      if (mode === 'allReject') return reject(new Error('navigation'));
      setTimeout(() => reject(new Error('timeout')), (opts && opts.timeout) || 3000);
    }),
    url: () => CONTROL_URL,
    reload: async () => {},
    $: async () => ({ isVisible: async () => true }),
    on(){}, off(){},
  };
  page['' + '$' + '$'] = async () => [];
  return page;
}

try {
  // ① 一支瞬时 reject、另一支 200ms 命中 → 返回命中而非误报超时
  {
    const r = await connectPage(makePage('selReject'), undefined, { timeoutMs: 1000, identity: 'talent' });
    check('1.1 单支瞬时 reject 不误报 ConnectTimeout', !(r.ok === false && r.error && r.error.name === 'ConnectTimeout'), { name: r.error && r.error.name, msg: r.error && r.error.message });
  }
  // ② 全部 reject → ConnectTimeout（防回归）
  {
    const r = await connectPage(makePage('allReject'), undefined, { timeoutMs: 400, identity: 'talent' });
    check('2.1 全部失败报 ConnectTimeout', r.ok === false && r.error && r.error.name === 'ConnectTimeout', { name: r.error && r.error.name, msg: r.error && r.error.message });
    check('2.2 错误文案保留原文案', /既不在登录页也未进入中控台/.test(String(r.error && r.error.message)), r.error && r.error.message);
  }
  // ③ 取消后立即返回 Abort，不必等满 timeoutMs
  {
    const controller = new AbortController();
    const t0 = Date.now();
    const p = connectPage(makePage('cancel'), controller.signal, { timeoutMs: 3000, identity: 'talent' });
    setTimeout(() => controller.abort(), 60);
    const r = await p;
    const elapsed = Date.now() - t0;
    check('3.1 取消返回 Abort', r.ok === false && isAbort(r.error), { name: r.error && r.error.name, msg: r.error && r.error.message });
    check('3.2 取消未被 timeoutMs 拖住', elapsed < 1200, { elapsed });
  }
} catch (e) {
  check('uncaught', false, e && (e.stack || String(e)));
}
console.log('SUMMARY', pass, 'passed,', fails.length, 'failed');
for (const f of fails) console.log('  FAIL', f);
process.exit(fails.length ? 1 : 0);
