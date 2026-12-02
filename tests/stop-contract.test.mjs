// Phase 1 回归：停止是「安全刹车」，结果必须真实（stopped / already-stopped / not-found），
// 且停止/探测的账号必须与活动账号一致。走真实 server + domain，会话用替身。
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

const fakePage = (tag) => ({
  tag, isClosed: () => false, on() {}, off() {},
  evaluate: async () => ({ readyState: 'complete', hasBody: true }),
  async $() { return null; }, async $$() { return []; },
});
const seedSession = (domain, key) => {
  const s = { tag: key, page: fakePage(key), context: { isClosed: () => false, on() {}, async close() {} }, userDataDir: 'stub:' + key };
  domain.runtime.contexts.set(key, s);
  return s;
};
const deps = {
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
};

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-stop-'));
const app = await start({
  listen: { port: 0, host: '127.0.0.1' }, dataDir: tmpRoot,
  logger: { info() {}, warn() {}, error() {} },
  signal: new AbortController().signal, pluginRoot: PLUGIN_ROOT, agent: null,
});
const { port, domain } = app;
domain.deps = deps;
domain.runtime.getSession = async (sk) => ok(seedSession(domain, sk));
const post = (p, body) => new Promise((resolve, reject) => {
  const data = JSON.stringify(body);
  const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: p,
    headers: { 'content-type': 'application/json', 'x-miniapp-request': '1', 'content-length': Buffer.byteLength(data) } }, (res) => {
    let buf = ''; res.setEncoding('utf8');
    res.on('data', (c) => { buf += c; });
    res.on('end', () => { let j = null; try { j = JSON.parse(buf); } catch {} resolve({ status: res.statusCode, body: j }); });
  });
  req.on('error', reject);
  req.write(data); req.end();
});

try {
  await post('/api/connect', { identity: 'talent', accountId: 'acc1' });
  await post('/api/comment/start', { identity: 'talent', accountId: 'acc1', config: { messages: [{ content: '话术' }], scheduler: { interval: 5000 } } });

  // 1. 真正在跑 → stopped
  {
    const r = await post('/api/task/stop', { identity: 'talent', accountId: 'acc1', type: 'comment' });
    check('1.1 停止运行中的任务返回 200/stopped', r.status === 200 && r.body?.data?.status === 'stopped', r.body);
  }
  // 2. 再停一次 → 409 already-stopped（绝不谎报成功）
  {
    const r = await post('/api/task/stop', { identity: 'talent', accountId: 'acc1', type: 'comment' });
    check('2.1 重复停止返回 409 TASK_ALREADY_STOPPED', r.status === 409 && r.body?.code === 'TASK_ALREADY_STOPPED', r.body);
    check('2.2 错误文案说明它已经停了、当前没在跑', /已经停止/.test(String(r.body?.error)) && /没有在运行/.test(String(r.body?.error)), r.body?.error);
  }
  // 3. 从未启动的任务 → 404 not-found
  {
    const r = await post('/api/task/stop', { identity: 'talent', accountId: 'acc1', type: 'popup' });
    check('3.1 未命中返回 404 TASK_NOT_FOUND', r.status === 404 && r.body?.code === 'TASK_NOT_FOUND', r.body);
  }
  // 4. 账号与活动账号不一致 → 409 ACCOUNT_MISMATCH（旧实现会静默停在 default 上）
  {
    const r = await post('/api/task/stop', { identity: 'talent', accountId: 'someone-else', type: 'comment' });
    check('4.1 非活动账号被 409 拦下', r.status === 409 && r.body?.code === 'ACCOUNT_MISMATCH', r.body);
    check('4.2 提示里指出真实活动账号', /acc1/.test(String(r.body?.error)), r.body?.error);
  }
  // 5. 开播探测：没开就不能报「已停止」
  {
    const r = await post('/api/live/watch', { identity: 'talent', accountId: 'acc1', enabled: false });
    check('5.1 未开启时停止探测返回 404', r.status === 404 && r.body?.code === 'LIVE_WATCH_NOT_FOUND', r.body);
    await post('/api/live/watch', { identity: 'talent', accountId: 'acc1', enabled: true });
    const r2 = await post('/api/live/watch', { identity: 'talent', accountId: 'acc1', enabled: false });
    check('5.2 开启后停止探测返回 200/stopped', r2.status === 200 && r2.body?.data?.status === 'stopped', r2.body);
    const r3 = await post('/api/live/watch', { identity: 'talent', accountId: 'acc1', enabled: false });
    check('5.3 重复停止探测同样 404，不谎报', r3.status === 404, r3.body);
  }
  // 6. 熔断后（任务已不在）也必须是 not-found，而不是「已停止」
  {
    await post('/api/comment/start', { identity: 'talent', accountId: 'acc1', config: { messages: [{ content: 'x' }], scheduler: { interval: 5000 } } });
    domain.tasks.delete(domain.key('talent', 'acc1', 'comment'));
    const r = await post('/api/task/stop', { identity: 'talent', accountId: 'acc1', type: 'comment' });
    check('6.1 任务已不存在时停止返回 404', r.status === 404 && r.body?.code === 'TASK_NOT_FOUND', r.body);
  }
} finally {
  try { await app.dispose(); } catch {}
  try { await fs.rm(tmpRoot, { recursive: true, force: true }); } catch {}
}

console.log('SUMMARY', pass, 'passed,', fails.length, 'failed');
for (const f of fails) console.log('  FAIL', f);
process.exit(fails.length ? 1 : 0);
