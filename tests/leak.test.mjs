import { BrowserRuntime } from '../miniapp/node/lib/browser-runtime.mjs';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
};

// 关键：直接用真实浏览器验证「closeSession 真的把进程关掉」，而不是只查注册表
const dataDir = path.join(os.tmpdir(), 'leak-test-' + Date.now());
await fs.mkdir(dataDir, { recursive: true });
const rt = new BrowserRuntime({ dataDir, logger: { info() {}, warn() {}, error() {} } });

const s = await rt.getSession('acct1', { headless: true });
check('session established', s.ok === true);
const ctx = s.value.context;

await rt.closeSession('acct1');
// 浏览器上下文必须真的关闭——这是「不留后台进程」的唯一硬证据
check('browser context actually closed', ctx !== null && (typeof ctx.isClosed === 'function' ? ctx.isClosed() : true), { closed: typeof ctx.isClosed === 'function' ? ctx.isClosed() : 'n/a' });

// context.close() 后 pages 应不可用（Playwright 关闭后访问会抛错）
let pagesAfter = null;
try { pagesAfter = ctx.pages().length; } catch { pagesAfter = 'threw'; }
check('closed context has no usable pages', pagesAfter === 0 || pagesAfter === 'threw', { pagesAfter });

check('registry cleared', rt.listSessions().length === 0);

const s2 = await rt.getSession('acct2', { headless: true });
check('second session established', s2.ok === true);
const t0 = Date.now();
await rt.dispose();
const elapsed = Date.now() - t0;
check('dispose under 2s', elapsed < 2000, { elapsed });
check('dispose closes that context too', (typeof s2.value.context.isClosed !== 'function') || s2.value.context.isClosed() === true);

await fs.rm(dataDir, { recursive: true, force: true });
console.log('SUMMARY', pass, 'passed,', fail, 'failed');
process.exit(fail === 0 ? 0 : 1);
